//! BMC terminal sessions: IPMI 2.0 SOL (Serial over LAN) over RMCP+ (lanplus).
//!
//! A BMC connection is a plain-text serial console carried inside an
//! authenticated+encrypted IPMI 2.0 session over UDP 623. The wire protocol
//! lives in [`crate::bmc_ipmi`]; this module owns the Tauri session lifecycle
//! and mirrors `commands::telnet`: a background task drives the handshake and
//! SOL stream, pushing clean bytes into `AppState.output_buffers` so the
//! frontend keeps using `poll_output` unchanged.

use super::*;
use crate::bmc_ipmi::{self, IpmiSession, SolFramer};
use std::net::SocketAddr;
use tokio::net::UdpSocket;
use tokio::sync::{mpsc, oneshot};

/// Bounded handshake step timeout (per request/response round trip).
const STEP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// How long a request waits before its datagram is repeated.
///
/// `ipmitool` retries at the interval the BMC advertises (500 ms, 7 tries on the
/// box this was written against) because the LAN path to a BMC drops the
/// occasional datagram — measured at ~10% here. Sending once turned every one of
/// those losses into a full STEP_TIMEOUT and a "no reply on UDP" that said
/// nothing about the BMC's actual state.
const RETRY_INTERVAL: std::time::Duration = std::time::Duration::from_millis(700);

/// Parameters for opening a BMC (IPMI SOL) session. Mirrors the fields the
/// connection manager collects for a "bmc" connection.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BmcConfig {
  pub id: String,
  pub name: String,
  pub host: String,
  #[serde(default = "default_bmc_port")]
  pub port: u16,
  pub username: String,
  #[serde(default)]
  pub password: Option<String>,
  #[serde(default)]
  pub group: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub workspace_id: Option<String>,
}

fn default_bmc_port() -> u16 {
  623
}

/// Build a session-less RMCP+ datagram (Open Session / RAKP handshake messages).
/// The session header carries `header_sid` and sequence 0; the payload length is
/// padded to a 4-byte multiple for RAKP messages.
fn sessionless(rmcp_seq: &mut u8, payload_type: u8, header_sid: u32, payload: &[u8]) -> Vec<u8> {
  // Session-less payloads are sent exactly as built — `ipmitool` does not pad
  // RAKP 1 (28 + username length, e.g. 33 bytes) and the BMC expects that.
  let p = payload.to_vec();
  let mut out = Vec::with_capacity(4 + 12 + p.len());
  out.push(0x06); // RMCP version
  out.push(0); // reserved
               // RMCP sequence 0xff means "no ACK" and is what `ipmitool` sends on every
               // message. The BMC ignores it for IPMI class, but a decrementing value is
               // not something it expects either.
  out.push(0xff);
  *rmcp_seq = 0xff;
  out.push(0x07); // RMCP class: IPMI
  out.push(0x06); // auth type: RMCP+
  out.push(payload_type);
  out.extend_from_slice(&header_sid.to_le_bytes());
  out.extend_from_slice(&0u32.to_le_bytes()); // session sequence
  out.extend_from_slice(&(p.len() as u16).to_le_bytes());
  out.extend_from_slice(&p);
  out
}

/// Extract the payload type and payload bytes from a session-less response.
fn parse_sessionless(datagram: &[u8]) -> Result<(u8, &[u8]), String> {
  if datagram.len() < 4 + 12 {
    return Err("RMCP+ datagram too short".into());
  }
  if datagram[0] != 0x06 || datagram[3] != 0x07 {
    return Err("Not an RMCP IPMI datagram".into());
  }
  let payload_type = datagram[5];
  // Session header is 12 bytes; payload length is at header bytes 10..12.
  let payload_len = u16::from_le_bytes([datagram[14], datagram[15]]) as usize;
  let end = 16 + payload_len;
  if datagram.len() < end {
    return Err("RMCP+ payload length mismatch".into());
  }
  Ok((payload_type, &datagram[16..end]))
}

/// Receive one datagram for `stage`, waiting at most `STEP_TIMEOUT`. The stage
/// name is what the user sees when a BMC silently drops the packet: "did not
/// respond to Open Session" points at IPMI-over-LAN being off, while a timeout
/// after RAKP 1 points at credentials/firewall rules mid-handshake.
///
/// The real handshake goes through [`send_recv_step`], which also retransmits;
/// this is the receive half the simulator-backed tests drive directly.
#[cfg_attr(not(test), allow(dead_code))]
async fn recv_step(socket: &UdpSocket, stage: &str) -> Result<Vec<u8>, String> {
  let mut buf = vec![0u8; 4096];
  match tokio::time::timeout(STEP_TIMEOUT, socket.recv(&mut buf)).await {
    Ok(Ok(n)) => {
      buf.truncate(n);
      Ok(buf)
    }
    Ok(Err(e)) => Err(format!("BMC recv failed during {stage}: {e}")),
    Err(_) => Err(format!(
      "BMC did not respond to {stage} (no reply on UDP in {}s)",
      STEP_TIMEOUT.as_secs()
    )),
  }
}

/// Send one handshake datagram and wait for any reply, repeating the identical
/// datagram every [`RETRY_INTERVAL`] until the step timeout.
///
/// The bytes are built once and re-sent as-is, which is what makes a repeat
/// safe: it carries the same RMCP+ sequence and the same request, so the BMC
/// answers a retransmission exactly as it would the original.
async fn send_recv_step(
  socket: &UdpSocket,
  datagram: &[u8],
  stage: &str,
) -> Result<Vec<u8>, String> {
  socket
    .send(datagram)
    .await
    .map_err(|e| format!("Failed to send {stage}: {e}"))?;
  let deadline = tokio::time::Instant::now() + STEP_TIMEOUT;
  let mut next_send = tokio::time::Instant::now() + RETRY_INTERVAL;
  let mut buf = vec![0u8; 4096];
  loop {
    let Some(left) = deadline.checked_duration_since(tokio::time::Instant::now()) else {
      return Err(format!(
        "BMC did not respond to {stage} (no reply on UDP in {}s)",
        STEP_TIMEOUT.as_secs()
      ));
    };
    tokio::select! {
      result = tokio::time::timeout(left, socket.recv(&mut buf)) => match result {
        Ok(Ok(n)) => {
          buf.truncate(n);
          return Ok(buf);
        }
        Ok(Err(e)) => return Err(format!("BMC recv failed during {stage}: {e}")),
        Err(_) => {
          return Err(format!(
            "BMC did not respond to {stage} (no reply on UDP in {}s)",
            STEP_TIMEOUT.as_secs()
          ))
        }
      },
      _ = tokio::time::sleep_until(next_send.min(deadline)) => {
        if socket.send(datagram).await.is_err() {
          return Err(format!("Failed to resend {stage}"));
        }
        next_send = tokio::time::Instant::now() + RETRY_INTERVAL;
      }
    }
  }
}

/// Open a BMC (IPMI SOL) session and stream it into the shared poll buffer.
#[tauri::command]
pub async fn connect_bmc(
  app: tauri::AppHandle,
  state: tauri::State<'_, AppState>,
  cfg: BmcConfig,
  tab_id: u32,
  cols: u32,
  rows: u32,
) -> Result<ConnectResult, String> {
  let host = cfg.host.trim().to_string();
  if host.is_empty() {
    return Err("Host is required".to_string());
  }
  let port = if cfg.port == 0 {
    default_bmc_port()
  } else {
    cfg.port
  };

  // Drop output left over from a previous session on this tab, then announce the
  // target *before* any await: a DNS lookup can hang for tens of seconds and the
  // user must not stare at an empty terminal while it does.
  if let Ok(mut buffers) = state.output_buffers.lock() {
    buffers.remove(&tab_id);
    push_output_chunk(
      &mut buffers,
      tab_id,
      format!("\x1b[33m=== BMC SOL {host}:{port} ({cols}x{rows}) ===\x1b[0m\r\n"),
    );
  }

  // Resolve and connect a UDP socket so `send`/`recv` need no peer address.
  let addr: SocketAddr = match tokio::time::timeout(
    STEP_TIMEOUT,
    tokio::net::lookup_host((host.as_str(), port)),
  )
  .await
  {
    Ok(Ok(mut addrs)) => addrs
      .next()
      .ok_or_else(|| format!("No address resolved for {host}"))?,
    Ok(Err(e)) => return Err(format!("Failed to resolve {host}: {e}")),
    Err(_) => {
      return Err(format!(
        "Failed to resolve {host} within {}s (DNS)",
        STEP_TIMEOUT.as_secs()
      ))
    }
  };

  let socket = match tokio::time::timeout(STEP_TIMEOUT, UdpSocket::bind("0.0.0.0:0")).await {
    Ok(Ok(s)) => s,
    Ok(Err(e)) => return Err(format!("Failed to bind UDP socket: {e}")),
    Err(_) => return Err("Timed out binding UDP socket".into()),
  };
  match tokio::time::timeout(STEP_TIMEOUT, socket.connect(addr)).await {
    Ok(Ok(())) => {}
    Ok(Err(e)) => return Err(format!("Failed to connect to {addr}: {e}")),
    Err(_) => return Err(format!("Timed out connecting to {addr}")),
  }

  // Ask any previous session on this tab to stop first.
  {
    let mut sessions = state.bmc_sessions.lock().map_err(|e| e.to_string())?;
    if let Some(old) = sessions.get_mut(&tab_id) {
      if let Some(tx) = old.shutdown_tx.take() {
        let _ = tx.send(());
      }
    }
  }

  let session_id = state.next_session_id.fetch_add(1, Ordering::SeqCst);
  let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
  let (write_tx, mut write_rx) = mpsc::unbounded_channel::<Vec<u8>>();

  {
    let mut sessions = state.bmc_sessions.lock().map_err(|e| e.to_string())?;
    sessions.insert(
      tab_id,
      crate::ssh_session::BmcSession {
        tab_id,
        write_tx: write_tx.clone(),
        shutdown_tx: Some(shutdown_tx),
        session_id,
      },
    );
  }

  let app_handle = app.clone();
  let username = cfg.username.clone();
  let password = cfg.password.clone().unwrap_or_default();
  tokio::spawn(async move {
    // Run the session body in its own task so a panic inside it (a slice
    // assertion tripped by an unexpected datagram, say) becomes a visible error.
    // Unwrapped, a panicking task just disappears: the pane keeps its banner and
    // the session silently stays "connected" forever.
    let run_app = app_handle.clone();
    let outcome = tokio::spawn(async move {
      run_session(
        &run_app,
        &socket,
        &username,
        &password,
        tab_id,
        &mut write_rx,
        shutdown_rx,
      )
      .await
    })
    .await;
    match outcome {
      Ok(Ok(())) => {}
      Ok(Err(e)) => {
        push_output(
          &app_handle,
          tab_id,
          &format!("\x1b[31m[BMC] {e}\x1b[0m\r\n"),
        );
      }
      Err(join) => {
        push_output(
          &app_handle,
          tab_id,
          &format!("\x1b[31m[BMC] session task ended unexpectedly: {join}\x1b[0m\r\n"),
        );
      }
    }

    // Only the current session may clean up and notify the frontend.
    let is_ours = match app_handle.try_state::<AppState>() {
      Some(st) => match st.bmc_sessions.lock() {
        Ok(m) => m.get(&tab_id).map_or(false, |s| s.session_id == session_id),
        Err(_) => false,
      },
      None => false,
    };
    if is_ours {
      if let Some(st) = app_handle.try_state::<AppState>() {
        // Deliberately keep `output_buffers` for this tab: the failure line just
        // pushed above is still unread, and the frontend drains once after
        // `connection-closed`. Wiping it here made every fast handshake failure
        // look like a blank terminal with no explanation. The next `connect_bmc`
        // clears stale bytes itself.
        if let Ok(mut sessions) = st.bmc_sessions.lock() {
          sessions.remove(&tab_id);
        }
        modem_disconnect(&st, tab_id);
        if let Ok(mut caps) = st.ai_captures.lock() {
          caps.remove(&tab_id);
        }
      }
      let _ = app_handle.emit("connection-closed", serde_json::json!({ "tabId": tab_id }));
    }
  });

  Ok(ConnectResult {
    status: "connected".into(),
    tab_id,
  })
}

/// Marker prefix for "activation refused under SHA-1 — worthwhile to redo the
/// handshake with suite 17". A control byte that cannot occur in a real error
/// keeps the plumbing on `Result<(), String>`; `run_session` strips it before
/// anything reaches the terminal.
const RETRY_SUITE17: &str = "\u{1}retry-suite-17";

/// Marker prefix for "the BMC tore the session down while the payload was being
/// deactivated — redo the handshake". Several AMI-style firmwares answer a
/// `Deactivate Payload` by dropping the whole RMCP+ session: every later
/// datagram is ignored, so the next activation waits out STEP_TIMEOUT and
/// reports "no reply on UDP" instead of the real reason.
const RETRY_RECONNECT: &str = "\u{1}retry-reconnect";

/// Drive the handshake then the SOL stream. Consumes the write channel.
///
/// Proposes the suites in `PREFERENCE` order and, if the BMC refuses payload
/// activation with 0x81 while the session runs SHA-1, retries once with suite
/// 17 alone — `ipmitool` picks the strongest suite and some firmware ties
/// SOL activation to it.
async fn run_session(
  app: &tauri::AppHandle,
  socket: &UdpSocket,
  username: &str,
  password: &str,
  tab_id: u32,
  write_rx: &mut mpsc::UnboundedReceiver<Vec<u8>>,
  mut shutdown_rx: oneshot::Receiver<()>,
) -> Result<(), String> {
  let first = run_session_with_suites(
    app,
    socket,
    username,
    password,
    tab_id,
    write_rx,
    &mut shutdown_rx,
    &bmc_ipmi::CipherSuite::PREFERENCE,
  )
  .await;
  match first {
    Err(e) if e.starts_with(RETRY_RECONNECT) => {
      // The old session is gone (the BMC dropped it); a fresh handshake is the
      // only way back, and the payload it was holding has just been released.
      // One attempt: a second drop surfaces as the underlying error instead of
      // looping.
      match run_session_with_suites(
        app,
        socket,
        username,
        password,
        tab_id,
        write_rx,
        &mut shutdown_rx,
        &bmc_ipmi::CipherSuite::PREFERENCE,
      )
      .await
      {
        Err(e2) => Err(e2.strip_prefix(RETRY_RECONNECT).unwrap_or(&e2).to_string()),
        ok => ok,
      }
    }
    Err(e) if e.starts_with(RETRY_SUITE17) => {
      push_output(
        app,
        tab_id,
        "\x1b[33m[BMC] activation refused with SHA-1 — re-negotiating with cipher suite 17 \
         (RAKP-HMAC-SHA256), the suite ipmitool uses\x1b[0m\r\n",
      );
      match run_session_with_suites(
        app,
        socket,
        username,
        password,
        tab_id,
        write_rx,
        &mut shutdown_rx,
        &[bmc_ipmi::CipherSuite::SUITE_17],
      )
      .await
      {
        Err(e2) => Err(e2.strip_prefix(RETRY_SUITE17).unwrap_or(&e2).to_string()),
        ok => ok,
      }
    }
    other => other,
  }
}

async fn run_session_with_suites(
  app: &tauri::AppHandle,
  socket: &UdpSocket,
  username: &str,
  password: &str,
  tab_id: u32,
  write_rx: &mut mpsc::UnboundedReceiver<Vec<u8>>,
  shutdown_rx: &mut oneshot::Receiver<()>,
  suites: &[bmc_ipmi::CipherSuite],
) -> Result<(), String> {
  let mut rmcp_seq = 0xffu8;
  let uname = username.as_bytes();
  let pwd = password.as_bytes();

  // 1. Open Session. We choose a non-zero console session id; the BMC assigns
  // its own "managed system session id" in the response.
  //
  // Firmware differs in which cipher suites it will accept: `ipmi_sim` speaks
  // suite 3 (RAKP-HMAC-SHA1), current OpenBMC ships suite 17 only (SHA-1
  // disabled). Propose them in preference order and let the rejection status
  // pick the next one — a rejected Open Session never establishes state, so a
  // fresh console session id is used for each attempt.
  let mut negotiated: Option<(u32, u32, bmc_ipmi::AuthAlg)> = None; // (bmc_sid, console_sid, alg)
  let mut last_err = String::from("no cipher suite proposed");
  for &suite in suites {
    let console_sid: u32 = {
      use rand::RngCore;
      rand::thread_rng().next_u32() | 1
    };
    let open_req = bmc_ipmi::build_open_session_request(0x01, console_sid, suite);
    let open_pkt = sessionless(&mut rmcp_seq, 0x10, 0, &open_req);
    let resp = send_recv_step(socket, &open_pkt, "Open Session").await?;
    let (ptype, payload) = parse_sessionless(&resp)?;
    if ptype != 0x11 {
      return Err(format!(
        "Expected Open Session Response, got payload type {ptype}"
      ));
    }
    match bmc_ipmi::parse_open_session_response(payload) {
      Ok(info) => {
        let alg = bmc_ipmi::AuthAlg::from_id(info.auth_alg)
          .or_else(|| suite.auth_alg())
          .ok_or_else(|| {
            format!(
              "BMC negotiated unsupported authentication algorithm 0x{:02x}",
              info.auth_alg
            )
          })?;
        negotiated = Some((info.bmc_session_id, console_sid, alg));
        break;
      }
      Err(e) => {
        // 0x04 invalid authentication algorithm, 0x05 invalid integrity
        // algorithm, 0x10 invalid confidentiality algorithm, 0x11 no cipher
        // suite match: the BMC will not take this proposal, try the next.
        let status = bmc_ipmi::open_session_status(payload).unwrap_or(0xff);
        if matches!(status, 0x04 | 0x05 | 0x10 | 0x11) {
          last_err = format!("{e} (cipher suite rejected)");
          continue;
        }
        return Err(e);
      }
    }
  }
  let (bmc_sid, console_sid, alg) = negotiated
    .ok_or_else(|| format!("No supported cipher suite accepted by the BMC ({last_err})"))?;

  // 2. RAKP 1 → 2.
  let console_rand: [u8; 16] = {
    let mut r = [0u8; 16];
    use rand::RngCore;
    rand::thread_rng().fill_bytes(&mut r);
    r
  };
  let rakp1 = bmc_ipmi::build_rakp1(0x02, bmc_sid, &console_rand, uname);
  // Session-less messages carry a zero session id in the header; the BMC id
  // lives in the payload.
  let rakp1_pkt = sessionless(&mut rmcp_seq, 0x12, 0, &rakp1);
  let resp = send_recv_step(socket, &rakp1_pkt, "RAKP 1 (check username)").await?;
  let (ptype, payload) = parse_sessionless(&resp)?;
  if ptype != 0x13 {
    return Err(format!("Expected RAKP 2, got payload type {ptype}"));
  }
  let (status, bmc_rand, bmc_guid, rakp2_auth) = bmc_ipmi::parse_rakp2(payload, alg)?;
  if status != 0 {
    return Err(format!(
      "RAKP 2 rejected (status {status}) — check username"
    ));
  }
  if !bmc_ipmi::verify_rakp2(
    pwd,
    console_sid,
    bmc_sid,
    &console_rand,
    &bmc_rand,
    &bmc_guid,
    bmc_ipmi::RAKP_ROLE,
    uname,
    alg,
    &rakp2_auth,
  ) {
    return Err("RAKP 2 auth code mismatch — wrong password?".into());
  }

  // 3. RAKP 3 → 4.
  let rakp3_auth =
    bmc_ipmi::rakp3_authcode(pwd, &bmc_rand, console_sid, bmc_ipmi::RAKP_ROLE, uname, alg);
  let rakp3 = bmc_ipmi::build_rakp3(0x03, bmc_sid, &rakp3_auth);
  let rakp3_pkt = sessionless(&mut rmcp_seq, 0x14, 0, &rakp3);
  let resp = send_recv_step(socket, &rakp3_pkt, "RAKP 3 (check password)").await?;
  let (ptype, payload) = parse_sessionless(&resp)?;
  if ptype != 0x15 {
    return Err(format!("Expected RAKP 4, got payload type {ptype}"));
  }
  let (status, rakp4_auth) = bmc_ipmi::parse_rakp4(payload, alg)?;
  if status != 0 {
    return Err(format!("RAKP 4 rejected (status {status})"));
  }
  let (sik, k1, k2) = bmc_ipmi::derive_session_keys(
    pwd,
    &console_rand,
    &bmc_rand,
    bmc_ipmi::RAKP_ROLE,
    uname,
    alg,
  );
  if !bmc_ipmi::verify_rakp4(&sik, bmc_sid, &console_rand, &bmc_guid, alg, &rakp4_auth) {
    return Err("RAKP 4 auth code mismatch".into());
  }

  let mut session = IpmiSession::new(bmc_sid, alg, k1, k2);

  // 4. Raise the session to Administrator. RAKP only authenticates the account;
  // the session itself stays at the base privilege until this explicit raise,
  // and SOL activation needs Operator or above — without it the BMC answers
  // 0xD4 (insufficient privilege level). `ipmitool` does the same right after
  // opening the session (`ipmi_set_session_privlvl_cmd`).
  let (cc, level) = send_ipmi_command(
    socket,
    &mut session,
    bmc_ipmi::NETFN_APP,
    0x3b,
    &[bmc_ipmi::PRIV_ADMIN],
    "Set Session Privilege Level",
    STEP_TIMEOUT,
  )
  .await?;
  if cc != 0 {
    return Err(format!(
      "Set Session Privilege Level to Administrator failed (completion code {cc}{})",
      completion_hint(cc)
    ));
  }
  // The response echoes the level the BMC actually activated; a low one means the
  // account's role caps it, and SOL will be refused even though the session is up.
  let activated = level.first().copied().unwrap_or(0) & 0x0f;

  // Probe what the BMC knows about the host side *before* activating: the two
  // conditions that leave an activated payload permanently silent (host off,
  // SOL disabled on the channel) are invisible from the stream itself.
  let host = probe_host(socket, &mut session).await;

  // Identify the BMC (vendor, product, firmware) while the session is up and
  // nothing is streaming yet — this is what tells the user *which* firmware a
  // cipher-suite fallback or a vendor quirk belongs to.
  if let Some(device) = probe_device_id(socket, &mut session).await {
    push_output(
      app,
      tab_id,
      &format!("\x1b[33m[BMC] device: {}\x1b[0m\r\n", device.summary()),
    );
  }

  // Everything past this point runs inside a block so that *any* failure —
  // activation refused, privilege capped, stream broken — still reaches the
  // teardown below. Returning early from a failed activation would leave the
  // BMC-side session open, and a handful of those exhaust the BMC's session
  // table (the symptom is every later connect failing at open session).
  let result: Result<(), String> = async {
    // 5. Activate the SOL payload. The completion codes tell different stories
    // (IPMI 2.0 §24.2, same reading as ipmitool's lib/ipmi_sol.c): 0x80 means
    // another session — usually a dead console the BMC has not reaped yet —
    // holds the payload, so deactivate and back off; 0x81 means the payload
    // type itself is disabled, a configuration refusal that retrying cannot
    // fix (only a few firmware revisions report a stale owner that way, so it
    // gets a much shorter patience); 0xcc is the one code that genuinely
    // blames the request data, so the flag variants are walked there —
    // ipmitool's own byte 0xc6 first. Before any of that, read the BMC's
    // activation status so a refusal is reported with evidence, not a guess.
    let activation_state = probe_payload_activation(socket, &mut session).await;
    if let Some(state) = &activation_state {
      let hex = state
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<Vec<_>>()
        .join(" ");
      push_output(
        app,
        tab_id,
        &format!(
          "\x1b[33m[BMC] payload activation status: {hex} — {}\x1b[0m\r\n",
          describe_payload_activation(state)
        ),
      );
    }
    const ACTIVATE_FLAGS: [u8; 4] = [0xc6, 0xc0, 0x40, 0x00];
    let mut cc;
    let mut announced_refused = false;
    let mut flag_i = 0usize;
    let mut waits = 0u32;
    loop {
      cc = send_ipmi_command(
        socket,
        &mut session,
        bmc_ipmi::NETFN_APP,
        0x48,
        &bmc_ipmi::activate_sol_payload_data(ACTIVATE_FLAGS[flag_i]),
        "Activate Payload (SOL)",
        STEP_TIMEOUT,
      )
      .await?
      .0;
      if cc == 0 {
        break;
      }
      if cc == 0xcc && flag_i + 1 < ACTIVATE_FLAGS.len() {
        flag_i += 1;
        continue;
      }
      // 0x81 is a configuration refusal ("payload type disabled"), not
      // contention: retrying cannot change it, and the deactivate below can cost
      // the whole session on firmware that tears the session down with the
      // payload. Only 0x80 ("held by another session") earns that dance.
      if cc != 0x80 {
        break;
      }
      let patience = 5;
      if waits >= patience {
        break;
      }
      waits += 1;
      if !announced_refused {
        announced_refused = true;
        push_output(
          app,
          tab_id,
          &format!(
            "\x1b[33m[BMC] the BMC refused payload activation (completion code 0x{cc:02x}) — \
             deactivating and retrying (a dead console session can hold the payload until the \
             BMC reaps it)\x1b[0m\r\n"
          ),
        );
      }
      deactivate_sol(socket, &mut session).await;
      // The deactivate itself can cost us the session: some firmware drops the
      // whole RMCP+ session when a payload is deactivated, and then every later
      // request is silently ignored. Asking the cheapest question a session can
      // answer tells the two apart before waiting out a 10 s activation timeout.
      if !session_alive(socket, &mut session).await {
        push_output(
          app,
          tab_id,
          "\x1b[33m[BMC] the BMC dropped the session when the payload was deactivated — \
           reconnecting with a fresh session\x1b[0m\r\n",
        );
        return Err(format!(
          "{RETRY_RECONNECT}the BMC dropped the IPMI session while the SOL payload was being \
           deactivated (it must be re-established before the payload can be activated)"
        ));
      }
      // Give the BMC a moment to reap the freed payload before asking again;
      // 700 ms was too short on firmware that answers the first retry with 0x80.
      tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
      flag_i = 0;
    }
    if cc != 0 {
      let state = if cc == 0x81 {
        match host.sol_enabled {
          Some(false) => {
            " — SOL is disabled on this BMC's LAN channel; enable it with \
             `ipmitool -I lanplus ... sol set enabled true 14` and check `sol info 14`"
          }
          Some(true) => {
            " — this BMC reports SOL as enabled, so the refusal is per-user payload access \
             (`sol payload status`, `sol payload enable 1 <userid>`) or a firmware quirk"
          }
          None => {
            " — the BMC reports the SOL payload type as disabled; check `sol info 14` and \
             enable it with `sol set enabled true 14`"
          }
        }
      } else {
        ""
      };
      let msg = format!(
        "Activate SOL payload failed (completion code {cc}, session privilege \
         0x{activated:02x}{}{state})",
        completion_hint(cc)
      );
      // A BMC that refuses 0x81 while the session runs SHA-1 may accept the
      // same activation on suite 17 — that is the one session-level difference
      // left when ipmitool (which prefers suite 17) succeeds and we (suite 3)
      // do not. Ask the wrapper for a fresh handshake instead of guessing.
      if cc == 0x81
        && session.alg == bmc_ipmi::AuthAlg::RakpHmacSha1
        && host.sol_enabled != Some(false)
      {
        return Err(format!("{RETRY_SUITE17}{msg}"));
      }
      return Err(msg);
    }
    if activated < bmc_ipmi::PRIV_ADMIN {
      push_output(
        app,
        tab_id,
        &format!(
          "\x1b[33m[BMC] session active at privilege 0x{activated:02x} \
           (Administrator is 0x04) — some console features may be refused\x1b[0m\r\n"
        ),
      );
    }

    // An attached-but-quiet console is indistinguishable from a dead session on
    // screen, so state plainly what the BMC reported: whatever appears after
    // this comes from the host, not from us. Claiming the host console is
    // "attached" without evidence is what makes a silent pane look like a bug.
    push_output(
      app,
      tab_id,
      &format!(
        "\x1b[33m[BMC] SOL payload active (instance 1, privilege 0x{activated:02x}, flags \
         0x{:02x}, RAKP {})\x1b[0m\r\n",
        ACTIVATE_FLAGS[flag_i],
        match session.alg {
          bmc_ipmi::AuthAlg::RakpHmacSha1 => "SHA-1 (suite 3)",
          bmc_ipmi::AuthAlg::RakpHmacSha256 => "SHA-256 (suite 17)",
        }
      ),
    );
    let summary = host.summary();
    if summary.is_empty() {
      push_output(
        app,
        tab_id,
        "\x1b[33m[BMC] host state unavailable (the BMC did not answer the status queries) — \
         if nothing appears below, check Serial Console Redirection in the BIOS and the OS \
         serial console on the BMC's serial port\x1b[0m\r\n",
      );
    } else {
      push_output(app, tab_id, &format!("\x1b[33m[BMC] {summary}\x1b[0m\r\n"));
      // A reported power-off is a fact, not a verdict: the console can still be
      // live (some BMCs keep the serial path open). It only earns a warning of
      // its own if the session actually turns out silent — see stream_sol.
      if host.sol_enabled == Some(false) {
        push_output(
          app,
          tab_id,
          "\x1b[33m[BMC] SOL is disabled in this BMC's channel configuration — enable it \
           (ipmitool: `sol set enabled true 1`)\x1b[0m\r\n",
        );
      }
    }

    // 6. Stream SOL until the tab closes or the session breaks.
    stream_sol(
      app,
      socket,
      &mut session,
      tab_id,
      host.power_on == Some(false),
      write_rx,
      shutdown_rx,
    )
    .await
  }
  .await;

  // Release the payload and the BMC-side session on every exit path: leaving
  // either behind is what turns one closed tab into "already active" and an
  // exhausted session table on the next connect.
  deactivate_sol(socket, &mut session).await;
  close_session(socket, &mut session).await;
  result
}

/// Best-effort RMCP+ Close Session (NetFn App, cmd 0x3C).
///
/// A BMC only has a handful of session slots, and holds an abandoned session
/// until its inactivity timeout. Without this, every reconnect (and every tab
/// that closes abnormally) leaks a slot until the BMC answers "unable to
/// establish IPMI v2 / RMCP+ session" to everyone — `ipmitool` sends exactly
/// this command on exit.
async fn close_session(socket: &UdpSocket, session: &mut IpmiSession) {
  let request = bmc_ipmi::build_ipmi_request(0, bmc_ipmi::NETFN_APP, 0x3c, &[]);
  let pkt = session.build_packet(bmc_ipmi::PT_IPMI, &request);
  if socket.send(&pkt).await.is_err() {
    return;
  }
  // The BMC answers on the session being closed; read and ignore it briefly.
  let mut buf = vec![0u8; 256];
  let _ = tokio::time::timeout(std::time::Duration::from_millis(500), socket.recv(&mut buf)).await;
}

/// Keep-alive interval: how often we send an OEM payload to keep the IPMI
/// session alive and probe the link. `ipmitool` uses 30s; BMCs typically
/// drop idle sessions after 60s–120s.
const KEEPALIVE_INTERVAL: std::time::Duration = std::time::Duration::from_secs(30);

/// Silence threshold: if neither the BMC nor the user has exchanged any data
/// for this long, flag the connection back to the terminal so the user does
/// not stare at a silent pane forever. A live BMC with a host attached will
/// stream boot logs or shell output within a few seconds; a host that is up
/// but quiet will still send something once the next keep-alive probe lands.
const SILENCE_THRESHOLD: std::time::Duration = std::time::Duration::from_secs(90);

/// Pump SOL in both directions until the tab closes or the session breaks.
async fn stream_sol(
  app: &tauri::AppHandle,
  socket: &UdpSocket,
  session: &mut IpmiSession,
  tab_id: u32,
  power_off: bool,
  write_rx: &mut mpsc::UnboundedReceiver<Vec<u8>>,
  shutdown_rx: &mut oneshot::Receiver<()>,
) -> Result<(), String> {
  let mut framer = SolFramer::new();
  let mut buf = vec![0u8; 4096];
  let mut last_rx_seq = 0u8;
  let mut have_rx = false;
  let mut host_sent_anything = false;
  let mut input_hint_sent = false;

  // Keep-alive timer and silence watcher. Both reset on any incoming datagram
  // (BMC data) or outgoing write (user input). BMCs silently drop sessions
  // after 60–120 seconds of inactivity; the OEM payload below is the same
  // trick `ipmitool` uses to keep those sessions breathing.
  let mut keepalive = tokio::time::interval(KEEPALIVE_INTERVAL);
  // Fire once immediately so the UI-side `silent...` hint below knows the
  // timer started ticking even if nothing arrives at all.
  keepalive.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
  let mut last_activity = tokio::time::Instant::now();
  let mut silence_warned = false;

  loop {
    tokio::select! {
      _ = &mut *shutdown_rx => return Ok(()),

      _ = keepalive.tick() => {
        let pkt = session.build_packet(bmc_ipmi::PT_OEM_KEEPALIVE, &[]);
        if socket.send(&pkt).await.is_err() {
          return Err("BMC keep-alive send failed".into());
        }
        if last_activity.elapsed() > SILENCE_THRESHOLD && !silence_warned {
          silence_warned = true;
          let cause = if power_off {
            "the BMC reports the host is powered off"
          } else {
            "the host may be powered off, or Serial Console Redirection may be disabled in the \
             BIOS/OS"
          };
          push_output(
            app,
            tab_id,
            &format!(
              "\x1b[33m[BMC] session has been silent for over 90s — no data from the host \
               console; {cause}. The session keep-alive is still running in the background\x1b[0m\r\n"
            ),
          );
        }
      }

      got = write_rx.recv() => {
        last_activity = tokio::time::Instant::now();
        silence_warned = false;
        match got {
          Some(data) => {
            // Typing into a console that has never produced a single byte looks
            // exactly like a broken connection; say once that the input did go
            // out and the silence is on the host side (a serial console only
            // echoes when the host console is active).
            if !host_sent_anything && !input_hint_sent {
              input_hint_sent = true;
              push_output(
                app,
                tab_id,
                "\x1b[33m[BMC] input is being sent to the host, but the console has not produced \
                 any data yet — a serial console only echoes once the host side (BIOS Serial \
                 Console Redirection / OS getty on the BMC serial port) is active\x1b[0m\r\n",
              );
            }
            for chunk in data.chunks(bmc_ipmi::SOL_MAX_CHARS) {
              let sol = framer.send(chunk, last_rx_seq);
              let pkt = session.build_packet(bmc_ipmi::PT_SOL, &sol);
              if socket.send(&pkt).await.is_err() {
                return Err("BMC send failed".into());
              }
            }
          }
          None => return Err("Session removed".into()),
        }
      }

      res = socket.recv(&mut buf) => {
        match res {
          Ok(n) => {
            last_activity = tokio::time::Instant::now();
            silence_warned = false;
            let datagram = buf[..n].to_vec();
            match session.parse_packet(&datagram) {
              Ok((pt, sol_pkt)) => {
                if pt == bmc_ipmi::PT_SOL {
                  let (seq, _acked, _accepted, data) = SolFramer::recv(&sol_pkt);
                  let is_repeat = have_rx && seq == last_rx_seq;
                  have_rx = true;
                  last_rx_seq = seq;
                  if !is_repeat && !data.is_empty() {
                    host_sent_anything = true;
                    let clean = match app.try_state::<AppState>() {
                      Some(st) => match modem_ingest(&st, app, tab_id, &data) {
                        crate::modem::session::InboundOutcome::Passthrough(clean) => clean,
                        crate::modem::session::InboundOutcome::Consumed => Vec::new(),
                      },
                      None => data.clone(),
                    };
                    if !clean.is_empty() {
                      let text = String::from_utf8_lossy(&clean).into_owned();
                      push_output(app, tab_id, &text);
                    }
                  }
                  if seq != 0 {
                    let ack = SolFramer::ack(seq, data.len() as u8);
                    let pkt = session.build_packet(bmc_ipmi::PT_SOL, &ack);
                    let _ = socket.send(&pkt).await;
                  }
                }
              }
              Err(e) => return Err(e),
            }
          }
          Err(e) => return Err(format!("BMC recv failed: {e}")),
        }
      }
    }
  }
}

/// Best-effort Deactivate Payload (SOL). Never blocks teardown for long and
/// never reports failure: it runs on paths where the socket may already be gone.
async fn deactivate_sol(socket: &UdpSocket, session: &mut IpmiSession) {
  let request = bmc_ipmi::build_ipmi_request(
    0,
    bmc_ipmi::NETFN_APP,
    0x49,
    &bmc_ipmi::deactivate_sol_payload_data(),
  );
  let pkt = session.build_packet(bmc_ipmi::PT_IPMI, &request);
  if socket.send(&pkt).await.is_err() {
    return;
  }
  // A BMC that has gone away must not hold the tab's teardown hostage, and any
  // datagrams already queued (SOL ACKs from before the deactivate) must not be
  // mistaken for its reply — so keep draining until the response to cmd 0x49
  // arrives or the short window closes.
  let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
  let mut buf = vec![0u8; 4096];
  while let Some(left) = deadline.checked_duration_since(tokio::time::Instant::now()) {
    match tokio::time::timeout(left, socket.recv(&mut buf)).await {
      Ok(Ok(n)) => {
        if let Ok((pt, body)) = session.parse_packet(&buf[..n]) {
          // Response body: addr · netfn · cksum · addr · rqSeq · cmd · cc…
          if pt == bmc_ipmi::PT_IPMI && body.get(5) == Some(&0x49) {
            return;
          }
        }
      }
      _ => return,
    }
  }
}

/// Is the RMCP+ session still usable?
///
/// `Get Device ID` is the cheapest command a session can carry and the BMC
/// answers it from memory, so a silent reply means the session is gone — which
/// is a different problem from a payload that is busy, and needs a new
/// handshake instead of another activation retry.
async fn session_alive(socket: &UdpSocket, session: &mut IpmiSession) -> bool {
  send_ipmi_command(
    socket,
    session,
    bmc_ipmi::NETFN_APP,
    0x01,
    &[],
    "Get Device ID (session liveness)",
    PROBE_TIMEOUT,
  )
  .await
  .is_ok()
}

/// Send one IPMI command inside the established session and return
/// `(completion_code, data)`.
///
/// Waits until a response with the matching command byte arrives. The match
/// matters once probes are in play: a late reply to an earlier, timed-out
/// query must not be mistaken for the answer to this one (the same hazard the
/// activation retry loop hit before responses were checked).
async fn send_ipmi_command(
  socket: &UdpSocket,
  session: &mut IpmiSession,
  netfn: u8,
  cmd: u8,
  data: &[u8],
  stage: &str,
  timeout: std::time::Duration,
) -> Result<(u8, Vec<u8>), String> {
  let request = bmc_ipmi::build_ipmi_request(0, netfn, cmd, data);
  let pkt = session.build_packet(bmc_ipmi::PT_IPMI, &request);
  socket
    .send(&pkt)
    .await
    .map_err(|e| format!("Failed to send {stage}: {e}"))?;
  let deadline = tokio::time::Instant::now() + timeout;
  let mut next_send = tokio::time::Instant::now() + RETRY_INTERVAL;
  let mut buf = vec![0u8; 4096];
  let no_reply = || {
    format!(
      "BMC did not respond to {stage} (no reply on UDP in {}s)",
      timeout.as_secs()
    )
  };
  loop {
    let Some(left) = deadline.checked_duration_since(tokio::time::Instant::now()) else {
      return Err(no_reply());
    };
    tokio::select! {
      result = tokio::time::timeout(left, socket.recv(&mut buf)) => {
        let n = match result {
          Ok(Ok(n)) => n,
          Ok(Err(e)) => return Err(format!("BMC recv failed during {stage}: {e}")),
          Err(_) => return Err(no_reply()),
        };
        let resp = buf[..n].to_vec();
        let (ptype, payload) = session.parse_packet(&resp)?;
        if ptype != bmc_ipmi::PT_IPMI {
          continue;
        }
        // Response body: addr · netfn · cksum · addr · rqSeq/lun · cmd · cc…
        // LUN bits are masked off: responses land on LUN 0, but the check should
        // not hinge on it.
        let is_ours = payload.get(1).map(|b| b & 0xfc) == Some(netfn.wrapping_add(1) << 2)
          && payload.get(5) == Some(&cmd);
        if !is_ours {
          continue;
        }
        return bmc_ipmi::parse_ipmi_response(&payload);
      }
      _ = tokio::time::sleep_until(next_send.min(deadline)) => {
        // Repeat the datagram exactly as built: same session id, same sequence
        // number, so the BMC reads it as a retransmission of this request rather
        // than a second one.
        if socket.send(&pkt).await.is_err() {
          return Err(format!("Failed to resend {stage}"));
        }
        next_send = tokio::time::Instant::now() + RETRY_INTERVAL;
      }
    }
  }
}

/// Per-query timeout for the pre-activation probes. Short on purpose: a BMC
/// that does not answer them still streams, and the payload banner must not be
/// held hostage by a full handshake-step timeout.
const PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);

/// What the BMC reported about the host side. Every field is `None` when the
/// BMC did not answer that query — the probes are best-effort by design.
#[derive(Default)]
struct HostState {
  power_on: Option<bool>,
  sol_enabled: Option<bool>,
  bit_rate: Option<&'static str>,
}

impl HostState {
  fn summary(&self) -> String {
    let mut parts: Vec<String> = Vec::new();
    match self.power_on {
      Some(true) => parts.push("host power: on".into()),
      Some(false) => parts.push("host power: off".into()),
      None => {}
    }
    match self.sol_enabled {
      Some(true) => parts.push("SOL: enabled".into()),
      Some(false) => parts.push("SOL: disabled".into()),
      None => {}
    }
    if let Some(rate) = self.bit_rate {
      parts.push(format!("bit rate: {rate}"));
    }
    parts.join(" · ")
  }
}

/// Ask the BMC about chassis power and SOL configuration. Runs on the
/// authenticated session, before SOL activation, so no console data can be
/// interleaved into these request/response round trips.
async fn probe_host(socket: &UdpSocket, session: &mut IpmiSession) -> HostState {
  let mut host = HostState::default();

  // Chassis Status: response byte 1, bit 0 = main power is on.
  match send_ipmi_command(
    socket,
    session,
    bmc_ipmi::NETFN_CHASSIS,
    0x01,
    &[],
    "Get Chassis Status",
    PROBE_TIMEOUT,
  )
  .await
  {
    Ok((0, data)) => host.power_on = data.first().map(|b| b & 0x01 != 0),
    Ok(_) => {}
    // A BMC that ignores status queries will ignore the rest too; don't spend
    // another three timeouts finding out.
    Err(_) => return host,
  }

  // "SOL Enable" is parameter 2, bit 0 (IPMI 2.0 table 26-3). Parameter 1 is
  // "Set In Progress" and says nothing about whether SOL is enabled.
  if let Some(value) = sol_config_param(socket, session, 2).await {
    host.sol_enabled = Some(value & 0x01 != 0);
  }
  // Volatile bit rate (param 8); 0 means "use the non-volatile value" (param 7).
  let rate = match sol_config_param(socket, session, 8).await {
    Some(value) if value & 0x0f != 0 => Some(value & 0x0f),
    _ => sol_config_param(socket, session, 7)
      .await
      .map(|value| value & 0x0f),
  };
  if let Some(code) = rate {
    host.bit_rate = sol_bit_rate(code);
  }
  host
}

/// Get Payload Activation Status (NetFn App, cmd 0x4a) for the SOL payload
/// type (0x01). Per IPMI 2.0 table 24-2 the response is three bytes: instance
/// capacity in the low nibble of byte 0, then activity bits for instances
/// 1-8 and 9-16. When an activation is refused, knowing whether the BMC
/// believes *anything* is active is the difference between "close the other
/// console" and "fix the configuration".
async fn probe_payload_activation(
  socket: &UdpSocket,
  session: &mut IpmiSession,
) -> Option<Vec<u8>> {
  match send_ipmi_command(
    socket,
    session,
    bmc_ipmi::NETFN_APP,
    0x4a,
    &[0x01],
    "Get Payload Activation Status",
    PROBE_TIMEOUT,
  )
  .await
  {
    Ok((0, data)) => Some(data),
    _ => None,
  }
}

fn describe_payload_activation(state: &[u8]) -> String {
  let capacity = state.first().copied().unwrap_or(0) & 0x0f;
  let mut active: Vec<usize> = Vec::new();
  for (i, byte) in state.iter().skip(1).take(2).enumerate() {
    for bit in 0..8 {
      if byte & (1 << bit) != 0 {
        active.push(i * 8 + bit + 1);
      }
    }
  }
  let active = if active.is_empty() {
    "none".to_string()
  } else {
    active
      .iter()
      .map(|i| i.to_string())
      .collect::<Vec<_>>()
      .join(", ")
  };
  format!("instance capacity {capacity}, active instances: {active}")
}

/// Get Device ID (NetFn App, cmd 0x01): vendor, product id and firmware
/// revision. Best-effort like the host probe — a BMC that does not answer just
/// leaves the banner line out.
async fn probe_device_id(
  socket: &UdpSocket,
  session: &mut IpmiSession,
) -> Option<bmc_ipmi::DeviceId> {
  let (cc, data) = send_ipmi_command(
    socket,
    session,
    bmc_ipmi::NETFN_APP,
    0x01,
    &[],
    "Get Device ID",
    PROBE_TIMEOUT,
  )
  .await
  .ok()?;
  if cc != 0 {
    return None;
  }
  bmc_ipmi::DeviceId::parse(&data)
}

/// Read one SOL configuration parameter (Transport netfn, cmd 0x21) and return
/// its value byte.
///
/// SOL configuration is **per channel**, and the settings a LAN console obeys
/// are the ones on the LAN channel (`ipmitool sol info 14`). Asking channel 1
/// (IPMB) instead — as this used to — returns a refusal on most firmware, or the
/// settings of an unrelated channel on the rest, which is why the console could
/// never tell that SOL was disabled while `sol info` plainly said so. The
/// channel is discovered by trying the usual LAN channel first.
async fn sol_config_param(socket: &UdpSocket, session: &mut IpmiSession, param: u8) -> Option<u8> {
  for channel in [0x0e_u8, 0x01] {
    let Ok((cc, data)) = send_ipmi_command(
      socket,
      session,
      bmc_ipmi::NETFN_TRANSPORT,
      0x21,
      &[channel, param, 0x00],
      "Get SOL Configuration Parameters",
      PROBE_TIMEOUT,
    )
    .await
    else {
      continue;
    };
    if cc == 0 {
      // Response data: parameter revision byte, then the parameter value
      // (IPMI 2.0 §26.4) — a one-byte parameter's value is at index 1.
      return data.get(1).copied();
    }
  }
  None
}

/// Decode the SOL bit-rate nibble (IPMI 2.0 table 26-5). 0 means "use the
/// non-volatile setting" and 0xF is reserved — both leave the rate unknown.
fn sol_bit_rate(code: u8) -> Option<&'static str> {
  match code & 0x0f {
    0x06 => Some("9600"),
    0x07 => Some("19200"),
    0x08 => Some("38400"),
    0x09 => Some("57600"),
    0x0a => Some("115200"),
    _ => None,
  }
}

/// Plain-language gloss for the SOL activation completion codes a BMC is most
/// likely to return, so the terminal line is actionable instead of a bare number.
fn completion_hint(cc: u8) -> &'static str {
  // Meanings per IPMI 2.0 §24.2; ipmitool assigns the same ones in
  // lib/ipmi_sol.c. Getting 0x80 and 0x81 mixed up sends the user chasing the
  // wrong console for hours: only 0x80 is about another session holding the
  // payload; 0x81 is a configuration refusal of the payload type itself.
  match cc {
    0x80 => {
      " — the SOL payload is already active on another session; another BMC/ipmitool/KVM \
       console holds it. Close that console (or wait for the BMC to reap its dead session), \
       then reconnect"
    }
    0x81 => {
      " — the BMC reports the SOL payload type as disabled. Check `sol info 14` (Enabled) and \
       enable it with `sol set enabled true 14`; per-user access is separate (`sol payload \
       status`)"
    }
    0x82 => " — the SOL payload activation limit is reached; close other consoles and retry",
    0x83 => " — this BMC cannot activate the payload with encryption enabled",
    0x84 => " — this BMC cannot activate the payload without encryption; enable Force Encryption",
    0xcc => " — the BMC rejected the activation flags",
    0xd4 => {
      " — insufficient privilege level: this IPMI account needs the Operator/Administrator role"
    }
    _ => "",
  }
}

fn push_output(app: &tauri::AppHandle, tab_id: u32, text: &str) {
  if text.is_empty() {
    return;
  }
  if let Some(state) = app.try_state::<AppState>() {
    if let Ok(mut buffers) = state.output_buffers.lock() {
      push_output_chunk(&mut buffers, tab_id, text.to_string());
    }
  }
}

/// Send user input to a BMC SOL session (framed into SOL packets).
#[tauri::command]
pub async fn bmc_send_input(
  state: tauri::State<'_, AppState>,
  tab_id: u32,
  data: String,
) -> Result<bool, String> {
  if modem_consume_input(&state, tab_id, &data) {
    return Ok(true);
  }
  let tx = {
    let sessions = state.bmc_sessions.lock().map_err(|e| e.to_string())?;
    sessions
      .get(&tab_id)
      .map(|s| s.write_tx.clone())
      .ok_or_else(|| "BMC session not found".to_string())?
  };
  tx.send(data.into_bytes())
    .map_err(|e| format!("Failed to send input: {}", e))?;
  Ok(true)
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn response_parser_strips_trailing_checksum() {
    // `02 00 00 94` is what the 0x4A probe originally printed: the spec's
    // three data bytes plus the response cksum2, wrongly kept as data.
    let body = [
      0x20u8, 0x18, 0xd9, 0x81, 0x00, 0x4a, 0x00, 0x02, 0x00, 0x00, 0x94,
    ];
    let (cc, data) = bmc_ipmi::parse_ipmi_response(&body).unwrap();
    assert_eq!(cc, 0);
    assert_eq!(data, [0x02, 0x00, 0x00]);
  }

  #[test]
  fn payload_activation_status_decodes_instances() {
    assert_eq!(
      describe_payload_activation(&[0x02, 0x00, 0x00]),
      "instance capacity 2, active instances: none"
    );
    assert_eq!(
      describe_payload_activation(&[0x02, 0x03, 0x01]),
      "instance capacity 2, active instances: 1, 2, 9"
    );
  }

  /// Send one arbitrary IPMI command in the established session and print the
  /// completion code plus raw data. Used by the live probe for diagnostics that
  /// `run_session` does not perform (chassis power, SOL configuration).
  async fn probe_cmd(
    socket: &UdpSocket,
    session: &mut IpmiSession,
    netfn: u8,
    cmd: u8,
    data: &[u8],
    label: &str,
  ) {
    let req = bmc_ipmi::build_ipmi_request(0, netfn, cmd, data);
    let pkt = session.build_packet(bmc_ipmi::PT_IPMI, &req);
    if socket.send(&pkt).await.is_err() {
      eprintln!("{label}: send failed");
      return;
    }
    match recv_step(socket, label).await {
      Ok(resp) => match session.parse_packet(&resp) {
        Ok((pt, body)) => {
          let (cc, d) = bmc_ipmi::parse_ipmi_response(&body).unwrap_or((0xff, Vec::new()));
          eprintln!("{label}: ptype=0x{pt:02x} cc=0x{cc:02x} data={d:02x?}");
        }
        Err(e) => eprintln!("{label}: parse error {e}"),
      },
      Err(e) => eprintln!("{label}: {e}"),
    }
  }

  /// Live probe against a local `ipmi_sim` (or any real BMC) listening on
  /// `127.0.0.1:623`. Runs the full RMCP+ handshake, activates SOL, sends a
  /// keystroke and prints whatever the console echoes back. Skipped in normal
  /// `cargo test`; run with `cargo test bmc_live_probe -- --ignored --nocapture`.
  #[tokio::test]
  #[ignore]
  async fn bmc_live_probe() {
    // Defaults target the local ipmi_sim container; override with env vars to
    // hit OpenBMC QEMU (root / 0penBmc on 127.0.0.1:1623) or real hardware.
    let addr: SocketAddr = std::env::var("WROLP_BMC_ADDR")
      .unwrap_or_else(|_| "127.0.0.1:623".to_string())
      .parse()
      .unwrap();
    let username = std::env::var("WROLP_BMC_USER").unwrap_or_else(|_| "ADMIN".to_string());
    let password = std::env::var("WROLP_BMC_PASS").unwrap_or_else(|_| "ADMIN".to_string());
    let username = username.as_str();
    let password = password.as_str();
    let socket = UdpSocket::bind("0.0.0.0:0").await.unwrap();
    socket.connect(addr).await.unwrap();
    let uname = username.as_bytes();
    let pwd = password.as_bytes();
    let mut rmcp_seq = 0xffu8;

    // 1. Open Session — propose suite 3 then 17, mirroring `run_session`.
    let mut negotiated: Option<(u32, u32, bmc_ipmi::AuthAlg)> = None;
    for suite in bmc_ipmi::CipherSuite::PREFERENCE {
      let console_sid: u32 = {
        use rand::RngCore;
        rand::thread_rng().next_u32() | 1
      };
      let open_req = bmc_ipmi::build_open_session_request(0x01, console_sid, suite);
      socket
        .send(&sessionless(&mut rmcp_seq, 0x10, 0, &open_req))
        .await
        .unwrap();
      let resp = recv_step(&socket, "probe step").await.unwrap();
      let (ptype, payload) = parse_sessionless(&resp).unwrap();
      assert_eq!(ptype, 0x11);
      eprintln!(
        "Open Session (suite {:#04x}/{:#04x}/{:#04x}) -> {payload:02x?}",
        suite.auth, suite.integrity, suite.confidentiality
      );
      match bmc_ipmi::parse_open_session_response(payload) {
        Ok(info) => {
          let alg = bmc_ipmi::AuthAlg::from_id(info.auth_alg)
            .or_else(|| suite.auth_alg())
            .expect("supported auth algorithm");
          eprintln!(
            "  bmc_sid = 0x{:08x} auth_alg = 0x{:02x}",
            info.bmc_session_id, info.auth_alg
          );
          negotiated = Some((info.bmc_session_id, console_sid, alg));
          break;
        }
        Err(e) => {
          let status = bmc_ipmi::open_session_status(payload).unwrap_or(0xff);
          eprintln!("  rejected: {e}");
          if matches!(status, 0x04 | 0x05 | 0x10 | 0x11) {
            continue;
          }
          panic!("{e}");
        }
      }
    }
    let (bmc_sid, console_sid, alg) = negotiated.expect("no cipher suite accepted");

    // 2. RAKP 1 -> 2.
    let console_rand: [u8; 16] = {
      let mut r = [0u8; 16];
      use rand::RngCore;
      rand::thread_rng().fill_bytes(&mut r);
      r
    };
    let rakp1 = bmc_ipmi::build_rakp1(0x02, bmc_sid, &console_rand, uname);
    let rakp1_pkt = sessionless(&mut rmcp_seq, 0x12, 0, &rakp1);
    eprintln!(
      "RAKP1 datagram ({} bytes): {rakp1_pkt:02x?}",
      rakp1_pkt.len()
    );
    socket.send(&rakp1_pkt).await.unwrap();
    let resp = recv_step(&socket, "probe step").await.unwrap();
    let (ptype, payload) = parse_sessionless(&resp).unwrap();
    eprintln!("RAKP 2: ptype=0x{ptype:02x}");
    assert_eq!(ptype, 0x13);
    let (status, bmc_rand, bmc_guid, rakp2_auth) = bmc_ipmi::parse_rakp2(payload, alg).unwrap();
    eprintln!("  status={status}");
    assert_eq!(status, 0);
    assert!(
      bmc_ipmi::verify_rakp2(
        pwd,
        console_sid,
        bmc_sid,
        &console_rand,
        &bmc_rand,
        &bmc_guid,
        bmc_ipmi::RAKP_ROLE,
        uname,
        alg,
        &rakp2_auth,
      ),
      "RAKP 2 auth code mismatch"
    );
    eprintln!("  RAKP2 auth code verified ✓");

    // 3. RAKP 3 -> 4.
    let rakp3_auth =
      bmc_ipmi::rakp3_authcode(pwd, &bmc_rand, console_sid, bmc_ipmi::RAKP_ROLE, uname, alg);
    let rakp3 = bmc_ipmi::build_rakp3(0x03, bmc_sid, &rakp3_auth);
    socket
      .send(&sessionless(&mut rmcp_seq, 0x14, 0, &rakp3))
      .await
      .unwrap();
    let resp = recv_step(&socket, "probe step").await.unwrap();
    let (ptype, payload) = parse_sessionless(&resp).unwrap();
    eprintln!("RAKP 4: ptype=0x{ptype:02x}");
    assert_eq!(ptype, 0x15);
    let (status, rakp4_auth) = bmc_ipmi::parse_rakp4(payload, alg).unwrap();
    eprintln!("  status={status}");
    assert_eq!(status, 0);
    let (sik, k1, k2) = bmc_ipmi::derive_session_keys(
      pwd,
      &console_rand,
      &bmc_rand,
      bmc_ipmi::RAKP_ROLE,
      uname,
      alg,
    );
    assert!(
      bmc_ipmi::verify_rakp4(&sik, bmc_sid, &console_rand, &bmc_guid, alg, &rakp4_auth),
      "RAKP 4 auth code mismatch"
    );
    eprintln!("  RAKP4 auth code verified ✓");

    let mut session = IpmiSession::new(bmc_sid, alg, k1, k2);

    // Diagnostic: a plain Get Device ID must be answered if the active-session
    // framing + integrity are correct. Print the same line `run_session` shows.
    match send_ipmi_command(
      &socket,
      &mut session,
      bmc_ipmi::NETFN_APP,
      0x01,
      &[],
      "Get Device ID",
      PROBE_TIMEOUT,
    )
    .await
    {
      Ok((0, data)) => match bmc_ipmi::DeviceId::parse(&data) {
        Some(dev) => eprintln!("Get Device ID: {} (raw {data:02x?})", dev.summary()),
        None => eprintln!("Get Device ID: unparseable data {data:02x?}"),
      },
      Ok((cc, data)) => eprintln!("Get Device ID: cc=0x{cc:02x} data={data:02x?}"),
      Err(e) => eprintln!("Get Device ID failed: {e}"),
    }

    // Diagnostic: the live session does this before activation, so the probe
    // must exercise it too — if this step is what stalls, the terminal goes
    // quiet with no error for a full timeout.
    let setpriv =
      bmc_ipmi::build_ipmi_request(0, bmc_ipmi::NETFN_APP, 0x3b, &[bmc_ipmi::PRIV_ADMIN]);
    let setpriv_pkt = session.build_packet(bmc_ipmi::PT_IPMI, &setpriv);
    socket.send(&setpriv_pkt).await.unwrap();
    match recv_step(&socket, "Set Session Privilege Level").await {
      Ok(resp) => match session.parse_packet(&resp) {
        Ok((pt, body)) => {
          let (cc, data) = bmc_ipmi::parse_ipmi_response(&body).unwrap_or((0xff, Vec::new()));
          eprintln!("Set Session Privilege: ptype=0x{pt:02x} cc={cc} data={data:02x?}");
        }
        Err(e) => eprintln!("Set Session Privilege parse error: {e}"),
      },
      Err(e) => eprintln!("Set Session Privilege failed: {e}"),
    }

    // The same best-effort probe `run_session` puts on screen, exercised here
    // so a sim/real-BMC run shows exactly what the terminal would report.
    let host = probe_host(&socket, &mut session).await;
    eprintln!(
      "probe_host: power_on={:?} sol_enabled={:?} bit_rate={:?} -> \"{}\"",
      host.power_on,
      host.sol_enabled,
      host.bit_rate,
      host.summary()
    );

    // Diagnostic: chassis power state and SOL configuration. An activated SOL
    // payload is completely silent when the host is powered off, when SOL is
    // disabled on the channel, or when the accumulated-output threshold is so
    // high the BMC never forwards characters.
    probe_cmd(
      &socket,
      &mut session,
      0x00,
      0x01,
      &[],
      "Get Chassis Status (bit0 of byte0 = power on)",
    )
    .await;
    for param in 1u8..=8 {
      let label = format!("Get SOL Config param {param}");
      probe_cmd(
        &socket,
        &mut session,
        0x0c,
        0x21,
        &[0x01, param, 0x00],
        &label,
      )
      .await;
    }

    // Lab targets (QEMU) often sit powered off, and a powered-off host has no
    // serial output to stream. Bring it up and re-check before activating.
    probe_cmd(
      &socket,
      &mut session,
      0x00,
      0x02,
      &[0x01],
      "Chassis Control (power on)",
    )
    .await;
    tokio::time::sleep(std::time::Duration::from_secs(4)).await;
    probe_cmd(
      &socket,
      &mut session,
      0x00,
      0x01,
      &[],
      "Get Chassis Status after power on",
    )
    .await;

    // Clear any instance left active by a previous probe run — otherwise the
    // activation below legitimately fails with 0x80.
    deactivate_sol(&socket, &mut session).await;

    // 4. Activate SOL payload. Some BMCs validate the activation flags against
    // the session's negotiated confidentiality algorithm, so probe the ipmitool
    // default first and then variants without the encryption bit.
    let mut activated = false;
    let mut recv_buf = vec![0u8; 4096];
    for flags in [0xc6u8, 0x06, 0x86, 0x00] {
      let data = [0x01u8, 0x01, flags, 0x00, 0x00, 0x00];
      let activate = bmc_ipmi::build_ipmi_request(0, bmc_ipmi::NETFN_APP, 0x48, &data);
      let pkt = session.build_packet(bmc_ipmi::PT_IPMI, &activate);
      socket.send(&pkt).await.unwrap();
      let wait = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        socket.recv(&mut recv_buf),
      );
      match wait.await {
        Ok(Ok(n)) => {
          let datagram = recv_buf[..n].to_vec();
          match session.parse_packet(&datagram) {
            Ok((pt, body)) => {
              let (cc, d) = bmc_ipmi::parse_ipmi_response(&body).unwrap_or((0xff, Vec::new()));
              eprintln!(
                "Activate flags 0x{flags:02x}: ptype=0x{pt:02x} cc=0x{cc:02x} data={d:02x?}"
              );
              if cc == 0 || cc == 0x80 || cc == 0x81 {
                activated = true;
                break;
              }
            }
            Err(e) => eprintln!("Activate flags 0x{flags:02x}: parse error {e}"),
          }
        }
        _ => eprintln!("Activate flags 0x{flags:02x}: NO REPLY within 3s"),
      }
    }
    assert!(
      activated,
      "Activate SOL payload: BMC never sent a completion code"
    );

    // 5. Send a keystroke, then read what comes back for a short window. The
    // characters go one at a time, like typed input, because a BMC may hold a
    // multi-character packet in its SOL buffer until its send threshold trips.
    // Start with a lone Enter: a getty/login prompt answers that even when the
    // host prints no boot chatter, so silence here means the console itself is
    // absent rather than merely idle.
    let mut framer = SolFramer::new();
    let mut buf = vec![0u8; 4096];
    let mut got = String::new();

    let enter_sol = framer.send(b"\r", 0);
    let enter_pkt = session.build_packet(bmc_ipmi::PT_SOL, &enter_sol);
    socket.send(&enter_pkt).await.unwrap();
    eprintln!("Sent SOL packet: {enter_sol:02x?} (lone CR)");
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(8);
    while tokio::time::Instant::now() < deadline {
      match tokio::time::timeout(std::time::Duration::from_millis(500), socket.recv(&mut buf)).await
      {
        Ok(Ok(n)) => {
          let datagram = buf[..n].to_vec();
          match session.parse_packet(&datagram) {
            Ok((pt, sol_pkt)) if pt == bmc_ipmi::PT_SOL => {
              let (seq, acked, accepted, data) = SolFramer::recv(&sol_pkt);
              eprintln!(
                "  SOL rx: seq={seq} acked={acked} accepted={accepted} data={:?}",
                String::from_utf8_lossy(&data)
              );
              got.push_str(&String::from_utf8_lossy(&data));
              // ACK like the real client does; without it the BMC retransmits
              // and re-injects console data, which looks like a prompt storm.
              if seq != 0 {
                let ack = SolFramer::ack(seq, data.len() as u8);
                let ack_pkt = session.build_packet(bmc_ipmi::PT_SOL, &ack);
                let _ = socket.send(&ack_pkt).await;
              }
            }
            Ok((pt, _)) => eprintln!("  (ignored payload type 0x{pt:02x})"),
            Err(e) => eprintln!("  parse error: {e}"),
          }
        }
        Ok(Err(e)) => eprintln!("recv error: {e}"),
        Err(_) => {}
      }
    }

    // Then a short line, in case the console only echoes printable input.
    // WROLP_BMC_TYPE overrides what gets typed — the bash $'...' form can embed
    // the CRs, e.g. $'root\r0penBmc\rwhoami\r' drives a full login for the lab.
    let typed = std::env::var("WROLP_BMC_TYPE").unwrap_or_else(|_| "hello\r\n".to_string());
    for byte in typed.as_bytes() {
      let sol = framer.send(&[*byte], 0);
      let pkt = session.build_packet(bmc_ipmi::PT_SOL, &sol);
      socket.send(&pkt).await.unwrap();
      eprintln!("Sent SOL packet: {sol:02x?}");
      tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }

    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(6);
    while tokio::time::Instant::now() < deadline {
      match tokio::time::timeout(std::time::Duration::from_millis(500), socket.recv(&mut buf)).await
      {
        Ok(Ok(n)) => {
          let datagram = buf[..n].to_vec();
          match session.parse_packet(&datagram) {
            Ok((pt, sol_pkt)) if pt == bmc_ipmi::PT_SOL => {
              let (seq, acked, accepted, data) = SolFramer::recv(&sol_pkt);
              eprintln!(
                "  SOL rx: seq={seq} acked={acked} accepted={accepted} data={:?}",
                String::from_utf8_lossy(&data)
              );
              got.push_str(&String::from_utf8_lossy(&data));
              // ACK like the real client does; without it the BMC retransmits
              // and re-injects console data, which looks like a prompt storm.
              if seq != 0 {
                let ack = SolFramer::ack(seq, data.len() as u8);
                let ack_pkt = session.build_packet(bmc_ipmi::PT_SOL, &ack);
                let _ = socket.send(&ack_pkt).await;
              }
            }
            Ok((pt, _)) => eprintln!("  (ignored payload type 0x{pt:02x})"),
            Err(e) => eprintln!("  parse error: {e}"),
          }
        }
        Ok(Err(e)) => eprintln!("recv error: {e}"),
        Err(_) => {}
      }
    }
    eprintln!("Received from SOL console: {got:?}");

    // Leave the simulator unlocked for the next run — and free the session slot
    // too, or repeated probe runs exhaust the BMC's session table.
    deactivate_sol(&socket, &mut session).await;
    close_session(&socket, &mut session).await;
    eprintln!("Deactivated SOL payload and closed the session");
  }

  #[test]
  fn sol_bit_rate_decodes_spec_values() {
    // IPMI 2.0 table 26-5: 6h..Ah are the defined rates.
    assert_eq!(sol_bit_rate(0x06), Some("9600"));
    assert_eq!(sol_bit_rate(0x07), Some("19200"));
    assert_eq!(sol_bit_rate(0x08), Some("38400"));
    assert_eq!(sol_bit_rate(0x09), Some("57600"));
    assert_eq!(sol_bit_rate(0x0a), Some("115200"));
    // Only the low nibble is meaningful.
    assert_eq!(sol_bit_rate(0x1a), Some("115200"));
    // 0 = "use non-volatile", 0xF = reserved: both unknown.
    assert_eq!(sol_bit_rate(0x00), None);
    assert_eq!(sol_bit_rate(0x0f), None);
  }

  #[test]
  fn host_state_summary_lists_only_known_fields() {
    let empty = HostState::default();
    assert_eq!(empty.summary(), "");

    let full = HostState {
      power_on: Some(true),
      sol_enabled: Some(true),
      bit_rate: Some("115200"),
    };
    assert_eq!(
      full.summary(),
      "host power: on · SOL: enabled · bit rate: 115200"
    );

    let partial = HostState {
      power_on: Some(false),
      sol_enabled: None,
      bit_rate: None,
    };
    assert_eq!(partial.summary(), "host power: off");
  }
}
