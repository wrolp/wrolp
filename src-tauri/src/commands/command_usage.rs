use super::*;
use crate::host_commands::EnumRoute;

// ==================== Command usage library (cached --help) ====================
//
// Cached help bodies only fill after an explicit action (the usage card's
// Alt+?), never on a keystroke. Reads in the completion pool consume the
// in-memory snapshot fed from `list_command_usage`.

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveCommandUsageInput {
  pub command: String,
  #[serde(default)]
  pub subcommand: String,
  #[serde(default)]
  pub version: String,
  pub raw_help: String,
  /// `device` (captured from a host) or `local`; defaults to `device`.
  #[serde(default)]
  pub origin: Option<String>,
  /// When present, the reported version is remembered per device too.
  #[serde(default)]
  pub fingerprint: Option<String>,
}

fn clean_command(raw: &str) -> Result<String, String> {
  let command = raw.trim();
  if command.is_empty()
    || !command
      .chars()
      .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/'))
  {
    return Err("Invalid command name".into());
  }
  Ok(command.to_string())
}

fn clean_label(raw: &str, field: &str) -> Result<String, String> {
  let value = raw.trim();
  if value.len() > 200 || value.chars().any(|c| c.is_control()) {
    return Err(format!("Invalid {field}"));
  }
  Ok(value.to_string())
}

/// Normalize, hash and cache one command's help body, then map its version.
/// Returns the stored DTO (with flags already extracted for completion).
#[tauri::command]
pub async fn save_command_usage(
  app: tauri::AppHandle,
  state: tauri::State<'_, AppState>,
  input: SaveCommandUsageInput,
) -> Result<db::CommandUsageDto, String> {
  let command = clean_command(&input.command)?;
  let subcommand = clean_label(&input.subcommand, "subcommand")?;
  let version = clean_label(&input.version, "version")?;
  let origin = match input.origin.as_deref().map(str::trim) {
    None | Some("") | Some("device") => "device",
    Some("local") => "local",
    Some(_) => return Err("Invalid usage origin".into()),
  };
  let normalized = crate::command_usage::normalize_help(&input.raw_help);
  if normalized.trim().is_empty() {
    return Err("No help text to cache".into());
  }
  let now = now_ms() as i64;
  let bytes = normalized.len() as i64;
  let synopsis = crate::command_usage::synopsis_from_help(&normalized);
  let flags = crate::command_usage::extract_flags(&normalized);
  let write = db::CommandUsageWrite {
    hash: crate::command_usage::help_hash(&normalized),
    command: command.clone(),
    subcommand: subcommand.clone(),
    version: version.clone(),
    synopsis,
    text: normalized,
    flags,
    origin: origin.to_string(),
    bytes,
    fetched_at: now,
    last_used: now,
  };
  let fingerprint = input
    .fingerprint
    .map(|fp| fp.trim().to_string())
    .filter(|fp| !fp.is_empty());
  let db_handle = state.db.clone();

  let dto = tokio::task::spawn_blocking(move || -> Result<db::CommandUsageDto, String> {
    let mut conn = db_handle.lock().map_err(|e| e.to_string())?;
    db::save_command_usage(&mut conn, &write, db::USAGE_MAX_BYTES)?;
    if let Some(fp) = fingerprint.as_deref() {
      db::record_host_command_version(
        &conn,
        fp,
        &write.command,
        &write.subcommand,
        &write.version,
        now,
      )?;
    }
    Ok(db::CommandUsageDto {
      hash: write.hash.clone(),
      command: write.command.clone(),
      subcommand: write.subcommand.clone(),
      version: write.version.clone(),
      synopsis: write.synopsis.clone(),
      text: write.text.clone(),
      flags: write.flags.clone(),
      origin: write.origin.clone(),
      bytes: write.bytes,
      fetched_at: write.fetched_at,
      last_used: write.last_used,
    })
  })
  .await
  .map_err(|e| e.to_string())??;

  let _ = app.emit(
    "command-usage-updated",
    serde_json::json!({ "command": command, "subcommand": subcommand }),
  );
  Ok(dto)
}

/// Read one cached `(command, subcommand, version)` body. Missing = cache miss.
#[tauri::command]
pub async fn get_command_usage(
  state: tauri::State<'_, AppState>,
  command: String,
  subcommand: Option<String>,
  version: Option<String>,
) -> Result<Option<db::CommandUsageDto>, String> {
  let command = clean_command(&command)?;
  let subcommand = clean_label(subcommand.as_deref().unwrap_or(""), "subcommand")?;
  let version = clean_label(version.as_deref().unwrap_or(""), "version")?;
  let now = now_ms() as i64;
  let db_handle = state.db.clone();
  tokio::task::spawn_blocking(move || {
    let conn = db_handle.lock().map_err(|e| e.to_string())?;
    db::get_command_usage(&conn, &command, &subcommand, &version, now)
  })
  .await
  .map_err(|e| e.to_string())?
}

/// Every known version mapping plus its body's parsed flags. The frontend reads
/// this once into memory so keystroke-time completion never touches SQLite.
#[tauri::command]
pub async fn list_command_usage(
  state: tauri::State<'_, AppState>,
) -> Result<Vec<db::CommandUsageVersionDto>, String> {
  let conn = state.db.lock().map_err(|e| e.to_string())?;
  db::list_command_usage_versions(&conn)
}

/// Forget one command's cached usage (`Some`) or the whole usage library
/// (`None`). Returns removed body rows. Device version memory is untouched.
#[tauri::command]
pub async fn clear_command_usage(
  app: tauri::AppHandle,
  state: tauri::State<'_, AppState>,
  command: Option<String>,
) -> Result<i64, String> {
  let command = command
    .map(|c| c.trim().to_string())
    .filter(|c| !c.is_empty());
  if let Some(cmd) = command.as_deref() {
    clean_command(cmd)?;
  }
  let db_handle = state.db.clone();
  let cmd_for_work = command.clone();
  let removed = tokio::task::spawn_blocking(move || {
    let conn = db_handle.lock().map_err(|e| e.to_string())?;
    Ok::<i64, String>(db::clear_command_usage(&conn, cmd_for_work.as_deref())? as i64)
  })
  .await
  .map_err(|e| e.to_string())??;

  let _ = app.emit(
    "command-usage-updated",
    serde_json::json!({ "command": command, "subcommand": "" }),
  );
  Ok(removed)
}

// ==================== Explicit probe + fetch (Alt+? card path) ====================
//
// Runs only from an explicit user action through the usage card. A version hit
// returns the cached body without executing `--help`; misses fetch once with a
// fixed C locale and `COLUMNS=80`, normalize, hash and cache.

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchCommandUsageInput {
  pub tab_id: u32,
  pub command: String,
  #[serde(default)]
  pub subcommand: String,
  /// `ssh` / `wsl` / `local`; defaults to probing a live SSH handle.
  #[serde(default)]
  pub kind: Option<String>,
  #[serde(default)]
  pub distro: Option<String>,
  /// Local shell spec (e.g. `cmd.exe`, `pwsh`, `bash`) — lets the probe use
  /// `dir /?` instead of PowerShell's `--help` for cmd built-ins.
  #[serde(default)]
  pub shell: Option<String>,
  #[serde(default)]
  pub fingerprint: Option<String>,
  #[serde(default)]
  pub origin: Option<String>,
}

enum FetchRoute {
  Ssh(std::sync::Arc<russh::client::Handle<SshHandler>>),
  Local(EnumRoute),
}

fn safe_subcommand_words(raw: &str) -> Result<Vec<String>, String> {
  let words: Vec<String> = raw.split_whitespace().map(str::to_string).collect();
  if words.len() > 4
    || words.iter().any(|w| {
      w.len() > 80
        || !w
          .chars()
          .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/'))
    })
  {
    return Err("Invalid subcommand".into());
  }
  Ok(words)
}

fn build_probe_command(
  command: &str,
  sub_words: &[String],
  extra: &[&str],
  lines: usize,
  windows: bool,
) -> String {
  let words: Vec<String> = std::iter::once(command.to_string())
    .chain(sub_words.iter().cloned())
    .chain(extra.iter().map(|s| s.to_string()))
    .collect();
  if windows {
    let quoted = words
      .iter()
      .map(|w| format!("'{}'", w.replace('\'', "''")))
      .collect::<Vec<_>>()
      .join(" ");
    format!(
      "$env:LC_ALL='C'; $env:LANG='C'; $env:COLUMNS='80'; & {quoted} 2>&1 | Select-Object -First {lines}"
    )
  } else {
    let quoted = words
      .iter()
      .map(|w| crate::commands::shell_quote_arg(w))
      .collect::<Vec<_>>()
      .join(" ");
    format!(
      "env LC_ALL=C LANG=C COLUMNS=80 PAGER=cat GIT_PAGER=cat MANPAGER=cat {quoted} 2>&1 | head -n {lines}"
    )
  }
}

/// cmd.exe built-ins do not understand `--version` / `--help`; they use `/?`.
fn cmd_help_flag(command: &str) -> Option<&'static str> {
  match command.to_ascii_lowercase().as_str() {
    "assoc" | "attrib" | "break" | "call" | "cd" | "chdir" | "cls" | "color" | "copy" | "date"
    | "del" | "dir" | "echo" | "erase" | "fc" | "find" | "findstr" | "for" | "goto" | "help"
    | "if" | "md" | "mkdir" | "more" | "move" | "path" | "pause" | "popd" | "prompt" | "pushd"
    | "rd" | "rem" | "ren" | "rename" | "rmdir" | "set" | "shift" | "start" | "time" | "title"
    | "tree" | "type" | "ver" | "verify" | "vol" | "xcopy" => Some("/?"),
    _ => None,
  }
}

fn is_cmd_shell(shell: Option<&str>) -> bool {
  shell.map_or(false, |spec| {
    let s = spec.trim().to_ascii_lowercase();
    s == "cmd" || s.ends_with("cmd.exe") || s.contains("\\cmd.exe") || s.contains("/cmd.exe")
  })
}

/// Run a command through `cmd.exe /d /c` from the PowerShell helper route.
/// `/d` skips AutoRun, and the command/sub words were already validated. Used
/// for cmd built-ins (`/?`) and external tools that must resolve through cmd's
/// PATH (e.g. Cygwin tools answering `--help` / `--version`).
fn build_cmd_probe_command(
  command: &str,
  sub_words: &[String],
  extra: &[&str],
  lines: usize,
) -> String {
  let words: Vec<String> = std::iter::once(command.to_string())
    .chain(sub_words.iter().cloned())
    .chain(extra.iter().map(|s| s.to_string()))
    .collect();
  format!(
    "cmd.exe /d /c {} 2>&1 | Select-Object -First {lines}",
    words.join(" ")
  )
}

fn windows_probe_command(
  command: &str,
  sub_words: &[String],
  extra: &[&str],
  lines: usize,
  cmd_shell: bool,
) -> String {
  if cmd_shell {
    build_cmd_probe_command(command, sub_words, extra, lines)
  } else {
    build_probe_command(command, sub_words, extra, lines, true)
  }
}

fn local_route() -> EnumRoute {
  #[cfg(windows)]
  {
    EnumRoute::LocalWindows
  }
  #[cfg(not(windows))]
  {
    EnumRoute::LocalPosix
  }
}

fn select_fetch_route(
  state: &tauri::State<'_, AppState>,
  input: &FetchCommandUsageInput,
) -> Result<FetchRoute, String> {
  let kind = input
    .kind
    .as_deref()
    .unwrap_or("")
    .trim()
    .to_ascii_lowercase();
  match kind.as_str() {
    "serial" | "telnet" | "bmc" => Err("Usage lookup is not available for this terminal".into()),
    "wsl" => Ok(FetchRoute::Local(EnumRoute::Wsl(
      input
        .distro
        .as_deref()
        .filter(|d| !d.trim().is_empty() && *d != "default")
        .map(str::to_string),
    ))),
    "local" => Ok(FetchRoute::Local(local_route())),
    _ => crate::remote_fs::get_jump_handle(state, input.tab_id)
      .map(FetchRoute::Ssh)
      .map_err(|e| format!("No live SSH session to read usage from: {e}")),
  }
}

/// How long one on-demand usage probe may run before a slow or unresponsive
/// target is abandoned. Keeps the completion-side fetch from pinning a channel
/// forever when the link or the system stalls (the frontend also times out and
/// shows the cancel notice).
const USAGE_FETCH_TIMEOUT_SECS: u64 = 5;

async fn run_fetch_route(
  route: &FetchRoute,
  posix_command: &str,
  windows_command: &str,
) -> Result<String, String> {
  let work = async {
    match route {
      FetchRoute::Ssh(handle) => crate::host_analysis::exec_on_handle(handle, posix_command).await,
      FetchRoute::Local(EnumRoute::Wsl(distro)) => {
        let route = EnumRoute::Wsl(distro.clone());
        crate::host_commands::run_route_command(&route, posix_command).await
      }
      #[cfg(windows)]
      FetchRoute::Local(EnumRoute::LocalWindows) => {
        let route = EnumRoute::LocalWindows;
        crate::host_commands::run_route_command(&route, windows_command).await
      }
      #[cfg(not(windows))]
      FetchRoute::Local(EnumRoute::LocalPosix) => {
        let route = EnumRoute::LocalPosix;
        crate::host_commands::run_route_command(&route, posix_command).await
      }
    }
  };
  match tokio::time::timeout(
    std::time::Duration::from_secs(USAGE_FETCH_TIMEOUT_SECS),
    work,
  )
  .await
  {
    Ok(result) => result,
    Err(_) => Err(format!(
      "usage lookup timed out after {USAGE_FETCH_TIMEOUT_SECS}s"
    )),
  }
}

fn route_is_windows(route: &FetchRoute) -> bool {
  matches!(route, FetchRoute::Local(EnumRoute::LocalWindows))
}

/// Probe the command's version, reuse a cached body on a version hit, or fetch
/// and cache `--help` on a miss. Explicit user action only.
#[tauri::command]
pub async fn fetch_command_usage(
  app: tauri::AppHandle,
  state: tauri::State<'_, AppState>,
  input: FetchCommandUsageInput,
) -> Result<db::CommandUsageDto, String> {
  let command = clean_command(&input.command)?;
  let sub_words = safe_subcommand_words(&input.subcommand)?;
  let subcommand = sub_words.join(" ");
  let route = select_fetch_route(&state, &input)?;
  let is_local_route = matches!(route, FetchRoute::Local(_));
  let origin = match input.origin.as_deref().map(str::trim) {
    None | Some("") => {
      if is_local_route {
        "local"
      } else {
        "device"
      }
    }
    Some("local") => "local",
    Some("device") => "device",
    Some(_) => return Err("Invalid usage origin".into()),
  };
  let fingerprint = input
    .fingerprint
    .map(|fp| fp.trim().to_string())
    .filter(|fp| !fp.is_empty());
  let now = now_ms() as i64;
  let windows = route_is_windows(&route);
  // cmd built-ins have no `--version` / `--help` and must be asked with `/?`.
  // External tools in a cmd session (e.g. Cygwin's `ls`) still want `--help` /
  // `--version`, but must be resolved through cmd.exe rather than PowerShell's
  // aliases (`ls` there is Get-ChildItem).
  let cmd_shell = windows && is_cmd_shell(input.shell.as_deref());
  let cmd_help = if cmd_shell {
    cmd_help_flag(&command)
  } else {
    None
  };

  let version_raw = if cmd_help.is_some() {
    String::new()
  } else {
    let version_flag: Vec<&str> = if command == "kubectl" {
      vec!["version", "--client"]
    } else {
      vec!["--version"]
    };
    run_fetch_route(
      &route,
      &build_probe_command(&command, &[], &version_flag, 40, windows),
      &windows_probe_command(&command, &[], &version_flag, 40, cmd_shell),
    )
    .await
    .unwrap_or_default()
  };
  let version = crate::command_usage::parse_version_line(&version_raw);

  // Version hit: the card needs no `--help` execution at all.
  let db_handle = state.db.clone();
  let db_get = db_handle.clone();
  let (cmd_get, sub_get, ver_get) = (command.clone(), subcommand.clone(), version.clone());
  let cached = tokio::task::spawn_blocking(move || {
    let conn = db_get.lock().map_err(|e| e.to_string())?;
    db::get_command_usage(&conn, &cmd_get, &sub_get, &ver_get, now)
  })
  .await
  .map_err(|e| e.to_string())??;
  if let Some(dto) = cached {
    return Ok(dto);
  }

  let help_flag = cmd_help.unwrap_or("--help");
  let windows_help = windows_probe_command(&command, &sub_words, &[help_flag], 200, cmd_shell);
  let raw_help = run_fetch_route(
    &route,
    &build_probe_command(&command, &sub_words, &["--help"], 200, false),
    &windows_help,
  )
  .await?;
  let normalized = crate::command_usage::normalize_help(&raw_help);
  if normalized.trim().is_empty() {
    return Err("No help text available for this command".into());
  }
  let synopsis = crate::command_usage::synopsis_from_help(&normalized);
  let flags = crate::command_usage::extract_flags(&normalized);
  let bytes = normalized.len() as i64;
  let write = db::CommandUsageWrite {
    hash: crate::command_usage::help_hash(&normalized),
    command: command.clone(),
    subcommand: subcommand.clone(),
    version: version.clone(),
    synopsis,
    text: normalized,
    flags,
    origin: origin.to_string(),
    bytes,
    fetched_at: now,
    last_used: now,
  };

  let dto = tokio::task::spawn_blocking(move || -> Result<db::CommandUsageDto, String> {
    let mut conn = db_handle.lock().map_err(|e| e.to_string())?;
    db::save_command_usage(&mut conn, &write, db::USAGE_MAX_BYTES)?;
    if let Some(fp) = fingerprint.as_deref() {
      db::record_host_command_version(
        &conn,
        fp,
        &write.command,
        &write.subcommand,
        &write.version,
        now,
      )?;
    }
    Ok(db::CommandUsageDto {
      hash: write.hash.clone(),
      command: write.command.clone(),
      subcommand: write.subcommand.clone(),
      version: write.version.clone(),
      synopsis: write.synopsis.clone(),
      text: write.text.clone(),
      flags: write.flags.clone(),
      origin: write.origin.clone(),
      bytes: write.bytes,
      fetched_at: write.fetched_at,
      last_used: write.last_used,
    })
  })
  .await
  .map_err(|e| e.to_string())??;

  let _ = app.emit(
    "command-usage-updated",
    serde_json::json!({ "command": command, "subcommand": subcommand }),
  );
  Ok(dto)
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn cmd_builtins_use_slash_help_through_cmd_exe() {
    assert_eq!(cmd_help_flag("DIR"), Some("/?"));
    assert_eq!(cmd_help_flag("xcopy"), Some("/?"));
    assert_eq!(cmd_help_flag("git"), None);
    assert!(is_cmd_shell(Some("cmd.exe")));
    assert!(is_cmd_shell(Some("C:\\Windows\\System32\\cmd.exe")));
    assert!(!is_cmd_shell(Some("pwsh")));
    assert!(!is_cmd_shell(Some("bash")));
    let script = build_cmd_probe_command("dir", &[], &["/?"], 200);
    assert!(script.contains("cmd.exe /d /c dir /?"));
    assert!(script.contains("Select-Object -First 200"));
  }

  #[test]
  fn cmd_external_tools_use_their_own_help_and_version_flags() {
    // Cygwin and other external tools keep the POSIX flags, but must run in
    // cmd.exe so cmd's PATH/already-resolved tool wins over a PowerShell alias.
    let help = windows_probe_command("ls", &[], &["--help"], 200, true);
    assert!(help.contains("cmd.exe /d /c ls --help"));
    let version = windows_probe_command("ls", &[], &["--version"], 40, true);
    assert!(version.contains("cmd.exe /d /c ls --version"));
    let git_help = windows_probe_command("git", &["commit".to_string()], &["--help"], 200, true);
    assert!(git_help.contains("cmd.exe /d /c git commit --help"));
    let powershell = windows_probe_command("ls", &[], &["--help"], 200, false);
    assert!(powershell.contains("& 'ls' '--help'"));
  }
}
