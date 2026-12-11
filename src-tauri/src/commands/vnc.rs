//! VNC (RFB) remote display sessions.
//!
//! Like Telnet / BMC: a `#[tauri::command] connect_vnc` spawns a background
//! tokio task that owns the `RfbClient` (see `vnc_rfb.rs`), drives the TCP
//! stream and pushes decoded frames into `AppState.video_frames` as
//! `VideoRing` entries. The frontend canvas polls those frames with
//! `poll_video` and sends back keyboard/pointer events through the single
//! `VncControlMsg` channel per session.
//!
//! Clipboard sync is fully backend-driven: `ServerCutText` from the reader is
//! written to the host clipboard, and a watcher task pushes host clipboard
//! changes back over the same control channel as `ClientCutText`.

use super::*;
use crate::vnc_rfb::{self, AuthMode, FullFrame, VideoRing};
use base64::Engine as _;

/// Parameters for opening a VNC session. Mirrors the fields the connection
/// manager collects for a "vnc" connection.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VncConfig {
  pub id: String,
  pub name: String,
  pub host: String,
  #[serde(default = "default_vnc_port")]
  pub port: u16,
  /// "none" / "vnc" / "vencrypt". Determines which authentication handshake
  /// the RFB client attempts with the server (VeNCrypt wraps a secondary
  /// VNC Auth pass inside).
  #[serde(default = "default_vnc_auth")]
  pub auth_type: String,
  #[serde(default)]
  pub password: Option<String>,
  #[serde(default)]
  pub group: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub workspace_id: Option<String>,
  /// Saved SSH connection id used as a jump host: the RFB stream runs inside
  /// an SSH `direct-tcpip` channel instead of a direct TCP connection.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub via_connection_id: Option<String>,
  /// Endpoint to reach from *inside* the tunnel's SSH connection. Defaults to
  /// loopback — the common case is a VNC server on the jump host itself.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub via_remote_host: Option<String>,
}

fn default_vnc_port() -> u16 {
  vnc_rfb::DEFAULT_PORT
}

fn default_vnc_auth() -> String {
  "none".to_string()
}

/// One queued FramebufferUpdateRequest for the input/update pump task.
struct UpdateRequest {
  w: u32,
  h: u32,
  incremental: bool,
}

/// One decoded frame the frontend canvas consumes.
///
/// Pixels travel as base64-encoded RGBA8 so the JavaScript side can drop
/// it straight into `Uint8ClampedArray` for `putImageData`. A frame carries a
/// **rectangle** of the framebuffer (`x`, `y`, `width`, `height`) plus the
/// framebuffer size (`frameWidth`, `frameHeight`): SPICE sends only what
/// changed, VNC sends the whole surface. Painting the rect at its offset is
/// what keeps a typing session at a few hundred pixels per frame instead of
/// the whole 8 MB surface.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VncFrame {
  pub seq: u64,
  /// Top-left of the transmitted rectangle in framebuffer coordinates.
  pub x: u32,
  pub y: u32,
  /// Dimensions of the transmitted rectangle.
  pub width: u32,
  pub height: u32,
  /// Dimensions of the whole framebuffer (the canvas resizes to this).
  pub frame_width: u32,
  pub frame_height: u32,
  pub pixels_base64: String,
}

/// Open a VNC session, perform the full RFB handshake, and start streaming
/// frames into the shared `video_frames` ring.
#[tauri::command]
pub async fn connect_vnc(
  app: tauri::AppHandle,
  state: tauri::State<'_, AppState>,
  cfg: VncConfig,
  tab_id: u32,
) -> Result<ConnectResult, String> {
  let host = cfg.host.trim().to_string();
  if host.is_empty() {
    return Err("Host is required".to_string());
  }
  let port = if cfg.port == 0 {
    default_vnc_port()
  } else {
    cfg.port
  };

  let auth = AuthMode::from_str(&cfg.auth_type);
  let pass = cfg.password.as_deref();

  // Bump session version so any previous task on this tab immediately
  // recognises itself as superseded.
  let session_id = state
    .next_session_id
    .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
    + 1;

  // Drop any video ring leftover from a previous session.
  {
    let mut rings = state.video_frames.lock().map_err(|e| e.to_string())?;
    rings.remove(&tab_id);
  }

  // Ask any previous session on this tab to shut down.
  {
    let mut sessions = state.vnc_sessions.lock().map_err(|e| e.to_string())?;
    if let Some(old) = sessions.get_mut(&tab_id) {
      if let Some(tx) = old.shutdown_tx.take() {
        let _ = tx.send(());
      }
    }
  }

  let host_identity = format!("{}:{}", host, port);

  // Through a jump host the RFB bytes ride an SSH channel to
  // via_remote_host:port — usually loopback on the jump host, since that is
  // exactly where a loopback-only VNC server (TigerVNC -localhost=1) listens.
  // The handle must stay alive for the session's lifetime.
  let mut via_keepalive: Option<russh::client::Handle<crate::ssh_session::SshHandler>> = None;
  let connect_result = if let Some(via_id) = cfg.via_connection_id.as_deref() {
    let via_cfg = {
      let conns = state.connections.lock().map_err(|e| e.to_string())?;
      conns
        .iter()
        .find(|c| c.id == via_id)
        .cloned()
        .ok_or_else(|| format!("Tunnel SSH connection '{via_id}' not found"))?
    };
    if via_cfg.kind.as_deref().is_some_and(|k| k != "ssh") {
      return Err(format!(
        "Tunnel connection '{}' is not an SSH connection",
        via_cfg.name
      ));
    }
    let remote_host = cfg
      .via_remote_host
      .clone()
      .unwrap_or_else(|| "127.0.0.1".to_string());
    let started =
      crate::remote_fs::open_via_ssh_tcp_channel(&app, &via_cfg, tab_id, &remote_host, port).await;
    match started {
      Ok((handle, stream)) => {
        via_keepalive = Some(handle);
        vnc_rfb::RfbClient::connect_over(stream, auth, pass).await
      }
      Err(e) => Err(e),
    }
  } else {
    vnc_rfb::RfbClient::connect(&host, port, auth, pass).await
  };

  // Handshake runs synchronously (up to HANDSHAKE_STEP_TIMEOUT per phase),
  // so we let the UI stay responsive and surface errors directly.
  let client = match connect_result {
    Ok(c) => c,
    Err(e) => {
      // Record + announce the device even when the handshake fails — users
      // like to know "this is the VNC TCP endpoint, it said …".
      crate::host_identity::record_and_announce(
        &app,
        tab_id,
        Some(&cfg.id),
        &crate::host_identity::DeviceSeen::fallback(
          "vnc",
          &host_identity,
          host.clone(),
          port as i64,
          String::new(),
        ),
      )
      .await;
      return Err(e);
    }
  };

  // After handshake we have the server's framebuffer dimensions — install a
  // fresh ring so the very first poll returns a correctly-sized frame.
  let width = client.width();
  let height = client.height();

  crate::host_identity::record_and_announce(
    &app,
    tab_id,
    Some(&cfg.id),
    &crate::host_identity::DeviceSeen::fallback(
      "vnc",
      &host_identity,
      host.clone(),
      port as i64,
      String::new(),
    ),
  )
  .await;

  let (control_tx, mut control_rx) = tokio::sync::mpsc::unbounded_channel();
  let (shutdown_tx, mut shutdown_rx) = tokio::sync::oneshot::channel();
  // A second sender for the host → server clipboard watcher; the session map
  // below owns the original.
  let clipboard_tx = control_tx.clone();
  // The app-wide clipboard sync switch; read live so a toggle applies without
  // reconnecting. `sync_in` gates remote → host, `sync_out` host → remote.
  let sync_flag = state.console_clipboard_sync.clone();
  let sync_in = state.console_clipboard_in.clone();
  let sync_out = state.console_clipboard_out.clone();

  // Register the session *before* spawning the reader task so a fast frontend
  // `vnc_send_key` can immediately deliver events to the ring.
  {
    let mut sessions = state.vnc_sessions.lock().map_err(|e| e.to_string())?;
    sessions.insert(
      tab_id,
      VncSession {
        tab_id,
        control_tx,
        shutdown_tx: Some(shutdown_tx),
        session_id,
      },
    );
  }

  // Also install a blank ring so poll_video has something to return
  // immediately (avoids a race where the frontend canvas renders before
  // the first decoded frame).
  {
    let mut rings = state.video_frames.lock().map_err(|e| e.to_string())?;
    let mut ring = VideoRing::default();
    ring.publish_full(&FullFrame::blank(width, height));
    rings.insert(tab_id, ring);
  }

  // Clone the app handle — the background task uses `app.try_state::<AppState>()`
  // instead of capturing `&state`, so it satisfies the `'static` lifetime
  // bound Tauri's `async_runtime::spawn` requires (telnet.rs follows the same
  // pattern — see `push_output`).
  let tab_id_u32 = tab_id;
  let session_id_task = session_id;

  tauri::async_runtime::spawn(async move {
    // Holds the tunnel's SSH connection open for as long as this session
    // runs; dropped when the task ends.
    let _via_keepalive = via_keepalive;
    // Persistent working framebuffer we mutate rect-by-rect; after each
    // complete FramebufferUpdate we snapshot it into the VideoRing.
    let mut full_frame = FullFrame::blank(width, height);
    // 30 s after the last decoded frame we explicitly request a full
    // repaint — some servers throttle incremental updates and the canvas
    // can drift visually.
    let mut last_frame_at = std::time::Instant::now();
    let repaint_deadline = std::time::Duration::from_secs(30);

    // Split the session: reads happen only in this task, writes only in the
    // pump below. Mixing both in one `select!` cancelled `poll()` mid-message
    // as soon as the mouse moved (every mousemove won the select), which
    // desynced the RFB stream and froze the remote screen.
    let (mut reader, mut writer) = client.into_parts();

    let (update_tx, mut update_rx) = tokio::sync::mpsc::unbounded_channel::<UpdateRequest>();
    // Input/update pump. Each `send_*` await runs outside any select, so a
    // packet is never cancelled halfway through a write.
    tauri::async_runtime::spawn(async move {
      loop {
        tokio::select! {
          msg = control_rx.recv() => match msg {
            Some(VncControlMsg::Key { keysym, down }) => {
              let _ = writer.send_key(keysym, down).await;
            }
            Some(VncControlMsg::Pointer { x, y, button_mask }) => {
              let _ = writer.send_pointer(x, y, button_mask).await;
            }
            Some(VncControlMsg::CutText { text }) => {
              let _ = writer.send_client_cut_text(&text).await;
            }
            // All senders dropped (session torn down).
            None => break,
          },
          req = update_rx.recv() => match req {
            Some(r) => {
              let _ = writer.send_framebuffer_update_request(0, 0, r.w, r.h, r.incremental).await;
            }
            None => break,
          },
        }
      }
    });

    // Host → server clipboard watcher. Same pattern as the SPICE session:
    // poll the cheap Windows clipboard sequence number and read the text only
    // when it actually changed. Pushing it as ClientCutText ahead of time is
    // what lets the guest's own paste shortcut (Ctrl+V) see the host
    // clipboard — the remote has no agent to pull it on demand.
    //
    // Clips this session wrote from ServerCutText are skipped through the
    // shared suppression counter; otherwise the two directions would echo the
    // same text back and forth forever.
    let sync_flag_watcher = sync_flag.clone();
    let sync_out_watcher = sync_out.clone();
    tauri::async_runtime::spawn(async move {
      let mut last = 0u32;
      loop {
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
        // The pump task is gone (session torn down): stop instead of queueing
        // into a dead channel forever.
        if clipboard_tx.is_closed() {
          break;
        }
        let seq = crate::commands::clipboard::sequence_number();
        if seq == last {
          continue;
        }
        last = seq;
        // Keep tracking the sequence number while sync is off but push
        // nothing — flipping the switch back on must not send whatever was
        // copied in the meantime.
        if !sync_flag_watcher.load(std::sync::atomic::Ordering::Relaxed)
          || !sync_out_watcher.load(std::sync::atomic::Ordering::Relaxed)
        {
          continue;
        }
        if crate::commands::clipboard::is_suppressed(seq) {
          continue;
        }
        // Clipboard reads are blocking Win32 calls with retries — keep them
        // off the async workers.
        let text =
          match tokio::task::spawn_blocking(crate::commands::clipboard::read_text_blocking).await {
            Ok(Ok(text)) => text,
            _ => continue,
          };
        if text.is_empty() {
          continue;
        }
        if clipboard_tx.send(VncControlMsg::CutText { text }).is_err() {
          break;
        }
      }
    });

    let mut last_dims = (reader.width(), reader.height());
    loop {
      tokio::select! {
        _ = &mut shutdown_rx => {
          // Frontend asked us to stop — tear down cleanly.
          break;
        }
        result = reader.poll(&mut full_frame) => {
          match result {
            Ok(event) => {
              let frame_applied = match event {
                vnc_rfb::PollEvent::Frame => true,
                vnc_rfb::PollEvent::Idle => false,
                vnc_rfb::PollEvent::CutText(text) => {
                  // Server → host clipboard. Empty text is ignored: several
                  // servers announce a copy that put nothing on the
                  // clipboard, and wiping the user's host clipboard for that
                  // is worse than missing it.
                  if !text.is_empty() && sync_flag.load(std::sync::atomic::Ordering::Relaxed) {
                    tokio::task::spawn_blocking(move || {
                      if let Err(e) =
                        crate::commands::clipboard::write_text_blocking(&text)
                      {
                        eprintln!(
                          "[vnc] tab {tab_id_u32} host clipboard write failed: {e}"
                        );
                      }
                    });
                  }
                  false
                }
              };
              let dims = (reader.width(), reader.height());
              let dims_changed = dims != last_dims;
              if frame_applied || dims_changed {
                // Publish the whole surface: RFB decodes rect-by-rect but the
                // frontend contract here is a complete frame per update, so a
                // superseded update never loses pixels.
                if let Some(state) = app.try_state::<AppState>() {
                  let mut rings = state.video_frames.lock().unwrap();
                  if let Some(ring) = rings.get_mut(&tab_id_u32) {
                    ring.publish_full(&full_frame);
                  }
                }
                last_dims = dims;
                last_frame_at = std::time::Instant::now();
                // Ask for the next update. After a DesktopResize the old
                // geometry is stale, so that one asks for a full repaint.
                let _ = update_tx.send(UpdateRequest {
                  w: dims.0,
                  h: dims.1,
                  incremental: !dims_changed,
                });
              }
              // Occasionally force a full repaint.
              if last_frame_at.elapsed() > repaint_deadline {
                let _ = update_tx.send(UpdateRequest {
                  w: dims.0,
                  h: dims.1,
                  incremental: false,
                });
                last_frame_at = std::time::Instant::now();
              }
            }
            Err(e) => {
              // Server closed or protocol error — surface connection-closed
              // to the frontend so the tab flips into error state.
              eprintln!("[vnc] tab {tab_id_u32} poll error: {e}");
              let _ = app.emit(
                "connection-closed",
                serde_json::json!({
                  "tabId": tab_id_u32 as u64,
                  "reason": "vnc-error",
                  "message": e,
                }),
              );
              break;
            }
          }
        }
      }
    }

    // Teardown — but only if the session map still points at *our* session id.
    // A reconnect may already have replaced us; we must not touch the newer
    // entry or its video ring.
    if let Some(state) = app.try_state::<AppState>() {
      let mut sessions = state.vnc_sessions.lock().unwrap();
      let remove = matches!(sessions.get(&tab_id_u32), Some(s) if s.session_id == session_id_task);
      if remove {
        sessions.remove(&tab_id_u32);
        // Drop leftover video frames — a newer session may already have
        // installed its own ring but clearing here is safe either way.
        drop(sessions);
        let mut rings = state.video_frames.lock().unwrap();
        rings.remove(&tab_id_u32);
      }
    }
  });

  Ok(ConnectResult {
    status: "connected".to_string(),
    tab_id,
  })
}

/// Queue a keyboard event for the VNC server. No-op if the session is gone
/// (the channel receiver was dropped by the reader task).
#[tauri::command]
pub async fn vnc_send_key(
  state: tauri::State<'_, AppState>,
  tab_id: u32,
  keysym: u32,
  down: bool,
) -> Result<bool, String> {
  let sessions = state.vnc_sessions.lock().map_err(|e| e.to_string())?;
  if let Some(s) = sessions.get(&tab_id) {
    Ok(
      s.control_tx
        .send(VncControlMsg::Key { keysym, down })
        .is_ok(),
    )
  } else {
    Ok(false)
  }
}

/// Queue a pointer event for the VNC server. Coordinates are in the server's
/// native framebuffer pixels (the frontend is responsible for scaling before
/// calling us).
#[tauri::command]
pub async fn vnc_send_pointer(
  state: tauri::State<'_, AppState>,
  tab_id: u32,
  x: u32,
  y: u32,
  button_mask: u8,
) -> Result<bool, String> {
  let sessions = state.vnc_sessions.lock().map_err(|e| e.to_string())?;
  if let Some(s) = sessions.get(&tab_id) {
    Ok(
      s.control_tx
        .send(VncControlMsg::Pointer { x, y, button_mask })
        .is_ok(),
    )
  } else {
    Ok(false)
  }
}

/// Pull the newest decoded frame for a tab, if any.
///
/// `last_seen_seq` lets the frontend skip frames it has already rendered —
/// we drop everything ≤ last_seen_seq before handing back the newest entry
/// (or `null` if nothing fresh). This is the same "replace-latest" contract
/// as x11vnc / RealVNC client UIs: the canvas always shows the *current*
/// screen, not every intermediate frame.
#[tauri::command]
pub async fn poll_video(
  state: tauri::State<'_, AppState>,
  tab_id: u32,
  last_seen_seq: u64,
) -> Result<Option<VncFrame>, String> {
  let mut rings = state.video_frames.lock().map_err(|e| e.to_string())?;
  let ring = match rings.get_mut(&tab_id) {
    Some(r) => r,
    None => return Ok(None),
  };
  let frame = ring.pull_newest(last_seen_seq);
  match frame {
    Some(f) => {
      let pixels_base64 = base64::engine::general_purpose::STANDARD.encode(&f.rgba);
      Ok(Some(VncFrame {
        seq: f.seq,
        x: f.rect.x,
        y: f.rect.y,
        width: f.rect.w,
        height: f.rect.h,
        frame_width: f.frame_width,
        frame_height: f.frame_height,
        pixels_base64,
      }))
    }
    None => Ok(None),
  }
}

/// Close a VNC session from the frontend.
///
/// Sends a shutdown signal to the reader task (if it still exists) and
/// removes both the session entry and any leftover video frames. The task
/// cleans itself up on exit but we preempt the map entries so a reconnect
/// on the same tab doesn't race.
#[tauri::command]
pub async fn close_vnc(state: tauri::State<'_, AppState>, tab_id: u32) -> Result<(), String> {
  // Signal the reader task first, remembering *which* session we asked to
  // stop — a reconnect may install a newer one while we sleep below.
  let closed_session_id = {
    let mut sessions = state.vnc_sessions.lock().map_err(|e| e.to_string())?;
    match sessions.get_mut(&tab_id) {
      Some(old) => {
        if let Some(tx) = old.shutdown_tx.take() {
          let _ = tx.send(());
        }
        Some(old.session_id)
      }
      None => None,
    }
  };
  // Give the reader task a moment to clean up (or race harmlessly).
  tokio::time::sleep(std::time::Duration::from_millis(50)).await;

  // Remove the session + video ring we closed — but only if the map still
  // points at it. A reconnect on the same tab may have replaced both in the
  // meantime, and deleting its entries here would kill the fresh session.
  let removed = {
    let mut sessions = state.vnc_sessions.lock().map_err(|e| e.to_string())?;
    match closed_session_id {
      Some(id) => {
        if matches!(sessions.get(&tab_id), Some(s) if s.session_id == id) {
          sessions.remove(&tab_id);
          true
        } else {
          false
        }
      }
      None => {
        // No reader task was left (it already tore itself down); still drop
        // any stale entry so the next reconnect starts clean.
        sessions.remove(&tab_id);
        true
      }
    }
  };
  if removed {
    let mut rings = state.video_frames.lock().map_err(|e| e.to_string())?;
    rings.remove(&tab_id);
  }
  Ok(())
}
