//! UDP port scanning: probe the target's ports with protocol-shaped datagrams
//! and report the ones that answer.
//!
//! UDP has no handshake, so silence is ambiguous — a port only counts as open
//! when an actual reply arrived (closed and firewalled ports both stay silent
//! and are dropped from the result list, like failed TCP connects). Probes for
//! well-known services are shaped so the reply identifies the service: DNS /
//! mDNS queries, an NTP client packet, an SNMPv1 GET, a TFTP read request and
//! an SSDP M-SEARCH; any other port gets a one-byte payload that echo-style
//! services answer.
//!
//! On Windows a connected UDP socket surfaces the ICMP port-unreachable as a
//! `WSAECONNRESET` on the next recv, so a closed reachable port fails fast
//! instead of burning the whole per-probe timeout.

use super::network_scan::{
  parse_target, sanitize_banner, spawn_batch_pump, ScanResult, MAX_PROBES,
};
use super::*;
use std::net::{IpAddr, SocketAddr};
use tokio::net::UdpSocket;
use tokio::sync::Semaphore;
use tokio::time::{timeout, Duration};

/// Request payload for `udp_scan`.
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UdpScanRequest {
  /// One spec per line or comma-separated: "192.168.1.0/24" | "10.0.0.5" | "192.168.1.1-254"
  pub target: String,
  /// Ports to probe; defaults to `[53, 123, 161]`.
  #[serde(default)]
  pub ports: Option<Vec<u16>>,
  /// Per-probe receive timeout in ms; defaults to 1000.
  #[serde(default)]
  pub timeout_ms: Option<u32>,
  /// Max concurrent probes; defaults to 200.
  #[serde(default)]
  pub concurrency: Option<usize>,
}

/// Probe the target's UDP ports and return one row per `ip:port` pair.
///
/// Results are streamed progressively as `udp-scan-progress` events
/// (`ScanResult` payload) after a `udp-scan-start` event carrying `{ total }`;
/// the return value holds the full list for callers that prefer a single
/// round-trip.
#[tauri::command]
pub async fn udp_scan(
  request: UdpScanRequest,
  app: tauri::AppHandle,
) -> Result<Vec<ScanResult>, String> {
  let ips = parse_target(&request.target)?;
  let ports = match request.ports {
    Some(ref p) if !p.is_empty() => p.clone(),
    _ => vec![53u16, 123, 161],
  };
  let timeout_ms = request.timeout_ms.unwrap_or(1000).clamp(100, 10_000);
  let concurrency = request.concurrency.unwrap_or(200).clamp(1, 1_000);

  let total = ips.len().saturating_mul(ports.len());
  if total == 0 {
    return Ok(vec![]);
  }
  if total > MAX_PROBES {
    return Err(format!(
      "scan would probe {} targets (max {})",
      total, MAX_PROBES
    ));
  }

  let _ = app.emit("udp-scan-start", serde_json::json!({ "total": total }));

  let (result_tx, result_rx) = tokio::sync::mpsc::unbounded_channel::<ScanResult>();
  let pump = spawn_batch_pump(app.clone(), "udp-scan-progress", result_rx);

  let sem = Arc::new(Semaphore::new(concurrency));
  let mut tasks = Vec::with_capacity(total);
  for ip in ips {
    for &port in &ports {
      let permit = sem
        .clone()
        .acquire_owned()
        .await
        .map_err(|e| e.to_string())?;
      let tx = result_tx.clone();
      tasks.push(tokio::spawn(async move {
        let _permit = permit;
        let result = probe(ip, port, timeout_ms).await;
        let _ = tx.send(result.clone());
        result
      }));
    }
  }
  drop(result_tx);
  pump.await.map_err(|e| e.to_string())?;

  let mut results = Vec::with_capacity(tasks.len());
  for task in tasks {
    results.push(task.await.map_err(|e| e.to_string())?);
  }
  Ok(results)
}

/// Probe a single `ip:port` with the payload suited to that service port.
async fn probe(ip: IpAddr, port: u16, timeout_ms: u32) -> ScanResult {
  let start = std::time::Instant::now();
  let (payload, dns_id) = probe_payload(port);
  let mut answer: Option<Vec<u8>> = None;
  let bind: SocketAddr = if ip.is_ipv4() {
    "0.0.0.0:0".parse().unwrap()
  } else {
    "[::]:0".parse().unwrap()
  };
  if let Ok(sock) = UdpSocket::bind(bind).await {
    if sock.connect((ip, port)).await.is_ok() && sock.send(&payload).await.is_ok() {
      let mut buf = [0u8; 2048];
      // A recv error here is also the ICMP-unreachable signal for a closed
      // port — either way no reply, same verdict.
      if let Ok(Ok(n)) = timeout(
        Duration::from_millis(timeout_ms as u64),
        sock.recv(&mut buf),
      )
      .await
      {
        answer = Some(buf[..n.min(buf.len())].to_vec());
      }
    }
  }
  match answer {
    Some(bytes) => {
      let latency = start.elapsed().as_millis() as u64;
      let (service, banner) = classify(port, dns_id, &bytes);
      ScanResult {
        ip: ip.to_string(),
        port,
        open: true,
        service,
        banner,
        latency_ms: Some(latency),
      }
    }
    None => ScanResult {
      ip: ip.to_string(),
      port,
      open: false,
      service: "unknown".to_string(),
      banner: None,
      latency_ms: None,
    },
  }
}

/// The probe datagram for `port`, plus the DNS transaction id when the payload
/// is a query whose response must echo it back.
fn probe_payload(port: u16) -> (Vec<u8>, Option<u16>) {
  match port {
    // Root NS query: resolvers answer it from their hints/cache, or at least
    // REFUSE it — either reply proves a DNS server.
    53 => {
      let id = rand::random::<u16>();
      (dns_query(id, &[], 2), Some(id))
    }
    // NTPv4 client packet. Most servers answer a mode-3 request with all-zero
    // transmit timestamp; a Kiss-o'-Death reply counts as an answer too.
    123 => {
      let mut p = vec![0u8; 48];
      p[0] = 0x23; // LI 0, VN 4, mode 3 (client)
      (p, None)
    }
    // SNMPv1 GetRequest for sysDescr.0 with community "public".
    161 => (
      vec![
        0x30, 0x26, 0x02, 0x01, 0x00, 0x04, 0x06, b'p', b'u', b'b', b'l', b'i', b'c', 0xA0, 0x19,
        0x02, 0x01, 0x01, 0x02, 0x01, 0x00, 0x02, 0x01, 0x00, 0x30, 0x0E, 0x30, 0x0C, 0x06, 0x08,
        0x2B, 0x06, 0x01, 0x02, 0x01, 0x01, 0x01, 0x00, 0x05, 0x00,
      ],
      None,
    ),
    // TFTP read request for a file that does not exist: any server replies
    // with a DATA packet (file exists after all) or an ERROR packet.
    69 => {
      let mut p = vec![0x00, 0x01]; // opcode RRQ
      p.extend_from_slice(b"wrolp-scan\0octet\0");
      (p, None)
    }
    // mDNS service-type enumeration, the standard unicast "legacy query".
    5353 => (dns_query(0, &["_services", "_dns-sd", "_udp", "local"], 12), None),
    // SSDP discovery.
    1900 => (
      b"M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: \"ssdp:discover\"\r\nMX: 1\r\nST: ssdp:all\r\n\r\n"
        .to_vec(),
      None,
    ),
    // Anything else: a newline, which echo-style services bounce back.
    _ => (b"\n".to_vec(), None),
  }
}

/// Minimal DNS query: header (given id, RD set, one question) + QNAME + QTYPE
/// + QCLASS IN.
fn dns_query(id: u16, labels: &[&str], qtype: u16) -> Vec<u8> {
  let mut p = Vec::with_capacity(32);
  p.extend_from_slice(&id.to_be_bytes());
  p.extend_from_slice(&[0x01, 0x00]); // flags: recursion desired
  p.extend_from_slice(&[0x00, 0x01]); // QDCOUNT
  p.extend_from_slice(&[0x00, 0x00]); // ANCOUNT
  p.extend_from_slice(&[0x00, 0x00]); // NSCOUNT
  p.extend_from_slice(&[0x00, 0x00]); // ARCOUNT
  for label in labels {
    p.push(label.len() as u8);
    p.extend_from_slice(label.as_bytes());
  }
  p.push(0); // end of QNAME
  p.extend_from_slice(&qtype.to_be_bytes());
  p.extend_from_slice(&[0x00, 0x01]); // QCLASS IN
  p
}

/// Identify the service from the reply bytes. Anything unrecognizable on the
/// probed port is still an open port — just an unclassified service.
fn classify(port: u16, dns_id: Option<u16>, bytes: &[u8]) -> (String, Option<String>) {
  let service = match port {
    53 => {
      let echoes = dns_id.is_some_and(|id| bytes.len() >= 12 && bytes[0..2] == id.to_be_bytes());
      let is_response = bytes.len() >= 12 && bytes[2] & 0x80 != 0;
      if echoes && is_response {
        "dns"
      } else {
        "unknown"
      }
    }
    123 => {
      if bytes.len() >= 48 && matches!(bytes[0] & 0x07, 4 | 5) {
        "ntp"
      } else {
        "unknown"
      }
    }
    161 => {
      if bytes.first() == Some(&0x30) {
        "snmp"
      } else {
        "unknown"
      }
    }
    69 => {
      if bytes.len() >= 2 && bytes[0] == 0 && matches!(bytes[1], 3 | 5) {
        "tftp"
      } else {
        "unknown"
      }
    }
    5353 => {
      if bytes.len() >= 12 && bytes[2] & 0x80 != 0 {
        "mdns"
      } else {
        "unknown"
      }
    }
    1900 => {
      if bytes.starts_with(b"HTTP/1.") {
        "ssdp"
      } else {
        "unknown"
      }
    }
    _ => "unknown",
  };
  // Only text-ish replies make a readable banner; DNS/NTP/SNMP/mDNS answers
  // are binary and would sanitize to noise.
  let banner = match service {
    "ssdp" | "tftp" | "unknown" => sanitize_banner(bytes),
    _ => String::new(),
  };
  (
    service.to_string(),
    if banner.is_empty() {
      None
    } else {
      Some(banner)
    },
  )
}

#[cfg(test)]
mod tests {
  use super::*;

  fn is_dns_response_for(query: &[u8]) -> Vec<u8> {
    let mut resp = query.to_vec();
    resp[2] |= 0x80; // QR: response
    resp
  }

  #[test]
  fn dns_query_is_well_formed() {
    let q = dns_query(0xAB, &[], 2);
    assert_eq!(&q[0..2], &[0x00, 0xAB]);
    assert_eq!(q[2], 0x01); // RD
    assert_eq!(&q[4..6], &[0x00, 0x01]); // one question
    assert_eq!(q[12], 0); // root QNAME
    assert_eq!(&q[13..15], &[0x00, 0x02]); // QTYPE NS
    assert_eq!(&q[15..17], &[0x00, 0x01]); // QCLASS IN
  }

  #[test]
  fn snmp_get_packet_lengths_are_consistent() {
    let (p, _) = probe_payload(161);
    assert_eq!(p[0], 0x30);
    assert_eq!(p[1] as usize, p.len() - 2);
  }

  #[test]
  fn ntp_probe_is_a_v4_client_packet() {
    let (p, _) = probe_payload(123);
    assert_eq!(p.len(), 48);
    assert_eq!(p[0], 0x23);
  }

  #[test]
  fn classifies_dns_response() {
    let query = dns_query(7, &[], 2);
    let resp = is_dns_response_for(&query);
    let (service, _) = classify(53, Some(7), &resp);
    assert_eq!(service, "dns");
    // Wrong id, or a query instead of a response, is not DNS.
    assert_eq!(classify(53, Some(8), &resp).0, "unknown");
    assert_eq!(classify(53, Some(7), &query).0, "unknown");
  }

  #[test]
  fn classifies_other_services() {
    let mut ntp = vec![0u8; 48];
    ntp[0] = 0x24; // mode 4 (server)
    assert_eq!(classify(123, None, &ntp).0, "ntp");

    assert_eq!(classify(161, None, &[0x30, 0x00]).0, "snmp");
    assert_eq!(classify(69, None, &[0x00, 0x05, b'n', b'o']).0, "tftp");
    assert_eq!(classify(1900, None, b"HTTP/1.1 200 OK\r\n").0, "ssdp");

    let mut mdns = vec![0u8; 12];
    mdns[2] = 0x84; // QR + AA
    assert_eq!(classify(5353, None, &mdns).0, "mdns");

    assert_eq!(classify(7, None, b"\n").0, "unknown");
  }

  #[tokio::test]
  async fn loopback_echo_answers() {
    let server = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let port = server.local_addr().unwrap().port();
    tokio::spawn(async move {
      let mut buf = [0u8; 64];
      if let Ok((n, from)) = server.recv_from(&mut buf).await {
        let _ = server.send_to(&buf[..n], from).await;
      }
    });

    let r = probe("127.0.0.1".parse().unwrap(), port, 1000).await;
    assert!(r.open);
  }

  #[tokio::test]
  async fn closed_port_stays_silent() {
    let listener = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    drop(listener);

    let r = probe("127.0.0.1".parse().unwrap(), port, 300).await;
    assert!(!r.open);
  }
}
