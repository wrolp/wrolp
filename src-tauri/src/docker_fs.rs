//! Docker container filesystem access via `docker exec` on the jump host (P6).
//!
//! Most containers have no sshd, so file operations run as commands through an
//! SSH exec channel on the jump host: `docker exec <cid> <cmd>`. The shared
//! command-driven [`CmdFs`] turns those commands into a
//! [`RemoteFs`](crate::remote_fs::RemoteFs); paths are always passed as
//! positional arguments to a `sh -c` script (never interpolated into the script
//! text) to avoid shell-injection issues.

use russh::client::Handle;
use russh::ChannelMsg;
use std::sync::Arc;

use crate::cmd_fs::{CmdFs, Runner};
use crate::ssh_session::{AppState, ContainerInfo, SshHandler};

/// Shell-quote a single argument for the remote (jump host) shell.
pub(crate) fn shell_quote(s: &str) -> String {
  format!("'{}'", s.replace('\'', "'\\''"))
}

/// Run a command on the jump host over an existing SSH handle, capturing
/// stdout, stderr and exit status. Each argv element is shell-quoted so the
/// remote shell passes it through unchanged.
pub(crate) async fn exec_on_jump(
  jump: &Handle<SshHandler>,
  argv: &[String],
  stdin: Option<&[u8]>,
) -> Result<(Vec<u8>, Vec<u8>, u32), String> {
  if jump.is_closed() {
    return Err("Jump host connection is closed".into());
  }
  let cmd = argv
    .iter()
    .map(|a| shell_quote(a))
    .collect::<Vec<_>>()
    .join(" ");

  let mut channel = jump
    .channel_open_session()
    .await
    .map_err(|e| format!("Failed to open exec channel: {}", e))?;
  channel
    .exec(true, cmd)
    .await
    .map_err(|e| format!("Failed to exec on jump host: {}", e))?;

  if let Some(data) = stdin {
    channel
      .data(data)
      .await
      .map_err(|e| format!("Failed to write stdin: {}", e))?;
    channel
      .eof()
      .await
      .map_err(|e| format!("Failed to send stdin EOF: {}", e))?;
  }

  let mut stdout = Vec::new();
  let mut stderr = Vec::new();
  let mut status = 0u32;
  while let Some(msg) = channel.wait().await {
    match msg {
      ChannelMsg::Data { data } => stdout.extend_from_slice(&data),
      ChannelMsg::ExtendedData { ext, data } => {
        if ext == 1 {
          stderr.extend_from_slice(&data);
        }
      }
      ChannelMsg::ExitStatus { exit_status } => status = exit_status,
      ChannelMsg::Eof | ChannelMsg::Close => break,
      _ => {}
    }
  }
  Ok((stdout, stderr, status))
}

/// Open a streaming exec channel on the jump host — for long-running commands
/// like `docker logs -f`. The caller must read from the returned channel in
/// a background loop and close it when done.
pub(crate) async fn exec_streaming_on_jump(
  jump: &Handle<SshHandler>,
  argv: &[String],
) -> Result<russh::Channel<russh::client::Msg>, String> {
  if jump.is_closed() {
    return Err("Jump host connection is closed".into());
  }
  let cmd = argv
    .iter()
    .map(|a| shell_quote(a))
    .collect::<Vec<_>>()
    .join(" ");

  let channel = jump
    .channel_open_session()
    .await
    .map_err(|e| format!("Failed to open exec channel: {}", e))?;
  channel
    .exec(true, cmd)
    .await
    .map_err(|e| format!("Failed to exec on jump host: {}", e))?;
  Ok(channel)
}

/// How a `docker exec` reaches its daemon: over an SSH exec channel on the jump host, or
/// by spawning the CLI on this machine (`LOCAL-DOCKER-PLAN.md` P2).
pub(crate) enum DockerTransport {
  Jump(Arc<Handle<SshHandler>>),
  /// The CLI resolved by `probe_local_docker` — `docker` or `podman`.
  Local {
    bin: String,
  },
}

/// Runs commands inside a Docker container via `docker exec`.
pub(crate) struct DockerRunner {
  transport: DockerTransport,
  container: String,
  user: Option<String>,
}

impl DockerRunner {
  /// Build `docker exec` argv: `docker exec [-i] [-u user] <cid> <inner...>`.
  fn argv(&self, interactive: bool, inner: &[String]) -> Vec<String> {
    let mut v = vec!["docker".to_string(), "exec".to_string()];
    if interactive {
      v.push("-i".to_string());
    }
    if let Some(u) = &self.user {
      v.push("-u".to_string());
      v.push(u.clone());
    }
    v.push(self.container.clone());
    v.extend(inner.iter().cloned());
    v
  }
}

#[async_trait::async_trait]
impl Runner for DockerRunner {
  async fn run(
    &self,
    inner: &[String],
    stdin: Option<&[u8]>,
  ) -> Result<(Vec<u8>, Vec<u8>, u32), String> {
    // `-i` is only added when we actually feed stdin: an interactive exec with
    // no EOF would otherwise block waiting for input.
    let argv = self.argv(stdin.is_some(), inner);
    match &self.transport {
      DockerTransport::Jump(jump) => exec_on_jump(jump, &argv, stdin).await,
      // argv[0] is the placeholder CLI name the builder put there; the local runner was
      // built with the *probed* one, so the caller's word is never trusted.
      DockerTransport::Local { bin } => crate::docker_host::exec_bin(bin, &argv[1..], stdin).await,
    }
  }
}

/// Build a Docker-container filesystem backed by `docker exec` on the jump host.
pub(crate) fn new_docker_fs(
  jump: Arc<Handle<SshHandler>>,
  container: String,
  user: Option<String>,
) -> CmdFs<DockerRunner> {
  CmdFs::new(
    DockerRunner {
      transport: DockerTransport::Jump(jump),
      container,
      user,
    },
    false,
  )
}

/// Build a Docker-container filesystem for a container on **this machine**: the probed CLI
/// is spawned directly, so the argv never passes through a shell.
pub(crate) fn new_local_docker_fs(
  bin: String,
  container: String,
  user: Option<String>,
) -> CmdFs<DockerRunner> {
  CmdFs::new(
    DockerRunner {
      transport: DockerTransport::Local { bin },
      container,
      user,
    },
    false,
  )
}

/// List Docker containers reachable from `host` via `docker ps`.
pub async fn list_docker_containers(
  state: &tauri::State<'_, AppState>,
  host: &crate::docker_host::DockerHostRef,
) -> Result<Vec<ContainerInfo>, String> {
  // NOTE: docker's `--format` template only exposes `.Status` (e.g. "Up 3 hours",
  // "Exited (0) 2 days ago") on `containerContext`. There is no top-level `.State`
  // field, so we derive the normalized state word from the Status text instead.
  // `-a` lists all containers (running + stopped); callers filter by state.
  let argv = vec![
    "docker".to_string(),
    "ps".to_string(),
    "-a".to_string(),
    "--format".to_string(),
    "{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}".to_string(),
  ];
  let (out, err, status) = crate::docker_host::exec_docker(state, host, &argv, None).await?;
  if status != 0 {
    let hint = match host {
      crate::docker_host::DockerHostRef::Ssh { .. } => "does the jump user have docker permission?",
      crate::docker_host::DockerHostRef::Local => "is the local daemon running?",
    };
    return Err(format!(
      "docker ps failed ({hint}): {}",
      String::from_utf8_lossy(&err).trim()
    ));
  }
  let text = String::from_utf8_lossy(&out);
  let mut list = Vec::new();
  for line in text.lines() {
    if line.trim().is_empty() {
      continue;
    }
    let mut p = line.splitn(5, '\t');
    let id = p.next().unwrap_or("").to_string();
    let name = p.next().unwrap_or("").to_string();
    let image = p.next().unwrap_or("").to_string();
    let status = p.next().unwrap_or("").to_string();
    let ports_raw = p.next().unwrap_or("").to_string();
    list.push(ContainerInfo {
      id,
      name,
      image,
      state: normalize_state(&status),
      status,
      ports: parse_ps_ports(&ports_raw),
    });
  }
  Ok(list)
}

/// Parse the `.Ports` column from `docker ps` (e.g.
/// `"0.0.0.0:8080->80/tcp, :::8080->80/tcp"` or `"80/tcp"`) into structured
/// mappings. Unpublished (exposed-only) entries keep `host_ip`/`host_port` as
/// `None`, so the UI can render them distinctly from published bindings.
///
/// Docker publishes a port on both IPv4 (`0.0.0.0`) and IPv6 (`::`) by default,
/// so `.Ports` lists the *same* `hostPort→containerPort` twice (only the host ip
/// differs). Those dual-stack bindings collapse into one entry, keyed by
/// `(hostPort, containerPort)`; two genuinely different host ports for one
/// container port (e.g. `8080->80/tcp, 8081->80/tcp`) are kept apart.
fn parse_ps_ports(raw: &str) -> Vec<crate::docker_analysis::PortMapping> {
  use std::collections::HashSet;
  let mut out = Vec::new();
  let mut seen: HashSet<(Option<String>, String)> = HashSet::new();
  for entry in raw.split(',') {
    let entry = entry.trim();
    if entry.is_empty() {
      continue;
    }
    let (host, container) = match entry.split_once("->") {
      Some((h, c)) => (h.trim(), c.trim()),
      None => ("", entry),
    };
    if container.is_empty() {
      continue;
    }
    let (host_ip, host_port) = parse_host_side(host);
    // Skip a binding whose hostPort+containerPort we already emitted — this is
    // the dual-stack duplicate (0.0.0.0 vs ::), not a distinct mapping.
    let key = (host_port.clone(), container.to_string());
    if !seen.insert(key) {
      continue;
    }
    out.push(crate::docker_analysis::PortMapping {
      container_port: container.to_string(),
      host_ip,
      host_port,
    });
  }
  out
}

/// Split a published binding's host side (`"0.0.0.0:8080"`, `"[::]:8080"`,
/// `":::8080"` or just `"8080"`) into an optional ip and port.
fn parse_host_side(host: &str) -> (Option<String>, Option<String>) {
  if host.is_empty() {
    return (None, None);
  }
  // Bracketed IPv6 form: `[::]:8080`.
  if let Some(rest) = host.strip_prefix('[') {
    if let Some(i) = rest.find(']') {
      let ip = rest[..i].trim();
      let port = rest[i + 1..].trim().strip_prefix(':').unwrap_or("").trim();
      return (
        (!ip.is_empty()).then(|| ip.to_string()),
        (!port.is_empty()).then(|| port.to_string()),
      );
    }
  }
  // Split on the *last* colon so an IPv6 host ip (`:::8080` ⇒ ip `::`, port
  // `8080`) is not mistaken for a port number.
  match host.rfind(':') {
    Some(idx) => {
      let ip = host[..idx].trim();
      let port = host[idx + 1..].trim();
      (
        (!ip.is_empty()).then(|| ip.to_string()),
        (!port.is_empty()).then(|| port.to_string()),
      )
    }
    None => (None, Some(host.to_string())),
  }
}

/// Map a docker `Status` string to a normalized, lowercase state word
/// (`running` / `exited` / `paused` / `dead` / `created` / `restarting`).
fn normalize_state(status: &str) -> String {
  let word = status
    .split_whitespace()
    .next()
    .unwrap_or("")
    .to_lowercase();
  match word.as_str() {
    // Docker still prefixes paused containers with "Up"; inspect the marker first.
    "up"
      if status
        .split_whitespace()
        .any(|part| part.eq_ignore_ascii_case("(paused)")) =>
    {
      "paused".into()
    }
    "up" => "running".into(),
    "exited" => "exited".into(),
    "paused" => "paused".into(),
    "dead" => "dead".into(),
    "created" => "created".into(),
    "restarting" => "restarting".into(),
    other => other.to_string(),
  }
}

#[cfg(test)]
mod tests {
  use super::{normalize_state, parse_host_side, parse_ps_ports};

  #[test]
  fn normalize_state_recognizes_paused_up_containers() {
    for status in ["Up 3 hours (Paused)", "Up 1 minute (paused)", "Paused"] {
      assert_eq!(normalize_state(status), "paused", "{status}");
    }
  }

  #[test]
  fn normalize_state_preserves_other_states() {
    for (status, expected) in [
      ("Up 3 hours", "running"),
      ("Up 3 hours (healthy)", "running"),
      ("Up 3 hours (unhealthy)", "running"),
      ("Restarting (1) 10 seconds ago", "restarting"),
      ("Exited (0) 2 days ago", "exited"),
      ("Created", "created"),
      ("Dead", "dead"),
      ("Unknown state", "unknown"),
      ("Removing", "removing"),
      ("", ""),
    ] {
      assert_eq!(normalize_state(status), expected, "{status}");
    }
  }

  #[test]
  fn parse_ps_ports_handles_published_and_exposed_entries() {
    // Empty / no ports column.
    assert!(parse_ps_ports("").is_empty());
    assert!(parse_ps_ports("  ").is_empty());

    // Exposed-only ports (no `->`) keep host fields None.
    let exposed = parse_ps_ports("80/tcp, 443/tcp");
    assert_eq!(exposed.len(), 2);
    assert_eq!(exposed[0].container_port, "80/tcp");
    assert_eq!(exposed[0].host_ip, None);
    assert_eq!(exposed[0].host_port, None);
    assert_eq!(exposed[1].container_port, "443/tcp");

    // Published IPv4 binding.
    let v4 = parse_ps_ports("0.0.0.0:8080->80/tcp");
    assert_eq!(v4.len(), 1);
    assert_eq!(v4[0].container_port, "80/tcp");
    assert_eq!(v4[0].host_ip.as_deref(), Some("0.0.0.0"));
    assert_eq!(v4[0].host_port.as_deref(), Some("8080"));

    // IPv6 binding rendered both ways docker emits it.
    let v6_bracket = parse_ps_ports("[::]:443->443/tcp");
    assert_eq!(v6_bracket[0].host_ip.as_deref(), Some("::"));
    assert_eq!(v6_bracket[0].host_port.as_deref(), Some("443"));
    let v6_plain = parse_ps_ports(":::9000->9000/tcp");
    assert_eq!(v6_plain[0].host_ip.as_deref(), Some("::"));
    assert_eq!(v6_plain[0].host_port.as_deref(), Some("9000"));

    // Mixed published + exposed in one column.
    let mixed = parse_ps_ports("0.0.0.0:8080->80/tcp, 53/udp");
    assert_eq!(mixed.len(), 2);
    assert_eq!(mixed[1].container_port, "53/udp");
    assert_eq!(mixed[1].host_port, None);

    // Host side with no ip is just a port.
    let bare = parse_host_side("8080");
    assert_eq!(bare, (None, Some("8080".to_string())));
  }

  #[test]
  fn parse_ps_ports_collapses_dual_stack_duplicates() {
    // Docker publishes on both 0.0.0.0 and :: → the same hostPort→containerPort
    // is listed twice; collapse to one entry and keep the IPv4 mapping.
    let dual = parse_ps_ports("0.0.0.0:2200->2200/tcp, :::2200->2200/tcp");
    assert_eq!(dual.len(), 1);
    assert_eq!(dual[0].container_port, "2200/tcp");
    assert_eq!(dual[0].host_port.as_deref(), Some("2200"));
    assert_eq!(dual[0].host_ip.as_deref(), Some("0.0.0.0"));

    // Two genuinely different host ports for one container port are kept apart.
    let distinct = parse_ps_ports("0.0.0.0:8080->80/tcp, 0.0.0.0:8081->80/tcp");
    assert_eq!(distinct.len(), 2);

    // A full column mixing dual-stack pairs and a distinct binding stays de-duped.
    let col = parse_ps_ports(
      "0.0.0.0:2200->2200/tcp, :::2200->2200/tcp, 0.0.0.0:2222->22/tcp, :::2222->22/tcp, 2443->443/tcp",
    );
    assert_eq!(col.len(), 3);
  }
}
