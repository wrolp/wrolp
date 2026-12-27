use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::{Arc, Mutex as StdMutex};
use tauri::Manager;
use tokio::sync::mpsc;

use crate::ai::{AiChatState, AiEndpointProfile, AiMessage, OpenAiToolCall};

/// A tool call that needs explicit user confirmation before execution
/// (e.g. a destructive/sensitive shell command). Saved when the agent loop
/// pauses so `confirm_ai_tool` can resume it after the user decides.
pub struct AiPendingConfirm {
  pub chat_id: String,
  pub config: AiEndpointProfile,
  pub messages: Vec<AiMessage>,
  pub calls: Vec<OpenAiToolCall>,
  /// The shell tab this conversation is bound to (used by `run_command` to
  /// fall back to the bound terminal when the model passes a bogus tabId).
  /// Preserved across the confirmation pause.
  pub current_tab_id: Option<u32>,
  /// AI mode: "chat" (no tools), "command" (full access), "read_only" (inspection
  /// commands only). Preserved across the confirmation pause so a resumed session
  /// keeps the same mode.
  pub ai_mode: String,
  /// Tool-call wire format chosen for this conversation ("nested" or "flat").
  /// Preserved across the confirmation pause so a resumed session keeps the
  /// same format.
  pub tool_call_format: String,
}
use crate::db::{DbConn, RecordedEvent};

/// Path to the SSH connections config file
fn get_connections_path() -> Option<std::path::PathBuf> {
  dirs::config_dir().map(|p| p.join("wrolp-terminal").join("connections.json"))
}

/// Connections path under an explicit base dir (test override).
pub fn connections_path_in(base_dir: &std::path::Path) -> std::path::PathBuf {
  base_dir.join("connections.json")
}

/// SSH connection config
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionConfig {
  pub id: String,
  pub name: String,
  pub host: String,
  #[serde(default = "default_port")]
  pub port: u16,
  pub username: String,
  pub password: Option<String>,
  pub key_path: Option<String>,
  pub passphrase: Option<String>,
  #[serde(default)]
  pub description: Option<String>,
  /// Directory the terminal starts in after connecting (and the directory the
  /// file panel opens to). Sent as `cd <dir>` once the shell is ready.
  #[serde(default)]
  pub startup_dir: Option<String>,
  #[serde(default)]
  pub group: Option<String>,
  /// Workspace this connection belongs to. Populated automatically on save
  /// from the active workspace; never rendered in the frontend edit form.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub workspace_id: Option<String>,
  /// Saved SSH tunnel definitions attached to this connection. These are
  /// persistent config; they start/stop on demand and do not require the
  /// connection to be currently open.
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  pub tunnels: Vec<TunnelConfig>,
  /// Connection kind discriminator: "ssh" (default), "serial", "telnet" or
  /// "bmc". "serial"/"telnet"/"bmc" are dispatched to their own `connect_*`
  /// command by the frontend instead of SSH.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub kind: Option<String>,
  /// Serial port name (e.g. "COM3" / "/dev/ttyUSB0").
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub port_name: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub baud_rate: Option<u32>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub data_bits: Option<u8>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub stop_bits: Option<u8>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub parity: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub flow_control: Option<String>,
  /// Telnet only: opt-in best-effort auto-login (`login:` / `Password:` prompt
  /// matching). Never on by default — Telnet is plaintext.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub auto_login: Option<bool>,
  /// VNC only: saved SSH connection id used as a jump host — the RFB stream
  /// runs inside an SSH `direct-tcpip` channel instead of a direct TCP
  /// connection.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub vnc_via_connection_id: Option<String>,
  /// VNC only: host to reach from inside the tunnel (default "127.0.0.1" —
  /// the VNC server usually listens on the jump host's loopback).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub vnc_via_remote_host: Option<String>,
  /// VNC only: authentication preference ("none" / "vnc" / "vencrypt").
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub vnc_auth_type: Option<String>,
  /// VNC only: open the console read-only — keyboard, pointer and paste
  /// actions are dropped in the canvas.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub vnc_view_only: Option<bool>,
  /// VNC only: requested colour depth (32 or 16). 16 halves the bytes per
  /// pixel on slow links at the cost of colour fidelity.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub vnc_color_depth: Option<u32>,
  /// VNC only: ask for Continuous Updates (RFB -313). Opt-in.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub vnc_continuous_updates: Option<bool>,
  /// VNC only: complete a TLS handshake before the RFB version exchange
  /// ("VNC over SSL"). Distinct from VeNCrypt's in-protocol TLS.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub vnc_tls: Option<bool>,
  /// SPICE only: wrap every channel socket in TLS (point the port at the
  /// server's TLS port).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub spice_tls: Option<bool>,
  /// SPICE only: host directory shared into the guest as a read-only WebDAV
  /// folder (served over the SPICE webdav channel).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub spice_shared_folder: Option<String>,
  /// SPICE only: image quality / bandwidth trade-off ("quality", "balanced",
  /// "low"). Absent keeps the server default.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub spice_compression: Option<String>,
  /// SPICE only: share the host's PC/SC smartcard readers with the guest.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub spice_smartcard: Option<bool>,
}

/// A saved SSH local-port-forwarding tunnel definition attached to a
/// connection. Pure config — no live runtime state.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelConfig {
  /// Stable id (uuid) used to match a definition to its running tunnel.
  pub id: String,
  #[serde(default)]
  pub name: Option<String>,
  /// Local bind host; defaults to "127.0.0.1".
  #[serde(default)]
  pub local_addr: Option<String>,
  pub local_port: u16,
  pub remote_host: String,
  pub remote_port: u16,
}

fn default_port() -> u16 {
  22
}

fn default_workspace_id() -> String {
  "default".to_string()
}

/// On-disk connection representation. Secrets are stored as AES-GCM vault blobs
/// (see `vault.rs`) instead of plaintext. Convert to/from `ConnectionConfig`
/// via the `from_conn` / `from_persisted` helpers so the in-memory
/// `ConnectionConfig` keeps holding decrypted secrets (used by `connect`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedConnection {
  pub id: String,
  pub name: String,
  pub host: String,
  #[serde(default = "default_port")]
  pub port: u16,
  pub username: String,
  /// Base64 AES-GCM blob of the password (nonce || ciphertext), or None.
  #[serde(default)]
  pub password_enc: Option<String>,
  #[serde(default)]
  pub key_path: Option<String>,
  /// Base64 AES-GCM blob of the private-key passphrase, or None.
  #[serde(default)]
  pub passphrase_enc: Option<String>,
  #[serde(default)]
  pub description: Option<String>,
  #[serde(default)]
  pub group: Option<String>,
  /// Directory the terminal starts in after connecting (also the file panel
  /// start directory). Sent as `cd <dir>` once the shell is ready.
  #[serde(default)]
  pub startup_dir: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub workspace_id: Option<String>,
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  pub tunnels: Vec<TunnelConfig>,
  /// Connection kind: "ssh" (default), "serial", "telnet" or "bmc".
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub kind: Option<String>,
  /// Serial port name.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub port_name: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub baud_rate: Option<u32>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub data_bits: Option<u8>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub stop_bits: Option<u8>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub parity: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub flow_control: Option<String>,
  /// Telnet only: opt-in best-effort auto-login (see `ConnectionConfig`).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub auto_login: Option<bool>,
  /// VNC only: jump-host SSH connection id (see `ConnectionConfig`).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub vnc_via_connection_id: Option<String>,
  /// VNC only: endpoint inside the tunnel (see `ConnectionConfig`).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub vnc_via_remote_host: Option<String>,
  /// VNC only: authentication preference (see `ConnectionConfig`).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub vnc_auth_type: Option<String>,
  /// VNC only: read-only console (see `ConnectionConfig`).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub vnc_view_only: Option<bool>,
  /// VNC only: colour depth (see `ConnectionConfig`).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub vnc_color_depth: Option<u32>,
  /// VNC only: Continuous Updates opt-in (see `ConnectionConfig`).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub vnc_continuous_updates: Option<bool>,
  /// VNC only: TLS before RFB (see `ConnectionConfig`).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub vnc_tls: Option<bool>,
  /// SPICE only: TLS channels (see `ConnectionConfig`).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub spice_tls: Option<bool>,
  /// SPICE only: shared folder (see `ConnectionConfig`).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub spice_shared_folder: Option<String>,
  /// SPICE only: image quality preference (see `ConnectionConfig`).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub spice_compression: Option<String>,
  /// SPICE only: smartcard redirection (see `ConnectionConfig`).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub spice_smartcard: Option<bool>,
}

/// Envelope written to `connections.json`. Version history:
/// - 1: encrypted format with `connections` array
/// - 2: adds `workspaces`, `activeWorkspaceId`, per-connection `workspaceId`
/// - 3: adds `groups` (explicitly declared group paths, ordered — empty groups
///   and independent sibling order live here; older builds ignore the field)
#[derive(Debug, Serialize, Deserialize)]
struct PersistedFile {
  version: u8,
  #[serde(default)]
  workspaces: Vec<WorkspaceInfo>,
  #[serde(default = "default_workspace_id")]
  active_workspace_id: String,
  connections: Vec<PersistedConnection>,
  #[serde(default)]
  groups: Vec<GroupInfo>,
}

/// A named workspace grouping connections.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceInfo {
  pub id: String,
  pub name: String,
  pub created_at: String,
}

/// An explicitly declared group inside a workspace. `groups` is an ordered list:
/// a path listed here exists even with no connections (empty group), and the
/// list order also drives the sibling display order (see `buildConnectionTree` in
/// `src/lib/connectionTree.ts`). Groups implied only by connection paths are
/// not stored here.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupInfo {
  pub path: String,
  pub workspace_id: String,
}

impl PersistedConnection {
  /// Build the on-disk form from an in-memory connection, encrypting any secret.
  fn from_conn(c: &ConnectionConfig) -> Result<PersistedConnection, String> {
    let password_enc = match &c.password {
      Some(p) => Some(crate::vault::seal_secret(p)?),
      None => None,
    };
    let passphrase_enc = match &c.passphrase {
      Some(p) => Some(crate::vault::seal_secret(p)?),
      None => None,
    };
    Ok(PersistedConnection {
      id: c.id.clone(),
      name: c.name.clone(),
      host: c.host.clone(),
      port: c.port,
      username: c.username.clone(),
      password_enc,
      key_path: c.key_path.clone(),
      passphrase_enc,
      description: c.description.clone(),
      group: c.group.clone(),
      startup_dir: c.startup_dir.clone(),
      workspace_id: c.workspace_id.clone(),
      tunnels: c.tunnels.clone(),
      kind: c.kind.clone(),
      port_name: c.port_name.clone(),
      baud_rate: c.baud_rate,
      data_bits: c.data_bits,
      stop_bits: c.stop_bits,
      parity: c.parity.clone(),
      flow_control: c.flow_control.clone(),
      auto_login: c.auto_login,
      vnc_via_connection_id: c.vnc_via_connection_id.clone(),
      vnc_via_remote_host: c.vnc_via_remote_host.clone(),
      vnc_auth_type: c.vnc_auth_type.clone(),
      vnc_view_only: c.vnc_view_only,
      vnc_color_depth: c.vnc_color_depth,
      vnc_continuous_updates: c.vnc_continuous_updates,
      vnc_tls: c.vnc_tls,
      spice_tls: c.spice_tls,
      spice_shared_folder: c.spice_shared_folder.clone(),
      spice_compression: c.spice_compression.clone(),
      spice_smartcard: c.spice_smartcard,
    })
  }
}

impl ConnectionConfig {
  /// Reconstruct an in-memory connection (with decrypted secrets) from storage.
  fn from_persisted(p: &PersistedConnection) -> Result<ConnectionConfig, String> {
    let password = match &p.password_enc {
      Some(e) => Some(crate::vault::open_secret(e)?),
      None => None,
    };
    let passphrase = match &p.passphrase_enc {
      Some(e) => Some(crate::vault::open_secret(e)?),
      None => None,
    };
    Ok(ConnectionConfig {
      id: p.id.clone(),
      name: p.name.clone(),
      host: p.host.clone(),
      port: p.port,
      username: p.username.clone(),
      password,
      key_path: p.key_path.clone(),
      passphrase,
      description: p.description.clone(),
      group: p.group.clone(),
      startup_dir: p.startup_dir.clone(),
      workspace_id: p.workspace_id.clone(),
      tunnels: p.tunnels.clone(),
      kind: p.kind.clone().or_else(|| inferred_kind(p)),
      port_name: p.port_name.clone(),
      baud_rate: p.baud_rate,
      data_bits: p.data_bits,
      stop_bits: p.stop_bits,
      parity: p.parity.clone(),
      flow_control: p.flow_control.clone(),
      auto_login: p.auto_login,
      vnc_via_connection_id: p.vnc_via_connection_id.clone(),
      vnc_via_remote_host: p.vnc_via_remote_host.clone(),
      vnc_auth_type: p.vnc_auth_type.clone(),
      vnc_view_only: p.vnc_view_only,
      vnc_color_depth: p.vnc_color_depth,
      vnc_continuous_updates: p.vnc_continuous_updates,
      vnc_tls: p.vnc_tls,
      spice_tls: p.spice_tls,
      spice_shared_folder: p.spice_shared_folder.clone(),
      spice_compression: p.spice_compression.clone(),
      spice_smartcard: p.spice_smartcard,
    })
  }
}

/// Recover a connection's kind from the fields only that kind ever writes.
///
/// A record saved before `kind` existed — or rewritten by an older build — comes
/// back without it, and the plain default then treats a serial bench as an SSH
/// host: `COM3` is handed to russh as a hostname and the connect fails. `portName`
/// and the framing fields are written only by the serial editor, and `autoLogin`
/// only by the Telnet one (`ConnectionModal` sets the rest to `undefined` for the
/// other kinds), so their presence is evidence rather than a guess.
///
/// Port 23 is deliberately NOT used to infer Telnet: an SSH server on 23 is
/// unusual but real, and guessing there would silently downgrade a working
/// connection to plaintext.
fn inferred_kind(p: &PersistedConnection) -> Option<String> {
  let serial = p.port_name.as_deref().is_some_and(|s| !s.trim().is_empty())
    || p.baud_rate.is_some()
    || p.data_bits.is_some()
    || p.stop_bits.is_some()
    || p.parity.is_some()
    || p.flow_control.is_some();
  if serial {
    return Some("serial".to_string());
  }
  if p.auto_login == Some(true) {
    return Some("telnet".to_string());
  }
  None
}

/// Write `bytes` to `path` without ever leaving a half-written file behind.
///
/// The new content goes to a sibling temp file (`.<name>.tmp-<pid>`), is
/// flushed with `sync_all`, and is then swapped in with `std::fs::rename`
/// (on Windows that is `MoveFileEx` + `MOVEFILE_REPLACE_EXISTING`, so it
/// replaces the destination instead of failing). The previous complete copy is
/// kept as `<name>.bak`; readers therefore always see either the old or the new
/// file, never a truncated one.
pub(crate) fn write_atomic(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
  use std::io::Write;

  let parent = path.parent().unwrap_or_else(|| std::path::Path::new("."));
  std::fs::create_dir_all(parent)?;
  let name = path
    .file_name()
    .and_then(|n| n.to_str())
    .unwrap_or("wrolp-data");
  let tmp = parent.join(format!(".{}.tmp-{}", name, std::process::id()));
  {
    let mut f = std::fs::File::create(&tmp)?;
    f.write_all(bytes)?;
    f.sync_all()?;
  }
  // Refresh the backup before swapping so a crash mid-rename still leaves a
  // complete copy on disk. A failed backup refresh is not fatal — the primary
  // file is untouched at this point.
  if path.exists() {
    let bak = parent.join(format!("{}.bak", name));
    let _ = std::fs::remove_file(&bak);
    if let Err(e) = std::fs::copy(path, &bak) {
      eprintln!("[fs] cannot refresh backup for {}: {}", path.display(), e);
    }
  }
  let result = std::fs::rename(&tmp, path);
  if result.is_err() {
    let _ = std::fs::remove_file(&tmp);
  }
  result
}

/// Serialize connections + workspace metadata to disk (v3 envelope).
pub(crate) fn write_encrypted_connections(
  path: &std::path::Path,
  conns: &[ConnectionConfig],
  groups: &[GroupInfo],
  workspaces: &[WorkspaceInfo],
  active_workspace_id: &str,
) -> Result<(), String> {
  let mut persisted = Vec::with_capacity(conns.len());
  for c in conns {
    persisted.push(PersistedConnection::from_conn(c)?);
  }
  let file = PersistedFile {
    version: 3,
    workspaces: workspaces.to_vec(),
    active_workspace_id: active_workspace_id.to_string(),
    connections: persisted,
    groups: groups.to_vec(),
  };
  let content = serde_json::to_string_pretty(&file).map_err(|e| e.to_string())?;
  write_atomic(path, content.as_bytes()).map_err(|e| e.to_string())?;
  Ok(())
}

/// Terminal output event
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalOutput {
  pub tab_id: u32,
  pub data: String,
  pub title: String,
}

/// Return value of the `connect` command
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectResult {
  pub status: String,
  pub tab_id: u32,
}

/// File entry returned by list_files
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
  pub name: String,
  pub path: String,
  pub is_dir: bool,
  pub size: u64,
  pub mode: String,
  pub modified: String,
}

/// Summary of a recursive directory download (single `download_directory`
/// command or `target_download_directory`). `skipped` counts symlinks that
/// were intentionally not followed.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirDownloadSummary {
  pub total_files: usize,
  pub done_files: usize,
  pub total_bytes: u64,
  pub done_bytes: u64,
  pub skipped: usize,
}

/// Summary of a recursive local-directory upload (`upload_local_dir` /
/// `target_upload_local_dir`). `skipped` counts symlinks that were
/// intentionally not followed.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirUploadSummary {
  pub total_files: usize,
  pub done_files: usize,
  pub total_bytes: u64,
  pub done_bytes: u64,
  pub skipped: usize,
}

/// Custom error type — moved here so ssh_session types can reference it
#[derive(Debug)]
pub struct SshError(pub String);

impl std::fmt::Display for SshError {
  fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
    write!(f, "{}", self.0)
  }
}

impl std::error::Error for SshError {}

impl From<russh::Error> for SshError {
  fn from(e: russh::Error) -> Self {
    SshError(e.to_string())
  }
}

impl From<String> for SshError {
  fn from(s: String) -> Self {
    SshError(s)
  }
}

/// What the handshake revealed about the server's identity.
#[derive(Debug, Clone)]
pub struct HostKeySeen {
  /// `SHA256:<base64>` of the server host key.
  pub fingerprint: String,
  /// True when this connection was previously recorded with a different key —
  /// a rebuilt machine, or something in the middle.
  pub changed: bool,
}

/// Host-key observation for one interactive SSH connection
/// (`SSH-COMMAND-INDEX-COMPLETION-PLAN` §2.A, decision ②).
///
/// russh moves the handler into its session task and never gives it back, so the
/// fingerprint learned during the handshake has to leave through a slot the caller
/// created first. `previous` is the key this connection last presented; with
/// `enforce` a mismatch aborts the handshake, otherwise it is only reported.
/// Recording and warning never break a working connection unless the user turned
/// enforcement on — that is the whole point of observing fingerprints first.
pub struct HostKeyWatch {
  pub slot: Arc<StdMutex<Option<HostKeySeen>>>,
  pub previous: Option<String>,
  pub enforce: bool,
}

/// SSH handler — moved here to avoid circular deps with commands.rs
pub struct SshHandler {
  pub app_handle: tauri::AppHandle,
  pub tab_id: u32,
  /// Monotonic id of the interactive session that owns this handler. `None` for
  /// auxiliary handlers (per-operation SFTP, ProxyJump) that must not filter.
  /// Output/recording from a superseded task is dropped instead of injected
  /// into the tab's replacement session.
  pub session_id: Option<u64>,
  /// When true, suppress terminal output (used for SFTP-only sessions)
  pub is_sftp: bool,
  /// Host-key observation for this connection; `None` on the auxiliary handlers
  /// (per-operation SFTP, ProxyJump) that reuse a host an interactive session has
  /// already identified. See `HostKeyWatch`.
  pub host_key: Option<HostKeyWatch>,
  /// Channel id of the interactive PTY shell. Only output from this channel is
  /// shown in the terminal; auxiliary channels (docker exec, ProxyJump) opened
  /// on the same connection are suppressed. Set on the first channel-open
  /// confirmation (the PTY shell), and never overwritten.
  pub shell_channel_id: Option<russh::ChannelId>,
  /// Signalled when this connection's SFTP channel closes. Lets the keepalive
  /// task (which otherwise pins the handle forever, leaking one SSE task + idle
  /// connection per SFTP session) end as soon as the session is dropped. Only
  /// set for SFTP-only connections (`is_sftp`).
  pub sftp_close_notify: Option<Arc<tokio::sync::Notify>>,
  /// Trailing incomplete UTF-8 bytes of the previous shell-channel packet
  /// (stdout / stderr separately). A multi-byte character split across packets
  /// must not decode into U+FFFD diamonds mid-frame (BUGS.md B46 ④).
  pub utf8_tail_out: Vec<u8>,
  pub utf8_tail_err: Vec<u8>,
}

impl SshHandler {
  /// True when this handler still belongs to the tab's current session.
  /// Auxiliary handlers (`session_id: None`) are always considered current.
  fn is_current_session(&self, state: &AppState) -> bool {
    match self.session_id {
      None => true,
      Some(id) => state.sessions.lock().is_ok_and(|sessions| {
        sessions
          .get(&self.tab_id)
          .is_some_and(|s| crate::commands::session_is_current(s.session_id, s.alive, id))
      }),
    }
  }

  /// Push data into AppState's output buffer (consumed by frontend via poll_output)
  pub fn emit(&self, data: &str) {
    if let Some(state) = self.app_handle.try_state::<AppState>() {
      // A superseded task must not write into the replacement's terminal.
      if !self.is_current_session(&state) {
        return;
      }
      if let Ok(mut buffers) = state.output_buffers.lock() {
        crate::commands::push_output_chunk(&mut buffers, self.tab_id, data.to_string());
      }
      // Tee a *copy* into the AI capture sink while an AI-issued command is
      // running on this tab (see `run_command_on_terminal` in commands.rs).
      // It must be a copy, never a move: the frontend still drains
      // `output_buffers` via `poll_output`, so the user keeps seeing the
      // output live while the agent collects it.
      if let Ok(mut caps) = state.ai_captures.lock() {
        if let Some(buf) = caps.get_mut(&self.tab_id) {
          crate::commands::push_ai_capture(buf, data);
        }
      }
    }
  }

  /// Record a terminal event (input or output) for session recording
  pub fn record_event(&self, direction: &str, content: &str) {
    if let Some(state) = self.app_handle.try_state::<AppState>() {
      // Same stale-task guard as `emit`: a superseded task must not append to
      // the replacement session's recording.
      if !self.is_current_session(&state) {
        return;
      }
      if let Ok(mut recordings) = state.recordings.lock() {
        if let Some(rec) = recordings.get_mut(&self.tab_id) {
          if !rec.recording_enabled {
            return;
          }
          let seq = rec.seq_counter;
          rec.seq_counter += 1;
          let elapsed = rec.started_at.elapsed().as_millis() as u64;
          rec.events.push(RecordedEvent {
            seq,
            timestamp_ms: elapsed,
            direction: direction.to_string(),
            content: content.to_string(),
          });
        }
      }
    }
  }

  /// Returns true only for data arriving on the interactive PTY shell channel.
  /// Auxiliary channels (docker exec, ProxyJump) opened on the same SSH
  /// connection are rejected so their output never reaches the terminal.
  /// Falls back to true when the shell channel id hasn't been recorded yet.
  pub fn is_shell_channel(&self, channel: russh::ChannelId) -> bool {
    self.shell_channel_id.map_or(true, |id| id == channel)
  }
}

/// Active local shell session (a PTY-backed local process, e.g. cmd/pwsh/bash).
/// Reads happen on a dedicated std::thread.
pub struct LocalShell {
  pub tab_id: u32,
  /// PTY master used for writing input and resizing.
  pub master: Box<dyn portable_pty::MasterPty + Send>,
  /// Writer half of the master (for `write_all`). Behind an `Arc<Mutex<..>>`
  /// so callers can clone the handle, drop the `local_shells` lock and do the
  /// blocking PTY write without stalling every other local-shell command.
  pub writer: Arc<StdMutex<Box<dyn std::io::Write + Send>>>,
  /// Child process handle.
  pub child: Box<dyn portable_pty::Child + Send + Sync>,
  /// Monotonic version — bumped on each (re)open for the same tab, so a
  /// superseded reader thread can stop writing into the buffer.
  pub session_id: u64,
  /// Last known working directory (cwd at open, or updated by polling).
  pub cwd: Option<String>,
  /// Per-tab output queue owned by this LocalShell. The reader thread holds an
  /// `Arc` clone and writes here, so it never has to reach back into the
  /// global `AppState` (which is unreliable from a plain `std::thread`).
  pub output: Arc<StdMutex<Vec<String>>>,
  /// AI output capture sink. While this is `Some`, the reader thread appends a
  /// *copy* of every chunk here so an AI-issued command can collect its result
  /// without stealing chunks from the frontend's `poll_output` drain. Local
  /// shells use their own `Arc` (rather than `AppState::ai_captures`) because
  /// the reader runs on a plain `std::thread` that must not touch `AppState`.
  pub ai_capture: Arc<StdMutex<Option<String>>>,
}

/// Active SSH session
pub struct SshSession {
  pub tab_id: u32,
  pub config: ConnectionConfig,
  /// Sender for data to the SSH channel
  pub data_tx: Option<mpsc::UnboundedSender<Vec<u8>>>,
  /// Shutdown signal
  pub shutdown_tx: Option<tokio::sync::oneshot::Sender<()>>,
  /// PTY channel *write* half (input + resize).
  ///
  /// Only the write half is kept: the read half is owned by a drain task in
  /// `connect`. russh 0.63 attaches a bounded inbound queue to every channel and
  /// blocks its session loop on `send().await` once that queue fills (B21), so
  /// the queue must be drained even though output is consumed via the handler
  /// callback rather than `Channel::wait()`.
  pub channel_arc: Option<Arc<russh::ChannelWriteHalf<russh::client::Msg>>>,
  /// Shared SSH session handle, kept alive for the session lifetime.
  /// Used to open extra channels (ProxyJump direct-tcpip, docker exec) for
  /// secondary targets without re-authenticating, and for the keepalive probe
  /// (each probe opens a fresh non-PTY channel via this handle).
  pub session_handle: Option<Arc<russh::client::Handle<SshHandler>>>,
  /// Optional switched user for SFTP operations (different from connection config user)
  pub switched_sftp_user: Option<SwitchedUser>,
  /// Monotonic session version — incremented on each reconnection for the same tab
  /// Used to prevent stale tasks from emitting spurious connection-closed events
  pub session_id: u64,
  /// Explicit liveness flag for the reuse path: true from insertion until the
  /// session is torn down (disconnect, failure, or natural close). Do NOT infer
  /// liveness from `shutdown_tx.is_some()` — a failed connect used to leave that
  /// sender populated and made `reuse_existing` report a dead session as
  /// "connected" (S2).
  pub alive: bool,
}

/// How long a switched SFTP identity may sit unused before the original user is
/// restored. A borrowed identity — often root — that outlives the single save it
/// was granted for is exactly the standing privilege this app should not keep.
pub const SWITCHED_USER_IDLE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15 * 60);

/// Switched SFTP user — allows operating files with a different user's permissions
#[derive(Debug, Clone)]
pub struct SwitchedUser {
  pub username: String,
  pub password: String,
  /// Last time this identity was used for an SFTP operation.
  pub since: std::time::Instant,
  /// Granted for exactly one operation (the editor's "save as another user"),
  /// instead of staying available until it goes idle.
  pub one_shot: bool,
}

impl SwitchedUser {
  pub fn new(username: String, password: String) -> Self {
    Self {
      username,
      password,
      since: std::time::Instant::now(),
      one_shot: false,
    }
  }

  /// Granted by the editor's save banner: usable for that one write and nothing
  /// else, so the identity never outlives the save it was typed for.
  pub fn one_shot(username: String, password: String) -> Self {
    Self {
      one_shot: true,
      ..Self::new(username, password)
    }
  }

  /// Idle for too long: the caller must drop the identity and fall back to the
  /// connection's own user.
  pub fn expired(&self) -> bool {
    self.since.elapsed() >= SWITCHED_USER_IDLE_TIMEOUT
  }

  /// Mark the identity as used, which restarts the idle window.
  pub fn touch(&mut self) {
    self.since = std::time::Instant::now();
  }

  /// Count one use. Returns true when that use exhausts the grant.
  pub fn take_for_use(&mut self) -> bool {
    self.touch();
    self.one_shot
  }
}

/// Decide which identity the next SFTP operation runs as, retiring the grant
/// when it expired or when it was only good for a single operation.
pub fn take_switched_user(slot: &mut Option<SwitchedUser>) -> Option<SwitchedUser> {
  let expired = slot.as_ref().is_some_and(|su| su.expired());
  let mut spent = false;
  let taken = if expired {
    None
  } else {
    slot.as_mut().map(|su| {
      spent = su.take_for_use();
      su.clone()
    })
  };
  if expired || spent {
    *slot = None;
  }
  taken
}

/// Active serial (COM port) terminal session.
///
/// Reuses the shared `AppState.output_buffers` poll path (a dedicated OS thread
/// reads the blocking port and pushes received bytes into `output_buffers[tab_id]`),
/// so the frontend needs no new polling logic — `poll_output` already drains it
/// like it does for SSH. Writes are sent to that thread via `write_tx`.
pub struct SerialSession {
  pub tab_id: u32,
  /// Port this session owns (e.g. "COM3"). Lets commands that need exclusive
  /// access — such as baud-rate detection — detect that the port is already
  /// open by us instead of failing with a generic OS "access denied".
  pub port_name: String,
  /// Set to `true` to ask the reader thread to exit (then emit `connection-closed`).
  pub shutdown: Arc<std::sync::atomic::AtomicBool>,
  /// Channel to the reader thread for outgoing bytes (serial_send_input pushes here).
  pub write_tx: Option<std::sync::mpsc::Sender<Vec<u8>>>,
  /// Monotonic version — bumped on each (re)connect for the same tab, so a
  /// superseded reader thread can avoid emitting a stale `connection-closed`.
  pub session_id: u64,
  /// Set by the reader thread once it has exited *and* dropped the OS port
  /// handle. A reconnect waits on this before opening the same port again.
  pub done: Arc<std::sync::atomic::AtomicBool>,
}

/// Active Telnet (plain TCP) terminal session.
///
/// Same shape as the serial session: a background tokio task owns the socket,
/// strips the Telnet IAC negotiations out of the server stream and pushes the
/// remaining clean bytes into `AppState.output_buffers` — so the frontend keeps
/// using `poll_output` unchanged. Outgoing bytes travel through `write_tx`
/// (already IAC-escaped by the sender).
pub struct TelnetSession {
  pub tab_id: u32,
  /// Channel for outgoing bytes (user input + negotiation replies).
  pub write_tx: tokio::sync::mpsc::UnboundedSender<Vec<u8>>,
  /// Live terminal geometry, shared with the IAC parser so a NAWS
  /// re-negotiation always reports the current size (`telnet_resize` updates it).
  pub size: Arc<StdMutex<(u32, u32)>>,
  /// Signals the reader task to stop; taken by `disconnect`.
  pub shutdown_tx: Option<tokio::sync::oneshot::Sender<()>>,
  /// Monotonic version — bumped on each reconnection for the same tab, so a
  /// superseded task can avoid emitting a stale `connection-closed`.
  pub session_id: u64,
}

/// Active BMC (IPMI 2.0 SOL) terminal session.
///
/// Same shape as the Telnet session: a background task owns the UDP socket and
/// the RMCP+ session, decrypts incoming SOL payloads and pushes the clean bytes
/// into `AppState.output_buffers`. Outgoing bytes travel through `write_tx`.
pub struct BmcSession {
  pub tab_id: u32,
  /// Channel for outgoing bytes (user input, SOL-framed by the sender).
  pub write_tx: tokio::sync::mpsc::UnboundedSender<Vec<u8>>,
  /// Signals the reader task to stop; taken by `disconnect`.
  pub shutdown_tx: Option<tokio::sync::oneshot::Sender<()>>,
  /// Monotonic version — bumped on each reconnection for the same tab.
  pub session_id: u64,
}

/// One control message the frontend (or the clipboard watcher) sends into a
/// VNC session.
///
/// Unlike Telnet/BMC (plain byte streams), VNC has several independent event
/// channels — keyboard (keysym + up/down), pointer (x, y, button_mask) and
/// clipboard (host text → ClientCutText). We combine them into a single
/// `UnboundedSender<VncControlMsg>` so the background RFB task only needs to
/// drive one read loop.
#[derive(Debug, Clone)]
pub enum VncControlMsg {
  Key {
    keysym: u32,
    down: bool,
  },
  Pointer {
    x: u32,
    y: u32,
    button_mask: u8,
  },
  /// Host clipboard text to push to the server.
  CutText {
    text: String,
  },
  /// Focus one Xinerama screen (`None` = the whole desktop). The pump task
  /// stores it for the reader and requests a full repaint of that region.
  Screen {
    rect: Option<crate::vnc_rfb::ScreenRect>,
  },
}

/// Active VNC (RFB) remote-display session.
///
/// Same shape as the BMC session: a background tokio task owns the TCP socket
/// and the `RfbClient`, decodes `FramebufferUpdate` rects and pushes the
/// composite frame into `AppState.video_frames`. Control events arrive via
/// `control_tx`; the session ID guards against stale-task `connection-closed`
/// events after a reconnect.
pub struct VncSession {
  pub tab_id: u32,
  pub control_tx: tokio::sync::mpsc::UnboundedSender<VncControlMsg>,
  pub shutdown_tx: Option<tokio::sync::oneshot::Sender<()>>,
  pub session_id: u64,
}

/// Control events for a SPICE session (inputs channel semantics: PC scancodes
/// and absolute pointer positions).
pub enum SpiceControlMsg {
  Key {
    code: u32,
    down: bool,
  },
  MousePosition {
    x: u32,
    y: u32,
  },
  MouseButton {
    button: u8,
    down: bool,
  },
  /// Type a string as a burst of key events (the no-agent paste fallback).
  TypeText {
    text: String,
  },
}

/// Control events for the SPICE agent (VDagent clipboard over the main channel).
pub enum SpicePortMsg {
  /// The host clipboard changed; announce it so the guest can request it.
  Grab { text: String },
}

/// Active SPICE remote-display session — same lifecycle shape as [`VncSession`].
pub struct SpiceSession {
  pub tab_id: u32,
  pub control_tx: tokio::sync::mpsc::UnboundedSender<SpiceControlMsg>,
  pub shutdown_tx: Option<tokio::sync::oneshot::Sender<()>>,
  pub session_id: u64,
  /// Pointer samples received on this session, for the input-path diagnostics.
  pub mouse_samples: std::sync::atomic::AtomicU32,
  /// Shared pointer state for the frontend's overlay canvas.
  pub(crate) cursor: std::sync::Arc<StdMutex<crate::spice_client::CursorState>>,
  /// Agent control channel (host clipboard → VDagent clipboard grab).
  pub port_control_tx: tokio::sync::mpsc::UnboundedSender<SpicePortMsg>,
  /// Whether the guest's VDagent is connected — false means paste must fall back
  /// to typing key events. Updated live by the main-channel task.
  pub agent_available: std::sync::Arc<std::sync::atomic::AtomicBool>,
  /// True while a keystroke has been sent but the guest painted nothing for
  /// seconds — the frontend shows it on the canvas, because "typing does
  /// nothing" and "the picture is frozen" look identical without it.
  pub echo_missing: std::sync::Arc<std::sync::atomic::AtomicBool>,
  /// USB redirection is available: the server opened the usbredir channel.
  pub usb_available: std::sync::Arc<std::sync::atomic::AtomicBool>,
  /// The redirected device (or the last attach error), for the canvas dialog.
  pub usb_state: std::sync::Arc<StdMutex<crate::spice_usb::UsbRedirectState>>,
  /// Commands to the USB worker thread; `None` until the channel is taken.
  pub usb_cmd:
    std::sync::Arc<StdMutex<Option<std::sync::mpsc::Sender<crate::spice_usb::UsbCommand>>>>,
}

// ==================== P6: Jump host / Docker targets ====================

/// Credentials for a secondary target (independent of the jump host).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetAuth {
  pub username: String,
  pub password: Option<String>,
  pub key_path: Option<String>,
  pub passphrase: Option<String>,
}

/// Identifies which remote filesystem a file operation acts upon.
/// Constructed by the frontend, consumed by the backend.
///
/// NOTE: `rename_all = "camelCase"` is intentionally NOT used here — when
/// combined with `tag = "kind"`, serde fails to apply it to variant fields, so
/// we rename the multi-word fields explicitly to match the frontend's camelCase.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum TargetRef {
  /// The current tab's main SSH connection (backwards-compatible).
  #[serde(rename = "session")]
  Session {
    #[serde(rename = "tabId")]
    tab_id: u32,
  },
  /// A secondary remote server reached via ProxyJump through a connected jump tab.
  #[serde(rename = "jumpRemote")]
  JumpRemote {
    #[serde(rename = "jumpTabId")]
    jump_tab_id: u32,
    host: String,
    port: u16,
    auth: TargetAuth,
  },
  /// A Docker container on the jump host, accessed via `docker exec` (no sshd).
  #[serde(rename = "docker")]
  Docker {
    #[serde(rename = "jumpTabId")]
    jump_tab_id: u32,
    container: String,
    user: Option<String>,
  },
  /// A Docker container on **this machine**, accessed by spawning the local
  /// `docker`/`podman` CLI (`LOCAL-DOCKER-PLAN.md` P2). No jump tab: the daemon is local.
  #[serde(rename = "dockerLocal")]
  DockerLocal {
    container: String,
    user: Option<String>,
  },
  /// A container running sshd, reached via ProxyJump (host = container IP).
  #[serde(rename = "dockerSsh")]
  DockerSsh {
    #[serde(rename = "jumpTabId")]
    jump_tab_id: u32,
    host: String,
    port: u16,
    auth: TargetAuth,
  },
  /// The user's local machine (used when the focused tab is a local shell).
  #[serde(rename = "local")]
  Local {
    #[serde(rename = "tabId")]
    tab_id: u32,
  },
  /// A WSL distribution's filesystem (used when the focused tab is a WSL local
  /// shell). Operations run through the local `wsl.exe`.
  #[serde(rename = "wsl")]
  Wsl {
    #[serde(rename = "tabId")]
    tab_id: u32,
    #[serde(default)]
    distro: Option<String>,
  },
  /// An active FTP connection (no terminal — only remote file browsing).
  #[serde(rename = "ftp")]
  Ftp {
    #[serde(rename = "tabId")]
    tab_id: u32,
  },
  /// A Kubernetes pod's filesystem, read through `kubectl exec`. The cluster is
  /// reached however the panel reaches kubectl: on a jump host's session, or here.
  #[serde(rename = "k8sPod")]
  K8sPod {
    host: crate::k8s_host::K8sHostRef,
    #[serde(default)]
    context: Option<String>,
    namespace: String,
    pod: String,
    /// A multi-container pod needs one named; absent means kubectl's default.
    #[serde(default)]
    container: Option<String>,
  },
}

/// A Docker container discovered via `docker ps` on the jump host.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContainerInfo {
  pub id: String,
  pub name: String,
  pub image: String,
  pub state: String,
  pub status: String,
  /// Published/exposed port mappings parsed from the `docker ps` `.Ports` column.
  /// Unpublished (exposed-only) entries keep `host_ip`/`host_port` as `None`.
  pub ports: Vec<crate::docker_analysis::PortMapping>,
}

/// One repository/tag entry returned by `docker images` on the selected host.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageInfo {
  pub id: String,
  pub repository: String,
  pub tag: String,
  pub size: String,
  pub created: String,
}

/// File metadata for a remote target.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMeta {
  pub path: String,
  pub is_dir: bool,
  pub size: u64,
  pub mode: String,
  pub modified: String,
}

/// Per-transfer pause/resume/cancel control
pub struct TransferControl {
  /// Unique per in-flight transfer and echoed in `transfer-progress`, so the
  /// UI can pause/resume one file instead of every transfer in the tab.
  pub id: String,
  pub paused: AtomicBool,
  pub cancelled: AtomicBool,
  pub notify: tokio::sync::Notify,
}

impl TransferControl {
  pub fn new() -> Self {
    Self {
      id: uuid::Uuid::new_v4().to_string(),
      paused: AtomicBool::new(false),
      cancelled: AtomicBool::new(false),
      notify: tokio::sync::Notify::new(),
    }
  }
}

impl Default for TransferControl {
  fn default() -> Self {
    Self::new()
  }
}

/// Shareable handle to the transfer-control registry.
///
/// `Arc<Mutex<..>>` rather than a plain `Mutex` inside `AppState` so an RAII
/// guard (see `commands::TransferGuard`) can hold a clone and clean up on
/// drop *without* keeping a raw `*const AppState` pointer and `unsafe impl
/// Send` alive. Exposing `lock()` keeps the existing
/// `state.transfer_controls.lock()` call sites working unchanged.
#[derive(Clone, Default)]
pub struct TransferRegistry(Arc<StdMutex<HashMap<u32, Vec<Arc<TransferControl>>>>>);

impl TransferRegistry {
  pub fn new() -> Self {
    Self::default()
  }

  pub fn lock(
    &self,
  ) -> std::sync::LockResult<std::sync::MutexGuard<'_, HashMap<u32, Vec<Arc<TransferControl>>>>> {
    self.0.lock()
  }
}

/// One in-flight chunked (streaming) upload. The remote file handle stays
/// open across several `upload_chunk` invokes so a large file is never held
/// in memory (nor shipped through the Tauri JSON IPC as one giant payload).
/// Dropping the session (upload_end / error) closes the SFTP handle.
pub struct UploadSession {
  /// Open remote file handle; implements `AsyncWrite`.
  pub file: russh_sftp::client::fs::File,
  /// Display name used in `transfer-progress` events.
  pub filename: String,
  /// Total bytes expected (from the local file size).
  pub total: u64,
  /// Bytes written so far.
  pub written: u64,
  /// Upload start instant (for `transfer-progress` elapsed reporting).
  pub started: std::time::Instant,
  /// Optional tab id — when present, pause/resume (`pause_transfer`) applies
  /// to this upload and progress events carry the tab id.
  pub tab_id: Option<u32>,
  /// Pause control shared with the frontend pause button.
  pub control: Arc<TransferControl>,
}

/// Shared SFTP session for a directory-upload batch (`upload_batch_start`).
/// Carries the owning tab so a disconnect can drop unfinished batches instead
/// of leaking one SSH connection per abandoned directory upload.
#[derive(Clone)]
pub struct UploadBatch {
  pub tab_id: u32,
  pub sftp: Arc<russh_sftp::client::SftpSession>,
}

/// Active session recording — accumulates events in memory, appended to a
/// per-session NDJSON file under `<data-root>/recordings/<ws>/<group>/<conn>/`
/// (see `rec_file.rs`); SQLite keeps only the session index row. The legacy
/// `session_events` table is no longer written for new recordings, only read
/// for old sessions whose `events_file` column is NULL.
pub struct ActiveRecording {
  pub session_id: String,
  pub session_version: u64,
  pub connection_id: String,
  pub connection_name: String,
  /// Snapshot of the workspace name taken at connect (events-file folder
  /// layer 1). Falls back to the workspace id, then to "default".
  pub workspace_name: Option<String>,
  /// Snapshot of the connection group taken at connect (folder layer 2);
  /// None means the connection is ungrouped (`__ungrouped__` folder).
  pub group_name: Option<String>,
  /// Absolute events-file path snapshot, derived once at connect. The file is
  /// only created lazily on the first non-empty flush — sessions that record
  /// nothing never leave a file or empty folders behind.
  pub events_file: Option<std::path::PathBuf>,
  pub started_at: std::time::Instant,
  pub started_at_iso: String,
  pub seq_counter: u64,
  pub events: Vec<RecordedEvent>,
  pub recording_enabled: bool,
  /// Whether the session row has actually been written to SQLite yet. We only
  /// persist a session once recording is active, so that connections where the
  /// user never started recording don't leave empty rows behind.
  pub db_saved: bool,
}

/// Global application state
pub struct AppState {
  /// The effective data directory (data root) this launch is bound to.
  /// `None` resolves every on-disk artifact (connections.json, window.json,
  /// local_terminals.json, ai_config.json, SQLite db) from
  /// `dirs::config_dir()/wrolp-terminal`; `Some(dir)` redirects all
  /// persistence under `dir`. In production this is always `Some` — resolved
  /// at startup from the `data_root.json` anchor (see `data_root.rs`), so a
  /// user-relocated data directory works everywhere. Integration tests inject
  /// `Some(temp_dir)` so they never touch the real user config.
  pub base_dir: Option<std::path::PathBuf>,
  /// Lock order (global, enforced by convention — never invert):
  /// `connections` → `groups` → `workspaces` → `active_workspace_id`.
  /// Every command that needs more than one of these must acquire them in
  /// this order; holding a later lock while taking an earlier one can deadlock
  /// against `persist_connections`.
  pub connections: StdMutex<Vec<ConnectionConfig>>,
  /// Explicitly declared connection groups (ordered). Empty groups and the
  /// independent sibling order live in this list; see `GroupInfo`.
  pub groups: StdMutex<Vec<GroupInfo>>,
  /// Available workspaces (owned by this app instance).
  pub workspaces: StdMutex<Vec<WorkspaceInfo>>,
  /// Currently active workspace id.
  pub active_workspace_id: StdMutex<String>,
  pub sessions: StdMutex<HashMap<u32, SshSession>>,
  /// Active serial (COM port) terminal sessions: tab_id → session.
  pub serial_sessions: StdMutex<HashMap<u32, SerialSession>>,
  /// Active Telnet terminal sessions: tab_id → session.
  pub telnet_sessions: StdMutex<HashMap<u32, TelnetSession>>,
  /// Active BMC (IPMI SOL) terminal sessions: tab_id → session.
  pub bmc_sessions: StdMutex<HashMap<u32, BmcSession>>,
  /// Active VNC (RFB) remote-display sessions: tab_id → session.
  pub vnc_sessions: StdMutex<HashMap<u32, VncSession>>,
  /// Whether remote-console clipboard sync (VNC and SPICE) is enabled.
  /// Pushed from the frontend (Settings → Security) because the backend cannot
  /// read localStorage. Sessions hold a clone and read it live on every push /
  /// incoming clipboard message, so a toggle applies to already-open consoles
  /// without reconnecting.
  pub console_clipboard_sync: Arc<std::sync::atomic::AtomicBool>,
  /// Per-direction halves of the same switch: `in` = remote → host,
  /// `out` = host → remote. The master switch above still gates both.
  pub console_clipboard_in: Arc<std::sync::atomic::AtomicBool>,
  pub console_clipboard_out: Arc<std::sync::atomic::AtomicBool>,
  /// Active SPICE remote-display sessions: tab_id → session.
  pub spice_sessions: StdMutex<HashMap<u32, SpiceSession>>,
  /// Per-tab SPICE connection diagnostics, newest last. Surfaced in the UI
  /// while a console is still connecting, so a screenshot carries the failure
  /// instead of it living only in the dev terminal.
  pub spice_diag: StdMutex<HashMap<u32, VecDeque<String>>>,
  /// VNC frame ring buffers: tab_id → VideoRing (persistent full-frame +
  /// queue of up-to-4 recently decoded frames the frontend polls).
  pub video_frames: StdMutex<HashMap<u32, crate::vnc_rfb::VideoRing>>,
  /// Latest VNC cursor shape per tab, stamped with a monotonic sequence:
  /// `(seq, shape)`. `poll_video` ships it only when the frontend's last seen
  /// sequence is older.
  pub vnc_cursors: StdMutex<HashMap<u32, (u64, crate::vnc_rfb::CursorShape)>>,
  /// Xinerama screen layout per tab (empty or missing = single screen).
  pub vnc_screens: StdMutex<HashMap<u32, Vec<crate::vnc_rfb::ScreenRect>>>,
  /// SPICE head layout per tab, from MONITORS_CONFIG (empty = single screen).
  pub spice_screens: StdMutex<HashMap<u32, Vec<crate::vnc_rfb::ScreenRect>>>,
  /// Monotonic counter for [`Self::vnc_cursors`].
  pub next_vnc_cursor_seq: AtomicU64,
  /// Active FTP client sessions: tab_id → control stream (no terminal, file panel only).
  pub ftp_sessions: StdMutex<HashMap<u32, crate::ftp_fs::FtpSession>>,
  /// Running in-app FTP server (tools panel).
  pub ftp_server: StdMutex<Option<crate::commands::ftp_server::FtpServerRuntime>>,
  /// Running in-app HTTP(S) file server (tools panel).
  pub http_server: StdMutex<Option<crate::commands::http_server::HttpServerRuntime>>,
  /// Running in-app TFTP server (tools panel).
  pub tftp_server: StdMutex<Option<crate::commands::tftp_server::TftpServerRuntime>>,
  /// All in-flight TFTP transfers (client + server) for the tools panels.
  pub tftp_transfers: StdMutex<HashMap<u64, TransferRow>>,
  /// Next TFTP transfer row id.
  pub next_tftp_id: AtomicU64,
  /// Cancel channels for in-flight TFTP transfers: row_id → sender.
  pub tftp_cancels: StdMutex<HashMap<u64, tokio::sync::oneshot::Sender<()>>>,
  /// Polling output buffer: tab_id → pending text chunks (frontend polls every 100ms)
  pub output_buffers: StdMutex<HashMap<u32, Vec<String>>>,
  /// Per-tab ZMODEM sessions (raw-byte tap before UTF-8 decoding).
  pub modem_sessions: crate::modem::session::ModemRegistry,
  /// ZMODEM auto-receive on a valid `ZRQINIT` header (default on).
  pub modem_auto_receive: std::sync::atomic::AtomicBool,
  /// Default directory for ZMODEM downloads (`None` = OS Downloads folder).
  pub modem_download_dir: StdMutex<Option<std::path::PathBuf>>,
  /// AI output capture sinks for SSH tabs: tab_id → accumulated output.
  /// An entry exists only while an AI-issued command is running on that tab;
  /// `SshHandler::emit` tees a copy of every chunk into it. The local-shell
  /// equivalent lives in `LocalShell::ai_capture`.
  pub ai_captures: StdMutex<HashMap<u32, String>>,
  /// Monotonic counter pairing `ai-term-mark` begin/end events per tab.
  pub next_ai_term_seq: AtomicU64,
  /// Transfer pause controls: tab_id → in-flight controls. A directory upload
  /// runs several transfers concurrently, so each tab can hold many controls;
  /// pause/resume/cancel fan out to all of them.
  pub transfer_controls: TransferRegistry,
  /// In-flight chunked upload sessions: upload_id → session (remote file handle).
  pub upload_sessions: StdMutex<HashMap<u64, UploadSession>>,
  /// Monotonic upload id counter.
  pub next_upload_id: AtomicU64,
  /// Shared SFTP sessions for directory-upload batches: batch_id → session.
  /// A directory upload reuses ONE connection across all its files instead of
  /// opening a fresh SSH+SFTP handshake per file (the previous behaviour).
  /// The session is registered by `upload_batch_start` and dropped by
  /// `upload_batch_end`; each file's `upload_start` clones the `Arc` handle.
  pub upload_batch_sessions: StdMutex<HashMap<u64, UploadBatch>>,
  /// Monotonic upload-batch id counter.
  pub next_upload_batch_id: AtomicU64,
  /// Monotonic connection counter — bumped per new connect() call
  pub next_session_id: AtomicU64,
  /// SQLite database for session recording and command sets
  pub db: DbConn,
  /// Active recordings: tab_id → recording buffer
  pub recordings: StdMutex<HashMap<u32, ActiveRecording>>,
  /// Serializes AI-session file appends (`ai_session_file::append_lines`) so two
  /// concurrent `save_ai_session` calls for the same session cannot interleave
  /// O_APPEND writes (same rationale as `recordings`). A plain unit guard — the
  /// real state lives in the files + `ai_sessions` index.
  pub ai_sessions_write: StdMutex<()>,
  /// Docker log streaming: stream_id → pending text chunks
  pub docker_log_buffers: StdMutex<HashMap<String, Vec<String>>>,
  /// Docker log streaming: stream_id → shutdown sender
  pub docker_log_streams: StdMutex<HashMap<String, tokio::sync::oneshot::Sender<()>>>,
  /// Docker log stream ID counter
  pub next_docker_log_stream_id: AtomicU64,
  /// What `probe_local_docker` last learned about this machine's Docker CLI (`None` =
  /// never probed). Cached because the sidebar probes on boot and every local command
  /// needs the CLI name; `refresh: true` re-runs it.
  pub local_docker: StdMutex<Option<crate::docker_host::DockerProbe>>,
  /// AI chat streaming buffers: chat_id → state
  pub ai_chat_buffers: StdMutex<HashMap<String, AiChatState>>,
  /// Cached AI configuration (loaded at startup)
  pub ai_config: StdMutex<Option<crate::ai::AiConfig>>,
  /// Pending agent pause awaiting user confirmation of a sensitive tool call
  pub ai_pending: StdMutex<Option<AiPendingConfirm>>,
  /// Frontend UI-tool bridge: request id → oneshot sender awaiting the WebView's
  /// JSON result (AI appearance/settings tools). Ids that nobody answers are
  /// dropped on timeout / by `ai_ui_tool_result` silently ignoring unknown ids.
  pub ui_tool_pending: StdMutex<HashMap<u64, tokio::sync::oneshot::Sender<String>>>,
  /// Monotonic id source for `ui_tool_pending`.
  pub next_ui_tool_id: AtomicU64,
  /// Active local shell sessions: tab_id → LocalShell
  pub local_shells: StdMutex<HashMap<u32, LocalShell>>,
  /// Working directory history for local shells (most-recently-used first)
  pub local_shell_dirs: StdMutex<Vec<LocalShellDir>>,
  /// Saved local terminal entries (user-defined local shells with a cwd + shell)
  pub local_terminals: StdMutex<Vec<LocalTerminalEntry>>,
  /// Explicitly declared local-terminal groups (ordered, workspace-scoped).
  pub local_terminal_groups: StdMutex<Vec<GroupInfo>>,
  /// Saved `kubectl port-forward` rules, reopened by the panel in a later session.
  pub k8s_forward_rules: StdMutex<Vec<crate::k8s_forward::K8sForwardRule>>,
  /// Active port-forwarding tunnels: id → runtime (acceptor task + metadata).
  pub tunnels: StdMutex<HashMap<u32, TunnelRuntime>>,
  /// Monotonic tunnel id counter.
  pub next_tunnel_id: AtomicU64,
  /// Active `kubectl port-forward` processes: id → runtime (+ its tunnel, when the
  /// forward runs through a jump host).
  pub k8s_forwards: StdMutex<HashMap<u32, crate::k8s_forward::ForwardRuntime>>,
  /// Monotonic port-forward id counter.
  pub next_k8s_forward_id: AtomicU64,
  /// Live `kubectl logs -f` streams: stream_id → reader state (polled, not pushed).
  pub k8s_log_streams: StdMutex<HashMap<String, crate::k8s_host::LogStream>>,
  /// Monotonic K8s log stream id counter.
  pub next_k8s_log_stream_id: AtomicU64,
  /// What the window's close button does: `true` (the shipped default) parks the
  /// app in the tray, `false` quits it outright. The setting lives in the
  /// frontend (localStorage) and is pushed here on mount and on every change,
  /// because Rust cannot read browser storage; until the first push arrives the
  /// default keeps the pre-setting behaviour (hide to tray).
  pub close_to_tray: AtomicBool,
  /// Whether the tray icon is currently shown. Mirrors the frontend's
  /// `ui.showTray` setting (default on) and is updated by `set_tray_visible` and
  /// by the tray menu's own "hide tray icon" item. The close handler needs it
  /// because hiding the window with no icon left would strand the app with no
  /// way back — so with the tray hidden close must quit instead.
  pub tray_visible: AtomicBool,
}

/// A user-defined local terminal: opens a local shell in `cwd` using `shell`.
/// `shell` is the command invoked by portable_pty (e.g. "cmd", "pwsh",
/// "powershell", "bash", "wsl", or an absolute path to git-bash.exe).
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalTerminalEntry {
  pub id: String,
  pub name: String,
  pub cwd: String,
  pub shell: String,
  /// Optional group path, same escaped `/`-separated format as connection groups.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub group: Option<String>,
  /// Workspace this entry belongs to. Absent on entries written before local
  /// terminals became workspace-scoped, and those resolve to `default`.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub workspace_id: Option<String>,
}

/// The workspace a local terminal entry belongs to (`default` for legacy rows).
pub fn local_entry_workspace(entry: &LocalTerminalEntry) -> &str {
  entry.workspace_id.as_deref().unwrap_or("default")
}

/// One active SSH local port-forwarding tunnel (`ssh -L`). Lives only while
/// its carrier SSH session (a connected tab) is alive; the accept-loop task is
/// aborted on `stop_tunnel` or when that session disconnects.
pub struct TunnelRuntime {
  pub id: u32,
  /// The connected tab whose SSH session carries this tunnel.
  pub tab_id: u32,
  /// Connection id the tab belongs to (for the sidebar tree display).
  pub connection_id: Option<String>,
  /// Saved tunnel-definition id this runtime was started from (if any).
  pub config_id: Option<String>,
  /// Local listen address, e.g. "127.0.0.1:8080".
  pub local_addr: String,
  pub remote_host: String,
  pub remote_port: u32,
  pub name: Option<String>,
  /// Bytes forwarded (best-effort counter, updated by the accept loop).
  pub bytes: u64,
  pub started_at: i64,
  pub abort: tokio::task::AbortHandle,
}

/// Lightweight tunnel info returned to the frontend (no AbortHandle).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelInfo {
  pub id: u32,
  pub tab_id: u32,
  pub connection_id: Option<String>,
  pub config_id: Option<String>,
  pub local_addr: String,
  pub remote_host: String,
  pub remote_port: u32,
  pub name: Option<String>,
  pub bytes: u64,
  pub active: bool,
}

/// A recorded local-shell working directory (for the "recent directories" list).
#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub struct LocalShellDir {
  pub path: String,
  pub shell: Option<String>,
  pub last_used: u64,
}

// ==================== Tools: TFTP transfers & in-app file servers ==========

/// One TFTP transfer row (client and server) shown in the tools panels.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferRow {
  pub id: u64,
  /// "client" or "server".
  pub kind: String,
  /// Remote file name.
  pub name: String,
  /// Peer address (server panel: the remote client; client panel: the server).
  pub peer: String,
  /// "download" or "upload" from the panel's point of view.
  pub direction: String,
  pub transferred: u64,
  /// 0 while unknown (TFTP has no pre-transfer size unless a server advertises tsize).
  pub total: u64,
  /// running / done / error / canceled
  pub status: String,
  pub message: String,
  pub started_ms: u64,
  /// Absolute local path for client-side transfers ("" for server rows).
  pub local_path: String,
}

/// Status snapshot for a running in-app server (FTP / HTTP / TFTP server).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppServerStatus {
  pub running: bool,
  pub kind: String,
  pub port: u16,
  pub started_at_ms: u64,
}

impl AppState {
  /// Build state bound to the real user config dir (normal app behaviour).
  pub fn new(db: DbConn) -> Self {
    Self::new_with_base(db, None)
  }

  /// Build state with an explicit data root. `Some(dir)` redirects all
  /// persistence under `dir`; `None` falls back to `dirs::config_dir()/
  /// wrolp-terminal`. Production resolves the root from the `data_root.json`
  /// anchor before calling this (always `Some`); `tauri::test` integration
  /// tests inject `Some(temp_dir)` so they never touch the real user config.
  pub fn new_with_base(db: DbConn, base_dir: Option<std::path::PathBuf>) -> Self {
    let (connections, groups, workspaces, active_workspace_id) =
      get_initial_connections(base_dir.as_deref());
    let ai_config = crate::ai::load_ai_config_in(base_dir.as_deref()).ok();
    let local_terminals = get_initial_local_terminals(base_dir.as_deref());
    let local_terminal_groups = get_initial_local_terminal_groups(base_dir.as_deref());
    let k8s_forward_rules = crate::k8s_forward::load_rules(base_dir.as_deref());
    Self {
      base_dir,
      connections: StdMutex::new(connections),
      groups: StdMutex::new(groups),
      workspaces: StdMutex::new(workspaces),
      active_workspace_id: StdMutex::new(active_workspace_id),
      sessions: StdMutex::new(HashMap::new()),
      serial_sessions: StdMutex::new(HashMap::new()),
      telnet_sessions: StdMutex::new(HashMap::new()),
      bmc_sessions: StdMutex::new(HashMap::new()),
      vnc_sessions: StdMutex::new(HashMap::new()),
      console_clipboard_sync: Arc::new(std::sync::atomic::AtomicBool::new(true)),
      console_clipboard_in: Arc::new(std::sync::atomic::AtomicBool::new(true)),
      console_clipboard_out: Arc::new(std::sync::atomic::AtomicBool::new(true)),
      spice_sessions: StdMutex::new(HashMap::new()),
      spice_diag: StdMutex::new(HashMap::new()),
      video_frames: StdMutex::new(HashMap::new()),
      vnc_cursors: StdMutex::new(HashMap::new()),
      vnc_screens: StdMutex::new(HashMap::new()),
      spice_screens: StdMutex::new(HashMap::new()),
      next_vnc_cursor_seq: AtomicU64::new(1),
      ftp_sessions: StdMutex::new(HashMap::new()),
      ftp_server: StdMutex::new(None),
      http_server: StdMutex::new(None),
      tftp_server: StdMutex::new(None),
      tftp_transfers: StdMutex::new(HashMap::new()),
      next_tftp_id: AtomicU64::new(1),
      tftp_cancels: StdMutex::new(HashMap::new()),
      output_buffers: StdMutex::new(HashMap::new()),
      modem_sessions: crate::modem::session::ModemRegistry::new(),
      modem_auto_receive: std::sync::atomic::AtomicBool::new(true),
      modem_download_dir: StdMutex::new(None),
      ai_captures: StdMutex::new(HashMap::new()),
      next_ai_term_seq: AtomicU64::new(1),
      transfer_controls: TransferRegistry::new(),
      next_session_id: AtomicU64::new(1),
      db,
      recordings: StdMutex::new(HashMap::new()),
      ai_sessions_write: StdMutex::new(()),
      docker_log_buffers: StdMutex::new(HashMap::new()),
      docker_log_streams: StdMutex::new(HashMap::new()),
      next_docker_log_stream_id: AtomicU64::new(1),
      local_docker: StdMutex::new(None),
      ai_chat_buffers: StdMutex::new(HashMap::new()),
      ai_config: StdMutex::new(ai_config),
      ai_pending: StdMutex::new(None),
      ui_tool_pending: StdMutex::new(HashMap::new()),
      next_ui_tool_id: AtomicU64::new(1),
      local_shells: StdMutex::new(HashMap::new()),
      local_shell_dirs: StdMutex::new(Vec::new()),
      local_terminals: StdMutex::new(local_terminals),
      local_terminal_groups: StdMutex::new(local_terminal_groups),
      k8s_forward_rules: StdMutex::new(k8s_forward_rules),
      tunnels: StdMutex::new(HashMap::new()),
      next_tunnel_id: AtomicU64::new(1),
      k8s_forwards: StdMutex::new(HashMap::new()),
      next_k8s_forward_id: AtomicU64::new(1),
      k8s_log_streams: StdMutex::new(HashMap::new()),
      next_k8s_log_stream_id: AtomicU64::new(1),
      upload_sessions: StdMutex::new(HashMap::new()),
      next_upload_id: AtomicU64::new(1),
      upload_batch_sessions: StdMutex::new(HashMap::new()),
      next_upload_batch_id: AtomicU64::new(1),
      // Default hides to tray: preserves the behaviour shipped before this
      // setting existed, until the frontend pushes the user's choice.
      close_to_tray: AtomicBool::new(true),
      // The tray is shown by default; the frontend's `ui.showTray` setting is
      // pushed on mount and can turn it off. `tray::init` clears this if the
      // icon could not be created at all.
      tray_visible: AtomicBool::new(true),
    }
  }
}

/// Load saved local terminal entries from `local_terminals.json`.
fn get_initial_local_terminals(base_dir: Option<&std::path::Path>) -> Vec<LocalTerminalEntry> {
  let path = base_dir
    .map(local_terminals_path_in)
    .or_else(get_local_terminals_path);
  if let Some(ref path) = path {
    if path.exists() {
      if let Ok(content) = std::fs::read_to_string(path) {
        if let Ok(entries) = serde_json::from_str::<Vec<LocalTerminalEntry>>(&content) {
          return entries;
        }
      }
    }
  }
  Vec::new()
}

/// Path to the local terminals config file.
pub fn get_local_terminals_path() -> Option<std::path::PathBuf> {
  dirs::config_dir().map(|p| p.join("wrolp-terminal").join("local_terminals.json"))
}

/// Local-terminals path under an explicit base dir (test override).
pub fn local_terminals_path_in(base_dir: &std::path::Path) -> std::path::PathBuf {
  base_dir.join("local_terminals.json")
}

/// Load saved local-terminal group declarations from `local_terminal_groups.json`.
fn get_initial_local_terminal_groups(base_dir: Option<&std::path::Path>) -> Vec<GroupInfo> {
  let path = base_dir
    .map(local_terminal_groups_path_in)
    .or_else(get_local_terminal_groups_path);
  if let Some(ref path) = path {
    if path.exists() {
      if let Ok(content) = std::fs::read_to_string(path) {
        if let Ok(groups) = serde_json::from_str::<Vec<GroupInfo>>(&content) {
          return groups;
        }
      }
    }
  }
  Vec::new()
}

/// Path to the local-terminal groups config file.
pub fn get_local_terminal_groups_path() -> Option<std::path::PathBuf> {
  dirs::config_dir().map(|p| p.join("wrolp-terminal").join("local_terminal_groups.json"))
}

/// Local-terminal groups path under an explicit base dir (test override).
pub fn local_terminal_groups_path_in(base_dir: &std::path::Path) -> std::path::PathBuf {
  base_dir.join("local_terminal_groups.json")
}

/// Load initial connection list, groups, workspaces, and active workspace id from
/// config. Supports v3 (groups), v2 (workspace-aware) and v1 (encrypted) formats,
/// and transparently migrates legacy plaintext files by re-writing them in the
/// current format.
type InitialState = (
  Vec<ConnectionConfig>,
  Vec<GroupInfo>,
  Vec<WorkspaceInfo>,
  String,
);

fn get_initial_connections(base_dir: Option<&std::path::Path>) -> InitialState {
  let path = base_dir
    .map(connections_path_in)
    .or_else(get_connections_path);
  if let Some(ref path) = path {
    if path.exists() {
      if let Ok(content) = std::fs::read_to_string(path) {
        return load_connections_content(path, &content);
      }
    }
  }
  let default_ws = default_workspace();
  (
    Vec::new(),
    Vec::new(),
    vec![default_ws],
    "default".to_string(),
  )
}

fn default_workspace() -> WorkspaceInfo {
  WorkspaceInfo {
    id: "default".to_string(),
    name: "Default".to_string(),
    created_at: chrono::Utc::now().to_rfc3339(),
  }
}

fn load_connections_content(path: &std::path::Path, content: &str) -> InitialState {
  // v3: { "version": 3, ..., "groups": [{ "path", "workspaceId" }] }
  // v2: { "version": 2, "workspaces": [...], "activeWorkspaceId": "...", "connections": [...] }
  if let Ok(file) = serde_json::from_str::<PersistedFile>(content) {
    if file.version >= 2 {
      let mut out = Vec::with_capacity(file.connections.len());
      for p in &file.connections {
        match ConnectionConfig::from_persisted(p) {
          Ok(c) => out.push(c),
          Err(e) => eprintln!("[connections] failed to decrypt a connection: {}", e),
        }
      }
      let workspaces = if file.workspaces.is_empty() {
        vec![default_workspace()]
      } else {
        file.workspaces
      };
      // A v2 file has no `groups` field at all: serde's default leaves it empty.
      return (out, file.groups, workspaces, file.active_workspace_id);
    }
    if file.version == 1 {
      // v1 → v2 migration: add a default workspace, assign legacy connections to it.
      let mut out = Vec::with_capacity(file.connections.len());
      for p in &file.connections {
        match ConnectionConfig::from_persisted(p) {
          Ok(c) => {
            out.push(c);
          }
          Err(e) => eprintln!("[connections] failed to decrypt a connection: {}", e),
        }
      }
      let default_ws = default_workspace();
      // Assign all v1 connections to the default workspace.
      for conn in &mut out {
        conn.workspace_id = Some("default".to_string());
      }
      // Persist as the current format immediately.
      if let Err(e) = write_encrypted_connections(path, &out, &[], &[default_ws.clone()], "default")
      {
        eprintln!("[connections] v1→v3 migration failed: {}", e);
      }
      return (out, Vec::new(), vec![default_ws], "default".to_string());
    }
  }

  // Legacy plaintext format (bare array of ConnectionConfig). Migrate to v2.
  if let Ok(mut old) = serde_json::from_str::<Vec<ConnectionConfig>>(content) {
    for conn in &mut old {
      conn.workspace_id = Some("default".to_string());
    }
    let default_ws = default_workspace();
    if let Err(e) = write_encrypted_connections(path, &old, &[], &[default_ws.clone()], "default") {
      eprintln!("[connections] legacy→v3 migration failed: {}", e);
    }
    return (old, Vec::new(), vec![default_ws], "default".to_string());
  }

  let default_ws = default_workspace();
  (
    Vec::new(),
    Vec::new(),
    vec![default_ws],
    "default".to_string(),
  )
}

#[cfg(test)]
mod kind_inference_tests {
  use super::{ConnectionConfig, PersistedConnection};

  fn base() -> PersistedConnection {
    PersistedConnection {
      id: "c1".into(),
      name: "n".into(),
      host: "h".into(),
      port: 22,
      username: "root".into(),
      password_enc: None,
      key_path: None,
      passphrase_enc: None,
      description: None,
      group: None,
      startup_dir: None,
      workspace_id: None,
      tunnels: vec![],
      kind: None,
      port_name: None,
      baud_rate: None,
      data_bits: None,
      stop_bits: None,
      parity: None,
      flow_control: None,
      auto_login: None,
      vnc_via_connection_id: None,
      vnc_via_remote_host: None,
      vnc_auth_type: None,
      vnc_view_only: None,
      vnc_color_depth: None,
      vnc_continuous_updates: None,
      vnc_tls: None,
      spice_tls: None,
      spice_shared_folder: None,
      spice_compression: None,
      spice_smartcard: None,
    }
  }

  /// The TLS-before-RFB switch must survive the encrypted on-disk round-trip —
  /// it is dropped silently if `PersistedConnection` lacks the field.
  #[test]
  fn vnc_tls_survives_persistence() {
    let mut p = base();
    p.kind = Some("vnc".into());
    p.vnc_tls = Some(true);
    let json = serde_json::to_string(&p).unwrap();
    assert!(json.contains("\"vncTls\":true"), "json was {json}");
    let back: PersistedConnection = serde_json::from_str(&json).unwrap();
    let conn = ConnectionConfig::from_persisted(&back).unwrap();
    assert_eq!(conn.vnc_tls, Some(true));
  }

  /// The load path, not the helper: a record read off disk must come back with the
  /// kind the connect path can act on.
  fn loaded(mut p: PersistedConnection) -> Option<String> {
    // A secret blob would need the vault, and these cases are not about secrets.
    p.password_enc = None;
    ConnectionConfig::from_persisted(&p)
      .ok()
      .and_then(|c| c.kind)
  }

  #[test]
  fn a_port_name_or_framing_field_recovers_a_serial_connection() {
    let mut p = base();
    p.host = "COM3".into();
    p.port_name = Some("COM3".into());
    assert_eq!(loaded(p).as_deref(), Some("serial"));

    // The framing fields alone are enough: only the serial editor writes them.
    let mut p = base();
    p.baud_rate = Some(115200);
    assert_eq!(loaded(p).as_deref(), Some("serial"));

    // A blank port name is not evidence of anything.
    let mut p = base();
    p.port_name = Some("  ".into());
    assert_eq!(loaded(p), None);
  }

  #[test]
  fn auto_login_recovers_a_telnet_connection_but_nothing_else_does() {
    let mut p = base();
    p.auto_login = Some(true);
    assert_eq!(loaded(p).as_deref(), Some("telnet"));

    // `autoLogin: false` is what the other editors leave behind too, so it must not
    // be read as Telnet; nor may port 23, which an SSH server can sit on.
    let mut p = base();
    p.auto_login = Some(false);
    p.port = 23;
    assert_eq!(loaded(p), None);
  }

  #[test]
  fn a_stored_kind_is_never_overwritten_by_the_inference() {
    // The evidence is only for records that predate `kind`; a saved kind wins, so a
    // connection deliberately set to SSH with stale serial fields left behind stays
    // SSH rather than being flipped back on every load.
    let mut p = base();
    p.kind = Some("ssh".into());
    p.port_name = Some("COM3".into());
    assert_eq!(loaded(p).as_deref(), Some("ssh"));
  }

  #[test]
  fn a_plain_record_stays_undifferentiated() {
    assert_eq!(loaded(base()), None);
  }
}

#[cfg(test)]
mod switched_user_tests {
  use super::{take_switched_user, SwitchedUser, SWITCHED_USER_IDLE_TIMEOUT};
  use std::time::{Duration, Instant};

  #[test]
  fn a_fresh_switch_is_alive_and_reports_itself_as_used() {
    let su = SwitchedUser::new("root".into(), "pw".into());
    assert!(!su.expired());
  }

  #[test]
  fn an_idle_identity_expires_and_using_it_restarts_the_window() {
    let mut su = SwitchedUser::new("root".into(), "pw".into());
    su.since = Instant::now() - SWITCHED_USER_IDLE_TIMEOUT - Duration::from_secs(1);
    assert!(su.expired());

    su.touch();
    assert!(!su.expired());
  }

  #[test]
  fn an_idle_identity_is_dropped_instead_of_being_handed_out() {
    let mut slot = Some(SwitchedUser::new("root".into(), "pw".into()));
    slot.as_mut().unwrap().since =
      Instant::now() - SWITCHED_USER_IDLE_TIMEOUT - Duration::from_secs(1);

    assert!(take_switched_user(&mut slot).is_none());
    // The grant is gone for good, not just skipped this once.
    assert!(slot.is_none());
  }

  #[test]
  fn a_standing_grant_survives_its_uses() {
    let mut slot = Some(SwitchedUser::new("root".into(), "pw".into()));
    assert_eq!(take_switched_user(&mut slot).unwrap().username, "root");
    assert!(slot.is_some());
    assert_eq!(take_switched_user(&mut slot).unwrap().username, "root");
  }

  #[test]
  fn a_one_shot_grant_is_retired_by_its_first_use() {
    let mut slot = Some(SwitchedUser::one_shot("deploy".into(), "pw".into()));
    assert_eq!(take_switched_user(&mut slot).unwrap().username, "deploy");
    assert!(slot.is_none(), "a one-shot grant must not be reusable");
    assert!(take_switched_user(&mut slot).is_none());
  }
}

#[cfg(test)]
mod vnc_via_tunnel_persist_tests {
  use super::*;

  /// `save_connection` deserialises the frontend payload into
  /// `ConnectionConfig`, so a field missing from that struct is silently
  /// dropped before the encrypted write — the selection then "cannot be
  /// saved". This walks the whole save→disk→load path.
  #[test]
  fn vnc_via_tunnel_fields_survive_save_and_load() {
    let cfg: ConnectionConfig = serde_json::from_value(serde_json::json!({
      "id": "v1",
      "name": "VNC box",
      "host": "192.168.12.130",
      "port": 5902,
      "username": "",
      "kind": "vnc",
      "vncViaConnectionId": "ssh1",
      "vncViaRemoteHost": "10.0.0.5",
      "vncAuthType": "vencrypt",
      "vncViewOnly": true,
      "vncColorDepth": 16,
      "vncContinuousUpdates": true
    }))
    .expect("frontend payload must deserialize into ConnectionConfig");

    let dir = std::env::temp_dir().join(format!("wrolp-vnc-via-rt-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = connections_path_in(&dir);

    write_encrypted_connections(&path, &[cfg], &[], &[default_workspace()], "default")
      .expect("write encrypted connections");
    let (loaded, _, _, _) = get_initial_connections(Some(&dir));
    let _ = std::fs::remove_dir_all(&dir);

    assert_eq!(loaded.len(), 1);
    assert_eq!(loaded[0].vnc_via_connection_id.as_deref(), Some("ssh1"));
    assert_eq!(loaded[0].vnc_via_remote_host.as_deref(), Some("10.0.0.5"));
    // Display/auth fields must survive the same path (the struct pair drops
    // anything they do not list).
    assert_eq!(loaded[0].vnc_auth_type.as_deref(), Some("vencrypt"));
    assert_eq!(loaded[0].vnc_view_only, Some(true));
    assert_eq!(loaded[0].vnc_color_depth, Some(16));
    assert_eq!(loaded[0].vnc_continuous_updates, Some(true));
  }
}
