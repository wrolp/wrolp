//! Minimal read-only WebDAV server for the SPICE webdav channel.
//!
//! The channel carries raw HTTP bytes from the guest's `spice-webdavd` (the
//! guest's file manager talks to that daemon, which tunnels the requests over
//! SPICE). This module parses those requests and answers them from the shared
//! directory: OPTIONS, GET, HEAD and PROPFIND (depth 0/1). Writes are refused
//! (405) — folder sharing here is read-only.
//!
//! No external HTTP stack: the request grammar a WebDAV client emits is small,
//! and keeping it in-tree avoids pulling a server runtime into the session.

use std::path::{Path, PathBuf};

/// Largest file served in one GET. Larger files are refused rather than
/// buffered twice on the way to the channel.
const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;

pub struct WebDavServer {
  root: PathBuf,
  /// Bytes of an incomplete request.
  buf: Vec<u8>,
}

struct Request {
  method: String,
  /// Request target (path + optional query), still URL-encoded.
  target: String,
  /// Lower-cased header name → trimmed value.
  headers: Vec<(String, String)>,
  body_len: usize,
}

impl WebDavServer {
  pub fn new(root: PathBuf) -> Self {
    Self {
      root,
      buf: Vec::new(),
    }
  }

  /// Feed channel bytes; returns complete HTTP responses in order.
  pub fn feed(&mut self, data: &[u8]) -> Vec<Vec<u8>> {
    self.buf.extend_from_slice(data);
    let mut out = Vec::new();
    loop {
      let Some(header_end) = find_sub(&self.buf, b"\r\n\r\n") else {
        // A request head this large is not something a WebDAV client sends.
        if self.buf.len() > 256 * 1024 {
          self.buf.clear();
        }
        break;
      };
      let head = String::from_utf8_lossy(&self.buf[..header_end]).into_owned();
      let Some(request) = parse_head(&head) else {
        // Unparseable: drop the head and continue with whatever follows.
        self.buf.drain(..header_end + 4);
        out.push(simple_response(
          "400 Bad Request",
          "text/plain",
          b"bad request",
        ));
        continue;
      };
      let total = header_end + 4 + request.body_len;
      if self.buf.len() < total {
        break;
      }
      let response = self.handle(&request);
      self.buf.drain(..total);
      out.push(response);
    }
    out
  }

  fn handle(&self, request: &Request) -> Vec<u8> {
    match request.method.as_str() {
      "OPTIONS" => options_response(),
      "GET" | "HEAD" => self.get(request, request.method == "HEAD"),
      "PROPFIND" => self.propfind(request),
      _ => simple_response(
        "405 Method Not Allowed",
        "text/plain",
        b"this shared folder is read-only",
      ),
    }
  }

  fn get(&self, request: &Request, head_only: bool) -> Vec<u8> {
    let path = match self.resolve(&request.target) {
      Ok(path) => path,
      Err(status) => return status_response(status),
    };
    if path.is_dir() {
      return status_response("403 Forbidden");
    }
    let Ok(meta) = std::fs::metadata(&path) else {
      return status_response("404 Not Found");
    };
    if meta.len() > MAX_FILE_BYTES {
      return simple_response(
        "500 Internal Server Error",
        "text/plain",
        b"file is too large to share",
      );
    }
    match std::fs::read(&path) {
      Ok(body) => {
        let mut response = Vec::with_capacity(256 + body.len());
        response.extend_from_slice(b"HTTP/1.1 200 OK\r\n");
        response.extend_from_slice(b"Content-Type: application/octet-stream\r\n");
        response.extend_from_slice(format!("Content-Length: {}\r\n", body.len()).as_bytes());
        response.extend_from_slice(b"Connection: keep-alive\r\n\r\n");
        if !head_only {
          response.extend_from_slice(&body);
        }
        response
      }
      Err(_) => status_response("404 Not Found"),
    }
  }

  fn propfind(&self, request: &Request) -> Vec<u8> {
    let path = match self.resolve(&request.target) {
      Ok(path) => path,
      Err(status) => return status_response(status),
    };
    let depth = request
      .headers
      .iter()
      .find(|(name, _)| name == "depth")
      .map(|(_, value)| value.trim().to_ascii_lowercase())
      .unwrap_or_else(|| "1".to_string());
    let depth_one = depth != "0";

    let mut entries: Vec<PathBuf> = vec![path.clone()];
    if depth_one && path.is_dir() {
      if let Ok(read) = std::fs::read_dir(&path) {
        let mut children: Vec<PathBuf> = read.filter_map(|e| e.ok()).map(|e| e.path()).collect();
        children.sort();
        entries.extend(children);
      }
    }

    let href_root = request.target.split('?').next().unwrap_or(&request.target);
    let mut xml = String::with_capacity(256 + entries.len() * 256);
    xml.push_str("<?xml version=\"1.0\" encoding=\"utf-8\"?>\n");
    xml.push_str("<d:multistatus xmlns:d=\"DAV:\">\n");
    for (index, entry) in entries.iter().enumerate() {
      let is_collection = entry.is_dir();
      let href = if index == 0 {
        let mut base = href_root.to_string();
        if is_collection && !base.ends_with('/') {
          base.push('/');
        }
        base
      } else {
        let name = entry
          .file_name()
          .map(|n| n.to_string_lossy().into_owned())
          .unwrap_or_default();
        let mut base = href_root.to_string();
        if !base.ends_with('/') {
          base.push('/');
        }
        base.push_str(&url_encode(&name));
        if is_collection {
          base.push('/');
        }
        base
      };
      let display = entry
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "/".to_string());
      xml.push_str("<d:response><d:href>");
      xml.push_str(&href);
      xml.push_str("</d:href><d:propstat><d:prop><d:displayname>");
      xml.push_str(&xml_escape(&display));
      xml.push_str("</d:displayname><d:resourcetype>");
      if is_collection {
        xml.push_str("<d:collection/>");
      }
      xml.push_str("</d:resourcetype>");
      if !is_collection {
        if let Ok(meta) = entry.metadata() {
          xml.push_str(&format!(
            "<d:getcontentlength>{}</d:getcontentlength>",
            meta.len()
          ));
        }
      }
      xml.push_str("</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>\n");
    }
    xml.push_str("</d:multistatus>\n");

    let body = xml.into_bytes();
    let mut response = Vec::with_capacity(256 + body.len());
    response.extend_from_slice(b"HTTP/1.1 207 Multi-Status\r\n");
    response.extend_from_slice(b"Content-Type: application/xml; charset=\"utf-8\"\r\n");
    response.extend_from_slice(format!("Content-Length: {}\r\n", body.len()).as_bytes());
    response.extend_from_slice(b"Connection: keep-alive\r\n\r\n");
    response.extend_from_slice(&body);
    response
  }

  /// Map a request target onto the shared directory, refusing traversal and
  /// symlinks that leave the root.
  fn resolve(&self, target: &str) -> Result<PathBuf, &'static str> {
    let path = target.split('?').next().unwrap_or(target);
    let decoded = percent_decode(path);
    if decoded.contains('\0') {
      return Err("400 Bad Request");
    }
    let mut relative = PathBuf::new();
    for segment in decoded.split('/') {
      if segment.is_empty() || segment == "." {
        continue;
      }
      if segment == ".." {
        return Err("403 Forbidden");
      }
      relative.push(segment);
    }
    let joined = self.root.join(&relative);
    if joined.exists() || joined.symlink_metadata().is_ok() {
      let Ok(root) = self.root.canonicalize() else {
        return Err("500 Internal Server Error");
      };
      let Ok(real) = joined.canonicalize() else {
        return Err("404 Not Found");
      };
      if !real.starts_with(&root) {
        return Err("403 Forbidden");
      }
      return Ok(real);
    }
    Err("404 Not Found")
  }
}

fn parse_head(head: &str) -> Option<Request> {
  let mut lines = head.split("\r\n");
  let request_line = lines.next()?;
  let mut parts = request_line.split_whitespace();
  let method = parts.next()?.to_ascii_uppercase();
  let target = parts.next()?.to_string();
  // HTTP/1.x expected; anything else is still handled as best effort.
  let mut headers = Vec::new();
  let mut body_len = 0usize;
  for line in lines {
    let Some((name, value)) = line.split_once(':') else {
      continue;
    };
    let name = name.trim().to_ascii_lowercase();
    let value = value.trim().to_string();
    if name == "content-length" {
      // Only the methods we answer carry a body (PROPFIND's XML), so a
      // malformed length is treated as zero rather than dropping the head.
      body_len = value.parse().unwrap_or(0).min(8 * 1024 * 1024);
    }
    headers.push((name, value));
  }
  Some(Request {
    method,
    target,
    headers,
    body_len,
  })
}

fn find_sub(haystack: &[u8], needle: &[u8]) -> Option<usize> {
  haystack
    .windows(needle.len())
    .position(|window| window == needle)
}

fn percent_decode(input: &str) -> String {
  let bytes = input.as_bytes();
  let mut out = Vec::with_capacity(bytes.len());
  let mut i = 0;
  while i < bytes.len() {
    if bytes[i] == b'%' && i + 2 < bytes.len() {
      let hi = (bytes[i + 1] as char).to_digit(16);
      let lo = (bytes[i + 2] as char).to_digit(16);
      if let (Some(hi), Some(lo)) = (hi, lo) {
        out.push((hi * 16 + lo) as u8);
        i += 3;
        continue;
      }
    }
    out.push(bytes[i]);
    i += 1;
  }
  String::from_utf8_lossy(&out).into_owned()
}

fn url_encode(name: &str) -> String {
  let mut out = String::with_capacity(name.len());
  for byte in name.bytes() {
    let safe = byte.is_ascii_alphanumeric()
      || matches!(
        byte,
        b'-'
          | b'_'
          | b'.'
          | b'~'
          | b'!'
          | b'$'
          | b'\''
          | b'('
          | b')'
          | b'*'
          | b'+'
          | b','
          | b';'
          | b'='
          | b'@'
      );
    if safe {
      out.push(byte as char);
    } else {
      out.push_str(&format!("%{byte:02X}"));
    }
  }
  out
}

fn xml_escape(text: &str) -> String {
  text
    .replace('&', "&amp;")
    .replace('<', "&lt;")
    .replace('>', "&gt;")
}

fn options_response() -> Vec<u8> {
  let mut response = Vec::new();
  response.extend_from_slice(b"HTTP/1.1 200 OK\r\n");
  response.extend_from_slice(b"Allow: OPTIONS, GET, HEAD, PROPFIND\r\n");
  response.extend_from_slice(b"DAV: 1\r\n");
  response.extend_from_slice(b"Content-Length: 0\r\n");
  response.extend_from_slice(b"Connection: keep-alive\r\n\r\n");
  response
}

fn status_response(status: &str) -> Vec<u8> {
  simple_response(status, "text/plain", status.as_bytes())
}

fn simple_response(status: &str, content_type: &str, body: &[u8]) -> Vec<u8> {
  let mut response = Vec::with_capacity(128 + body.len());
  response.extend_from_slice(format!("HTTP/1.1 {status}\r\n").as_bytes());
  response.extend_from_slice(format!("Content-Type: {content_type}\r\n").as_bytes());
  response.extend_from_slice(format!("Content-Length: {}\r\n", body.len()).as_bytes());
  response.extend_from_slice(b"Connection: keep-alive\r\n\r\n");
  response.extend_from_slice(body);
  response
}

/// True when `path` is a directory that can be shared.
pub fn is_shareable_dir(path: &Path) -> bool {
  path.is_dir()
}

#[cfg(test)]
mod tests {
  use super::*;

  fn server(files: &[(&str, &[u8])]) -> (WebDavServer, tempdir::TempDir) {
    let dir = tempdir::TempDir::new();
    for (name, data) in files {
      let path = dir.path().join(name);
      if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).unwrap();
      }
      std::fs::write(path, data).unwrap();
    }
    (WebDavServer::new(dir.path().to_path_buf()), dir)
  }

  fn request(server: &mut WebDavServer, text: &str) -> String {
    let responses = server.feed(text.as_bytes());
    assert_eq!(responses.len(), 1, "one request → one response");
    String::from_utf8_lossy(&responses[0]).into_owned()
  }

  #[test]
  fn get_serves_a_file_and_traversal_is_refused() {
    let (mut server, _dir) = server(&[("hello.txt", b"hi there")]);
    let ok = request(&mut server, "GET /hello.txt HTTP/1.1\r\nHost: x\r\n\r\n");
    assert!(ok.starts_with("HTTP/1.1 200 OK"));
    assert!(ok.ends_with("hi there"));
    let blocked = request(&mut server, "GET /../secret HTTP/1.1\r\nHost: x\r\n\r\n");
    assert!(blocked.starts_with("HTTP/1.1 403"));
  }

  #[test]
  fn propfind_lists_children_with_depth_one() {
    let (mut server, _dir) = server(&[("a.txt", b"a"), ("sub/b.txt", b"b")]);
    let xml = request(
      &mut server,
      "PROPFIND / HTTP/1.1\r\nHost: x\r\nDepth: 1\r\n\r\n",
    );
    assert!(xml.starts_with("HTTP/1.1 207"));
    assert!(xml.contains("<d:href>/</d:href>"));
    assert!(xml.contains("<d:href>/a.txt</d:href>"));
    assert!(xml.contains("<d:href>/sub/</d:href>"));
    assert!(xml.contains("<d:collection/>"));
    // Depth 1 lists direct children only.
    assert!(!xml.contains("b.txt"));
  }

  #[test]
  fn unknown_methods_are_refused_read_only() {
    let (mut server, _dir) = server(&[("a.txt", b"a")]);
    let refused = request(
      &mut server,
      "PUT /a.txt HTTP/1.1\r\nHost: x\r\nContent-Length: 1\r\n\r\nx",
    );
    assert!(refused.starts_with("HTTP/1.1 405"));
  }

  #[test]
  fn requests_split_across_feeds_are_reassembled() {
    let (mut server, _dir) = server(&[("a.txt", b"abc")]);
    assert!(server.feed(b"GET /a.txt HTTP/1.1\r\nHo").is_empty());
    let responses = server.feed(b"st: x\r\n\r\n");
    assert_eq!(responses.len(), 1);
    let text = String::from_utf8_lossy(&responses[0]);
    assert!(text.starts_with("HTTP/1.1 200"));
  }

  mod tempdir {
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU32, Ordering};

    static NEXT: AtomicU32 = AtomicU32::new(1);

    pub struct TempDir(PathBuf);

    impl TempDir {
      pub fn new() -> Self {
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("wrolp-webdav-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
      }
      pub fn path(&self) -> &Path {
        &self.0
      }
    }

    impl Drop for TempDir {
      fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
      }
    }
  }
}
