//! SPICE remote display sessions (QEMU / libvirt virtual-machine consoles).
//!
//! Mirrors the VNC command layer: `connect_spice` opens the session (main +
//! display + inputs channels), spawns a reader task that decodes frames into
//! `AppState.video_frames` (so the same `poll_video` serves the canvas) and an
//! input pump that owns the inputs channel. Optional `viaConnectionId` runs
//! every channel over SSH `direct-tcpip` channels of a saved SSH connection —
//! the same jump-host mechanism as VNC.

use super::*;
use crate::spice_client::{SpiceAgent, SpiceClient, SpiceTransport};
use crate::ssh_session::{SpiceControlMsg, SpicePortMsg, SpiceSession};
use crate::vnc_rfb::{FullFrame, UpdateRect, VideoRing};
use std::sync::atomic::Ordering;
use std::sync::Arc;

/// Parameters for opening a SPICE session (mirrors the connection editor's
/// SPICE fields; the "via tunnel" pair is shared with VNC connections).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpiceConfig {
  pub id: String,
  pub name: String,
  pub host: String,
  #[serde(default = "default_spice_port")]
  pub port: u16,
  /// Ticket password. Ignored by servers running `disable-ticketing`.
  #[serde(default)]
  pub password: Option<String>,
  #[serde(default)]
  pub group: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub workspace_id: Option<String>,
  /// Saved SSH connection id used as a jump host.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub via_connection_id: Option<String>,
  /// Endpoint to reach from inside the tunnel (default 127.0.0.1).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub via_remote_host: Option<String>,
  /// Wrap every channel socket in TLS before the link handshake. Point `port`
  /// at the server's TLS port when this is on.
  #[serde(default)]
  pub tls: bool,
  /// Local directory exposed to the guest as a read-only WebDAV folder through
  /// the SPICE webdav channel.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub shared_folder: Option<String>,
  /// Image quality / bandwidth trade-off: "quality" (no compression),
  /// "balanced" (lossless LZ) or "low" (lossy QUIC). Absent = server default.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub compression: Option<String>,
  /// Share the host's PC/SC smartcard readers with the guest.
  #[serde(default)]
  pub smartcard: bool,
}

fn default_spice_port() -> u16 {
  5900
}

/// Write one usb-redir packet as SPICEVMC_DATA frames (chunked — the packet
/// stream has no message boundaries of its own).
async fn write_usbredir(channel: &mut crate::spice_client::Channel, packet: &[u8]) -> bool {
  for chunk in packet.chunks(64 * 1024) {
    if channel
      .write_msg(crate::spice_client::MSGC_SPICEVMC_DATA, chunk)
      .await
      .is_err()
    {
      return false;
    }
  }
  true
}

/// Record one connection-diagnostic line for a tab: echoed to the dev console
/// and kept for the UI, which shows the last few under its "connecting" hint.
fn spice_diag(app: &tauri::AppHandle, tab_id: u32, line: impl Into<String>) {
  let line = line.into();
  eprintln!("[spice] tab {tab_id} {line}");
  if let Some(state) = app.try_state::<AppState>() {
    if let Ok(mut map) = state.spice_diag.lock() {
      let q = map.entry(tab_id).or_default();
      q.push_back(line);
      while q.len() > 12 {
        q.pop_front();
      }
    }
  }
}

/// The connection diagnostics the canvas shows while a SPICE console has not
/// produced a frame yet.
#[tauri::command]
pub async fn spice_diag_lines(
  state: tauri::State<'_, AppState>,
  tab_id: u32,
) -> Result<Vec<String>, String> {
  let map = state.spice_diag.lock().map_err(|e| e.to_string())?;
  Ok(
    map
      .get(&tab_id)
      .map(|q| q.iter().cloned().collect())
      .unwrap_or_default(),
  )
}

/// Open a SPICE session and start streaming frames into the shared ring.
#[tauri::command]
pub async fn connect_spice(
  app: tauri::AppHandle,
  state: tauri::State<'_, AppState>,
  cfg: SpiceConfig,
  tab_id: u32,
) -> Result<ConnectResult, String> {
  let host = cfg.host.trim().to_string();
  if host.is_empty() {
    return Err("Host is required".to_string());
  }
  let port = if cfg.port == 0 {
    default_spice_port()
  } else {
    cfg.port
  };
  {
    // Fresh connection attempt: drop the previous attempt's diagnostics.
    let mut map = state.spice_diag.lock().map_err(|e| e.to_string())?;
    map.remove(&tab_id);
  }

  // Bump the session version so a stale task recognises itself as superseded.
  let session_id = state
    .next_session_id
    .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
    + 1;

  // Clipboard sync switch (Settings → Security), shared with VNC and read live
  // by both the watcher and the VDagent handler. `in` = remote → host,
  // `out` = host → remote; both sit under the master switch.
  let sync_flag = state.console_clipboard_sync.clone();
  let sync_in = state.console_clipboard_in.clone();
  let sync_out = state.console_clipboard_out.clone();

  {
    let mut rings = state.video_frames.lock().map_err(|e| e.to_string())?;
    rings.remove(&tab_id);
  }
  {
    let mut screens = state.spice_screens.lock().map_err(|e| e.to_string())?;
    screens.remove(&tab_id);
  }
  {
    let mut sessions = state.spice_sessions.lock().map_err(|e| e.to_string())?;
    if let Some(old) = sessions.get_mut(&tab_id) {
      if let Some(tx) = old.shutdown_tx.take() {
        let _ = tx.send(());
      }
    }
  }

  let host_identity = format!("{}:{}", host, port);
  let ticket = cfg.password.as_deref();

  // Transport: either a direct TCP connection set or SSH channels through a
  // saved jump connection. The carrier handle must outlive the session.
  let mut via_keepalive: Option<Arc<russh::client::Handle<crate::ssh_session::SshHandler>>> = None;
  let transport = if let Some(via_id) = cfg.via_connection_id.as_deref() {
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
    let handle = Arc::new(crate::remote_fs::open_via_ssh_handle(&app, &via_cfg, tab_id).await?);
    via_keepalive = Some(handle.clone());
    SpiceTransport::Ssh {
      handle,
      host: cfg
        .via_remote_host
        .clone()
        .unwrap_or_else(|| "127.0.0.1".to_string()),
      port,
      tls: cfg.tls,
    }
  } else {
    SpiceTransport::Direct {
      host: host.clone(),
      port,
      tls: cfg.tls,
    }
  };

  spice_diag(&app, tab_id, format!("connecting {host_identity}"));
  let mut client = match SpiceClient::connect(transport, ticket).await {
    Ok(c) => c,
    Err(e) => {
      spice_diag(&app, tab_id, format!("connect FAILED: {e}"));
      crate::host_identity::record_and_announce(
        &app,
        tab_id,
        Some(&cfg.id),
        &crate::host_identity::DeviceSeen::fallback(
          "spice",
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
  spice_diag(&app, tab_id, "session ready, awaiting first frame");

  // Image quality: OFF / LZ / QUIC. The server ignores the request unless it
  // advertised the capability, and an old server may not know the message at
  // all, so a refusal is only a diagnostic line.
  if let Some(pref) = cfg
    .compression
    .as_deref()
    .and_then(crate::spice_client::compression_preference)
  {
    match client.set_preferred_compression(pref).await {
      Ok(()) => spice_diag(&app, tab_id, format!("preferred image compression {pref}")),
      Err(e) => spice_diag(
        &app,
        tab_id,
        format!("compression preference not applied: {e}"),
      ),
    }
  }

  let width = client.width().max(1);
  let height = client.height().max(1);

  crate::host_identity::record_and_announce(
    &app,
    tab_id,
    Some(&cfg.id),
    &crate::host_identity::DeviceSeen::fallback(
      "spice",
      &host_identity,
      host.clone(),
      port as i64,
      String::new(),
    ),
  )
  .await;

  let (control_tx, mut control_rx) = tokio::sync::mpsc::unbounded_channel();
  let (shutdown_tx, mut shutdown_rx) = tokio::sync::oneshot::channel();
  // Agent control channel: the frontend pushes host-clipboard grabs through it
  // when the user pastes, and the port-channel task answers the guest's request.
  let (port_control_tx, mut port_control_rx) =
    tokio::sync::mpsc::unbounded_channel::<SpicePortMsg>();
  // Second sender for the clipboard watcher: the session map owns the first one.
  let clipboard_tx = port_control_tx.clone();

  // The frontend draws the pointer itself (an overlay canvas), so it polls
  // this shared state instead of getting the pointer baked into frames.
  let cursor_handle = client.cursor_handle();
  // Paste path decision: the port-channel task flips this to true once the
  // guest agent opens the port. Until then `spice_paste_text` types key events.
  let agent_available = Arc::new(AtomicBool::new(false));
  // "A key was sent and nothing came back": set by the echo probe below, read
  // by `poll_spice_frame` so the canvas can say so instead of leaving the user
  // guessing between "input is dead" and "the picture is frozen".
  let echo_missing = Arc::new(AtomicBool::new(false));
  // USB redirection state, shared with the canvas dialog and the usb task.
  let usb_available = Arc::new(AtomicBool::new(false));
  let usb_state = Arc::new(std::sync::Mutex::new(
    crate::spice_usb::UsbRedirectState::default(),
  ));
  let usb_cmd: Arc<
    std::sync::Mutex<Option<std::sync::mpsc::Sender<crate::spice_usb::UsbCommand>>>,
  > = Arc::new(std::sync::Mutex::new(None));

  {
    let mut sessions = state.spice_sessions.lock().map_err(|e| e.to_string())?;
    // A remount can leave two handshakes in flight; the loser must not
    // overwrite the newer session's input channel (its own task would then be
    // unreachable for shutdown and leak a live connection to the VM).
    if sessions
      .get(&tab_id)
      .is_some_and(|s| s.session_id > session_id)
    {
      return Err("SPICE session superseded by a newer connect".to_string());
    }
    sessions.insert(
      tab_id,
      SpiceSession {
        tab_id,
        control_tx,
        shutdown_tx: Some(shutdown_tx),
        session_id,
        mouse_samples: std::sync::atomic::AtomicU32::new(0),
        cursor: cursor_handle,
        port_control_tx,
        agent_available: agent_available.clone(),
        echo_missing: echo_missing.clone(),
        usb_available: usb_available.clone(),
        usb_state: usb_state.clone(),
        usb_cmd: usb_cmd.clone(),
      },
    );
  }
  {
    let mut rings = state.video_frames.lock().map_err(|e| e.to_string())?;
    let mut ring = VideoRing::default();
    ring.publish_full(&FullFrame::blank(width, height));
    rings.insert(tab_id, ring);
  }

  let tab_id_u32 = tab_id;
  let session_id_task = session_id;
  let shared_folder = cfg.shared_folder.clone();
  let smartcard = cfg.smartcard;
  // Signalled when the session loop ends so the usb task releases its channel
  // (a direct TCP usbredir socket would otherwise outlive the console).
  let (usb_stop_tx, usb_stop_rx) = tokio::sync::watch::channel(false);

  tauri::async_runtime::spawn(async move {
    let _via_keepalive = via_keepalive;
    let mut client = client;
    // Nothing reads the main channel after INIT; an unread socket eventually
    // blocks the server's main-channel thread, which stalls input as well.
    client.spawn_main_drain();
    // The guest's pointer lives on its own channel; the frontend draws it from
    // `poll_cursor` as an overlay.
    client.spawn_cursor_task();
    let (mut reader, mut writer) = client.into_parts();
    let mut full_frame = FullFrame::blank(width, height);

    // VDagent clipboard task: owns the port channel, answers the guest's
    // clipboard requests from the host text the frontend pushes in. Optional —
    // a guest without the agent refuses the port channel and this is skipped.
    if let Some(port_channel) = reader.take_port_channel() {
      let connected = agent_available.clone();
      let agent_master = sync_flag.clone();
      let agent_sync_in = sync_in.clone();
      tauri::async_runtime::spawn(async move {
        let mut agent = SpiceAgent {
          port: port_channel,
          clipboard: String::new(),
          connected,
          sync_master: agent_master,
          sync_in: agent_sync_in,
        };
        if let Err(e) = agent.handshake().await {
          eprintln!("[spice] tab {tab_id_u32} port handshake failed: {e} (clipboard disabled)");
          return;
        }
        loop {
          tokio::select! {
            msg = port_control_rx.recv() => match msg {
              Some(SpicePortMsg::Grab { text }) => {
                if let Err(e) = agent.send_grab(&text).await {
                  eprintln!("[spice] tab {tab_id_u32} clipboard grab failed: {e}");
                }
              }
              None => break,
            },
            res = agent.read_and_handle() => {
              if let Err(e) = res {
                eprintln!("[spice] tab {tab_id_u32} port channel: {e}");
                break;
              }
            }
          }
        }
      });
      // Keep the guest's clipboard in sync with the host continuously.
      //
      // Announcing the grab only when Ctrl+V is pressed races the guest's paste
      // request: the guest can only paste what its agent was already told about,
      // so the request often read the previous (empty) clipboard and nothing
      // happened. Watching the sequence number is cheap — the text is read only
      // when it actually changed — and puts the grab ahead of the keystroke.
      let sync_flag_watcher = sync_flag.clone();
      let sync_out_watcher = sync_out.clone();
      tauri::async_runtime::spawn(async move {
        let mut last = 0u32;
        loop {
          tokio::time::sleep(std::time::Duration::from_millis(400)).await;
          let seq = crate::commands::clipboard::sequence_number();
          if seq == last {
            continue;
          }
          last = seq;
          // Keep tracking the sequence number while sync is off but announce
          // nothing — flipping the switch back on must not send whatever was
          // copied in the meantime. An explicit paste (`spice_paste_text`)
          // goes through its own Grab and still works.
          if !sync_flag_watcher.load(Ordering::Relaxed) || !sync_out_watcher.load(Ordering::Relaxed)
          {
            continue;
          }
          // A clipboard the guest just wrote (guest → host) must not be echoed
          // straight back: the two directions would bounce the same text.
          if crate::commands::clipboard::is_suppressed(seq) {
            continue;
          }
          // Clipboard reads are blocking Win32 calls with retries; keep them
          // off the async workers.
          let text =
            match tokio::task::spawn_blocking(crate::commands::clipboard::read_text_blocking).await
            {
              Ok(Ok(text)) => text,
              _ => continue,
            };
          if text.is_empty() {
            continue;
          }
          // A dropped receiver means the agent task is gone (no port channel, or
          // the session ended): stop watching instead of queueing forever.
          if clipboard_tx.send(SpicePortMsg::Grab { text }).is_err() {
            break;
          }
        }
      });
    }
    // Audio playback: the server streams raw PCM (our link message advertises
    // no audio codecs), so the sink opens for the announced format and is fed
    // the DATA payloads. The guest's volume/mute become a sample gain; STOP
    // closes the device. Unsupported formats/codecs are reported through the
    // tab diagnostics instead of failing the session.
    if let Some(mut playback) = reader.take_playback_channel() {
      let app_audio = app.clone();
      tauri::async_runtime::spawn(async move {
        use crate::spice_client::{
          parse_playback_mute, parse_playback_start, parse_playback_volume, MSG_PLAYBACK_DATA,
          MSG_PLAYBACK_MODE, MSG_PLAYBACK_MUTE, MSG_PLAYBACK_START, MSG_PLAYBACK_STOP,
          MSG_PLAYBACK_VOLUME, PLAYBACK_FORMAT_S16,
        };
        let mut sink: Option<crate::spice_audio::AudioSink> = None;
        let mut volume: u16 = 65_535;
        let mut muted = false;
        loop {
          let (msg_type, payload) = match playback.read_msg().await {
            Ok(msg) => msg,
            Err(e) => {
              eprintln!("[spice] tab {tab_id_u32} playback channel: {e}");
              break;
            }
          };
          match msg_type {
            MSG_PLAYBACK_START => {
              let Some((channels, format, rate)) = parse_playback_start(&payload) else {
                continue;
              };
              sink = None;
              if format != PLAYBACK_FORMAT_S16 {
                spice_diag(
                  &app_audio,
                  tab_id_u32,
                  format!("audio format {format} is not S16 — sound disabled"),
                );
                continue;
              }
              match crate::spice_audio::AudioSink::start(channels, rate) {
                Ok(s) => {
                  s.set_gain(if muted { 0 } else { volume });
                  spice_diag(
                    &app_audio,
                    tab_id_u32,
                    format!("audio playback {channels} ch @ {rate} Hz"),
                  );
                  sink = Some(s);
                }
                Err(e) => {
                  spice_diag(&app_audio, tab_id_u32, format!("audio unavailable: {e}"));
                }
              }
            }
            MSG_PLAYBACK_DATA => {
              // u32 multimedia time, then interleaved S16 frames.
              if payload.len() > 4 {
                if let Some(s) = &sink {
                  s.push(payload[4..].to_vec());
                }
              }
            }
            MSG_PLAYBACK_VOLUME => {
              if let Some(v) = parse_playback_volume(&payload) {
                volume = v;
                if let Some(s) = &sink {
                  s.set_gain(if muted { 0 } else { volume });
                }
              }
            }
            MSG_PLAYBACK_MUTE => {
              muted = parse_playback_mute(&payload);
              if let Some(s) = &sink {
                s.set_gain(if muted { 0 } else { volume });
              }
            }
            MSG_PLAYBACK_STOP => sink = None,
            MSG_PLAYBACK_MODE => {
              // Mode 1 is raw PCM; OPUS/CELT would need a decoder we do not
              // ship, so the sink stays silent until the next START.
              let mode = payload
                .get(4..8)
                .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
                .unwrap_or(0);
              if mode != 1 {
                sink = None;
                spice_diag(
                  &app_audio,
                  tab_id_u32,
                  format!("audio codec {mode} is not supported — sound disabled"),
                );
              }
            }
            _ => {}
          }
        }
      });
    }
    // Shared folder: the webdav channel carries raw HTTP bytes from the
    // guest's spice-webdavd; answer them from the configured directory. The
    // channel is drained even without a folder, so a guest daemon talking into
    // an unread socket cannot wedge the server's channel thread.
    if let Some(mut webdav) = reader.take_webdav_channel() {
      let app_dav = app.clone();
      tauri::async_runtime::spawn(async move {
        use crate::spice_client::{MSGC_SPICEVMC_DATA, MSG_SPICEVMC_DATA};
        let root = shared_folder
          .as_deref()
          .map(str::trim)
          .filter(|s| !s.is_empty())
          .map(std::path::PathBuf::from);
        let mut server = match root {
          Some(root) if crate::spice_webdav::is_shareable_dir(&root) => {
            spice_diag(
              &app_dav,
              tab_id_u32,
              format!("shared folder: {}", root.display()),
            );
            Some(crate::spice_webdav::WebDavServer::new(root))
          }
          Some(root) => {
            spice_diag(
              &app_dav,
              tab_id_u32,
              format!("shared folder '{}' is not a directory", root.display()),
            );
            None
          }
          None => None,
        };
        loop {
          let (msg_type, payload) = match webdav.read_msg().await {
            Ok(msg) => msg,
            Err(e) => {
              eprintln!("[spice] tab {tab_id_u32} webdav channel: {e}");
              break;
            }
          };
          if msg_type != MSG_SPICEVMC_DATA {
            continue;
          }
          let Some(server) = server.as_mut() else {
            continue;
          };
          for response in server.feed(&payload) {
            for chunk in response.chunks(64 * 1024) {
              if let Err(e) = webdav.write_msg(MSGC_SPICEVMC_DATA, chunk).await {
                eprintln!("[spice] tab {tab_id_u32} webdav send: {e}");
                return;
              }
            }
          }
        }
      });
    }

    // USB redirection: the usbredir channel carries usb-redir packets, and a
    // dedicated thread owns libusb. Optional — a VM without a redirection
    // device has no such channel, and the canvas disables its USB button.
    if let Some(mut usb_channel) = reader.take_usbredir_channel() {
      let usb_out_state = usb_state.clone();
      let usb_available_task = usb_available.clone();
      let usb_cmd_task = usb_cmd.clone();
      tauri::async_runtime::spawn(async move {
        let (out_tx, mut out_rx) = tokio::sync::mpsc::unbounded_channel::<Vec<u8>>();
        let worker = crate::spice_usb::spawn_worker(out_tx.clone(), usb_out_state.clone());
        if let Ok(mut slot) = usb_cmd_task.lock() {
          *slot = Some(worker.cmd.clone());
        }
        usb_available_task.store(true, Ordering::Relaxed);
        let _ = out_tx.send(crate::spice_usb::hello_packet());
        let mut parser = crate::spice_usb::Parser::new();
        let mut usb_stop = usb_stop_rx;
        'session: loop {
          tokio::select! {
            _ = usb_stop.changed() => break,
            msg = usb_channel.read_msg() => {
              let (msg_type, payload) = match msg {
                Ok(msg) => msg,
                Err(e) => {
                  eprintln!("[spice] tab {tab_id_u32} usbredir channel: {e}");
                  break;
                }
              };
              if msg_type != crate::spice_client::MSG_SPICEVMC_DATA {
                continue;
              }
              for event in parser.feed(&payload) {
                let cmd = match event {
                  crate::spice_usb::ParserEvent::Hello { caps } => {
                    crate::spice_usb::UsbCommand::PeerCaps(caps)
                  }
                  crate::spice_usb::ParserEvent::Message(m) => {
                    crate::spice_usb::UsbCommand::Guest(m)
                  }
                };
                if worker.cmd.send(cmd).is_err() {
                  break 'session;
                }
              }
              // Flush replies collected while parsing before reading again.
              while let Ok(packet) = out_rx.try_recv() {
                if !write_usbredir(&mut usb_channel, &packet).await {
                  break 'session;
                }
              }
            }
            Some(packet) = out_rx.recv() => {
              if !write_usbredir(&mut usb_channel, &packet).await {
                break;
              }
            }
          }
        }
        usb_available_task.store(false, Ordering::Relaxed);
        if let Ok(mut slot) = usb_cmd_task.lock() {
          *slot = None;
        }
        if let Ok(mut st) = usb_out_state.lock() {
          *st = crate::spice_usb::UsbRedirectState::default();
        }
        let _ = worker.cmd.send(crate::spice_usb::UsbCommand::Shutdown);
      });
    }

    // Smartcard redirection: the client is the VSC "Client" (card owner) —
    // announce the host's PC/SC readers, send ATRs and answer APDUs. Off
    // unless the connection enables it, matching spice-gtk's session option.
    let smartcard_channel = reader.take_smartcard_channel();
    if !smartcard {
      // Sharing is off: drop the channel's socket instead of keeping an idle
      // connection to the VM alive for the whole session.
      drop(smartcard_channel);
    } else if let Some(mut sc_channel) = smartcard_channel {
      let app_sc = app.clone();
      tauri::async_runtime::spawn(async move {
        use crate::spice_smartcard::{
          parse_vsc, vsc_packet, ScCommand, ScEvent, POLL_INTERVAL, READER_NO_CARD,
          UNDEFINED_READER_ID, VSC_APDU, VSC_ATR, VSC_CARD_REMOVE, VSC_ERROR, VSC_FLUSH,
          VSC_FLUSH_COMPLETE, VSC_INIT, VSC_READER_ADD, VSC_READER_REMOVE,
        };
        use std::collections::{HashMap, VecDeque};
        let worker = crate::spice_smartcard::spawn_worker();
        let (list_tx, list_rx) = tokio::sync::oneshot::channel();
        if worker.cmd.send(ScCommand::List(list_tx)).is_err() {
          return;
        }
        let readers = list_rx.await.unwrap_or_default();
        if readers.is_empty() {
          spice_diag(
            &app_sc,
            tab_id_u32,
            "smartcard: no host readers found".to_string(),
          );
          let _ = worker.cmd.send(ScCommand::Shutdown);
          return;
        }
        spice_diag(
          &app_sc,
          tab_id_u32,
          format!("smartcard: sharing {} reader(s)", readers.len()),
        );
        let mut pending: VecDeque<String> = readers.into_iter().collect();
        let mut add_reader: Option<String> = None;
        let mut ids: HashMap<u32, String> = HashMap::new();
        let mut reader_ids: HashMap<String, u32> = HashMap::new();
        let mut atrs: HashMap<String, Vec<u8>> = HashMap::new();
        let mut poll = tokio::time::interval(POLL_INTERVAL);
        loop {
          if add_reader.is_none() {
            if let Some(reader) = pending.pop_front() {
              let packet = vsc_packet(VSC_READER_ADD, UNDEFINED_READER_ID, reader.as_bytes());
              if sc_channel
                .write_msg(crate::spice_client::MSGC_SMARTCARD_DATA, &packet)
                .await
                .is_err()
              {
                break;
              }
              add_reader = Some(reader);
            }
          }
          tokio::select! {
            msg = sc_channel.read_msg() => {
              let (msg_type, payload) = match msg {
                Ok(msg) => msg,
                Err(e) => {
                  eprintln!("[spice] tab {tab_id_u32} smartcard channel: {e}");
                  break;
                }
              };
              if msg_type != crate::spice_client::MSG_SMARTCARD_DATA {
                continue;
              }
              let Some((vsc_type, reader_id, data)) = parse_vsc(&payload) else {
                continue;
              };
              match vsc_type {
                VSC_ERROR => {
                  // Ack of the in-flight ReaderAdd: the guest allocates the id.
                  let Some(reader) = add_reader.take() else { continue };
                  let code = data
                    .get(0..4)
                    .map(|bytes| u32::from_le_bytes(bytes.try_into().unwrap()))
                    .unwrap_or(0);
                  if code == 0 && reader_id != UNDEFINED_READER_ID {
                    ids.insert(reader_id, reader.clone());
                    reader_ids.insert(reader.clone(), reader_id);
                    if let Some(atr) = atrs.get(&reader) {
                      let packet = vsc_packet(VSC_ATR, reader_id, atr);
                      let _ = sc_channel
                        .write_msg(crate::spice_client::MSGC_SMARTCARD_DATA, &packet)
                        .await;
                    }
                  } else {
                    spice_diag(
                      &app_sc,
                      tab_id_u32,
                      format!("smartcard: reader '{reader}' refused (code {code})"),
                    );
                  }
                }
                VSC_APDU | VSC_INIT => {
                  let Some(reader) = ids.get(&reader_id).cloned() else {
                    continue;
                  };
                  let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
                  if worker
                    .cmd
                    .send(ScCommand::Transmit {
                      reader,
                      apdu: data.to_vec(),
                      reply: reply_tx,
                    })
                    .is_err()
                  {
                    break;
                  }
                  let answer = reply_rx.await.unwrap_or(Err(READER_NO_CARD));
                  let packet = match answer {
                    Ok(response) => vsc_packet(VSC_APDU, reader_id, &response),
                    Err(code) => vsc_packet(VSC_ERROR, reader_id, &code.to_le_bytes()),
                  };
                  if sc_channel
                    .write_msg(crate::spice_client::MSGC_SMARTCARD_DATA, &packet)
                    .await
                    .is_err()
                  {
                    break;
                  }
                }
                VSC_FLUSH => {
                  let packet = vsc_packet(VSC_FLUSH_COMPLETE, reader_id, &[]);
                  let _ = sc_channel
                    .write_msg(crate::spice_client::MSGC_SMARTCARD_DATA, &packet)
                    .await;
                }
                _ => {}
              }
            }
            _ = poll.tick() => {
              let (tx, rx) = tokio::sync::oneshot::channel();
              if worker.cmd.send(ScCommand::Poll(tx)).is_err() {
                break;
              }
              for event in rx.await.unwrap_or_default() {
                match event {
                  ScEvent::ReaderAdded { reader } => pending.push_back(reader),
                  ScEvent::ReaderGone { reader } => {
                    if let Some(id) = reader_ids.remove(&reader) {
                      ids.remove(&id);
                      let packet = vsc_packet(VSC_READER_REMOVE, id, &[]);
                      let _ = sc_channel
                        .write_msg(crate::spice_client::MSGC_SMARTCARD_DATA, &packet)
                        .await;
                    }
                    atrs.remove(&reader);
                  }
                  ScEvent::CardPresent { reader, atr } => {
                    atrs.insert(reader.clone(), atr.clone());
                    if let Some(id) = reader_ids.get(&reader) {
                      let packet = vsc_packet(VSC_ATR, *id, &atr);
                      let _ = sc_channel
                        .write_msg(crate::spice_client::MSGC_SMARTCARD_DATA, &packet)
                        .await;
                    }
                  }
                  ScEvent::CardRemoved { reader } => {
                    atrs.remove(&reader);
                    if let Some(id) = reader_ids.get(&reader) {
                      let packet = vsc_packet(VSC_CARD_REMOVE, *id, &[]);
                      let _ = sc_channel
                        .write_msg(crate::spice_client::MSGC_SMARTCARD_DATA, &packet)
                        .await;
                    }
                  }
                }
              }
            }
          }
        }
        let _ = worker.cmd.send(ScCommand::Shutdown);
      });
    }

    // Recency of user input, shared between the pump and the display loop: a
    // half-open TCP link sends nothing back, so "input just went in but
    // nothing at all came out" is the only signal we have.
    let last_input = Arc::new(std::sync::atomic::AtomicU64::new(0));
    // Echo probe: the timestamp + code of the last key *down* we sent, cleared
    // again as soon as the guest paints anything. A text console answers every
    // keystroke with an echo, so the gap between the two log lines is exactly
    // "did it get there, and did anything come back".
    let key_at = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let key_code = Arc::new(std::sync::atomic::AtomicU32::new(0));

    // Input pump: awaits writes outside any select so a pointer event can
    // never cancel a packet halfway through the socket. The other branches
    // keep the inputs socket drained and answer SET_ACK / PING, and steer the
    // pointer toward the host target whenever the guest cursor moves.
    let pump_input = last_input.clone();
    let pump_key_at = key_at.clone();
    let pump_key_code = key_code.clone();
    tauri::async_runtime::spawn(async move {
      let cursor_notify = writer.cursor_notify_handle();
      loop {
        tokio::select! {
          msg = control_rx.recv() => match msg {
            Some(SpiceControlMsg::Key { code, down }) => {
              pump_input.store(now_ms(), Ordering::Relaxed);
              // Diagnostics: the only place where a lost keystroke can be seen
              // from our side. Quiet when sends succeed? No — keep one line per
              // key so "does typing reach the backend at all" is answerable
              // from the dev console without a debugger.
              match writer.send_key(code, down).await {
                Ok(()) => {
                  eprintln!("[spice] tab {tab_id_u32} key code=0x{code:03x} down={down}");
                  if down {
                    pump_key_code.store(code, Ordering::Relaxed);
                    pump_key_at.store(now_ms(), Ordering::Relaxed);
                  }
                }
                Err(e) => eprintln!("[spice] tab {tab_id_u32} key send FAILED: {e}"),
              }
            }
            Some(SpiceControlMsg::MousePosition { x, y }) => {
              pump_input.store(now_ms(), Ordering::Relaxed);
              if let Err(e) = writer.send_mouse_position(x, y).await {
                eprintln!("[spice] tab {tab_id_u32} mouse position FAILED: {e}");
              }
            }
            Some(SpiceControlMsg::MouseButton { button, down }) => {
              pump_input.store(now_ms(), Ordering::Relaxed);
              if let Err(e) = writer.send_mouse_button(button, down).await {
                eprintln!("[spice] tab {tab_id_u32} mouse button FAILED: {e}");
              }
            }
            Some(SpiceControlMsg::TypeText { text }) => {
              pump_input.store(now_ms(), Ordering::Relaxed);
              if let Err(e) = writer.type_text(&text).await {
                eprintln!("[spice] tab {tab_id_u32} type text FAILED: {e}");
              }
            }
            None => break,
          },
          res = writer.read_and_handle() => {
            if let Err(e) = res {
              eprintln!("[spice] tab {tab_id_u32} inputs channel: {e}");
              break;
            }
          }
          _ = cursor_notify.notified() => {
            if let Err(e) = writer.step_toward_target().await {
              eprintln!("[spice] tab {tab_id_u32} mouse step FAILED: {e}");
            }
          }
        }
      }
    });

    // Dirty accumulation + coalesced publishing. Draw messages arrive in
    // bursts; publishing each one separately meant cloning the whole
    // framebuffer hundreds of times a second. Instead: accumulate what was
    // touched, publish one delta per ~10 ms, and let the ring refuse a delta
    // while the previous one is untaken (so no pixels are ever lost).
    // The pointer is NOT painted into these frames — the frontend draws it as
    // an overlay from `poll_cursor`, so pointer motion costs no frame traffic.
    let mut dirty: Option<UpdateRect> = None;
    let mut last_pub_dims: Option<(u32, u32)> = None;
    let mut next_tick = tokio::time::Instant::now();
    let mut first_frame = true;
    // Half-open detection: a dropped TCP link without an RST delivers nothing
    // and never errors. If recent input produced no traffic at all for a while,
    // the tab is almost certainly wedged — tell the UI (yellow dot) so the user
    // is not left guessing at a frozen picture.
    let mut last_rx = tokio::time::Instant::now();
    let mut suspect = false;
    let mut watchdog = tokio::time::interval(std::time::Duration::from_secs(5));
    // Faster companion to the watchdog: reports a keystroke that produced no
    // paint at all, which is the one case that needs saying out loud.
    let mut echo_check = tokio::time::interval(std::time::Duration::from_millis(400));
    loop {
      tokio::select! {
        _ = &mut shutdown_rx => break,
        _ = watchdog.tick() => {
          let input_ts = last_input.load(Ordering::Relaxed);
          let input_recent = input_ts != 0 && now_ms().saturating_sub(input_ts) < 8_000;
          if input_recent && last_rx.elapsed() > std::time::Duration::from_secs(12) && !suspect {
            suspect = true;
            spice_diag(&app, tab_id_u32, "no response to recent input — suspect (half-open?)");
            let _ = app.emit(
              "connection-suspect",
              serde_json::json!({ "tabId": tab_id_u32 as u64 }),
            );
          }
        }
        _ = echo_check.tick() => {
          let at = key_at.load(Ordering::Relaxed);
          if at != 0 && now_ms().saturating_sub(at) > 2_000 {
            key_at.store(0, Ordering::Relaxed);
            echo_missing.store(true, Ordering::Relaxed);
            eprintln!(
              "[spice] tab {tab_id_u32} no paint 2s after key 0x{:03x} — the guest never \
               reacted (key not applied? try pressing Shift and watch for a modifiers line)",
              key_code.load(Ordering::Relaxed)
            );
          }
        }
        result = reader.poll_display(&mut full_frame) => {
          match result {
            Ok(Some(rect)) => {
              // Any display message — even one that paints nothing — proves the
              // link is alive.
              last_rx = tokio::time::Instant::now();
              suspect = false;
              // Echo probe: this paint is the guest reacting to the last key.
              echo_missing.store(false, Ordering::Relaxed);
              let at = key_at.swap(0, Ordering::Relaxed);
              if at != 0 {
                eprintln!(
                  "[spice] tab {tab_id_u32} echo {} ms after key 0x{:03x} ({}x{} at {},{} \
                   — input and display both work)",
                  now_ms().saturating_sub(at),
                  key_code.load(Ordering::Relaxed),
                  rect.w,
                  rect.h,
                  rect.x,
                  rect.y
                );
              }
              dirty = Some(dirty.map_or(rect, |d| d.union(&rect)));
            }
            Ok(None) => {
              last_rx = tokio::time::Instant::now();
              suspect = false;
            }
            Err(e) => {
              spice_diag(&app, tab_id_u32, format!("display error: {e}"));
              let _ = app.emit(
                "connection-closed",
                serde_json::json!({
                  "tabId": tab_id_u32 as u64,
                  "reason": "spice-error",
                  "message": e,
                }),
              );
              break;
            }
          }
          // Whatever the client had to skip is the best explanation for a
          // picture that stopped updating; the canvas shows these lines while
          // the echo probe reports a stalled console.
          if let Some(note) = reader.take_skip_note() {
            spice_diag(&app, tab_id_u32, note);
          }
          // The head layout can arrive (and change) at any time; the canvas
          // mirrors it into a screen picker. QXL multi-head keeps one surface,
          // with each head a viewport into the combined desktop.
          if let Some(screens) = reader.take_monitors() {
            spice_diag(
              &app,
              tab_id_u32,
              format!("monitors: {} head(s)", screens.len()),
            );
            if let Some(state) = app.try_state::<AppState>() {
              if let Ok(mut map) = state.spice_screens.lock() {
                map.insert(tab_id_u32, screens);
              }
            }
          }
        }
        _ = tokio::time::sleep_until(next_tick), if dirty.is_some() => {
          next_tick = tokio::time::Instant::now() + std::time::Duration::from_millis(10);
          let dims = (full_frame.width, full_frame.height);
          // A new framebuffer size forces a whole-surface publish so the
          // consumer resizes its canvas with a complete image.
          let whole = last_pub_dims != Some(dims);
          let Some(rect) = (if whole {
            Some(UpdateRect { x: 0, y: 0, w: dims.0, h: dims.1 })
          } else {
            dirty.take()
          }) else {
            continue;
          };
          if whole {
            dirty = None;
            last_pub_dims = Some(dims);
          }
          let pixels = full_frame.region_rgba(rect);
          let mut published = false;
          if let Some(state) = app.try_state::<AppState>() {
            let mut rings = state.video_frames.lock().unwrap();
            if let Some(ring) = rings.get_mut(&tab_id_u32) {
              published = if whole {
                ring.publish(dims.0, dims.1, rect, pixels, true)
              } else {
                ring.publish_delta(&full_frame, rect, pixels)
              };
            }
          }
          if !published {
            // The consumer has not taken the previous update yet: keep this
            // rectangle for the next tick instead of losing its pixels.
            dirty = Some(dirty.map_or(rect, |d| d.union(&rect)));
            if whole {
              // Force the whole-surface publish to retry next tick.
              last_pub_dims = None;
            }
          } else if first_frame {
            first_frame = false;
            spice_diag(&app, tab_id_u32, "first frame pushed");
          }
        }
      }
    }

    // Teardown guarded by session id so a reconnect keeps its own state.
    if let Some(state) = app.try_state::<AppState>() {
      let mut sessions = state.spice_sessions.lock().unwrap();
      let remove = matches!(sessions.get(&tab_id_u32), Some(s) if s.session_id == session_id_task);
      if remove {
        sessions.remove(&tab_id_u32);
        drop(sessions);
        {
          let mut rings = state.video_frames.lock().unwrap();
          rings.remove(&tab_id_u32);
        }
        if let Ok(mut screens) = state.spice_screens.lock() {
          screens.remove(&tab_id_u32);
        }
      }
    }
    let _ = usb_stop_tx.send(true);
  });

  Ok(ConnectResult {
    status: "connected".to_string(),
    tab_id,
  })
}

/// Queue a key event (legacy PC scancode; extended keys carry `0x100`).
/// One frontend input event, in the order the user produced it.
///
/// The canvas batches everything it collected within one animation frame into
/// a single `spice_input` call: pointer motion is the hot path (hundreds of
/// events a second), and one IPC round trip per event dominated the input
/// cost. Pointer positions inside a batch are already coalesced — only the
/// newest one is meaningful — while keys and buttons keep their exact order.
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum SpiceInputEvent {
  /// Absolute pointer position, in framebuffer pixels.
  Move { x: u32, y: u32 },
  /// 0 left / 1 middle / 2 right / 3 wheel-up / 4 wheel-down.
  Button { button: u8, down: bool },
  /// Legacy PC scancode (extended keys carry `0x100`).
  Key { code: u32, down: bool },
}

/// Apply one frame's worth of input events, in order.
///
/// An unknown tab is not an error: the canvas can emit a final batch while the
/// session is being torn down, and dropping it is the correct outcome.
#[tauri::command]
pub async fn spice_input(
  state: tauri::State<'_, AppState>,
  tab_id: u32,
  events: Vec<SpiceInputEvent>,
) -> Result<bool, String> {
  let sessions = state.spice_sessions.lock().map_err(|e| e.to_string())?;
  let Some(session) = sessions.get(&tab_id) else {
    // Diagnostics: the input path has three links (frontend → this command →
    // the pump → the server). The first few dropped batches per tab answer
    // "did anything reach the backend at all" from the dev console.
    eprintln!(
      "[spice] tab {tab_id} {} input event(s) DROPPED: no session",
      events.len()
    );
    return Ok(false);
  };
  if session.mouse_samples.fetch_add(1, Ordering::Relaxed) < 5 {
    eprintln!(
      "[spice] tab {tab_id} input batch: {} event(s)",
      events.len()
    );
  }
  for event in events {
    let msg = match event {
      SpiceInputEvent::Move { x, y } => SpiceControlMsg::MousePosition { x, y },
      SpiceInputEvent::Button { button, down } => SpiceControlMsg::MouseButton { button, down },
      SpiceInputEvent::Key { code, down } => SpiceControlMsg::Key { code, down },
    };
    if session.control_tx.send(msg).is_err() {
      return Ok(false);
    }
  }
  Ok(true)
}

/// Paste `text` into a SPICE session.
///
/// The canvas swallows the physical Ctrl+V and calls this, so the whole paste
/// is ours to drive:
///
/// - VDagent available: announce the grab, give the guest a moment to apply it,
///   then press Ctrl+V inside the guest — its own clipboard now holds the text.
/// - No agent (the usual case for a VM without `spice-vdagent`): type the text
///   as scancodes. No Ctrl+V is sent at all, which is what used to turn the
///   characters into `Ctrl+<key>` combinations.
#[tauri::command]
pub async fn spice_paste_text(
  state: tauri::State<'_, AppState>,
  tab_id: u32,
  text: String,
) -> Result<bool, String> {
  // The choice between the two paths is invisible from the UI (both look like
  // "nothing happened"), so it is logged: the typing fallback cannot carry
  // non-ASCII, and a grab the guest never requests is the other silent half.
  let chars = text.chars().count();
  let (control_tx, port_tx, agent_available) = {
    let sessions = state.spice_sessions.lock().map_err(|e| e.to_string())?;
    let Some(session) = sessions.get(&tab_id) else {
      eprintln!("[spice] tab {tab_id} paste DROPPED: no session");
      return Ok(false);
    };
    (
      session.control_tx.clone(),
      session.port_control_tx.clone(),
      session.agent_available.load(Ordering::Relaxed),
    )
  };

  if !agent_available {
    eprintln!("[spice] tab {tab_id} paste via typed scancodes ({chars} chars, US layout only)");
    let sent = control_tx.send(SpiceControlMsg::TypeText { text }).is_ok();
    return Ok(sent);
  }

  eprintln!("[spice] tab {tab_id} paste via VDagent clipboard ({chars} chars)");
  // The 200 ms gap is the guest's agent updating its clipboard before the
  // paste shortcut reads it; without it the guest pastes the previous content.
  tauri::async_runtime::spawn(async move {
    if port_tx.send(SpicePortMsg::Grab { text }).is_err() {
      return;
    }
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    for (code, down) in [(0x1du32, true), (0x2f, true), (0x2f, false), (0x1d, false)] {
      if control_tx
        .send(SpiceControlMsg::Key { code, down })
        .is_err()
      {
        return;
      }
    }
  });
  Ok(true)
}

/// Fixed-size header of a `poll_spice_frame` response, little-endian
/// throughout; the frame's pixels, the pointer shape's pixels and finally the
/// head layout (when flagged) follow it back to back. A binary blob
/// (ArrayBuffer in JS) instead of JSON +base64: a 1920×1080 frame is 8.3 MB of
/// RGBA, which the serialized form inflated by a third and copied twice per
/// poll.
///
/// ```text
///   0  u32 magic "WSPF"     40  u32 frame_len (bytes)
///   4  u32 version          44  u32 flags (FLAG_* below)
///   8  u64 seq              48  u64 shape_seq
///  16  u32 x                56  u64 pos_seq
///  20  u32 y                64  i32 cursor x
///  24  u32 w                68  i32 cursor y
///  28  u32 h                72  u32 cursor w
///  32  u32 frame_w          76  u32 cursor h
///  36  u32 frame_h          80  i32 hot x
///                           84  i32 hot y
///                           88  u32 cursor_len (bytes)
/// ```
const SPICE_FRAME_MAGIC: u32 = 0x4650_5357; // "WSPF"
const SPICE_FRAME_VERSION: u32 = 1;
const SPICE_FRAME_HEADER: usize = 92;
/// A frame update is present (and `frame_len` bytes of pixels follow).
const SPICE_FRAME_FLAG_FRAME: u32 = 1 << 0;
/// The pointer moved or appeared since the caller's sequence numbers.
const SPICE_FRAME_FLAG_CURSOR: u32 = 1 << 1;
/// The pointer *shape* changed: `cursor_len` bytes of RGBA follow the frame.
const SPICE_FRAME_FLAG_CURSOR_SHAPE: u32 = 1 << 2;
/// The guest's VDagent is connected, so it can paste the host clipboard itself
/// (the session keeps it synced). The canvas shows its fallback paste button
/// only while this is clear — no extra IPC just to ask.
const SPICE_FRAME_FLAG_CLIPBOARD_AGENT: u32 = 1 << 3;
/// A keystroke went out and the guest painted nothing for two seconds. The
/// canvas says so: "no echo" and "frozen picture" are otherwise the same view.
const SPICE_FRAME_FLAG_NO_ECHO: u32 = 1 << 4;
/// The head layout rides along: after the cursor pixels, a u32 count and one
/// `(x, y, w, h)` u32 quadruple per head.
const SPICE_FRAME_FLAG_SCREENS: u32 = 1 << 5;

/// The pointer half of a response, copied out of the shared state.
struct CursorBlob {
  shape_seq: u64,
  pos_seq: u64,
  x: i32,
  y: i32,
  width: u32,
  height: u32,
  hot_x: i32,
  hot_y: i32,
  /// Pixels, only when the caller still has an older shape.
  rgba: Option<Vec<u8>>,
}

/// Pull the newest frame *and* the pointer state in one IPC.
///
/// This replaces the old `poll_video` + `poll_cursor` pair: the canvas used to
/// await both sequentially inside every animation frame, so a frame could not
/// be painted before two WebView round trips had completed. Returning raw bytes
/// also drops the base64 leg entirely.
#[tauri::command]
pub async fn poll_spice_frame(
  state: tauri::State<'_, AppState>,
  tab_id: u32,
  last_seq: u64,
  last_shape_seq: u64,
  last_pos_seq: u64,
) -> Result<tauri::ipc::Response, String> {
  // Only one lock is ever held at a time: the display task publishes into the
  // video ring while the cursor task updates the pointer, and neither of them
  // takes both, so the two reads must not nest either.
  let frame = {
    let mut rings = state.video_frames.lock().map_err(|e| e.to_string())?;
    rings
      .get_mut(&tab_id)
      .and_then(|ring| ring.pull_newest(last_seq))
  };

  let (cursor, clipboard_agent, no_echo) = {
    let sessions = state.spice_sessions.lock().map_err(|e| e.to_string())?;
    let Some(session) = sessions.get(&tab_id) else {
      return Ok(spice_blob(frame, None, false, false, None));
    };
    let agent = session.agent_available.load(Ordering::Relaxed);
    let stalled = session.echo_missing.load(Ordering::Relaxed);
    let st = session.cursor.lock().map_err(|e| e.to_string())?;
    // Nothing to draw before the server has reported both a position and a
    // shape; and nothing changed since the caller's last poll means nothing to
    // send — the overlay would otherwise repaint identically every frame.
    if !st.pos_known
      || st.image.is_none()
      || (st.shape_seq == last_shape_seq && st.pos_seq == last_pos_seq)
    {
      return Ok(spice_blob(frame, None, agent, stalled, None));
    }
    let img = st.image.as_ref().unwrap();
    (
      Some(CursorBlob {
        shape_seq: st.shape_seq,
        pos_seq: st.pos_seq,
        x: st.x,
        y: st.y,
        width: img.width as u32,
        height: img.height as u32,
        hot_x: img.hot_x,
        hot_y: img.hot_y,
        rgba: (st.shape_seq != last_shape_seq).then(|| img.rgba.clone()),
      }),
      agent,
      stalled,
    )
  };
  let screens = state
    .spice_screens
    .lock()
    .ok()
    .and_then(|map| map.get(&tab_id).cloned())
    .filter(|list| !list.is_empty());
  Ok(spice_blob(frame, cursor, clipboard_agent, no_echo, screens))
}

/// Assemble the header + pixels response.
fn spice_blob(
  frame: Option<crate::vnc_rfb::PendingFrame>,
  cursor: Option<CursorBlob>,
  clipboard_agent: bool,
  no_echo: bool,
  screens: Option<Vec<crate::vnc_rfb::ScreenRect>>,
) -> tauri::ipc::Response {
  let frame_len = frame.as_ref().map_or(0, |f| f.rgba.len());
  let cursor_len = cursor
    .as_ref()
    .map_or(0, |c| c.rgba.as_ref().map_or(0, |r| r.len()));
  let screens = screens.unwrap_or_default();

  let mut head = [0u8; SPICE_FRAME_HEADER];
  let mut flags = 0u32;
  if clipboard_agent {
    flags |= SPICE_FRAME_FLAG_CLIPBOARD_AGENT;
  }
  if no_echo {
    flags |= SPICE_FRAME_FLAG_NO_ECHO;
  }
  if !screens.is_empty() {
    flags |= SPICE_FRAME_FLAG_SCREENS;
  }
  let mut seq = 0u64;
  let (mut x, mut y, mut w, mut h, mut frame_w, mut frame_h) = (0u32, 0u32, 0u32, 0u32, 0u32, 0u32);
  if let Some(f) = &frame {
    flags |= SPICE_FRAME_FLAG_FRAME;
    seq = f.seq;
    x = f.rect.x;
    y = f.rect.y;
    w = f.rect.w;
    h = f.rect.h;
    frame_w = f.frame_width;
    frame_h = f.frame_height;
  }
  let (mut shape_seq, mut pos_seq) = (0u64, 0u64);
  let (mut cx, mut cy, mut cw, mut ch, mut hot_x, mut hot_y) = (0i32, 0i32, 0u32, 0u32, 0i32, 0i32);
  if let Some(c) = &cursor {
    flags |= SPICE_FRAME_FLAG_CURSOR;
    if c.rgba.is_some() {
      flags |= SPICE_FRAME_FLAG_CURSOR_SHAPE;
    }
    shape_seq = c.shape_seq;
    pos_seq = c.pos_seq;
    cx = c.x;
    cy = c.y;
    cw = c.width;
    ch = c.height;
    hot_x = c.hot_x;
    hot_y = c.hot_y;
  }

  head[0..4].copy_from_slice(&SPICE_FRAME_MAGIC.to_le_bytes());
  head[4..8].copy_from_slice(&SPICE_FRAME_VERSION.to_le_bytes());
  head[8..16].copy_from_slice(&seq.to_le_bytes());
  head[16..20].copy_from_slice(&x.to_le_bytes());
  head[20..24].copy_from_slice(&y.to_le_bytes());
  head[24..28].copy_from_slice(&w.to_le_bytes());
  head[28..32].copy_from_slice(&h.to_le_bytes());
  head[32..36].copy_from_slice(&frame_w.to_le_bytes());
  head[36..40].copy_from_slice(&frame_h.to_le_bytes());
  head[40..44].copy_from_slice(&(frame_len as u32).to_le_bytes());
  head[44..48].copy_from_slice(&flags.to_le_bytes());
  head[48..56].copy_from_slice(&shape_seq.to_le_bytes());
  head[56..64].copy_from_slice(&pos_seq.to_le_bytes());
  head[64..68].copy_from_slice(&cx.to_le_bytes());
  head[68..72].copy_from_slice(&cy.to_le_bytes());
  head[72..76].copy_from_slice(&cw.to_le_bytes());
  head[76..80].copy_from_slice(&ch.to_le_bytes());
  head[80..84].copy_from_slice(&hot_x.to_le_bytes());
  head[84..88].copy_from_slice(&hot_y.to_le_bytes());
  head[88..92].copy_from_slice(&(cursor_len as u32).to_le_bytes());

  let mut out =
    Vec::with_capacity(SPICE_FRAME_HEADER + frame_len + cursor_len + 4 + screens.len() * 16);
  out.extend_from_slice(&head);
  if let Some(f) = frame {
    out.extend_from_slice(&f.rgba);
  }
  if let Some(c) = cursor {
    if let Some(pixels) = c.rgba {
      out.extend_from_slice(&pixels);
    }
  }
  if !screens.is_empty() {
    out.extend_from_slice(&(screens.len() as u32).to_le_bytes());
    for s in &screens {
      for n in [s.x, s.y, s.width, s.height] {
        out.extend_from_slice(&n.to_le_bytes());
      }
    }
  }
  tauri::ipc::Response::new(out)
}

/// Close a SPICE session from the frontend.
///
/// A remount (the pane's portal losing and regaining its destination) closes
/// and reopens the session on the same tab, so the teardown must only touch
/// the session it asked to stop — deleting the entries unconditionally would
/// strip the *fresh* session of its frame ring and input channel, leaving the
/// tab stuck on "connecting" with every keystroke silently dropped.
#[tauri::command]
pub async fn close_spice(state: tauri::State<'_, AppState>, tab_id: u32) -> Result<(), String> {
  let closed_session_id = {
    let mut sessions = state.spice_sessions.lock().map_err(|e| e.to_string())?;
    match sessions.get_mut(&tab_id) {
      Some(old) => {
        if let Some(tx) = old.shutdown_tx.take() {
          let _ = tx.send(());
        }
        old.session_id
      }
      // Nothing to close yet (or already gone): a newer connect may be in
      // flight, so leave the maps alone and let its own task own them.
      None => return Ok(()),
    }
  };
  tokio::time::sleep(std::time::Duration::from_millis(50)).await;
  let removed = {
    let mut sessions = state.spice_sessions.lock().map_err(|e| e.to_string())?;
    if matches!(sessions.get(&tab_id), Some(s) if s.session_id == closed_session_id) {
      sessions.remove(&tab_id);
      true
    } else {
      false
    }
  };
  if removed {
    {
      let mut rings = state.video_frames.lock().map_err(|e| e.to_string())?;
      rings.remove(&tab_id);
    }
    if let Ok(mut screens) = state.spice_screens.lock() {
      screens.remove(&tab_id);
    }
  }
  Ok(())
}

/// Host USB devices available for redirection (libusb enumeration is blocking).
#[tauri::command]
pub async fn spice_usb_list() -> Result<Vec<crate::spice_usb::UsbDeviceInfo>, String> {
  tokio::task::spawn_blocking(crate::spice_usb::list_devices)
    .await
    .map_err(|e| e.to_string())?
}

/// Snapshot for the canvas USB dialog.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpiceUsbSnapshot {
  pub available: bool,
  pub device: Option<crate::spice_usb::UsbDeviceInfo>,
  pub error: Option<String>,
}

#[tauri::command]
pub fn spice_usb_state(
  state: tauri::State<'_, AppState>,
  tab_id: u32,
) -> Result<SpiceUsbSnapshot, String> {
  let sessions = state.spice_sessions.lock().map_err(|e| e.to_string())?;
  let Some(session) = sessions.get(&tab_id) else {
    return Ok(SpiceUsbSnapshot {
      available: false,
      device: None,
      error: None,
    });
  };
  let available = session.usb_available.load(Ordering::Relaxed);
  let st = session.usb_state.lock().map_err(|e| e.to_string())?.clone();
  Ok(SpiceUsbSnapshot {
    available,
    device: st.device,
    error: st.error,
  })
}

fn send_usb_command(
  state: &AppState,
  tab_id: u32,
  cmd: crate::spice_usb::UsbCommand,
) -> Result<(), String> {
  let sessions = state.spice_sessions.lock().map_err(|e| e.to_string())?;
  let Some(session) = sessions.get(&tab_id) else {
    return Err("SPICE session is not open".to_string());
  };
  if !session.usb_available.load(Ordering::Relaxed) {
    return Err("This VM does not expose USB redirection".to_string());
  }
  let sender = session.usb_cmd.lock().map_err(|e| e.to_string())?.clone();
  let Some(sender) = sender else {
    return Err("USB redirection is still starting".to_string());
  };
  sender
    .send(cmd)
    .map_err(|_| "USB redirection stopped".to_string())
}

#[tauri::command]
pub fn spice_usb_attach(
  state: tauri::State<'_, AppState>,
  tab_id: u32,
  bus: u8,
  address: u8,
) -> Result<(), String> {
  send_usb_command(
    state.inner(),
    tab_id,
    crate::spice_usb::UsbCommand::Attach { bus, address },
  )
}

#[tauri::command]
pub fn spice_usb_detach(state: tauri::State<'_, AppState>, tab_id: u32) -> Result<(), String> {
  send_usb_command(state.inner(), tab_id, crate::spice_usb::UsbCommand::Detach)
}

#[cfg(test)]
mod spice_input_tests {
  use super::SpiceInputEvent;

  /// The exact payload the canvas sends: an ordered batch tagged by `kind`.
  /// Nothing else exercises this contract — the e2e canvas runs against the
  /// mocked backend — so a rename here would otherwise only show up at runtime
  /// as "typing does nothing".
  #[test]
  fn a_canvas_batch_decodes_in_order() {
    let events: Vec<SpiceInputEvent> = serde_json::from_str(
      r#"[
        {"kind":"move","x":3,"y":4},
        {"kind":"button","button":0,"down":true},
        {"kind":"button","button":0,"down":false},
        {"kind":"key","code":30,"down":true},
        {"kind":"key","code":30,"down":false}
      ]"#,
    )
    .expect("the canvas payload must decode");
    assert_eq!(events.len(), 5);
    assert!(matches!(events[0], SpiceInputEvent::Move { x: 3, y: 4 }));
    assert!(matches!(
      events[1],
      SpiceInputEvent::Button {
        button: 0,
        down: true
      }
    ));
    assert!(matches!(
      events[2],
      SpiceInputEvent::Button {
        button: 0,
        down: false
      }
    ));
    assert!(matches!(
      events[3],
      SpiceInputEvent::Key {
        code: 30,
        down: true
      }
    ));
    assert!(matches!(
      events[4],
      SpiceInputEvent::Key {
        code: 30,
        down: false
      }
    ));
  }
}
