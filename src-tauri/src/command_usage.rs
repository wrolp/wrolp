//! Pure helpers for the cached command-usage library.
//!
//! `--help` output differs across terminals, locales, `COLUMNS` and program
//! versions even when the usage itself is identical. Everything stored is
//! normalized first (ANSI / CR / overstrike / trailing spaces / blank-line runs
//! removed), then content-addressed by the SHA-256 of that normalized text so two
//! versions can share one body. This module has no IO, DB or Tauri dependency and
//! is covered by self-checks in `#[cfg(test)]`.

use sha2::{Digest, Sha256};

use serde::{Deserialize, Serialize};

/// One option parsed out of a `--help` body. The JSON shape matches the
/// frontend's built-in usage-pack flag defs (`token` / `description` /
/// `takesValue`) so cached and bundled flags can share one book.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedFlag {
  pub token: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub description: Option<String>,
  #[serde(default)]
  pub takes_value: bool,
  /// Finite value choices parsed from `<a|b|c>` / `{a,b}` syntax when present.
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  pub values: Vec<String>,
}

/// Normalize a raw help capture into the single canonical form whose hash is the
/// storage key. Idempotent: `normalize_help(normalize_help(x)) == normalize_help(x)`.
pub fn normalize_help(raw: &str) -> String {
  // Strip terminal escapes first; they can sit around overstrike/CR bytes.
  let plain = crate::commands::strip_ansi(raw);
  let no_cr = plain.replace('\r', "");

  // Resolve backspace overstrike (`_\bX` -> `X`) character by character.
  let mut unoverstruck = String::with_capacity(no_cr.len());
  for ch in no_cr.chars() {
    if ch == '\x08' || ch == '\x7f' {
      unoverstruck.pop();
    } else {
      unoverstruck.push(ch);
    }
  }

  let mut lines: Vec<String> = Vec::new();
  for raw_line in unoverstruck.split('\n') {
    // Right-trim every line (`trim_end` removes spaces, tabs, NBSP). Leading
    // indentation stays: it is part of how options are laid out.
    let line = raw_line.trim_end();
    if line.trim().is_empty() {
      // Collapse any run of blank / whitespace-only lines to one blank line,
      // and never keep leading or trailing blank lines.
      if !lines.is_empty() && !lines.last().is_some_and(|s| s.is_empty()) {
        lines.push(String::new());
      }
      continue;
    }
    lines.push(line.to_string());
  }
  while lines.last().is_some_and(|s| s.is_empty()) {
    lines.pop();
  }
  lines.join("\n")
}

/// Lowercase hex SHA-256 of normalized help text.
pub fn help_hash(normalized: &str) -> String {
  let digest = Sha256::digest(normalized.as_bytes());
  let mut out = String::with_capacity(64);
  for byte in digest {
    use std::fmt::Write as _;
    let _ = write!(&mut out, "{:02x}", byte);
  }
  out
}

/// Pull a version token out of a `--version` first line. The output formats are
/// wildly inconsistent (`git version 2.39.5`, `Docker version 24.0.7, build …`,
/// `busybox: BusyBox v1.36.1`), so this takes the first digit-led token and
/// returns `""` instead of inventing a version when none exists.
// Used by the probe path in the next stage; pure tests pin its behavior now.
#[allow(dead_code)]
pub fn parse_version_line(line: &str) -> String {
  let first = line.lines().next().unwrap_or("").trim();
  let bytes = first.as_bytes();
  let Some(start) = bytes.iter().position(|b| b.is_ascii_digit()) else {
    return String::new();
  };
  let mut end = start;
  while end < bytes.len() {
    let b = bytes[end];
    if b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-') {
      end += 1;
    } else {
      break;
    }
  }
  let token = first[start..end].trim_end_matches(['.', '_', '-']);
  if token.is_empty() || !token.as_bytes()[0].is_ascii_digit() {
    String::new()
  } else {
    token.to_string()
  }
}

/// Best-effort `synopsis` row: the explicit usage/synopsis line when there is
/// one, otherwise empty. Never guesses from arbitrary prose.
pub fn synopsis_from_help(normalized: &str) -> String {
  for line in normalized.lines() {
    let trimmed = line.trim();
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("usage:")
      || lower.starts_with("usage ")
      || lower.starts_with("synopsis")
      || lower.starts_with("用法")
      || lower.starts_with("如何使用")
    {
      return trimmed.chars().take(240).collect();
    }
  }
  String::new()
}

fn valid_flag_token(word: &str) -> Option<String> {
  let trimmed = word.trim_matches(|c: char| {
    matches!(
      c,
      ',' | '|' | ';' | '(' | ')' | '[' | ']' | '{' | '}' | '=' | ':' | '.'
    )
  });
  let base = trimmed
    .split(|c| c == '=' || c == ':' || c == '<' || c == '[' || c == '(')
    .next()
    .unwrap_or("");
  if base.len() < 2 || !(base.starts_with('-') || base.starts_with('/')) {
    return None;
  }
  let rest = if let Some(rest) = base.strip_prefix("--") {
    rest
  } else if let Some(rest) = base.strip_prefix('/') {
    rest
  } else {
    base.strip_prefix('-')?
  };
  if rest.is_empty() || rest.starts_with('-') || rest.starts_with('/') {
    return None;
  }
  if rest
    .chars()
    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
  {
    Some(base.to_string())
  } else {
    None
  }
}

fn looks_like_placeholder(word: &str) -> bool {
  let bare = word
    .trim_matches(|c: char| matches!(c, '[' | ']' | '(' | ')' | '{' | '}' | '.' | ';' | ':' | ','));
  if bare.is_empty() {
    return false;
  }
  let all_caps = bare
    .chars()
    .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_' || c == '-');
  all_caps
    || matches!(
      bare.to_ascii_lowercase().as_str(),
      "arg"
        | "args"
        | "value"
        | "file"
        | "path"
        | "dir"
        | "name"
        | "text"
        | "message"
        | "command"
        | "cmd"
        | "format"
        | "mode"
        | "port"
        | "user"
        | "host"
        | "number"
        | "num"
        | "string"
        | "str"
        | "when"
        | "time"
        | "date"
        | "url"
        | "uri"
        | "ref"
        | "branch"
        | "tag"
        | "target"
        | "dest"
        | "source"
        | "src"
        | "dst"
        | "id"
    )
}

fn extract_value_choices(text: &str) -> Vec<String> {
  let chars: Vec<char> = text.chars().collect();
  let mut out: Vec<String> = Vec::new();
  let mut i = 0;
  while i < chars.len() {
    let ch = chars[i];
    if ch == '<' || ch == '{' || ch == '[' || ch == '(' {
      let close = match ch {
        '<' => '>',
        '{' => '}',
        '[' => ']',
        _ => ')',
      };
      let start = i + 1;
      let mut j = start;
      let mut depth = 1usize;
      while j < chars.len() {
        if chars[j] == ch {
          depth += 1;
        } else if chars[j] == close {
          depth -= 1;
          if depth == 0 {
            break;
          }
        }
        j += 1;
      }
      if j < chars.len() {
        let inner: String = chars[start..j].iter().collect();
        let inner = inner.trim_start_matches('=').trim();
        let parts: Vec<&str> = inner.split(['|', ',']).map(str::trim).collect();
        if parts.len() >= 2
          && parts.iter().all(|p| {
            !p.is_empty()
              && p
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | ':' | '/'))
          })
          && !out.iter().any(|v| v == parts[0])
        {
          out = parts.iter().map(|p| p.to_string()).collect();
          return out;
        }
        i = j + 1;
        continue;
      }
    }
    i += 1;
  }
  out
}

/// Extract option definitions from a normalized help body. Handles the common
/// `-x, --long <value>   Description` layout and cmd's `/A   Description`,
/// marks value-taking flags, parses choice lists (`<a|b|c>`, `{a,b}`), and
/// ignores indented prose/continuation lines that merely start with a dash.
pub fn extract_flags(normalized: &str) -> Vec<ExtractedFlag> {
  let mut out: Vec<ExtractedFlag> = Vec::new();
  let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
  // Tokens emitted by the most recent option line. Indented lines that follow
  // it (and are not themselves options) are continuation text, not new flags:
  // cmd's `dir /?` and many GNU tools wrap descriptions over several lines.
  let mut last_group: Vec<String> = Vec::new();

  for raw_line in normalized.lines() {
    let line = raw_line.trim_start();
    if line.is_empty() {
      last_group.clear();
      continue;
    }
    if !(line.starts_with('-') || line.starts_with('/')) {
      if !last_group.is_empty() && (raw_line.starts_with(' ') || raw_line.starts_with('\t')) {
        let extra = line.trim();
        for flag in out.iter_mut().filter(|f| last_group.contains(&f.token)) {
          let desc = flag.description.get_or_insert_with(String::new);
          if !desc.is_empty() {
            desc.push(' ');
          }
          desc.push_str(extra);
          if desc.chars().count() > 500 {
            *desc = desc.chars().take(500).collect();
          }
        }
      }
      continue;
    }

    // Option part ends at a tab or the first run of two-plus spaces; whatever
    // follows is the description. Lines with no gap are all option text.
    let chars: Vec<(usize, char)> = line.char_indices().collect();
    let mut opt_end = line.len();
    let mut i = 0usize;
    while i < chars.len() {
      if chars[i].1 == '\t' {
        opt_end = chars[i].0;
        break;
      }
      if chars[i].1 == ' ' {
        let run_start = chars[i].0;
        let mut j = i;
        while j < chars.len() && chars[j].1 == ' ' {
          j += 1;
        }
        if j - i >= 2 {
          opt_end = run_start;
          break;
        }
        i = j;
        continue;
      }
      i += 1;
    }
    let opt_part = &line[..opt_end];
    let note = line[opt_end..].trim();
    let description = if note.is_empty() {
      None
    } else {
      Some(note.chars().take(500).collect())
    };

    let mut tokens: Vec<String> = Vec::new();
    let mut takes_value = opt_part.contains('<') || opt_part.contains('=');
    let mut saw_flag = false;
    for word in opt_part.split(|c: char| c.is_whitespace() || c == ',') {
      if word.is_empty() {
        continue;
      }
      if let Some(token) = valid_flag_token(word) {
        tokens.push(token);
        saw_flag = true;
      } else if saw_flag && looks_like_placeholder(word) {
        takes_value = true;
      }
    }
    let mut values = extract_value_choices(opt_part);
    if values.is_empty() {
      values = extract_value_choices(note);
    }
    if !values.is_empty() {
      takes_value = true;
    }

    last_group = tokens.clone();
    for token in tokens {
      if !seen.insert(token.clone()) {
        continue;
      }
      out.push(ExtractedFlag {
        token,
        description: description.clone(),
        takes_value,
        values: values.clone(),
      });
    }
  }
  out
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn normalize_removes_ansi_cr_overstrike_trailing_spaces_and_blank_runs() {
    let raw = "\x1b[1mUsage: demo [options]\x1b[0m\r\n  a\x08b  \r\n\t\r\n\r\n\r\n  -a, --all   Show all   \r\n\r\n";
    let normalized = normalize_help(raw);
    assert_eq!(
      normalized,
      "Usage: demo [options]\n  b\n\n  -a, --all   Show all"
    );
    // Idempotent: storing the normalized form must not change its hash later.
    assert_eq!(normalize_help(&normalized), normalized);
  }

  #[test]
  fn same_help_at_different_widths_hashes_equal() {
    // Different terminal widths/padding and blank runs normalize to one body.
    let narrow = "Usage: demo [options]\n\n  -a, --all   Show all\n  -m <msg>    Message\n\n";
    let wide = "\x1b[0mUsage: demo [options]\r\n\r\n\r\n  -a, --all   Show all   \r\n  -m <msg>    Message\t\r\n";
    let a = normalize_help(narrow);
    let b = normalize_help(wide);
    assert_eq!(a, b);
    assert_eq!(help_hash(&a), help_hash(&b));
  }

  #[test]
  fn two_versions_of_the_same_usage_share_one_hash() {
    let v1 = normalize_help(
      "Usage: demo [options]\n\n  --alpha   First option\n  --beta    Second option\n",
    );
    let v2 = normalize_help("Usage: demo [options]\n\n  --alpha   First option\n  --beta    Second option\n  (unchanged)\n");
    // Content really differs here -> distinct hashes; the version layer shares
    // only when the normalized body is identical.
    assert_ne!(help_hash(&v1), help_hash(&v2));
    let v2_same = normalize_help("\x1b[0mUsage: demo [options]\r\n\r\n  --alpha   First option\r\n  --beta    Second option\r\n");
    assert_eq!(help_hash(&v1), help_hash(&v2_same));
  }

  #[test]
  fn version_lines_parse_across_program_shapes_and_fall_back_to_empty() {
    assert_eq!(parse_version_line("git version 2.39.5"), "2.39.5");
    assert_eq!(
      parse_version_line("Docker version 24.0.7, build afdd53b"),
      "24.0.7"
    );
    assert_eq!(parse_version_line("busybox: BusyBox v1.36.1"), "1.36.1");
    assert_eq!(
      parse_version_line("GNU bash, version 5.2.21(1)-release"),
      "5.2.21"
    );
    assert_eq!(
      parse_version_line("kubectl version --client\nClient Version: ..."),
      ""
    );
    assert_eq!(parse_version_line(""), "");
  }

  #[test]
  fn synopsis_prefers_explicit_usage_lines() {
    let help = normalize_help("Some description\n\nUsage: demo [options] <file>\n\nOptions:\n");
    assert_eq!(synopsis_from_help(&help), "Usage: demo [options] <file>");
    assert_eq!(synopsis_from_help("just prose\nmore prose"), "");
  }

  #[test]
  fn extract_flags_handles_aliases_values_and_descriptions() {
    let help = normalize_help(
      "Usage: demo [options]\n\n\
       \x20 -a, --all             Show all\n\
       \x20 -m, --message <msg>   Commit message\n\
       \x20 --color[=<when>]      Colorize output\n\
       \x20 --format=<json|yaml>  Output format\n\
       \x20 -n ARG                Count\n\
       \x20 --bare\n\
       \x20 --bare                Duplicate line ignored\n\
       \x20 - This is prose, not an option list\n",
    );
    let flags = extract_flags(&help);
    assert_eq!(
      flags.iter().map(|f| f.token.as_str()).collect::<Vec<_>>(),
      vec![
        "-a",
        "--all",
        "-m",
        "--message",
        "--color",
        "--format",
        "-n",
        "--bare"
      ]
    );
    let get = |token: &str| flags.iter().find(|f| f.token == token).unwrap();
    assert!(!get("-a").takes_value);
    assert_eq!(get("-a").description.as_deref(), Some("Show all"));
    assert!(get("--message").takes_value);
    assert_eq!(
      get("--message").description.as_deref(),
      Some("Commit message")
    );
    assert!(get("--color").takes_value);
    assert_eq!(get("--format").values, vec!["json", "yaml"]);
    assert!(get("-n").takes_value);
    assert_eq!(get("--bare").description, None);
    assert!(!get("--bare").takes_value);
  }

  #[test]
  fn extract_flags_reads_cmd_slash_options() {
    let help = normalize_help(
      "Displays files and directories.\n\n\
       \x20 /A            Displays files with specified attributes\n\
       \x20 /B            Uses bare format\n\
       \x20 /O:<order>    Sort order\n",
    );
    let flags = extract_flags(&help);
    assert_eq!(
      flags.iter().map(|f| f.token.as_str()).collect::<Vec<_>>(),
      vec!["/A", "/B", "/O"]
    );
    let get = |token: &str| flags.iter().find(|f| f.token == token).unwrap();
    assert_eq!(
      get("/A").description.as_deref(),
      Some("Displays files with specified attributes")
    );
    assert!(!get("/A").takes_value);
    assert!(get("/O").takes_value);
  }

  #[test]
  fn extract_flags_attaches_indented_continuation_lines() {
    let help = normalize_help(
      "Usage: demo\n\n\
       \x20 /A            Displays files with specified attributes\n\
       \x20               属性  D 目录  R 只读文件\n\
       \x20 --long <arg>  First line of description\n\
       \x20                Second line of description\n\
       \x20 /B            Bare format\n",
    );
    let flags = extract_flags(&help);
    let get = |token: &str| flags.iter().find(|f| f.token == token).unwrap();
    assert_eq!(
      get("/A").description.as_deref(),
      Some("Displays files with specified attributes 属性  D 目录  R 只读文件")
    );
    assert_eq!(
      get("--long").description.as_deref(),
      Some("First line of description Second line of description")
    );
    assert!(get("--long").takes_value);
    assert_eq!(get("/B").description.as_deref(), Some("Bare format"));
  }
}
