//! ICMP host discovery (ping sweep) over a target segment.
//!
//! Targets share the syntax of `network_scan::parse_target` (CIDR / single IP /
//! last-octet range), but only IPv4: the Windows path uses the IP Helper
//! `IcmpSendEcho` API, which speaks IPv4 and — unlike raw sockets — needs no
//! admin rights.
//!
//! On non-Windows dev machines the probe shells out to the system `ping`,
//! because unprivileged ICMP datagram sockets are not uniformly available
//! across Linux/macOS configurations.
//!
//! Like the TCP scan, this is explicitly user-triggered and read-only: one
//! echo request per host, nothing else.

use super::network_scan::{parse_target, spawn_batch_pump};
use super::*;
use std::net::{IpAddr, Ipv4Addr};
use tokio::sync::Semaphore;

/// One probed host returned by `icmp_scan`.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IcmpScanResult {
  pub ip: String,
  /// Whether an echo reply came back within the per-probe timeout.
  pub alive: bool,
  /// Echo round-trip time in milliseconds, when the platform reported one.
  pub latency_ms: Option<u32>,
}

/// Request payload for `icmp_scan`.
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IcmpScanRequest {
  /// One spec per line or comma-separated: "192.168.1.0/24" | "10.0.0.5" | "192.168.1.1-254"
  pub target: String,
  /// Per-probe echo timeout in ms; defaults to 1000.
  #[serde(default)]
  pub timeout_ms: Option<u32>,
  /// Max concurrent probes; defaults to 64.
  #[serde(default)]
  pub concurrency: Option<usize>,
}

/// Expand a target spec into IPv4 addresses, rejecting IPv6 with a clear error
/// instead of silently probing nothing.
fn ipv4_targets(target: &str) -> Result<Vec<Ipv4Addr>, String> {
  parse_target(target)?
    .into_iter()
    .map(|ip| match ip {
      IpAddr::V4(v4) => Ok(v4),
      IpAddr::V6(v6) => Err(format!("ICMP scan supports IPv4 targets only (got {})", v6)),
    })
    .collect()
}

/// Sweep the target segment for hosts that answer an ICMP echo request.
///
/// Results are streamed progressively as `icmp-scan-progress` events
/// (`IcmpScanResult` payload) after an `icmp-scan-start` event carrying
/// `{ total }`; the return value holds the full list for callers that prefer a
/// single round-trip.
#[tauri::command]
pub async fn icmp_scan(
  request: IcmpScanRequest,
  app: tauri::AppHandle,
) -> Result<Vec<IcmpScanResult>, String> {
  let targets = ipv4_targets(&request.target)?;
  let timeout_ms = request.timeout_ms.unwrap_or(1000).clamp(100, 10_000);
  let concurrency = request.concurrency.unwrap_or(64).clamp(1, 256);
  let total = targets.len();
  if total == 0 {
    return Ok(vec![]);
  }

  let _ = app.emit("icmp-scan-start", serde_json::json!({ "total": total }));

  let (result_tx, result_rx) = tokio::sync::mpsc::unbounded_channel::<IcmpScanResult>();
  let pump = spawn_batch_pump(app.clone(), "icmp-scan-progress", result_rx);

  // Same bounded fan-out as the TCP scan: the loop parks on `acquire` once
  // `concurrency` probes are in flight.
  let sem = Arc::new(Semaphore::new(concurrency));
  let mut tasks = Vec::with_capacity(total);
  for ip in targets {
    let permit = sem
      .clone()
      .acquire_owned()
      .await
      .map_err(|e| e.to_string())?;
    let tx = result_tx.clone();
    tasks.push(tokio::spawn(async move {
      let _permit = permit;
      let result = probe(ip, timeout_ms).await;
      let _ = tx.send(result.clone());
      result
    }));
  }
  drop(result_tx);
  pump.await.map_err(|e| e.to_string())?;

  let mut results = Vec::with_capacity(tasks.len());
  for task in tasks {
    results.push(task.await.map_err(|e| e.to_string())?);
  }
  Ok(results)
}

/// Echo `ip` once; `Some(rtt)` means the host answered.
async fn probe(ip: Ipv4Addr, timeout_ms: u32) -> IcmpScanResult {
  let rtt = echo(ip, timeout_ms).await;
  IcmpScanResult {
    ip: ip.to_string(),
    alive: rtt.is_some(),
    latency_ms: rtt,
  }
}

/// One ICMP echo request; returns the round-trip time when a reply arrived.
#[cfg(windows)]
async fn echo(ip: Ipv4Addr, timeout_ms: u32) -> Option<u32> {
  // `IcmpSendEcho` blocks for up to `timeout_ms` and must not pin an async
  // worker (AGENTS.md rule 4).
  tokio::task::spawn_blocking(move || echo_blocking(ip, timeout_ms))
    .await
    .ok()
    .flatten()
}

#[cfg(windows)]
fn echo_blocking(ip: Ipv4Addr, timeout_ms: u32) -> Option<u32> {
  use windows::Win32::NetworkManagement::IpHelper::{
    IcmpCloseHandle, IcmpCreateFile, IcmpSendEcho, ICMP_ECHO_REPLY, IP_SUCCESS,
  };

  // IcmpSendEcho writes the reply struct at the start of the buffer and the
  // echoed payload after it; the trailing array both provides that storage and
  // keeps the struct's alignment (a plain `[u8; N]` would not).
  #[repr(C)]
  struct ReplyBuffer {
    reply: ICMP_ECHO_REPLY,
    data: [u8; 64],
  }

  unsafe {
    let handle = match IcmpCreateFile() {
      Ok(h) => h,
      Err(_) => return None,
    };
    let payload = [0u8; 32];
    let mut buffer: ReplyBuffer = std::mem::zeroed();
    let replies = IcmpSendEcho(
      handle,
      // The API takes the address in network byte order; `from_ne_bytes`
      // reproduces inet_addr's u32 (whose in-memory bytes are the octets).
      u32::from_ne_bytes(ip.octets()),
      payload.as_ptr() as *const std::ffi::c_void,
      payload.len() as u16,
      None,
      &mut buffer as *mut ReplyBuffer as *mut std::ffi::c_void,
      std::mem::size_of::<ReplyBuffer>() as u32,
      timeout_ms,
    );
    let _ = IcmpCloseHandle(handle);
    if replies == 0 {
      return None;
    }
    // Any status other than IP_SUCCESS (destination unreachable, request
    // timed out, ...) means no live host answered.
    (buffer.reply.Status == IP_SUCCESS).then_some(buffer.reply.RoundTripTime)
  }
}

/// One ICMP echo request via the system `ping`; returns the round-trip time
/// when a reply arrived. Dev-only fallback for Linux/macOS.
#[cfg(unix)]
async fn echo(ip: Ipv4Addr, timeout_ms: u32) -> Option<u32> {
  use tokio::time::{timeout, Duration};

  let mut cmd = tokio::process::Command::new("ping");
  cmd.arg("-n").arg("-c").arg("1");
  #[cfg(target_os = "macos")]
  cmd.arg("-W").arg(timeout_ms.to_string()); // macOS: milliseconds
  #[cfg(not(target_os = "macos"))]
  cmd.arg("-W").arg(((timeout_ms + 999) / 1000).to_string()); // Linux: seconds
  cmd.arg(ip.to_string());
  cmd.stdin(std::process::Stdio::null());
  let output = timeout(
    Duration::from_millis(timeout_ms as u64 + 1_500),
    cmd.output(),
  )
  .await
  .ok()?
  .ok()?;
  if !output.status.success() {
    return None;
  }
  // Both iputils and BSD/macOS print "time=0.045 ms" (or "time<1 ms").
  let text = String::from_utf8_lossy(&output.stdout);
  let rtt = text
    .split("time=")
    .nth(1)
    .and_then(|rest| rest.trim_start_matches('<').split_whitespace().next())
    .and_then(|t| t.parse::<f64>().ok())
    .map(|t| t.ceil() as u32);
  Some(rtt.unwrap_or(0))
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn expands_cidr_to_ipv4() {
    let out = ipv4_targets("192.168.1.0/30").unwrap();
    assert_eq!(
      out,
      vec![
        Ipv4Addr::new(192, 168, 1, 0),
        Ipv4Addr::new(192, 168, 1, 1),
        Ipv4Addr::new(192, 168, 1, 2),
        Ipv4Addr::new(192, 168, 1, 3),
      ]
    );
  }

  #[test]
  fn rejects_ipv6_targets() {
    assert!(ipv4_targets("::1").is_err());
    assert!(ipv4_targets("::1/128").is_err());
  }

  #[test]
  fn rejects_invalid_targets() {
    assert!(ipv4_targets("").is_err());
    assert!(ipv4_targets("not-an-ip").is_err());
  }

  #[tokio::test]
  async fn loopback_answers_icmp() {
    let r = probe(Ipv4Addr::LOCALHOST, 1000).await;
    assert!(r.alive, "127.0.0.1 must answer an echo request");
    assert_eq!(r.ip, "127.0.0.1");
  }
}
