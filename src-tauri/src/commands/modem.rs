//! Tauri commands and raw-byte tap helpers for ZMODEM transfers.

use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::Ordering;

use tauri::Emitter;

use crate::modem::session::{InboundOutcome, ModemRegistry, ModemSession};
use crate::ssh_session::AppState;

/// Feed one inbound raw chunk from a session's read loop into the ZMODEM layer.
///
/// Returns `Some(clean)` when the bytes belong to the normal terminal stream,
/// or `None` when the protocol consumed them (and wrote its replies to the
/// session's raw sender). Callers must invoke this **before** UTF-8 decoding.
pub fn modem_ingest(
  state: &AppState,
  app: &tauri::AppHandle,
  tab_id: u32,
  raw: &[u8],
) -> InboundOutcome {
  let auto = state.modem_auto_receive.load(Ordering::Relaxed);
  let dir = state.modem_download_dir.lock().ok().and_then(|d| d.clone());
  modem_ingest_with(
    &state.modem_sessions,
    auto,
    dir,
    app,
    tab_id,
    raw,
    |bytes| modem_write_raw(state, tab_id, bytes),
  )
}

/// Registry-level ingest for reader threads that hold only `Arc` handles
/// (e.g. the local-shell `std::thread` reader, which never touches `AppState`).
pub fn modem_ingest_with<R: tauri::Runtime, F>(
  registry: &ModemRegistry,
  auto_receive: bool,
  download_dir: Option<PathBuf>,
  app: &tauri::AppHandle<R>,
  tab_id: u32,
  raw: &[u8],
  write_raw: F,
) -> InboundOutcome
where
  F: FnOnce(&[u8]) -> Result<(), String>,
{
  let session = registry.ensure(tab_id, auto_receive, download_dir);
  let (outcome, outbound, progress) = {
    let mut s = match session.lock() {
      Ok(s) => s,
      Err(_) => return InboundOutcome::Passthrough(raw.to_vec()),
    };
    let was_active = s.active;
    let outcome = s.feed_inbound(raw);
    let outbound = s.drain_outbound();
    let progress = if was_active || !matches!(outcome, InboundOutcome::Passthrough(_)) {
      Some((
        s.last_filename.clone(),
        s.last_transferred,
        s.last_total,
        s.direction,
        s.active,
        s.last_error.clone(),
        s.last_completed.clone(),
      ))
    } else {
      None
    };
    (outcome, outbound, progress)
  };
  if !outbound.is_empty() {
    let _ = write_raw(&outbound);
  }
  if let Some((filename, transferred, total, direction, active, error, completed)) = progress {
    if let Some(op) = direction {
      let _ = app.emit(
        "transfer-progress",
        serde_json::json!({
          "tabId": tab_id,
          "op": op,
          "filename": filename,
          "transferred": transferred,
          "total": total,
          "active": active,
          "error": error,
          "completed": completed.iter().map(|p| p.to_string_lossy()).collect::<Vec<_>>(),
        }),
      );
    }
  }
  outcome
}

/// Flush queued outbound bytes from a reader thread's `Arc` registry handle.
pub fn modem_flush_arc(
  registry: &ModemRegistry,
  tab_id: u32,
  write_raw: impl FnOnce(&[u8]) -> Result<(), String>,
) {
  if let Some(session) = registry.get(tab_id) {
    if let Ok(mut s) = session.lock() {
      let bytes = s.drain_outbound();
      if !bytes.is_empty() {
        let _ = write_raw(&bytes);
      }
    }
  }
}



/// Write raw protocol bytes to the underlying session sender (bypassing any
/// text transformation such as Telnet `escape_input` or BMC SOL framing
/// decisions — BMC still needs SOL framing, handled below).
pub fn modem_write_raw(state: &AppState, tab_id: u32, bytes: &[u8]) -> Result<(), String> {
  if bytes.is_empty() {
    return Ok(());
  }
  if let Ok(map) = state.serial_sessions.lock() {
    if let Some(s) = map.get(&tab_id) {
      if let Some(tx) = &s.write_tx {
        return tx.send(bytes.to_vec()).map_err(|e| e.to_string());
      }
    }
  }
  if let Ok(map) = state.local_shells.lock() {
    if let Some(s) = map.get(&tab_id) {
      let mut writer = s
        .writer
        .lock()
        .map_err(|e| e.to_string())?;
      return writer.write_all(bytes).map_err(|e| e.to_string());
    }
  }
  if let Ok(map) = state.telnet_sessions.lock() {
    if let Some(s) = map.get(&tab_id) {
      return s
        .write_tx
        .send(bytes.to_vec())
        .map_err(|e| e.to_string());
    }
  }
  if let Ok(map) = state.bmc_sessions.lock() {
    if let Some(s) = map.get(&tab_id) {
      return s
        .write_tx
        .send(bytes.to_vec())
        .map_err(|e| e.to_string());
    }
  }
  if let Ok(map) = state.sessions.lock() {
    if let Some(s) = map.get(&tab_id) {
      if let Some(tx) = &s.data_tx {
        return tx.send(bytes.to_vec()).map_err(|e| e.to_string());
      }
    }
  }
  Err("No active terminal session for ZMODEM transfer".into())
}

/** Consume a keystroke while a ZMODEM handshake owns the wire.
 *  Returns true when the key must not be forwarded to the session. Ctrl+C
 *  (0x03) aborts the transfer (CAN sequence + `.part` cleanup) and is consumed
 *  too, so the user can always kill a stuck remote `sz`/`rz`. */
pub fn modem_consume_input(state: &AppState, tab_id: u32, data: &str) -> bool {
  if !state.modem_sessions.blocks_input(tab_id) {
    return false;
  }
  if data.as_bytes().contains(&0x03) {
    if let Some(session) = state.modem_sessions.get(tab_id) {
      let outbound = match session.lock() {
        Ok(mut s) => {
          s.cancel();
          s.drain_outbound()
        }
        Err(_) => Vec::new(),
      };
      if !outbound.is_empty() {
        let _ = modem_write_raw(state, tab_id, &outbound);
      }
    }
  }
  true
}

/** Abort any in-flight ZMODEM transfer when a session disconnects. */
pub fn modem_disconnect(state: &AppState, tab_id: u32) {
  state.modem_sessions.disconnect(tab_id);
}

#[derive(serde::Serialize)]
pub struct ModemStatus {
  pub active: bool,
  pub filename: Option<String>,
  pub transferred: u64,
  pub total: u64,
  pub completed: Vec<String>,
  pub error: Option<String>,
}

fn status_of(session: &ModemSession) -> ModemStatus {
  ModemStatus {
    active: session.active,
    filename: session.last_filename.clone(),
    transferred: session.last_transferred,
    total: session.last_total,
    completed: session
      .last_completed
      .iter()
      .map(|p| p.to_string_lossy().into_owned())
      .collect(),
    error: session.last_error.clone(),
  }
}

/** Set ZMODEM preferences (auto-receive and default download directory). */
#[tauri::command]
pub async fn modem_set_prefs(
  state: tauri::State<'_, AppState>,
  auto_receive: bool,
  download_dir: Option<String>,
) -> Result<bool, String> {
  state.modem_auto_receive.store(auto_receive, Ordering::Relaxed);
  let mut dir = state.modem_download_dir.lock().map_err(|e| e.to_string())?;
  *dir = download_dir.map(PathBuf::from).filter(|p| !p.as_os_str().is_empty());
  Ok(true)
}

/** Arm the tab to receive a file sent by the remote `sz`. */
#[tauri::command]
pub async fn modem_start_receive(
  state: tauri::State<'_, AppState>,
  tab_id: u32,
) -> Result<ModemStatus, String> {
  let auto = state.modem_auto_receive.load(Ordering::Relaxed);
  let dir = state.modem_download_dir.lock().ok().and_then(|d| d.clone());
  let session = state.modem_sessions.ensure(tab_id, auto, dir);
  let status = {
    let mut s = session.lock().map_err(|e| e.to_string())?;
    s.arm_receive();
    status_of(&s)
  };
  Ok(status)
}

/** Arm the tab to upload local files to a remote `rz`. */
#[tauri::command]
pub async fn modem_start_send(
  state: tauri::State<'_, AppState>,
  tab_id: u32,
  paths: Vec<String>,
  remote_command: Option<String>,
) -> Result<ModemStatus, String> {
  if paths.is_empty() {
    return Err("no files selected".into());
  }
  let auto = state.modem_auto_receive.load(Ordering::Relaxed);
  let dir = state.modem_download_dir.lock().ok().and_then(|d| d.clone());
  let session = state.modem_sessions.ensure(tab_id, auto, dir);
  let status = {
    let mut s = session.lock().map_err(|e| e.to_string())?;
    s.arm_send(paths.into_iter().map(PathBuf::from).collect())?;
    status_of(&s)
  };
  if let Some(cmd) = remote_command {
    let line = if cmd.ends_with('\r') || cmd.ends_with('\n') {
      cmd
    } else {
      format!("{cmd}\r")
    };
    modem_write_raw(&state, tab_id, line.as_bytes())?;
  }
  Ok(status)
}

/** Cancel the in-flight ZMODEM transfer and remove any partial file. */
#[tauri::command]
pub async fn modem_cancel(
  state: tauri::State<'_, AppState>,
  tab_id: u32,
) -> Result<ModemStatus, String> {
  let session = state
    .modem_sessions
    .get(tab_id)
    .ok_or("No ZMODEM session for this tab")?;
  let (status, outbound) = {
    let mut s = session.lock().map_err(|e| e.to_string())?;
    s.cancel();
    (status_of(&s), s.drain_outbound())
  };
  if !outbound.is_empty() {
    let _ = modem_write_raw(&state, tab_id, &outbound);
  }
  Ok(status)
}

/** Query the current ZMODEM transfer status of a tab. */
#[tauri::command]
pub async fn modem_status(
  state: tauri::State<'_, AppState>,
  tab_id: u32,
) -> Result<ModemStatus, String> {
  let session = state
    .modem_sessions
    .get(tab_id)
    .ok_or("No ZMODEM session for this tab")?;
  let s = session.lock().map_err(|e| e.to_string())?;
  Ok(status_of(&s))
}
