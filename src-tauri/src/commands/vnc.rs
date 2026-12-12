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
  /// "none" / "vnc" / "vencrypt" / "ra2" / "macos". Preference order for the
  /// RFB security handshake; VeNCrypt negotiates its 0.2 sub-types (X509Vnc =
  /// TLS + VNC Auth, X509None = TLS only, or the legacy plain challenge), RA2
  /// the UltraVNC RSA-AES family, and macOS the Apple SRP/RSA1/DH logins.
  #[serde(default = "default_vnc_auth")]
  pub auth_type: String,
  #[serde(default)]
  pub password: Option<String>,
  /// Optional account name: RA2's user/password sub-type and the macOS ARD
  /// (DH) handshake need it; VNC Auth and VeNCrypt only use the password.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub username: Option<String>,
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
  /// Requested pixel depth: 16 = RGB565 (half the wire bytes), 32 = BGRA32.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub color_depth: Option<u32>,
  /// Ask the server for Continuous Updates (RFB -313). Opt-in: servers that
  /// predate the fence message may drop the connection on an unknown one.
  #[serde(default)]
  pub continuous_updates: bool,
  /// Complete a TLS handshake before the RFB version exchange ("VNC over
  /// SSL"). Required by consoles that wrap the whole RFB stream in TLS, as
  /// opposed to VeNCrypt's in-protocol TLS. The certificate chain is not
  /// validated; its SHA-256 fingerprint is logged.
  #[serde(default)]
  pub tls: bool,
}

fn default_vnc_port() -> u16 {
  vnc_rfb::DEFAULT_PORT
}

fn default_vnc_auth() -> String {
  "none".to_string()
}

/// One queued FramebufferUpdateRequest for the input/update pump task.
struct UpdateRequest {
  x: u32,
  y: u32,
  w: u32,
  h: u32,
  incremental: bool,
}

/// A VNC cursor shape ready for the canvas overlay.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VncCursorFrame {
  pub seq: u64,
  pub hot_x: u32,
  pub hot_y: u32,
  pub width: u32,
  pub height: u32,
  /// RGBA8, `width * height * 4` bytes. Empty for a 0×0 shape (cursor hidden).
  pub pixels_base64: String,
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
  /// Present only when the server's cursor shape changed since the caller's
  /// `last_cursor_seq`. May accompany an empty frame (cursor-only update).
  #[serde(skip_serializing_if = "Option::is_none")]
  pub cursor: Option<VncCursorFrame>,
  /// Xinerama screen layout, when the server advertises one (single-screen
  /// servers never send it).
  #[serde(skip_serializing_if = "Option::is_none")]
  pub screens: Option<Vec<vnc_rfb::ScreenRect>>,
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
  // 16 requests RGB565 (half the wire bytes); anything else keeps BGRA32.
  let color_depth = cfg.color_depth.unwrap_or(32);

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
    if let Ok(mut cursors) = state.vnc_cursors.lock() {
      cursors.remove(&tab_id);
    }
    if let Ok(mut screens) = state.vnc_screens.lock() {
      screens.remove(&tab_id);
    }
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
        // TLS, when enabled, sits outside RFB even through the tunnel — the
        // channel is just an opaque byte pipe.
        let wrapped: Result<Box<dyn vnc_rfb::RfbStream>, String> = if cfg.tls {
          vnc_rfb::wrap_stream_tls(Box::new(stream), &remote_host, "VNC").await
        } else {
          Ok(Box::new(stream))
        };
        match wrapped {
          Ok(stream) => {
            vnc_rfb::RfbClient::connect_over(
              stream,
              auth,
              pass,
              cfg.username.as_deref(),
              color_depth,
            )
            .await
          }
          Err(e) => Err(e),
        }
      }
      Err(e) => Err(e),
    }
  } else if cfg.tls {
    vnc_rfb::RfbClient::connect_tls(
      &host,
      port,
      auth,
      pass,
      cfg.username.as_deref(),
      color_depth,
    )
    .await
  } else {
    vnc_rfb::RfbClient::connect(
      &host,
      port,
      auth,
      pass,
      cfg.username.as_deref(),
      color_depth,
    )
    .await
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
  let continuous_updates = cfg.continuous_updates;
  // Xinerama focus shared between the pump (updated by `vnc_select_screen`)
  // and the reader (which requests that region instead of the whole desktop).
  let screen_sel: std::sync::Arc<std::sync::Mutex<Option<vnc_rfb::ScreenRect>>> =
    std::sync::Arc::new(std::sync::Mutex::new(None));

  tauri::async_runtime::spawn(async move {
    let mut client = client;
    // Holds the tunnel's SSH connection open for as long as this session
    // runs; dropped when the task ends.
    let _via_keepalive = via_keepalive;
    // Opt-in Continuous Updates: the server then pushes changes as they
    // happen. The request loop keeps running either way, so a server that
    // ignores the fence behaves exactly as before.
    if continuous_updates {
      if let Err(e) = client.enable_continuous_updates().await {
        eprintln!("[vnc] tab {tab_id_u32} continuous updates failed: {e}");
      }
    }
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
    let screen_sel_pump = screen_sel.clone();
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
            Some(VncControlMsg::Screen { rect }) => {
              if let Ok(mut sel) = screen_sel_pump.lock() {
                *sel = rect.clone();
              }
              // Repaint the newly focused region in full.
              let (rx, ry, rw, rh) = match rect {
                Some(r) => (r.x, r.y, r.width, r.height),
                None => (0, 0, width, height),
              };
              let _ = writer
                .send_framebuffer_update_request(rx, ry, rw, rh, false)
                .await;
            }
            // All senders dropped (session torn down).
            None => break,
          },
          req = update_rx.recv() => match req {
            Some(r) => {
              let _ = writer
                .send_framebuffer_update_request(r.x, r.y, r.w, r.h, r.incremental)
                .await;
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
              let frame_applied = event.frame;
              if let Some(text) = event.cut_text {
                // Server → host clipboard. Empty text is ignored: several
                // servers announce a copy that put nothing on the
                // clipboard, and wiping the user's host clipboard for that
                // is worse than missing it.
                if !text.is_empty()
                  && sync_flag.load(std::sync::atomic::Ordering::Relaxed)
                  && sync_in.load(std::sync::atomic::Ordering::Relaxed)
                {
                  tokio::task::spawn_blocking(move || {
                    if let Err(e) = crate::commands::clipboard::write_text_blocking(&text) {
                      eprintln!("[vnc] tab {tab_id_u32} host clipboard write failed: {e}");
                    }
                  });
                }
              }
              if let Some(shape) = event.cursor {
                if let Some(state) = app.try_state::<AppState>() {
                  let seq = state
                    .next_vnc_cursor_seq
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                    + 1;
                  if let Ok(mut cursors) = state.vnc_cursors.lock() {
                    cursors.insert(tab_id_u32, (seq, shape));
                  }
                }
              }
              if let Some(screens) = event.screens {
                if let Some(state) = app.try_state::<AppState>() {
                  if let Ok(mut map) = state.vnc_screens.lock() {
                    map.insert(tab_id_u32, screens);
                  }
                }
              }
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
                // Ask for the next update within the focused screen (or the
                // whole desktop). After a DesktopResize the old geometry is
                // stale, so that one asks for a full repaint.
                let (rx, ry, rw, rh) = match screen_sel.lock().ok().and_then(|s| *s) {
                  Some(r) => (r.x, r.y, r.width, r.height),
                  None => (0, 0, dims.0, dims.1),
                };
                let _ = update_tx.send(UpdateRequest {
                  x: rx,
                  y: ry,
                  w: rw,
                  h: rh,
                  incremental: !dims_changed,
                });
              }
              // Occasionally force a full repaint.
              if last_frame_at.elapsed() > repaint_deadline {
                let (rx, ry, rw, rh) = match screen_sel.lock().ok().and_then(|s| *s) {
                  Some(r) => (r.x, r.y, r.width, r.height),
                  None => (0, 0, dims.0, dims.1),
                };
                let _ = update_tx.send(UpdateRequest {
                  x: rx,
                  y: ry,
                  w: rw,
                  h: rh,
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
        if let Ok(mut cursors) = state.vnc_cursors.lock() {
          cursors.remove(&tab_id_u32);
        }
        if let Ok(mut screens) = state.vnc_screens.lock() {
          screens.remove(&tab_id_u32);
        }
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

/// Focus one Xinerama screen on a VNC session. `index = None` selects the
/// whole desktop. The screen list comes from `poll_video`'s `screens` field.
#[tauri::command]
pub async fn vnc_select_screen(
  state: tauri::State<'_, AppState>,
  tab_id: u32,
  index: Option<u32>,
) -> Result<(), String> {
  let rect = match index {
    None => None,
    Some(i) => {
      let screens = state.vnc_screens.lock().map_err(|e| e.to_string())?;
      let rect = screens
        .get(&tab_id)
        .and_then(|list| list.get(i as usize))
        .cloned()
        .ok_or_else(|| format!("VNC screen index {i} is not available"))?;
      Some(rect)
    }
  };
  let sessions = state.vnc_sessions.lock().map_err(|e| e.to_string())?;
  if let Some(s) = sessions.get(&tab_id) {
    let _ = s.control_tx.send(VncControlMsg::Screen { rect });
  }
  Ok(())
}

/// Pull the newest decoded frame for a tab, if any.
///
/// `last_seen_seq` lets the frontend skip frames it has already rendered —
/// we drop everything ≤ last_seen_seq before handing back the newest entry
/// (or `null` if nothing fresh). This is the same "replace-latest" contract
/// as x11vnc / RealVNC client UIs: the canvas always shows the *current*
/// screen, not every intermediate frame.
///
/// `last_cursor_seq` does the same for the Cursor pseudo-encoding: the shape
/// is only serialized when it changed. A cursor-only update comes back as a
/// frame-shaped envelope with zero width/height and the `cursor` field set.
#[tauri::command]
pub async fn poll_video(
  state: tauri::State<'_, AppState>,
  tab_id: u32,
  last_seen_seq: u64,
  last_cursor_seq: u64,
) -> Result<Option<VncFrame>, String> {
  let cursor = {
    let cursors = state.vnc_cursors.lock().map_err(|e| e.to_string())?;
    cursors
      .get(&tab_id)
      .filter(|(seq, _)| *seq > last_cursor_seq)
      .map(|(seq, shape)| VncCursorFrame {
        seq: *seq,
        hot_x: shape.hot_x as u32,
        hot_y: shape.hot_y as u32,
        width: shape.width,
        height: shape.height,
        pixels_base64: base64::engine::general_purpose::STANDARD.encode(&shape.rgba),
      })
  };
  let mut rings = state.video_frames.lock().map_err(|e| e.to_string())?;
  let frame = match rings.get_mut(&tab_id) {
    Some(ring) => ring.pull_newest(last_seen_seq),
    None => None,
  };
  let screens = state
    .vnc_screens
    .lock()
    .ok()
    .and_then(|map| map.get(&tab_id).cloned())
    .filter(|list| !list.is_empty());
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
        cursor,
        screens,
      }))
    }
    None => Ok(cursor.map(|cursor| VncFrame {
      seq: 0,
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      frame_width: 0,
      frame_height: 0,
      pixels_base64: String::new(),
      cursor: Some(cursor),
      screens,
    })),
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
    if let Ok(mut cursors) = state.vnc_cursors.lock() {
      cursors.remove(&tab_id);
    }
    if let Ok(mut screens) = state.vnc_screens.lock() {
      screens.remove(&tab_id);
    }
  }
  Ok(())
}

/// Write a console screenshot the user picked in the frontend's save dialog.
///
/// The canvas captures its own framebuffer (WebGL or 2D) and hands over a PNG
/// data URL's base64 body; only the file write lives here, so the dialog and
/// the pixel source stay in one place.
#[tauri::command]
pub async fn save_console_screenshot(path: String, png_base64: String) -> Result<(), String> {
  use base64::Engine as _;
  let bytes = base64::engine::general_purpose::STANDARD
    .decode(png_base64.as_bytes())
    .map_err(|e| format!("invalid screenshot data: {e}"))?;
  tokio::fs::write(&path, bytes)
    .await
    .map_err(|e| format!("could not write {path}: {e}"))
}
