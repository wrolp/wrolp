//! Unified remote filesystem abstraction (P6).
//!
//! A [`RemoteFs`] performs file operations on a *target*: the tab's main SSH
//! connection, a secondary server reached via ProxyJump, or a Docker container
//! on the jump host. The frontend addresses a target with [`TargetRef`] and the
//! backend builds the appropriate implementation with [`build_fs`].

use russh::client::{self, Handle};
use russh::keys::key::PrivateKeyWithHashAlg;
use russh::keys::load_secret_key;
use russh_sftp::client::{Config, SftpSession};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::commands::expand_tilde;
use crate::docker_fs::{new_docker_fs, new_local_docker_fs};
use crate::ssh_session::{AppState, FileEntry, FileMeta, SshHandler, TargetAuth, TargetRef};

/// Unified remote filesystem interface implemented by every target type.
#[async_trait::async_trait]
pub trait RemoteFs: Send + Sync {
  async fn list_dir(&self, path: &str) -> Result<Vec<FileEntry>, String>;
  async fn metadata(&self, path: &str) -> Result<FileMeta, String>;
  async fn read_file(&self, path: &str) -> Result<Vec<u8>, String>;
  async fn write_file(&self, path: &str, data: &[u8]) -> Result<(), String>;
  async fn create_dir(&self, path: &str) -> Result<(), String>;
  async fn rename(&self, from: &str, to: &str) -> Result<(), String>;
  async fn remove_file(&self, path: &str) -> Result<(), String>;
  async fn remove_dir(&self, path: &str) -> Result<(), String>;
  async fn set_permissions(&self, _path: &str, _mode: u32) -> Result<(), String> {
    Err("Changing permissions is not supported on this target".into())
  }
}

/// Format a unix mtime (seconds) the same way the existing SFTP commands do.
fn fmt_mtime(t: std::io::Result<std::time::SystemTime>) -> String {
  t.ok()
    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
    .map(|d| d.as_secs().to_string())
    .unwrap_or_default()
}

/// Authenticate a freshly connected handle with password or public key.
async fn authenticate_handle(
  handle: &mut Handle<SshHandler>,
  username: &str,
  password: Option<&str>,
  key_path: Option<&str>,
  passphrase: Option<&str>,
) -> Result<(), String> {
  if let Some(pw) = password {
    if !handle
      .authenticate_password(username, pw)
      .await
      .map_err(|e| format!("Authentication error: {}", e))?
      .success()
    {
      return Err(format!("Authentication failed for user '{}'", username));
    }
  } else if let Some(kp) = key_path {
    let resolved = expand_tilde(kp);
    let key = load_secret_key(&resolved, passphrase)
      .map_err(|e| format!("Failed to load key '{}': {}", kp, e))?;
    if !handle
      .authenticate_publickey(username, PrivateKeyWithHashAlg::new(Arc::new(key), None))
      .await
      .map_err(|e| format!("Key authentication error: {}", e))?
      .success()
    {
      return Err("Key authentication failed".into());
    }
  } else {
    return Err("No credentials provided".into());
  }
  Ok(())
}

/// Open the SFTP subsystem on an authenticated handle and keep the handle alive.
/// The keepalive task waits on `sftp_close` — signalled by the connection's
/// handler when the SFTP channel closes — so it ends as soon as the [`SftpSession`]
/// is dropped, instead of pinning the handle (and its connection) forever.
async fn sftp_over_handle(
  handle: Handle<SshHandler>,
  sftp_close: Arc<tokio::sync::Notify>,
) -> Result<SftpSession, String> {
  let channel = handle
    .channel_open_session()
    .await
    .map_err(|e| format!("Failed to open SFTP channel: {}", e))?;
  channel
    .request_subsystem(true, "sftp")
    .await
    .map_err(|e| format!("Failed to request SFTP subsystem: {}", e))?;
  // Throughput over SFTP is RTT-bound: russh-sftp only pipelines up to
  // `max_concurrent_writes` in-flight write packets (each capped at the
  // server-advertised ~32 KiB via limits@openssh.com). Raising the write
  // concurrency keeps the SSH channel saturated instead of waiting a round
  // trip per packet. `max_packet_len` is intentionally left at the default
  // (256 KiB): some servers don't advertise limits and would reject larger
  // packets, which broke uploads.
  let sftp_cfg = Config {
    max_concurrent_writes: 48,
    ..Default::default()
  };
  let sftp = SftpSession::new_with_config(channel.into_stream(), sftp_cfg)
    .await
    .map_err(|e| format!("Failed to start SFTP session: {}", e))?;

  // Keep the SSH handle alive for the SFTP session's lifetime. Ends when the
  // SFTP channel closes (session dropped), so a finished session does not leave
  // a permanently-parked task + idle connection behind.
  tauri::async_runtime::spawn(async move {
    let _h = handle;
    sftp_close.notified().await;
  });

  Ok(sftp)
}

/// Establish a fresh direct SSH+SFTP connection for a tab's main session.
/// Mirrors the previous `open_sftp_session` behaviour (reconnect per operation,
/// honouring any switched SFTP user).
pub async fn open_session_sftp(
  state: &tauri::State<'_, AppState>,
  app: &tauri::AppHandle,
  tab_id: u32,
) -> Result<SftpSession, String> {
  let (config, switched_user) = {
    let mut sessions = state.sessions.lock().map_err(|e| e.to_string())?;
    let session = sessions.get_mut(&tab_id).ok_or("Session not found")?;
    // A borrowed identity expires while idle (and a one-shot grant is spent by
    // its first use) — this is the enforcement point, so it works even when the
    // panel is closed and the UI timer never fires.
    let switched = crate::ssh_session::take_switched_user(&mut session.switched_sftp_user);
    (session.config.clone(), switched)
  };

  let ssh_config = Arc::new(client::Config::default());
  let sftp_close = Arc::new(tokio::sync::Notify::new());
  let handler = SshHandler {
    app_handle: app.clone(),
    tab_id,
    session_id: None,
    is_sftp: true,
    // Auxiliary handler: no device record, no enforcement (see `SshHandler::host_key`).
    host_key: None,
    shell_channel_id: None,
    sftp_close_notify: Some(sftp_close.clone()),
    utf8_tail_out: Vec::new(),
    utf8_tail_err: Vec::new(),
  };
  let mut handle = client::connect(ssh_config, (config.host.as_str(), config.port), handler)
    .await
    .map_err(|e| format!("SFTP connect failed: {}", e))?;

  if let Some(ref su) = switched_user {
    authenticate_handle(&mut handle, &su.username, Some(&su.password), None, None).await?;
  } else {
    authenticate_handle(
      &mut handle,
      &config.username,
      config.password.as_deref(),
      config.key_path.as_deref(),
      config.passphrase.as_deref(),
    )
    .await?;
  }

  sftp_over_handle(handle, sftp_close).await
}

/// Prove that `username`/`password` is accepted before the caller stores it as
/// the switched SFTP user. Opens a throwaway SSH connection and drops it: the
/// alternative is what used to happen — the switch reports success and the typo
/// surfaces on the next file operation, when the user has no idea what changed.
pub async fn verify_sftp_credentials(
  app: &tauri::AppHandle,
  tab_id: u32,
  config: &crate::ssh_session::ConnectionConfig,
  username: &str,
  password: &str,
) -> Result<(), String> {
  let handler = SshHandler {
    app_handle: app.clone(),
    tab_id,
    session_id: None,
    is_sftp: true,
    // Auxiliary handler: no device record, no enforcement (see `SshHandler::host_key`).
    host_key: None,
    shell_channel_id: None,
    sftp_close_notify: None,
    utf8_tail_out: Vec::new(),
    utf8_tail_err: Vec::new(),
  };
  let ssh_config = Arc::new(client::Config::default());
  // Bounded: the switch happens on a click, and a wedged handshake must not
  // leave the panel sitting there with no answer.
  tokio::time::timeout(std::time::Duration::from_secs(20), async move {
    let mut handle = client::connect(ssh_config, (config.host.as_str(), config.port), handler)
      .await
      .map_err(|e| format!("Connection failed: {e}"))?;
    authenticate_handle(&mut handle, username, Some(password), None, None).await
  })
  .await
  .map_err(|_| "Timed out checking those credentials".to_string())?
}

/// Establish a nested SSH+SFTP connection through a jump host (ProxyJump).
/// Opens a direct-tcpip channel on the jump connection and runs a full SSH
/// handshake over it, then authenticates with the target's own credentials.
pub async fn open_jump_sftp(
  app: &tauri::AppHandle,
  jump: &Handle<SshHandler>,
  host: &str,
  port: u16,
  auth: &TargetAuth,
  tab_id: u32,
) -> Result<SftpSession, String> {
  if jump.is_closed() {
    return Err("Jump host connection is closed".into());
  }
  let channel = jump
    .channel_open_direct_tcpip(host, port as u32, "127.0.0.1", 0)
    .await
    .map_err(|e| {
      format!(
        "Failed to open direct-tcpip channel to {}:{}: {}",
        host, port, e
      )
    })?;
  let stream = channel.into_stream();

  let ssh_config = Arc::new(client::Config::default());
  let sftp_close = Arc::new(tokio::sync::Notify::new());
  let handler = SshHandler {
    app_handle: app.clone(),
    tab_id,
    session_id: None,
    is_sftp: true,
    // Auxiliary handler: no device record, no enforcement (see `SshHandler::host_key`).
    host_key: None,
    shell_channel_id: None,
    sftp_close_notify: Some(sftp_close.clone()),
    utf8_tail_out: Vec::new(),
    utf8_tail_err: Vec::new(),
  };
  let mut handle = client::connect_stream(ssh_config, stream, handler)
    .await
    .map_err(|e| format!("Nested SSH handshake to {}:{} failed: {}", host, port, e))?;

  authenticate_handle(
    &mut handle,
    &auth.username,
    auth.password.as_deref(),
    auth.key_path.as_deref(),
    auth.passphrase.as_deref(),
  )
  .await?;

  sftp_over_handle(handle, sftp_close).await
}

/// Open a direct-tcpip channel to `host:port` over a *fresh* SSH connection
/// built from a saved SSH connection config. This is the transport for
/// "VNC via tunnel": no local port is bound, the RFB bytes simply ride the
/// encrypted channel. The caller must keep the returned handle alive for as
/// long as the stream is in use — dropping it tears the connection down.
pub async fn open_via_ssh_tcp_channel(
  app: &tauri::AppHandle,
  config: &crate::ssh_session::ConnectionConfig,
  tab_id: u32,
  host: &str,
  port: u16,
) -> Result<(Handle<SshHandler>, russh::ChannelStream<russh::client::Msg>), String> {
  let handle = open_via_ssh_handle(app, config, tab_id).await?;
  let channel = open_ssh_direct_tcpip_channel(&handle, host, port).await?;
  Ok((handle, channel))
}

/// Open one `direct-tcpip` channel over an already-authenticated auxiliary
/// SSH handle. Multi-channel protocols (SPICE opens one TCP connection per
/// channel) call this once per channel on the same carrier session.
pub async fn open_ssh_direct_tcpip_channel(
  handle: &Handle<SshHandler>,
  host: &str,
  port: u16,
) -> Result<russh::ChannelStream<russh::client::Msg>, String> {
  handle
    .channel_open_direct_tcpip(host, port as u32, "127.0.0.1", 0)
    .await
    .map(|c| c.into_stream())
    .map_err(|e| format!("Tunnel channel to {}:{} failed: {}", host, port, e))
}

/// Authenticate a fresh SSH connection built from a saved SSH connection —
/// the carrier session for tunneled remote-display traffic (VNC / SPICE).
pub async fn open_via_ssh_handle(
  app: &tauri::AppHandle,
  config: &crate::ssh_session::ConnectionConfig,
  tab_id: u32,
) -> Result<Handle<SshHandler>, String> {
  let handler = SshHandler {
    app_handle: app.clone(),
    tab_id,
    session_id: None,
    is_sftp: true,
    // Auxiliary handler: no device record, no enforcement (see `SshHandler::host_key`).
    host_key: None,
    shell_channel_id: None,
    sftp_close_notify: None,
    utf8_tail_out: Vec::new(),
    utf8_tail_err: Vec::new(),
  };
  // Carrier session for tunneled VNC / SPICE channels. Every keystroke rides it
  // as a tiny write, so Nagle has to be off: russh defaults to `nodelay = false`,
  // and with the peer's delayed ACK a single key could wait up to 40 ms — which
  // on a text console (each character needs a visible echo) reads as "typing is
  // unresponsive".
  let mut ssh_config = client::Config::default();
  ssh_config.nodelay = true;
  let ssh_config = Arc::new(ssh_config);
  let mut handle = tokio::time::timeout(
    std::time::Duration::from_secs(20),
    client::connect(ssh_config, (config.host.as_str(), config.port), handler),
  )
  .await
  .map_err(|_| {
    format!(
      "Tunnel SSH connect to {}:{} timed out",
      config.host, config.port
    )
  })?
  .map_err(|e| {
    format!(
      "Tunnel SSH connect to {}:{} failed: {}",
      config.host, config.port, e
    )
  })?;

  authenticate_handle(
    &mut handle,
    &config.username,
    config.password.as_deref(),
    config.key_path.as_deref(),
    config.passphrase.as_deref(),
  )
  .await
  .map_err(|e| format!("Tunnel SSH auth failed: {e}"))?;

  Ok(handle)
}

/// Clone the shared jump-host session handle for a connected tab.
pub(crate) fn get_jump_handle(
  state: &tauri::State<'_, AppState>,
  jump_tab_id: u32,
) -> Result<Arc<Handle<SshHandler>>, String> {
  let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
  let session = sessions
    .get(&jump_tab_id)
    .ok_or("Jump host session not found")?;
  session
    .session_handle
    .clone()
    .ok_or_else(|| "Jump host handle not available (still connecting?)".to_string())
}

/// Build the [`RemoteFs`] implementation for a target.
/// Open a raw SFTP session for the given target, without wrapping it in a
/// `RemoteFs` trait object. Fails for non-SFTP targets (Docker exec, local).
/// Used by the streaming/chunked upload path, which needs the low-level file
/// handle to keep it open across multiple `upload_chunk` invokes.
pub async fn build_sftp(
  app: &tauri::AppHandle,
  state: &tauri::State<'_, AppState>,
  target: &TargetRef,
) -> Result<SftpSession, String> {
  match target {
    TargetRef::Session { tab_id } => open_session_sftp(state, app, *tab_id).await,
    TargetRef::JumpRemote {
      jump_tab_id,
      host,
      port,
      auth,
    }
    | TargetRef::DockerSsh {
      jump_tab_id,
      host,
      port,
      auth,
    } => {
      let jump = get_jump_handle(state, *jump_tab_id)?;
      open_jump_sftp(app, &jump, host, *port, auth, *jump_tab_id).await
    }
    TargetRef::Docker { .. } | TargetRef::DockerLocal { .. } => {
      Err("Target is a Docker exec target and does not support SFTP streaming upload".into())
    }
    TargetRef::K8sPod { .. } => {
      Err("Target is a pod exec target and does not support SFTP streaming upload".into())
    }
    TargetRef::Local { .. } => {
      Err("Target is a local target and does not support SFTP streaming upload".into())
    }
    TargetRef::Wsl { .. } => {
      Err("Target is a WSL target and does not support SFTP streaming upload".into())
    }
    TargetRef::Ftp { .. } => {
      Err("Target is an FTP connection and does not support SFTP streaming upload".into())
    }
  }
}

pub async fn build_fs(
  app: &tauri::AppHandle,
  state: &tauri::State<'_, AppState>,
  target: &TargetRef,
) -> Result<Box<dyn RemoteFs>, String> {
  match target {
    TargetRef::Docker {
      jump_tab_id,
      container,
      user,
    } => {
      let jump = get_jump_handle(state, *jump_tab_id)?;
      Ok(Box::new(new_docker_fs(
        jump,
        container.clone(),
        user.clone(),
      )))
    }
    TargetRef::DockerLocal { container, user } => {
      // No jump handle to look up: the CLI is resolved from the local probe, which is
      // also what turns "no daemon here" into a readable error instead of a hang.
      let bin = crate::docker_host::resolve_cli(state).await?;
      Ok(Box::new(new_local_docker_fs(
        bin,
        container.clone(),
        user.clone(),
      )))
    }
    TargetRef::K8sPod {
      host,
      context,
      namespace,
      pod,
      container,
    } => match host {
      crate::k8s_host::K8sHostRef::Ssh { jump_tab_id } => {
        let jump = get_jump_handle(state, *jump_tab_id)?;
        Ok(Box::new(crate::k8s_fs::new_pod_fs(
          jump,
          context.clone(),
          namespace.clone(),
          pod.clone(),
          container.clone(),
        )))
      }
      crate::k8s_host::K8sHostRef::Local => Ok(Box::new(crate::k8s_fs::new_local_pod_fs(
        context.clone(),
        namespace.clone(),
        pod.clone(),
        container.clone(),
      ))),
    },
    TargetRef::Local { .. } => Ok(Box::new(crate::local_fs::LocalFs::new())),
    TargetRef::Wsl { distro, .. } => Ok(Box::new(crate::wsl_fs::new_wsl_fs(distro.clone()))),
    TargetRef::Ftp { tab_id } => {
      let sessions = state.ftp_sessions.lock().map_err(|e| e.to_string())?;
      let session = sessions
        .get(tab_id)
        .ok_or_else(|| format!("FTP session {tab_id} not connected"))?;
      Ok(Box::new(crate::ftp_fs::FtpFs::new(session.stream.clone())))
    }
    _ => {
      let sftp = build_sftp(app, state, target).await?;
      Ok(Box::new(SftpFs::new(sftp)))
    }
  }
}

/// SFTP-backed [`RemoteFs`] (main session, ProxyJump remote, or container sshd).
pub struct SftpFs {
  sftp: SftpSession,
}

impl SftpFs {
  pub fn new(sftp: SftpSession) -> Self {
    Self { sftp }
  }
}

#[async_trait::async_trait]
impl RemoteFs for SftpFs {
  async fn list_dir(&self, path: &str) -> Result<Vec<FileEntry>, String> {
    let entries = self
      .sftp
      .read_dir(path)
      .await
      .map_err(|e| format!("Failed to list directory: {}", e))?;

    let mut files: Vec<FileEntry> = Vec::new();
    for entry in entries {
      let name = entry.file_name();
      let metadata = entry.metadata();
      let is_dir = metadata.is_dir();
      let full_path = if path.ends_with('/') {
        format!("{}{}", path, name)
      } else {
        format!("{}/{}", path, name)
      };
      files.push(FileEntry {
        name,
        path: full_path,
        is_dir,
        size: metadata.size.unwrap_or(0),
        mode: format!("{:o}", metadata.permissions.unwrap_or(0)),
        modified: fmt_mtime(metadata.modified()),
      });
    }
    files.sort_by(|a, b| {
      b.is_dir
        .cmp(&a.is_dir)
        .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(files)
  }

  async fn metadata(&self, path: &str) -> Result<FileMeta, String> {
    let m = self
      .sftp
      .metadata(path)
      .await
      .map_err(|e| format!("Failed to stat remote path: {}", e))?;
    Ok(FileMeta {
      path: path.to_string(),
      is_dir: m.is_dir(),
      size: m.size.unwrap_or(0),
      mode: format!("{:o}", m.permissions.unwrap_or(0)),
      modified: fmt_mtime(m.modified()),
    })
  }

  async fn read_file(&self, path: &str) -> Result<Vec<u8>, String> {
    let mut file = self
      .sftp
      .open(path)
      .await
      .map_err(|e| format!("Failed to open remote file: {}", e))?;
    let mut data = Vec::new();
    let mut buf = vec![0u8; 65536];
    loop {
      let n = file
        .read(&mut buf)
        .await
        .map_err(|e| format!("Failed to read: {}", e))?;
      if n == 0 {
        break;
      }
      data.extend_from_slice(&buf[..n]);
    }
    file
      .close()
      .await
      .map_err(|e| format!("Failed to close '{}': {}", path, e))?;
    Ok(data)
  }

  async fn write_file(&self, path: &str, data: &[u8]) -> Result<(), String> {
    let mut file = self
      .sftp
      .create(path)
      .await
      .map_err(|e| format!("Failed to create remote file '{}': {}", path, e))?;
    file
      .write_all(data)
      .await
      .map_err(|e| format!("Failed to write to '{}': {}", path, e))?;
    // `write_all` only queues SFTP write requests; closing awaits every
    // write acknowledgement and the close reply. Dropping the File instead
    // would return early and let the caller tear down the session with
    // unacknowledged writes — copy/paste produced truncated files that way.
    file
      .close()
      .await
      .map_err(|e| format!("Failed to close '{}': {}", path, e))?;
    Ok(())
  }

  async fn create_dir(&self, path: &str) -> Result<(), String> {
    self
      .sftp
      .create_dir(path)
      .await
      .map_err(|e| format!("Failed to create directory: {}", e))?;
    Ok(())
  }

  async fn rename(&self, from: &str, to: &str) -> Result<(), String> {
    self
      .sftp
      .rename(from, to)
      .await
      .map_err(|e| format!("Failed to rename: {}", e))?;
    Ok(())
  }

  async fn remove_file(&self, path: &str) -> Result<(), String> {
    self
      .sftp
      .remove_file(path)
      .await
      .map_err(|e| format!("Failed to delete file: {}", e))?;
    Ok(())
  }

  async fn remove_dir(&self, path: &str) -> Result<(), String> {
    self
      .sftp
      .remove_dir(path)
      .await
      .map_err(|e| format!("Failed to delete directory: {}", e))?;
    Ok(())
  }

  async fn set_permissions(&self, path: &str, mode: u32) -> Result<(), String> {
    let attrs = russh_sftp::protocol::FileAttributes {
      permissions: Some(mode & 0o7777),
      ..Default::default()
    };
    self
      .sftp
      .set_metadata(path, attrs)
      .await
      .map_err(|e| format!("Failed to change permissions: {}", e))
  }
}

/// Recursively copy `src` (file or directory) to `dest` on the same remote
/// filesystem. `dest` is the FULL destination path (the caller names it after
/// the source's basename inside the chosen destination directory). Symlinks are
/// skipped so a symlink pointing at an ancestor can't cause infinite recursion.
pub async fn copy_recursive(fs: &dyn RemoteFs, src: &str, dest: &str) -> Result<(), String> {
  let meta = fs.metadata(src).await?;
  if meta.is_dir {
    fs.create_dir(dest).await?;
    let entries = fs.list_dir(src).await?;
    for e in entries {
      // Skip symlinks (mode starts with `l` for Docker / `120` for SFTP) so a
      // symlink pointing at an ancestor can't cause infinite recursion.
      if e.mode.starts_with('l') || e.mode.starts_with("120") {
        continue;
      }
      let child_dest = if dest.ends_with('/') {
        format!("{}{}", dest, e.name)
      } else {
        format!("{}/{}", dest, e.name)
      };
      Box::pin(copy_recursive(fs, &e.path, &child_dest)).await?;
    }
  } else {
    let data = fs.read_file(src).await?;
    fs.write_file(dest, &data).await?;
  }
  Ok(())
}

use crate::ssh_session::DirDownloadSummary;
use std::path::Path;

/// Recursively delete a directory (and all its contents) through a `RemoteFs`.
/// Symlinks are removed as files (never followed), so cycles are impossible.
/// `on_progress` is called after each file is removed with
/// (done_files, total_files, done_bytes, total_bytes); totals come from a
/// preliminary count walk so callers can render a percentage. Returning an
/// `Err` from the callback aborts the deletion (e.g. user cancel).
pub async fn delete_dir_recursive(
  fs: &dyn RemoteFs,
  path: &str,
  on_progress: &mut (dyn FnMut(u64, u64, u64, u64) -> Result<(), String> + Send),
) -> Result<(), String> {
  // Pre-count files/bytes so progress can show a percentage.
  let mut total_files = 0u64;
  let mut total_bytes = 0u64;
  count_dir_entries(fs, path, &mut total_files, &mut total_bytes).await?;

  let mut done_files = 0u64;
  let mut done_bytes = 0u64;
  delete_dir_inner(
    fs,
    path,
    &mut done_files,
    &mut done_bytes,
    total_files,
    total_bytes,
    on_progress,
  )
  .await?;
  Ok(())
}

/// Count files and total bytes under `path`, recursively. Matches the delete
/// semantics: every non-directory entry (including symlinks) is counted as a
/// file.
async fn count_dir_entries(
  fs: &dyn RemoteFs,
  path: &str,
  files: &mut u64,
  bytes: &mut u64,
) -> Result<(), String> {
  let entries = fs.list_dir(path).await?;
  for e in entries {
    if e.is_dir {
      Box::pin(count_dir_entries(fs, &e.path, files, bytes)).await?;
    } else {
      *files += 1;
      *bytes += e.size;
    }
  }
  Ok(())
}

async fn delete_dir_inner(
  fs: &dyn RemoteFs,
  path: &str,
  done_files: &mut u64,
  done_bytes: &mut u64,
  total_files: u64,
  total_bytes: u64,
  on_progress: &mut (dyn FnMut(u64, u64, u64, u64) -> Result<(), String> + Send),
) -> Result<(), String> {
  let entries = fs.list_dir(path).await?;
  // Recurse into subdirectories first, collecting files for this directory.
  let mut files = Vec::new();
  for e in entries {
    if e.is_dir {
      Box::pin(delete_dir_inner(
        fs,
        &e.path,
        done_files,
        done_bytes,
        total_files,
        total_bytes,
        &mut *on_progress,
      ))
      .await?;
    } else {
      files.push(e);
    }
  }

  // Delete the files here with bounded concurrency. SFTP requests are
  // multiplexed by request id, so issuing several removes at once pipelines
  // them instead of paying a round trip per file. `join_all` actually polls
  // every future in the batch, so the removes run concurrently (not awaited
  // one-by-one, which would be serial again).
  if !files.is_empty() {
    const DELETE_CONCURRENCY: usize = 16;
    for chunk in files.chunks(DELETE_CONCURRENCY) {
      let tasks: Vec<_> = chunk.iter().map(|f| fs.remove_file(&f.path)).collect();
      let results = futures_util::future::join_all(tasks).await;
      for (res, f) in results.into_iter().zip(chunk.iter()) {
        res?;
        *done_files += 1;
        *done_bytes += f.size;
        on_progress(*done_files, total_files, *done_bytes, total_bytes)?;
      }
    }
  }
  fs.remove_dir(path).await?;
  Ok(())
}

/// Recursively enumerate a remote directory tree into (absolute, relative) pairs.
/// `rel` is relative to `remote_root` ("" for the root itself). Symlink entries
/// are detected via `FileEntry.mode` (starts with `l`) and skipped so the walk
/// can never loop.
async fn collect_dir_tree(
  fs: &dyn RemoteFs,
  remote_root: &str,
  rel: &str,
  dirs: &mut Vec<String>,
  files: &mut Vec<(String, String, u64)>,
  skipped: &mut usize,
) -> Result<(), String> {
  let entries = fs.list_dir(remote_root).await?;
  for e in entries {
    // Symlink detection across backends: Docker `stat -c%A` yields `lrwxrwxrwx`,
    // SFTP yields an octal mode whose file-type bits are `0120...`, LocalFs uses
    // `d`/`-` prefixes (symlinks resolved by the OS, not distinguishable here).
    let is_symlink = e.mode.starts_with('l') || e.mode.starts_with("120");
    let child_rel = if rel.is_empty() {
      e.name.clone()
    } else {
      format!("{}/{}", rel, e.name)
    };
    if is_symlink {
      *skipped += 1;
      continue;
    }
    if e.is_dir {
      dirs.push(child_rel.clone());
      Box::pin(collect_dir_tree(
        fs, &e.path, &child_rel, dirs, files, skipped,
      ))
      .await?;
    } else {
      files.push((e.path, child_rel, e.size));
    }
  }
  Ok(())
}

/// Recursively download a remote directory into `local_root`, preserving the
/// relative structure. Calls `on_file` with (relative_path, transferred, total)
/// after each file completes. Symlinks are skipped (counted in the summary).
pub async fn download_dir_recursive(
  fs: &dyn RemoteFs,
  remote_root: &str,
  local_root: &str,
  mut on_file: impl FnMut(&str, u64, u64),
) -> Result<DirDownloadSummary, String> {
  let mut dirs = Vec::new();
  let mut files = Vec::new();
  let mut skipped = 0usize;
  collect_dir_tree(fs, remote_root, "", &mut dirs, &mut files, &mut skipped).await?;

  // Create all directories first (including the root), then stream files.
  let _ = tokio::fs::create_dir_all(local_root).await;
  for d in &dirs {
    let _ = tokio::fs::create_dir_all(Path::new(local_root).join(d)).await;
  }

  let total_files = files.len();
  let total_bytes: u64 = files.iter().map(|(_, _, s)| s).sum();
  let mut done_bytes = 0u64;
  let mut done_files = 0usize;

  for (remote_path, rel, size) in &files {
    let data = fs.read_file(remote_path).await?;
    let local = Path::new(local_root).join(rel);
    if let Some(parent) = local.parent() {
      let _ = tokio::fs::create_dir_all(parent).await;
    }
    tokio::fs::write(&local, &data)
      .await
      .map_err(|e| e.to_string())?;
    done_bytes += size;
    done_files += 1;
    on_file(rel, *size, *size);
  }

  Ok(DirDownloadSummary {
    total_files,
    done_files,
    total_bytes,
    done_bytes,
    skipped,
  })
}

#[cfg(test)]
mod tests {
  use super::*;
  use russh_sftp::protocol::{FileAttributes, Handle, OpenFlags, Status, StatusCode};
  use russh_sftp::server::{Handler, StatusReply};
  use std::sync::atomic::{AtomicBool, Ordering};
  use std::sync::Mutex;
  use std::time::Duration;

  #[derive(Debug)]
  struct TestSftpError(StatusReply);

  impl From<TestSftpError> for StatusReply {
    fn from(value: TestSftpError) -> Self {
      value.0
    }
  }

  struct SlowWriteServer {
    data: Arc<Mutex<Vec<u8>>>,
    closed: Arc<AtomicBool>,
  }

  impl Handler for SlowWriteServer {
    type Error = TestSftpError;

    fn unimplemented(&self) -> Self::Error {
      TestSftpError(StatusReply::new(StatusCode::OpUnsupported))
    }

    async fn open(
      &mut self,
      id: u32,
      _filename: String,
      _pflags: OpenFlags,
      _attrs: FileAttributes,
    ) -> Result<Handle, Self::Error> {
      Ok(Handle {
        id,
        handle: "test-handle".into(),
      })
    }

    async fn write(
      &mut self,
      id: u32,
      _handle: String,
      offset: u64,
      data: Vec<u8>,
    ) -> Result<Status, Self::Error> {
      tokio::time::sleep(Duration::from_millis(60)).await;
      let mut buf = self.data.lock().unwrap();
      let start = offset as usize;
      let end = start + data.len();
      if buf.len() < end {
        buf.resize(end, 0);
      }
      buf[start..end].copy_from_slice(&data);
      Ok(Status {
        id,
        status_code: StatusCode::Ok,
        error_message: "Ok".into(),
        language_tag: "en-US".into(),
      })
    }

    async fn close(&mut self, id: u32, _handle: String) -> Result<Status, Self::Error> {
      self.closed.store(true, Ordering::SeqCst);
      Ok(Status {
        id,
        status_code: StatusCode::Ok,
        error_message: "Ok".into(),
        language_tag: "en-US".into(),
      })
    }
  }

  #[tokio::test]
  async fn sftp_write_file_waits_for_pending_writes_and_close() {
    let (client, server_stream) = tokio::io::duplex(256 * 1024);
    let data = Arc::new(Mutex::new(Vec::new()));
    let closed = Arc::new(AtomicBool::new(false));
    tokio::spawn(russh_sftp::server::run(
      server_stream,
      SlowWriteServer {
        data: data.clone(),
        closed: closed.clone(),
      },
    ));
    let sftp = SftpSession::new(client).await.expect("sftp session");
    let fs = SftpFs::new(sftp);
    let payload: Vec<u8> = (0..90_000).map(|i| (i % 251) as u8).collect();
    fs.write_file("/copy.bin", &payload)
      .await
      .expect("write_file");
    assert!(
      closed.load(Ordering::SeqCst),
      "write_file returned before the remote handle was closed"
    );
    assert_eq!(
      &*data.lock().unwrap(),
      &payload,
      "all write chunks must be acknowledged before write_file returns"
    );
  }

  struct PermissionServer {
    seen: Arc<Mutex<Option<(String, u32)>>>,
  }

  impl Handler for PermissionServer {
    type Error = TestSftpError;

    fn unimplemented(&self) -> Self::Error {
      TestSftpError(StatusReply::new(StatusCode::OpUnsupported))
    }

    async fn setstat(
      &mut self,
      id: u32,
      path: String,
      attrs: FileAttributes,
    ) -> Result<Status, Self::Error> {
      *self.seen.lock().unwrap() = Some((path, attrs.permissions.unwrap_or(0)));
      Ok(Status {
        id,
        status_code: StatusCode::Ok,
        error_message: "Ok".into(),
        language_tag: "en-US".into(),
      })
    }
  }

  #[tokio::test]
  async fn sftp_set_permissions_sends_mode_via_setstat() {
    let (client, server_stream) = tokio::io::duplex(64 * 1024);
    let seen = Arc::new(Mutex::new(None));
    tokio::spawn(russh_sftp::server::run(
      server_stream,
      PermissionServer { seen: seen.clone() },
    ));
    let sftp = SftpSession::new(client).await.expect("sftp session");
    let fs = SftpFs::new(sftp);
    fs.set_permissions("/tmp/a.txt", 0o100640)
      .await
      .expect("set_permissions");
    assert_eq!(
      *seen.lock().unwrap(),
      Some(("/tmp/a.txt".to_string(), 0o640))
    );
  }
}
