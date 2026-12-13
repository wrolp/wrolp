// The remote shell's own history.
//
// The device index (`host_commands`) answers "what is installed here"; this
// answers "what has actually been run here", which is the better guess for the
// first keystroke of a fresh session. Read once per SSH connect and handed to
// the frontend over `host-history-updated` — in memory only, never SQLite:
// shell history can hold tokens passed as arguments, and the suggestion pool
// needs it only while the process lives.
//
// As in `host_commands`, the script is a pure function and the output a pure
// parser, so the shell formats are testable without a shell; only
// `collect_for_tab` touches a session.

use tauri::Emitter;

/// Cap on what one device's history contributes to the pool. The files below can
/// hold tens of thousands of lines; keeping the newest means keeping the useful
/// end.
pub const HISTORY_LIMIT: usize = 2000;

/// How much of each history file crosses the wire. Larger than the cap so
/// repeats at the tail of one file cannot starve the unique commands behind them.
pub const HISTORY_TAIL_LINES: usize = 4000;

/// How long one history read may take. Three small files over a live channel is
/// fast; a box that cannot answer within this window is not worth holding the
/// task open for.
pub const HISTORY_TIMEOUT_SECS: u64 = 10;

/// The POSIX read script. `tail` bounds what crosses the wire; the trailing
/// `true` keeps the exit status 0 even when none of the files exist —
/// `exec_on_handle` retries a non-zero command through `sh -c`, and a missing
/// history file would otherwise make every call read twice.
pub fn history_script() -> String {
  format!(
    r#"for _wrolp_hf in "$HOME/.bash_history" "$HOME/.zsh_history" "$HOME/.sh_history"; do \
[ -f "$_wrolp_hf" ] && tail -n {HISTORY_TAIL_LINES} "$_wrolp_hf" 2>/dev/null; done; true"#
  )
}

/// Parse a concatenated dump of the shells' history files into command lines,
/// newest first, deduped, capped at [`HISTORY_LIMIT`].
///
/// The formats this reads:
///  - plain bash/sh history: one command per line;
///  - bash with `HISTTIMEFORMAT`: a `#<epoch>` line before each command;
///  - zsh with `EXTENDED_HISTORY`: `: <epoch>:<duration>;<command>`, and one
///    entry may run on for several lines until the next prefix.
///
/// A backslash at the end of a line joins it to the next one (the user typed a
/// continuation), the way the shell itself removes the escaped newline.
pub fn parse_history_dump(stdout: &str) -> Vec<String> {
  let mut entries: Vec<String> = Vec::new();
  let mut buf = String::new();
  let mut open = false;
  // A zsh prefix has been seen, so a line without one continues the entry above
  // instead of starting its own. A plain file never turns this on.
  let mut extended = false;
  // The previous line ended with an unescaped backslash: the next line
  // concatenates with no separator (the escaped newline was removed).
  let mut join = false;

  for line in stdout.lines() {
    if let Some(command) = strip_zsh_prefix(line) {
      flush_entry(&mut entries, &mut buf, &mut open);
      extended = true;
      join = false;
      buf.push_str(command);
      open = true;
      continue;
    }
    if is_time_marker(line) {
      continue;
    }
    if join {
      buf.push_str(line);
      join = false;
    } else if extended && open {
      // A continuation line of a zsh entry. Joined with a newline so the
      // typeability check below drops the entry whole: half of a multi-line
      // command on the input line would run something the user never wrote.
      buf.push('\n');
      buf.push_str(line);
    } else {
      flush_entry(&mut entries, &mut buf, &mut open);
      buf.push_str(line);
      open = true;
    }
    if open && ends_with_continuation(&buf) {
      buf.pop();
      join = true;
    }
  }
  flush_entry(&mut entries, &mut buf, &mut open);

  let mut seen = std::collections::HashSet::new();
  let mut out = Vec::new();
  for entry in entries.into_iter().rev() {
    let command = entry.trim();
    if !is_typeable(command) || !seen.insert(command.to_string()) {
      continue;
    }
    out.push(command.to_string());
    if out.len() == HISTORY_LIMIT {
      break;
    }
  }
  out
}

/// `: <epoch>:<duration>;<command>` → the command. The duration is empty on
/// some zsh versions, so it is only checked for digits when present.
fn strip_zsh_prefix(line: &str) -> Option<&str> {
  let rest = line.strip_prefix(": ")?;
  let (seconds, rest) = rest.split_once(':')?;
  if seconds.is_empty() || !seconds.bytes().all(|b| b.is_ascii_digit()) {
    return None;
  }
  let (duration, command) = rest.split_once(';')?;
  if !duration.bytes().all(|b| b.is_ascii_digit()) {
    return None;
  }
  Some(command)
}

/// A bash `HISTTIMEFORMAT` marker: `#<epoch>` on a line of its own, written
/// before the command it timestamps.
fn is_time_marker(line: &str) -> bool {
  line.len() >= 2 && line.starts_with('#') && line[1..].bytes().all(|b| b.is_ascii_digit())
}

/// An odd run of trailing backslashes: the last one escapes the newline, while a
/// pair is an escaped backslash and ends the entry.
fn ends_with_continuation(text: &str) -> bool {
  text.chars().rev().take_while(|&c| c == '\\').count() % 2 == 1
}

fn flush_entry(entries: &mut Vec<String>, buf: &mut String, open: &mut bool) {
  if *open {
    entries.push(std::mem::take(buf));
    *open = false;
  }
}

/// Whether the command could be put on an input line as-is. The same single-line
/// rule the frontend pool applies, plus a length bound: a pasted 10 000-character
/// blob is not a completion.
fn is_typeable(command: &str) -> bool {
  !command.is_empty() && command.len() <= 1024 && !command.chars().any(|c| c.is_control())
}

/// Read one connected tab's shell history and publish it for the frontend.
///
/// In-memory only: the event carries the commands and nothing is persisted. A
/// later connect re-reads the files, so staleness is bounded by the session.
pub async fn collect_for_tab(
  app: &tauri::AppHandle,
  tab_id: u32,
  fingerprint: &str,
) -> Result<usize, String> {
  use tauri::Manager;
  let state = app.state::<crate::ssh_session::AppState>();
  // Same race as `host_commands::collect_for_tab`: `connect` stores the handle
  // from its own task, so the handle may exist-but-unreachable for a moment.
  let mut waited = 0u32;
  let handle = loop {
    match crate::remote_fs::get_jump_handle(&state, tab_id) {
      Ok(handle) => break handle,
      Err(e) => {
        waited += 1;
        if waited >= crate::host_commands::HANDLE_WAIT_TRIES {
          return Err(format!(
            "no SSH session to read history on tab {tab_id}: {e}"
          ));
        }
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
      }
    }
  };

  let script = history_script();
  let work = async move { crate::host_analysis::exec_on_handle(&handle, &script).await };
  let raw =
    match tokio::time::timeout(std::time::Duration::from_secs(HISTORY_TIMEOUT_SECS), work).await {
      Ok(result) => result?,
      Err(_) => {
        return Err(format!(
          "remote history read timed out after {HISTORY_TIMEOUT_SECS}s"
        ))
      }
    };

  let commands = parse_history_dump(&raw);
  if commands.is_empty() {
    // A box with no readable history file is not an error, and an empty event
    // would erase a good list read moments earlier (a reconnect, a second tab on
    // the same device).
    eprintln!("[host_history] nothing read for {fingerprint} (leaving any previous list in place)");
    return Ok(0);
  }
  let count = commands.len();
  let _ = app.emit(
    "host-history-updated",
    serde_json::json!({ "fingerprint": fingerprint, "commands": commands }),
  );
  Ok(count)
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn script_reads_the_three_shell_history_files() {
    let s = history_script();
    assert!(s.contains("$HOME/.bash_history"));
    assert!(s.contains("$HOME/.zsh_history"));
    assert!(s.contains("$HOME/.sh_history"));
    assert!(s.contains(&format!("tail -n {HISTORY_TAIL_LINES}")));
    // The trailing `true` keeps a box with none of those files from making
    // `exec_on_handle` fall through to its `sh -c` retry and read twice.
    assert!(s.trim_end().ends_with("true"));
  }

  #[test]
  fn plain_history_reads_newest_first() {
    assert_eq!(
      parse_history_dump("ls -la\ncd /opt\nsystemctl status nginx\n"),
      vec!["systemctl status nginx", "cd /opt", "ls -la"]
    );
  }

  #[test]
  fn bash_time_markers_are_not_commands() {
    assert_eq!(
      parse_history_dump("#1700000000\nsystemctl restart nginx\n#1700000100\njournalctl -xe\n"),
      vec!["journalctl -xe", "systemctl restart nginx"]
    );
  }

  #[test]
  fn zsh_extended_prefixes_are_stripped() {
    assert_eq!(
      parse_history_dump(": 1700000000:0;git pull\n: 1700000100:12;make test\n"),
      vec!["make test", "git pull"]
    );
    // No duration (older zsh) still parses.
    assert_eq!(parse_history_dump(": 1:;uptime\n"), vec!["uptime"]);
  }

  #[test]
  fn a_backslash_joins_the_next_line() {
    // What typing `docker run \` + Enter + `--rm busybox` leaves behind.
    assert_eq!(
      parse_history_dump("docker run \\\n--rm busybox\nls\n"),
      vec!["ls", "docker run --rm busybox"]
    );
    // A line ending in an escaped backslash (an even run) is a complete entry.
    assert_eq!(parse_history_dump("echo done\\\\\n"), vec!["echo done\\\\"]);
  }

  #[test]
  fn a_multiline_zsh_entry_is_dropped_rather_than_offered_broken() {
    assert_eq!(
      parse_history_dump(": 1:0;for f in *\ndo echo \"$f\"\ndone\n: 2:0;ls\n"),
      vec!["ls"]
    );
  }

  #[test]
  fn repeats_keep_only_their_newest_occurrence() {
    assert_eq!(
      parse_history_dump("ls\ncd /tmp\nls\ncd /tmp\n"),
      vec!["cd /tmp", "ls"]
    );
  }

  #[test]
  fn blank_control_character_and_overlong_lines_are_dropped() {
    let long = "x".repeat(2048);
    let dump = format!("\n   \nbad\u{7}line\n{long}\nok\n");
    assert_eq!(parse_history_dump(&dump), vec!["ok"]);
  }

  #[test]
  fn caps_at_the_history_limit() {
    let mut dump = String::new();
    for i in 0..HISTORY_LIMIT + 100 {
      dump.push_str(&format!("cmd {i}\n"));
    }
    let out = parse_history_dump(&dump);
    assert_eq!(out.len(), HISTORY_LIMIT);
    // Newest first: the file's last line leads the pool.
    assert_eq!(out[0], format!("cmd {}", HISTORY_LIMIT + 99));
  }
}
