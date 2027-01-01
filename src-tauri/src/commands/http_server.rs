//! In-app HTTP(S) file server built on axum. Provides:
//!  - a browse/upload HTML page at `/` (hide upload form when read-only)
//!  - directory listings at any path (links use the token query when auth on)
//!  - file download streaming
//!  - `POST /upload` (multipart) and `PUT /upload/{*path}` (raw body)
//!  - optional token auth via `?token=` query or `X-Auth-Token` header
//!  - optional TLS using PEM cert/key files (via axum-server + rustls)
//!
//! The server never touches `RemoteFs`; it is a standalone local network file
//! share, typically used to hand files to a phone or another computer.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::{Path, PathBuf};

use axum::body::{Body, Bytes};
use axum::extract::{Path as UrlPath, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{get, put};
use axum::Router;
use futures_util::{stream, StreamExt};
use rcgen::{CertificateParams, DnType, Ia5String, KeyPair, SanType};
use time::{Duration, OffsetDateTime};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::ssh_session::{AppServerStatus, AppState};

/// Handle to the running HTTP server task.
pub struct HttpServerRuntime {
  pub port: u16,
  pub kind: &'static str,
  pub started_at_ms: u64,
  pub abort: tauri::async_runtime::JoinHandle<()>,
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpServerArgs {
  pub root_dir: String,
  #[serde(default = "default_http_port")]
  pub port: u16,
  #[serde(default)]
  pub read_only: bool,
  #[serde(default)]
  pub require_auth: bool,
  #[serde(default)]
  pub token: Option<String>,
  #[serde(default)]
  pub enable_tls: bool,
  #[serde(default)]
  pub cert_path: Option<String>,
  #[serde(default)]
  pub key_path: Option<String>,
  #[serde(default = "default_max_upload")]
  pub max_upload_size: u64,
}

fn default_http_port() -> u16 {
  8080
}

fn default_max_upload() -> u64 {
  256 * 1024 * 1024
}

#[derive(Clone)]
struct Srv {
  root: PathBuf,
  root_canon: PathBuf,
  read_only: bool,
  token: Option<String>,
  max_bytes: u64,
}

fn html_escape(s: &str) -> String {
  s.replace('&', "&amp;")
    .replace('<', "&lt;")
    .replace('>', "&gt;")
    .replace('"', "&quot;")
}

fn mime_for(p: &Path) -> &'static str {
  match p
    .extension()
    .and_then(|e| e.to_str())
    .map(|e| e.to_ascii_lowercase())
  {
    Some(ext) if ext == "html" || ext == "htm" => "text/html; charset=utf-8",
    Some(ext) if ext == "css" => "text/css; charset=utf-8",
    Some(ext) if ext == "js" || ext == "mjs" => "text/javascript; charset=utf-8",
    Some(ext) if ext == "json" => "application/json; charset=utf-8",
    Some(ext) if ext == "txt" || ext == "md" || ext == "log" => "text/plain; charset=utf-8",
    Some(ext) if ext == "png" => "image/png",
    Some(ext) if ext == "jpg" || ext == "jpeg" => "image/jpeg",
    Some(ext) if ext == "gif" => "image/gif",
    Some(ext) if ext == "svg" => "image/svg+xml",
    Some(ext) if ext == "webp" => "image/webp",
    Some(ext) if ext == "ico" => "image/x-icon",
    Some(ext) if ext == "pdf" => "application/pdf",
    Some(ext) if ext == "zip" => "application/zip",
    Some(ext) if ext == "gz" => "application/gzip",
    Some(ext) if ext == "tar" => "application/x-tar",
    Some(ext) if ext == "mp3" => "audio/mpeg",
    Some(ext) if ext == "mp4" => "video/mp4",
    _ => "application/octet-stream",
  }
}

/// Join a URL path relative to the canonical server root safely.
///
/// Every segment is checked against Windows-specific escape forms before any
/// filesystem lookup. Existing components are canonicalized so a symlink or
/// junction inside the shared directory cannot redirect reads or writes
/// outside the root; once a component is missing, the remaining components
/// are plain names below that validated parent.
fn safe_path(root_canon: &Path, rel: &str) -> Option<PathBuf> {
  let mut current = root_canon.to_path_buf();
  let mut missing = false;
  for seg in rel.split('/') {
    if seg.is_empty() || seg == "." {
      continue;
    }
    if seg == ".." || seg.contains('\\') || seg.contains(':') || seg.contains('\0') {
      return None;
    }
    if missing {
      current.push(seg);
      continue;
    }
    let candidate = current.join(seg);
    match std::fs::symlink_metadata(&candidate) {
      Ok(_) => {
        let canon = std::fs::canonicalize(&candidate).ok()?;
        if !canon.starts_with(root_canon) {
          return None;
        }
        current = canon;
      }
      Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
        current.push(seg);
        missing = true;
      }
      Err(_) => return None,
    }
  }
  Some(current)
}

fn auth_ok(srv: &Srv, headers: &HeaderMap, query: &HashMap<String, String>) -> bool {
  match &srv.token {
    None => true,
    Some(tok) => {
      if let Some(h) = headers.get("x-auth-token").and_then(|v| v.to_str().ok()) {
        if h == tok {
          return true;
        }
      }
      query.get("token").map(|v| v == tok).unwrap_or(false)
    }
  }
}

fn auth_fail() -> Response {
  (
    StatusCode::UNAUTHORIZED,
    [(header::WWW_AUTHENTICATE, "Token realm=\"wrolp\"")],
    "401 Unauthorized: wrong or missing token",
  )
    .into_response()
}

fn human_bytes(size: u64) -> String {
  if size >= 1024 * 1024 {
    format!("{:.1} MB", size as f64 / (1024.0 * 1024.0))
  } else if size >= 1024 {
    format!("{:.1} KB", size as f64 / 1024.0)
  } else {
    format!("{size} B")
  }
}

fn page_html(srv: &Srv, rel: &str, entries: Vec<(bool, String, u64)>, token_q: &str) -> String {
  let mut rows = String::new();
  for (is_dir, name, size) in entries {
    let enc = html_escape(&name);
    if is_dir {
      rows.push_str(&format!(
        "<tr><td><a href=\"{}/{}{}\">📁 {}/</a></td><td></td></tr>",
        if rel.is_empty() { "" } else { rel },
        enc,
        token_q,
        enc
      ));
    } else {
      let sz = human_bytes(size);
      rows.push_str(&format!(
        "<tr><td><a href=\"{}/{}{}\">📄 {}</a></td><td>{}</td></tr>",
        if rel.is_empty() { "" } else { rel },
        enc,
        token_q,
        enc,
        sz
      ));
    }
  }
  if rows.is_empty() {
    rows = "<tr><td colspan=2 class=empty>(empty directory)</td></tr>".to_string();
  }
  let up = if rel.is_empty() {
    String::new()
  } else {
    let parent = rel.rsplit_once('/').map(|(a, _)| a).unwrap_or("");
    format!(
      "<p><a href=\"/{}\">⬆ Parent directory</a></p>",
      if parent.is_empty() { "" } else { parent }
    )
  };
  let upload_form = if srv.read_only {
    "".to_string()
  } else {
    format!(
      "<section class=card><h2>Upload files</h2><div class=tag>Max {limit} per file</div><input type=file id=files multiple><button onclick=\"up()\">Upload</button><div id=log></div></section>",
      limit = human_bytes(srv.max_bytes)
    )
  };
  let root_name = html_escape(&srv.root.to_string_lossy());
  format!(
    "<!doctype html><html><head><meta charset=utf-8><title>wrolp File Share</title><style>
     body{{font-family:system-ui,Segoe UI,sans-serif;max-width:900px;margin:2rem auto;padding:0 1rem;background:#0f1420;color:#e8eaf0}}
     a{{color:#7db3ff;text-decoration:none}} a:hover{{text-decoration:underline}}
     table{{width:100%;border-collapse:collapse}} td{{padding:6px 8px;border-bottom:1px solid #263}}
     .card{{background:#171d2e;border:1px solid #263047;border-radius:10px;padding:16px;margin-bottom:18px}}
     h1,h2{{margin-top:0}} .tag{{color:#9aa;font-size:.9rem}}
     .empty{{color:#667}} button{{margin-top:10px}}
     #log{{margin-top:8px;font-size:.85rem;color:#9c6}}
     </style></head><body>
     <div class=card><h1>📁 wrolp File Share</h1><div class=tag>Root: {root_name} · Path: /{rel}</div>{up}</div>
     {upload_form}
     <div class=card><h2>Files</h2><table>{rows}</table></div>
     <script>
     const MAX_BYTES={max_bytes};
     const fmt=n=>n>=1048576?(n/1048576).toFixed(1)+' MB':n>=1024?(n/1024).toFixed(1)+' KB':n+' B';
     const logEl=()=>document.getElementById('log');
     function tooLargeMsg(files){{
       return 'Too large (max '+fmt(MAX_BYTES)+' per file): '+files.map(f=>f.name+' ('+fmt(f.size)+')').join(', ')
     }}
     // Warn as soon as an oversized file is picked, before anything is sent.
     document.getElementById('files').addEventListener('change',()=>{{
       const files=[...document.getElementById('files').files];
       const big=files.filter(f=>f.size>MAX_BYTES);
       logEl().style.color=big.length?'#e5c078':'';
       logEl().textContent=big.length?tooLargeMsg(big):'';
     }});
     async function up(){{
       const files=[...document.getElementById('files').files];
       const log=logEl();
       if(!files.length){{return}}
       const queue=[], big=[];
       for(const f of files){{(f.size>MAX_BYTES?big:queue).push(f)}}
       const total=queue.length;
       let done=0; const failed=[];
       log.style.color='';
       async function worker(){{
         for(;;){{
           const file=queue.shift();
           if(!file){{return}}
           try{{
             const r=await fetch('/upload?token='+encodeURIComponent('__TOK__'),{{method:'POST',body:file,headers:{{'X-File-Name':encodeURIComponent(file.name)}}}});
             if(r.ok){{done++}}
             else if(r.status===413){{big.push(file)}}
             else{{failed.push(file.name+' ('+r.status+')')}}
           }}catch(e){{failed.push(file.name)}}
           log.textContent='Uploaded '+done+'/'+total+(failed.length?' · failed: '+failed.length:'');
         }}
       }}
       // Three at a time: a batch of files no longer leaves the link idle
       // between requests.
       await Promise.all(queue.slice(0,3).map(()=>worker()));
       const parts=[];
       if(big.length){{parts.push(tooLargeMsg(big))}}
       if(failed.length){{parts.push('Failed: '+failed.join(', '))}}
       if(parts.length){{
         log.style.color='#e5c078';
         log.textContent=parts.join(' · ')+(done?' — reload to see the uploaded files':'');
         return
       }}
       log.textContent='✅ All uploads complete'; location.reload();
     }}
     </script></body></html>",
    root_name = root_name,
    rel = rel,
    up = up,
    upload_form = upload_form,
    rows = rows,
    max_bytes = srv.max_bytes,
  )
  .replace("__TOK__", srv.token.as_deref().unwrap_or(""))
}

async fn handle_index(
  State(srv): State<Srv>,
  headers: HeaderMap,
  Query(query): Query<HashMap<String, String>>,
) -> Response {
  if !auth_ok(&srv, &headers, &query) {
    return auth_fail();
  }
  let token_q = srv
    .token
    .as_ref()
    .map(|t| format!("?token={}", urlencode(t)))
    .unwrap_or_default();
  let mut entries = Vec::new();
  if let Ok(rd) = std::fs::read_dir(&srv.root_canon) {
    for e in rd.flatten() {
      let name = e.file_name().to_string_lossy().to_string();
      let is_dir = e.path().is_dir();
      let size = e.path().metadata().map(|m| m.len()).unwrap_or(0);
      entries.push((is_dir, name, size));
    }
    entries.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
  }
  Html(page_html(&srv, "", entries, &token_q)).into_response()
}

async fn handle_browse(
  State(srv): State<Srv>,
  headers: HeaderMap,
  Query(query): Query<HashMap<String, String>>,
  UrlPath(rel): UrlPath<String>,
) -> Response {
  if !auth_ok(&srv, &headers, &query) {
    return auth_fail();
  }
  let token_q = srv
    .token
    .as_ref()
    .map(|t| format!("?token={}", urlencode(t)))
    .unwrap_or_default();
  let Some(path) = safe_path(&srv.root_canon, &rel) else {
    return (StatusCode::FORBIDDEN, "Forbidden").into_response();
  };
  let meta = match tokio::fs::metadata(&path).await {
    Ok(m) => m,
    Err(_) => return (StatusCode::NOT_FOUND, "Not found").into_response(),
  };
  if meta.is_dir() {
    let mut entries = Vec::new();
    if let Ok(mut rd) = tokio::fs::read_dir(&path).await {
      while let Ok(Some(e)) = rd.next_entry().await {
        let name = e.file_name().to_string_lossy().to_string();
        let is_dir = e.file_type().await.map(|t| t.is_dir()).unwrap_or(false);
        let size = e.metadata().await.map(|m| m.len()).unwrap_or(0);
        entries.push((is_dir, name, size));
      }
    }
    entries.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
    Html(page_html(&srv, &rel, entries, &token_q)).into_response()
  } else if meta.is_file() {
    match tokio::fs::File::open(&path).await {
      Ok(file) => {
        let mut resp = Response::new(file_body(file));
        resp
          .headers_mut()
          .insert(header::CONTENT_TYPE, mime_for(&path).parse().unwrap());
        if let Ok(len) = HeaderValue::from_str(&meta.len().to_string()) {
          resp.headers_mut().insert(header::CONTENT_LENGTH, len);
        }
        if let Ok(disposition) =
          HeaderValue::from_str(&format!("inline; filename=\"{}\"", html_escape(&rel)))
        {
          resp
            .headers_mut()
            .insert(header::CONTENT_DISPOSITION, disposition);
        }
        resp
      }
      Err(e) => (
        StatusCode::INTERNAL_SERVER_ERROR,
        format!("open failed: {e}"),
      )
        .into_response(),
    }
  } else {
    (StatusCode::NOT_FOUND, "Not found").into_response()
  }
}

async fn handle_upload_put(
  State(srv): State<Srv>,
  headers: HeaderMap,
  Query(query): Query<HashMap<String, String>>,
  UrlPath(rel): UrlPath<String>,
  body: Body,
) -> Response {
  if srv.read_only {
    return (StatusCode::FORBIDDEN, "server is read-only").into_response();
  }
  if !auth_ok(&srv, &headers, &query) {
    return auth_fail();
  }
  if declared_too_large(&srv, &headers) {
    return too_large(srv.max_bytes);
  }
  let Some(path) = safe_path(&srv.root_canon, &rel) else {
    return (StatusCode::FORBIDDEN, "Forbidden path").into_response();
  };
  upload_body(&srv, &path, body).await
}

async fn handle_upload_raw(
  State(srv): State<Srv>,
  headers: HeaderMap,
  Query(query): Query<HashMap<String, String>>,
  body: Body,
) -> Response {
  if srv.read_only {
    return (StatusCode::FORBIDDEN, "server is read-only").into_response();
  }
  if !auth_ok(&srv, &headers, &query) {
    return auth_fail();
  }
  if declared_too_large(&srv, &headers) {
    return too_large(srv.max_bytes);
  }
  // Browser sends the file name either in the `X-File-Name` header or as a
  // `file` query parameter; both are URL-encoded.
  let raw = headers
    .get("x-file-name")
    .and_then(|v| v.to_str().ok())
    .map(|s| s.to_string())
    .or_else(|| query.get("file").cloned())
    .unwrap_or_else(|| format!("upload-{}.bin", crate::commands::now_ms()));
  let decoded = percent_decode(&raw);
  let name = decoded.rsplit('/').next().unwrap_or(&decoded).to_string();
  let Some(path) = safe_path(&srv.root_canon, &name) else {
    return (StatusCode::FORBIDDEN, "Forbidden path").into_response();
  };
  upload_body(&srv, &path, body).await
}

fn declared_too_large(srv: &Srv, headers: &HeaderMap) -> bool {
  headers
    .get(header::CONTENT_LENGTH)
    .and_then(|v| v.to_str().ok())
    .and_then(|v| v.parse::<u64>().ok())
    .is_some_and(|len| len > srv.max_bytes)
}

fn too_large(max: u64) -> Response {
  (
    StatusCode::PAYLOAD_TOO_LARGE,
    format!("file exceeds {max}-byte upload limit"),
  )
    .into_response()
}

/// Stream the body to a temp file and rename it into place: disk writes overlap
/// the transfer, a whole file never sits on the heap, and a failed upload
/// cannot truncate an existing file.
async fn upload_body(srv: &Srv, dest: &Path, body: Body) -> Response {
  if let Some(parent) = dest.parent() {
    if tokio::fs::create_dir_all(parent).await.is_err() {
      return (StatusCode::INTERNAL_SERVER_ERROR, "cannot create dir").into_response();
    }
  }
  let name = dest
    .file_name()
    .map(|n| n.to_string_lossy().into_owned())
    .unwrap_or_else(|| "upload.bin".into());
  let tmp = dest.with_file_name(format!(".{name}.{}.part", uuid::Uuid::new_v4()));
  let file = match tokio::fs::File::create(&tmp).await {
    Ok(f) => f,
    Err(e) => {
      return (
        StatusCode::INTERNAL_SERVER_ERROR,
        format!("cannot create file: {e}"),
      )
        .into_response()
    }
  };
  let mut file = tokio::io::BufWriter::with_capacity(256 * 1024, file);
  let mut stream = body.into_data_stream();
  let mut written: u64 = 0;
  while let Some(chunk) = stream.next().await {
    let chunk = match chunk {
      Ok(c) => c,
      Err(_) => {
        drop(file);
        let _ = tokio::fs::remove_file(&tmp).await;
        return (StatusCode::BAD_REQUEST, "request body read failed").into_response();
      }
    };
    written += chunk.len() as u64;
    if written > srv.max_bytes {
      drop(file);
      let _ = tokio::fs::remove_file(&tmp).await;
      return too_large(srv.max_bytes);
    }
    if let Err(e) = file.write_all(&chunk).await {
      drop(file);
      let _ = tokio::fs::remove_file(&tmp).await;
      return (
        StatusCode::INTERNAL_SERVER_ERROR,
        format!("write failed: {e}"),
      )
        .into_response();
    }
  }
  if let Err(e) = file.flush().await {
    drop(file);
    let _ = tokio::fs::remove_file(&tmp).await;
    return (
      StatusCode::INTERNAL_SERVER_ERROR,
      format!("write failed: {e}"),
    )
      .into_response();
  }
  drop(file);
  match tokio::fs::rename(&tmp, dest).await {
    Ok(()) => (StatusCode::OK, format!("{written} bytes written")).into_response(),
    Err(e) => {
      let _ = tokio::fs::remove_file(&tmp).await;
      (
        StatusCode::INTERNAL_SERVER_ERROR,
        format!("finalize failed: {e}"),
      )
        .into_response()
    }
  }
}

/// Stream a file without buffering it whole in memory.
fn file_body(file: tokio::fs::File) -> Body {
  let stream = stream::unfold((file, false), |(mut file, done)| async move {
    if done {
      return None;
    }
    let mut buf = vec![0u8; 64 * 1024];
    match file.read(&mut buf).await {
      Ok(0) => None,
      Ok(n) => {
        buf.truncate(n);
        Some((Ok::<Bytes, std::io::Error>(Bytes::from(buf)), (file, false)))
      }
      Err(e) => Some((Err(e), (file, true))),
    }
  });
  Body::from_stream(stream)
}

fn percent_decode(s: &str) -> String {
  let bytes = s.as_bytes();
  let mut out = Vec::with_capacity(bytes.len());
  let mut i = 0;
  while i < bytes.len() {
    if bytes[i] == b'%' && i + 2 < bytes.len() {
      if let Ok(h) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
        if let Ok(v) = u8::from_str_radix(h, 16) {
          out.push(v);
          i += 3;
          continue;
        }
      }
    }
    out.push(bytes[i]);
    i += 1;
  }
  String::from_utf8_lossy(&out).into_owned()
}

fn urlencode(s: &str) -> String {
  let mut out = String::new();
  for b in s.as_bytes() {
    match b {
      b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(*b as char),
      _ => out.push_str(&format!("%{:02X}", b)),
    }
  }
  out
}

fn build_router(srv: Srv) -> Router {
  let mut r = Router::new()
    .route("/", get(handle_index))
    .route("/{*path}", get(handle_browse));
  if !srv.read_only {
    r = r
      .route("/upload/{*path}", put(handle_upload_put))
      .route("/upload", axum::routing::post(handle_upload_raw));
  }
  r.with_state(srv)
}

#[tauri::command]
pub async fn start_http_server(
  state: tauri::State<'_, AppState>,
  args: HttpServerArgs,
) -> Result<AppServerStatus, String> {
  {
    let guard = state.http_server.lock().map_err(|e| e.to_string())?;
    if guard.is_some() {
      return Err("HTTP server is already running. Stop it first.".into());
    }
  }
  let root = PathBuf::from(&args.root_dir);
  if !root.is_dir() {
    return Err(format!("Root directory does not exist: {}", root.display()));
  }
  let root_canon = tokio::fs::canonicalize(&root)
    .await
    .map_err(|e| format!("Cannot resolve root directory: {e}"))?;
  if args.require_auth && args.token.as_deref().unwrap_or("").is_empty() {
    return Err("Token must be provided when authentication is enabled".into());
  }
  let token = if args.require_auth {
    args.token.clone()
  } else {
    None
  };
  let srv = Srv {
    root,
    root_canon,
    read_only: args.read_only,
    token,
    max_bytes: args.max_upload_size,
  };
  let router = build_router(srv.clone());
  let addr = SocketAddr::from(([0, 0, 0, 0], args.port));
  let started_ms = crate::commands::now_ms();
  let kind = if args.enable_tls { "https" } else { "http" };

  let handle = if args.enable_tls {
    let cert_path = args
      .cert_path
      .clone()
      .ok_or("certPath is required for HTTPS")?;
    let key_path = args
      .key_path
      .clone()
      .ok_or("keyPath is required for HTTPS")?;
    let tls = axum_server::tls_rustls::RustlsConfig::from_pem_file(cert_path, key_path)
      .await
      .map_err(|e| format!("Cannot load TLS certificate/key: {e}"))?;
    tauri::async_runtime::spawn(async move {
      let _ = axum_server::bind_rustls(addr, tls)
        .serve(router.into_make_service())
        .await;
    })
  } else {
    let listener = tokio::net::TcpListener::bind(addr)
      .await
      .map_err(|e| format!("Cannot bind port {}: {e}", args.port))?;
    tauri::async_runtime::spawn(async move {
      let _ = axum::serve(listener, router).await;
    })
  };

  state
    .http_server
    .lock()
    .map_err(|e| e.to_string())?
    .replace(HttpServerRuntime {
      port: args.port,
      kind,
      started_at_ms: started_ms,
      abort: handle,
    });

  Ok(AppServerStatus {
    running: true,
    kind: kind.into(),
    port: args.port,
    started_at_ms: started_ms,
  })
}

#[tauri::command]
pub async fn stop_http_server(state: tauri::State<'_, AppState>) -> Result<(), String> {
  let runtime = state.http_server.lock().map_err(|e| e.to_string())?.take();
  if let Some(r) = runtime {
    r.abort.abort();
  }
  Ok(())
}

#[tauri::command]
pub async fn http_server_status(
  state: tauri::State<'_, AppState>,
) -> Result<AppServerStatus, String> {
  let g = state.http_server.lock().map_err(|e| e.to_string())?;
  Ok(match g.as_ref() {
    Some(r) => AppServerStatus {
      running: true,
      kind: r.kind.into(),
      port: r.port,
      started_at_ms: r.started_at_ms,
    },
    None => AppServerStatus {
      running: false,
      kind: "http".into(),
      port: default_http_port(),
      started_at_ms: 0,
    },
  })
}

/// Paths of the certificate/key generated by `http_generate_cert`.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedHttpCert {
  pub cert_path: String,
  pub key_path: String,
}

/// Generate a self-signed TLS certificate and private key under the app config
/// directory (`<config>/wrolp-terminal/certs/`), so HTTPS mode needs no
/// external PEM files. Existing files are overwritten on every call. Clients
/// will still warn about the self-signed certificate — that is expected and
/// can be bypassed; this only makes LAN sharing convenient.
#[tauri::command]
pub fn http_generate_cert(state: tauri::State<'_, AppState>) -> Result<GeneratedHttpCert, String> {
  let dir = crate::commands::data_dir_for(state.base_dir.as_deref())
    .ok_or_else(|| "cannot resolve the app config directory".to_string())?
    .join("certs");
  std::fs::create_dir_all(&dir)
    .map_err(|e| format!("cannot create cert dir {}: {e}", dir.display()))?;
  let cert_path = dir.join("https-selfsigned.crt");
  let key_path = dir.join("https-selfsigned.key");

  let mut params = CertificateParams::default();
  params
    .distinguished_name
    .push(DnType::CommonName, "wrolp-terminal HTTPS");
  params.subject_alt_names = vec![
    SanType::DnsName(Ia5String::try_from("localhost").expect("localhost is ASCII")),
    SanType::IpAddress(IpAddr::V4(Ipv4Addr::LOCALHOST)),
    SanType::IpAddress(IpAddr::V6(Ipv6Addr::LOCALHOST)),
  ];
  // Include the machine's real LAN IPs so HTTPS from a phone / another PC does
  // not fail on a hostname mismatch (the self-signed warning is still expected).
  for ip in crate::commands::local_ip_addresses(None) {
    if let Ok(v4) = ip.parse::<Ipv4Addr>() {
      params
        .subject_alt_names
        .push(SanType::IpAddress(IpAddr::V4(v4)));
    }
  }
  let now = OffsetDateTime::now_utc();
  params.not_before = now - Duration::days(1);
  params.not_after = now + Duration::days(398);
  let key_pair = KeyPair::generate().map_err(|e| format!("key generation failed: {e}"))?;
  let cert = params
    .self_signed(&key_pair)
    .map_err(|e| format!("certificate generation failed: {e}"))?;
  std::fs::write(&cert_path, cert.pem()).map_err(|e| format!("cannot write certificate: {e}"))?;
  std::fs::write(&key_path, key_pair.serialize_pem())
    .map_err(|e| format!("cannot write private key: {e}"))?;

  Ok(GeneratedHttpCert {
    cert_path: cert_path.to_string_lossy().into_owned(),
    key_path: key_path.to_string_lossy().into_owned(),
  })
}

#[cfg(test)]
mod tests {
  use super::*;
  use tower::ServiceExt;

  fn router_at(root: &Path, max_bytes: u64) -> Router {
    build_router(Srv {
      root: root.to_path_buf(),
      root_canon: std::fs::canonicalize(root).unwrap(),
      read_only: false,
      token: None,
      max_bytes,
    })
  }

  // 3 MB body: larger than axum's 2 MB `Bytes` default limit, so this fails
  // again if uploads go back to a buffered extractor.
  #[tokio::test]
  async fn upload_streams_body_past_two_megabytes() {
    let dir = tempfile::tempdir().unwrap();
    let payload = vec![7u8; 3 * 1024 * 1024];
    let req = axum::http::Request::builder()
      .method("PUT")
      .uri("/upload/big.bin")
      .body(Body::from(payload.clone()))
      .unwrap();
    let res = router_at(dir.path(), 8 * 1024 * 1024)
      .oneshot(req)
      .await
      .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(std::fs::read(dir.path().join("big.bin")).unwrap(), payload);
  }

  #[tokio::test]
  async fn upload_over_limit_leaves_no_file() {
    let dir = tempfile::tempdir().unwrap();
    let req = axum::http::Request::builder()
      .method("POST")
      .uri("/upload")
      .header("x-file-name", "too-big.bin")
      .body(Body::from(vec![0u8; 4096]))
      .unwrap();
    let res = router_at(dir.path(), 1024).oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::PAYLOAD_TOO_LARGE);
    assert!(!dir.path().join("too-big.bin").exists());
    let leftovers: Vec<_> = std::fs::read_dir(dir.path()).unwrap().flatten().collect();
    assert!(leftovers.is_empty(), "temp file was left behind");
  }

  // The page must carry the cap it enforces: without MAX_BYTES the browser
  // cannot warn before sending, and an oversized file only fails as a bare 413.
  #[tokio::test]
  async fn upload_page_states_the_size_limit() {
    let dir = tempfile::tempdir().unwrap();
    let req = axum::http::Request::builder()
      .uri("/")
      .body(Body::empty())
      .unwrap();
    let res = router_at(dir.path(), 8 * 1024 * 1024)
      .oneshot(req)
      .await
      .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let body = axum::body::to_bytes(res.into_body(), 1 << 20)
      .await
      .unwrap();
    let html = String::from_utf8_lossy(&body);
    assert!(html.contains("const MAX_BYTES=8388608"), "{html}");
    assert!(html.contains("Max 8.0 MB per file"), "{html}");
  }

  #[test]
  fn safe_path_rejects_windows_absolute_and_parent_forms() {
    let dir = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(dir.path()).unwrap();
    assert!(safe_path(&root, r"C:\Windows\win.ini").is_none());
    assert!(safe_path(&root, r"..\secret.txt").is_none());
    assert!(safe_path(&root, "a/../../secret.txt").is_none());
    assert!(safe_path(&root, r"\\server\share\file").is_none());
    assert!(safe_path(&root, "C:/Windows/win.ini").is_none());
  }

  #[test]
  fn safe_path_allows_plain_nested_paths() {
    let dir = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(dir.path()).unwrap();
    let nested = root.join("a").join("b.txt");
    assert_eq!(safe_path(&root, "a/b.txt"), Some(nested));
    assert_eq!(safe_path(&root, ""), Some(root));
  }

  #[test]
  fn safe_path_rejects_link_escape() {
    let root_dir = tempfile::tempdir().unwrap();
    let outside_dir = tempfile::tempdir().unwrap();
    std::fs::write(outside_dir.path().join("secret.txt"), b"secret").unwrap();
    let link = root_dir.path().join("link");

    #[cfg(windows)]
    {
      let status = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&link)
        .arg(outside_dir.path())
        .status();
      if !matches!(status, Ok(s) if s.success()) {
        return;
      }
    }
    #[cfg(unix)]
    {
      std::os::unix::fs::symlink(outside_dir.path(), &link).unwrap();
    }

    let root = std::fs::canonicalize(root_dir.path()).unwrap();
    assert!(safe_path(&root, "link/secret.txt").is_none());
    assert!(safe_path(&root, "link/new.txt").is_none());

    #[cfg(windows)]
    {
      let _ = std::fs::remove_dir(&link);
    }
  }

  #[tokio::test]
  async fn download_streams_large_file() {
    let dir = tempfile::tempdir().unwrap();
    let payload = vec![9u8; 3 * 1024 * 1024];
    std::fs::write(dir.path().join("big.bin"), &payload).unwrap();
    let req = axum::http::Request::builder()
      .uri("/big.bin")
      .body(Body::empty())
      .unwrap();
    let res = router_at(dir.path(), 8 * 1024 * 1024)
      .oneshot(req)
      .await
      .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let body = axum::body::to_bytes(res.into_body(), 8 * 1024 * 1024)
      .await
      .unwrap();
    assert_eq!(body.len(), payload.len());
  }
}
