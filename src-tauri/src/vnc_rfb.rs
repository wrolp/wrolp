//! RFB (Remote Framebuffer) 3.8 protocol client — the VNC wire layer.
//!
//! A self-contained implementation (no external RFB crate). We speak a
//! deliberately small subset of the full spec:
//!
//! - **Protocol**: RFB 3.8 (falls back gracefully to 3.3).
//! - **Authentication**: None (1), VNC Auth (2), VeNCrypt 0.2. VeNCrypt
//!   supports the X509Vnc (TLS + VNC Auth) and X509None (TLS only) sub-types
//!   plus the legacy plain VNC Auth sub-type; certificate chains are accepted
//!   as-is (self-signed servers are the norm) and the fingerprint is logged.
//!   Anonymous TLS sub-types and 0.3/1.0 are not implemented — a server that
//!   offers *only* those will surface a clear error.
//! - **Encodings we implement**: Raw (0), CopyRect (1), Hextile (5), Tight
//!   (7 — basic/fill/palette/JPEG sub-encodings) and the Cursor pseudo-
//!   encoding (-239). Anything else (ZRLE, CoRRE, ...) is never announced, so
//!   a compliant server cannot send it; a non-compliant one surfaces a
//!   descriptive error instead of corrupting the stream.
//! - **Pixel format**: We fix BGRA32 (32bpp, big-endian 0) up-front and
//!   rewrite incoming frames into RGBA so the frontend canvas consumes a
//!   single known layout.
//! - **Client events**: SetPixelFormat, SetEncodings, FramebufferUpdateRequest
//!   (incremental + full), KeyEvent, PointerEvent, ClientCutText.
//! - **Clipboard**: `ServerCutText` is surfaced to the caller, which writes it
//!   to the host clipboard; `ClientCutText` pushes the host clipboard to the
//!   server. Text is sent as UTF-8 (the spec leaves the charset open; all the
//!   servers we target accept it) and received as UTF-8 with a Latin-1
//!   fallback.
//!
//! The wire IO is any `AsyncRead + AsyncWrite` stream — a plain TCP socket,
//! or an SSH `direct-tcpip` channel when the server sits behind a jump host.
//! This module owns the transport state machine; higher layers
//! (`commands::vnc`) own the session lifecycle and push rendered frames into
//! `AppState.video_frames`.

use std::io::Cursor;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/// RFB protocol version we speak.
pub const PROTOCOL_VERSION: &str = "RFB 003.008\n";

/// Authentication types the server may offer.
pub const AUTH_NONE: u8 = 1;
pub const AUTH_VNC: u8 = 2;
/// UltraVNC RA2 (RSA-AES, 128-bit session key, whole session encrypted).
pub const AUTH_RA2: u8 = 5;
/// UltraVNC RA2ne (RSA-AES authentication only, session stays plain).
pub const AUTH_RA2NE: u8 = 6;
/// Apple Remote Desktop / macOS Screen Sharing (Diffie-Hellman + AES-128).
pub const AUTH_DH: u8 = 30;
/// Apple RSA1 login (SRP wrapped in an RSA envelope).
pub const AUTH_MAC_RSA: u8 = 33;
/// Apple direct SRP-6a login (SHA-512 + PBKDF2), the Mac's recommended path.
pub const AUTH_MAC_SRP: u8 = 36;
pub const AUTH_VENCRYPT: u8 = 19;
/// UltraVNC RA2_256 / RA2ne_256 (AES-256 session key).
pub const AUTH_RA2_256: u8 = 129;
pub const AUTH_RA2NE_256: u8 = 130;

/// True for the four UltraVNC RA2 variants.
fn is_ra2(sec_type: u8) -> bool {
  matches!(
    sec_type,
    AUTH_RA2 | AUTH_RA2NE | AUTH_RA2_256 | AUTH_RA2NE_256
  )
}

/// Server → client message types we handle.
pub const MSG_FRAMEBUFFER_UPDATE: u8 = 0;
pub const MSG_SET_COLOR_MAP_ENTRIES: u8 = 1;
pub const MSG_BELL: u8 = 2;
pub const MSG_SERVER_CUT_TEXT: u8 = 3;
/// Sent when the server stops honouring Continuous Updates.
pub const MSG_END_OF_CONTINUOUS_UPDATES: u8 = 150;
/// ServerFence (same wire type as ClientFence, opposite direction).
pub const MSG_SERVER_FENCE: u8 = 248;

/// Client → server message types.
pub const C_SET_PIXEL_FORMAT: u8 = 0;
pub const C_SET_ENCODINGS: u8 = 2;
pub const C_FRAMEBUFFER_UPDATE_REQ: u8 = 3;
pub const C_KEY_EVENT: u8 = 4;
pub const C_POINTER_EVENT: u8 = 5;
pub const C_CLIENT_CUT_TEXT: u8 = 6;
pub const C_CLIENT_FENCE: u8 = 248;

/// Encoding identifiers.
pub const ENC_RAW: i32 = 0;
pub const ENC_COPYRECT: i32 = 1;
/// Run-length encoded subrects. Never announced (Tight/Hextile beat it), but
/// some appliances (Huawei BMC/KVM) send it regardless of the client's list.
pub const ENC_RRE: i32 = 2;
pub const ENC_HEXTILE: i32 = 5;
pub const ENC_TIGHT: i32 = 7;
/// Pseudo-encodings we *announce* but don't consume data for.
pub const ENC_DESKTOP_RESIZE: i32 = -223;
/// Server sends its pointer shape as a pseudo-rect (hotspot in x/y, pixels
/// follow in the current pixel format). Never written into the framebuffer.
pub const ENC_CURSOR: i32 = -239;
/// Multi-monitor layout: the server sends a pseudo-rect listing its screens.
pub const ENC_XINERAMA: i32 = -250;
/// Continuous Updates: once enabled through a ClientFence, the server pushes
/// framebuffer updates as they happen instead of only answering requests.
pub const ENC_CONTINUOUS_UPDATES: i32 = -313;
pub const ENC_LAST_RECT: i32 = -224;

/// VeNCrypt sub-version we support.
pub const VENCRYPT_MAJOR: u8 = 0;
pub const VENCRYPT_MINOR: u8 = 2;

/// VeNCrypt 0.2 sub-types we implement. X509None/X509Vnc run inside a TLS
/// session; VncAuth is the legacy plain challenge (no TLS). The TLS variants
/// we cannot speak (anonymous 257–259) are deliberately absent.
pub const VENCRYPT_VNC_AUTH: u32 = 2;
pub const VENCRYPT_X509_NONE: u32 = 260;
pub const VENCRYPT_X509_VNC: u32 = 261;

/// Default VNC TCP port.
pub const DEFAULT_PORT: u16 = 5900;

/// Upper bound on a single clipboard payload. A cut text is capped at this
/// size both ways: receiving, anything larger is drained and dropped instead
/// of trusting a bogus length; sending, the text is truncated on a char
/// boundary.
pub const MAX_CUT_TEXT_BYTES: u32 = 4 * 1024 * 1024;

/// Prefix for handshake failures that retrying cannot fix: the server rejected
/// our credentials, or refused the auth offer outright. The frontend strips it
/// for display and suppresses automatic reconnects for these — retrying bad
/// credentials only burns attempts (and gets the client blacklisted).
pub const AUTH_FAILURE_MARK: &str = "auth-failed: ";

/// A cursor shape from the Cursor pseudo-encoding.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct CursorShape {
  /// Hotspot inside the shape, in pixels.
  pub hot_x: u16,
  pub hot_y: u16,
  pub width: u32,
  pub height: u32,
  /// RGBA8, row-major. Empty for a 0×0 rect (the server hiding the cursor).
  pub rgba: Vec<u8>,
}

/// One physical screen from the Xinerama pseudo-encoding, in framebuffer
/// coordinates.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenRect {
  pub x: u32,
  pub y: u32,
  pub width: u32,
  pub height: u32,
}

/// Outcome of one [`RfbReader::poll`] call.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct PollEvent {
  /// A `FramebufferUpdate` was fully decoded into the caller's working frame.
  pub frame: bool,
  /// A cursor shape arrived with (or between) frame updates.
  pub cursor: Option<CursorShape>,
  /// The server put text on its clipboard (`ServerCutText`).
  pub cut_text: Option<String>,
  /// The Xinerama screen layout arrived with a frame update.
  pub screens: Option<Vec<ScreenRect>>,
}

/// Wire form of a FramebufferUpdateRequest (shared by the handshake, which
/// runs before the stream is split, and [`RfbWriter`]).
fn framebuffer_update_request_packet(
  x: u32,
  y: u32,
  w: u32,
  h: u32,
  incremental: bool,
) -> [u8; 10] {
  let mut pkt = [0u8; 10];
  pkt[0] = C_FRAMEBUFFER_UPDATE_REQ;
  pkt[1] = incremental as u8;
  pkt[2..4].copy_from_slice(&(x.min(u16::MAX as u32) as u16).to_be_bytes());
  pkt[4..6].copy_from_slice(&(y.min(u16::MAX as u32) as u16).to_be_bytes());
  pkt[6..8].copy_from_slice(&(w.min(u16::MAX as u32) as u16).to_be_bytes());
  pkt[8..10].copy_from_slice(&(h.min(u16::MAX as u32) as u16).to_be_bytes());
  pkt
}

/// Decode ServerCutText bytes into a string.
///
/// RFB does not fix the charset: the classic servers send Latin-1, while
/// TigerVNC / RealVNC / x11vnc send UTF-8. Strict UTF-8 first, then Latin-1 —
/// plain ASCII decodes identically either way.
fn decode_cut_text(bytes: &[u8]) -> String {
  match std::str::from_utf8(bytes) {
    Ok(text) => text.to_string(),
    Err(_) => bytes.iter().map(|&b| b as char).collect(),
  }
}

/// Tag an error as an authentication failure — see [`AUTH_FAILURE_MARK`].
fn auth_failed(message: impl Into<String>) -> String {
  format!("{AUTH_FAILURE_MARK}{}", message.into())
}

// ---------------------------------------------------------------------------
// Framebuffer types
// ---------------------------------------------------------------------------

/// One fully-rendered frame the frontend can consume directly.
///
/// Pixels are stored as **RGBA** (4 bytes per pixel, row-major, top-left
/// origin). Every encoding decoder (Raw / CopyRect / Tight) writes into the
/// persistent `full_frame` buffer; after a `FramebufferUpdate` is fully
/// decoded the whole thing is snapshot into a new `RgbaFrame` entry.
#[derive(Debug, Clone)]
pub struct RgbaFrame {
  /// Monotonic sequence number, assigned by `VideoRing` when the frame is
  /// pushed. The frontend skips frames it has already seen by comparing
  /// against the last seq it rendered.
  pub seq: u64,
  pub width: u32,
  pub height: u32,
  /// `width * height * 4` bytes of RGBA8.
  pub rgba: Vec<u8>,
}

/// The persistent working buffer a remote-display session renders into.
#[derive(Debug, Clone)]
pub struct FullFrame {
  pub width: u32,
  pub height: u32,
  /// `width * height * 4` bytes of RGBA8.
  pub rgba: Vec<u8>,
}

/// One rectangle of changed pixels, in framebuffer coordinates.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UpdateRect {
  pub x: u32,
  pub y: u32,
  pub w: u32,
  pub h: u32,
}

impl UpdateRect {
  pub fn union(&self, other: &UpdateRect) -> UpdateRect {
    let x0 = self.x.min(other.x);
    let y0 = self.y.min(other.y);
    let x1 = (self.x + self.w).max(other.x + other.w);
    let y1 = (self.y + self.h).max(other.y + other.h);
    UpdateRect {
      x: x0,
      y: y0,
      w: x1 - x0,
      h: y1 - y0,
    }
  }
}

/// A frame waiting for the consumer: the whole framebuffer or just the
/// rectangle that changed since the last take.
#[derive(Debug, Clone)]
pub struct PendingFrame {
  pub seq: u64,
  /// Framebuffer dimensions — what the consumer sizes its canvas to.
  pub frame_width: u32,
  pub frame_height: u32,
  pub rect: UpdateRect,
  /// `rect.w * rect.h * 4` bytes of RGBA8.
  pub rgba: Vec<u8>,
}

impl PendingFrame {
  /// Make a pending frame that carries the whole buffer.
  pub fn full(frame: &FullFrame) -> PendingFrame {
    PendingFrame {
      seq: 0,
      frame_width: frame.width,
      frame_height: frame.height,
      rect: UpdateRect {
        x: 0,
        y: 0,
        w: frame.width,
        h: frame.height,
      },
      rgba: frame.rgba.clone(),
    }
  }
}

/// Replace-latest frame delivery for remote-display sessions.
///
/// One update is "pending" at a time. A consumer takes it with
/// [`VideoRing::pull_newest`]. A partial update is refused while an earlier
/// update is still untaken — the caller keeps accumulating, which is what
/// makes dropping intermediate updates safe (the old 4-frame queue lost the
/// pixels of every dropped delta). A full update may overwrite at any time.
#[derive(Debug, Default)]
pub struct VideoRing {
  pending: Option<PendingFrame>,
  next_seq: u64,
}

impl VideoRing {
  /// Publish a whole framebuffer. Always accepted: a full image supersedes
  /// anything still pending.
  pub fn publish_full(&mut self, frame: &FullFrame) {
    self.publish(
      frame.width,
      frame.height,
      UpdateRect {
        x: 0,
        y: 0,
        w: frame.width,
        h: frame.height,
      },
      frame.rgba.clone(),
      true,
    );
  }

  /// Publish one changed rectangle. Returns `false` when an earlier update is
  /// still untaken — nothing is published then, and the caller must keep the
  /// rectangle in its own accumulator.
  pub fn publish_delta(&mut self, frame: &FullFrame, rect: UpdateRect, rgba: Vec<u8>) -> bool {
    if rect.w == 0 || rect.h == 0 || rect.x + rect.w > frame.width || rect.y + rect.h > frame.height
    {
      return false;
    }
    self.publish(frame.width, frame.height, rect, rgba, false)
  }

  /// Publish an update; `full` says the pixels cover the whole framebuffer,
  /// which may replace an untaken partial update safely.
  pub fn publish(
    &mut self,
    frame_width: u32,
    frame_height: u32,
    rect: UpdateRect,
    rgba: Vec<u8>,
    full: bool,
  ) -> bool {
    if !full && self.pending.is_some() {
      return false;
    }
    self.next_seq = self.next_seq.saturating_add(1);
    self.pending = Some(PendingFrame {
      seq: self.next_seq,
      frame_width,
      frame_height,
      rect,
      rgba,
    });
    true
  }

  /// Take the pending update, if it is newer than `last_seen_seq`.
  pub fn pull_newest(&mut self, last_seen_seq: u64) -> Option<PendingFrame> {
    match &self.pending {
      Some(p) if p.seq > last_seen_seq => self.pending.take(),
      _ => None,
    }
  }

  /// True when an update is waiting to be taken.
  pub fn has_pending(&self) -> bool {
    self.pending.is_some()
  }
}

// ---------------------------------------------------------------------------
// RfbClient
// ---------------------------------------------------------------------------

/// How far the handshake has progressed. Purely for better error messages —
/// "did not respond to SecurityType" is more actionable than "TCP read failed".
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HandshakeStage {
  Protocol,
  SecurityType,
  VeNCryptNegotiate,
  Auth,
  ClientInit,
  ServerInit,
  Established,
}

/// The RFB wire client. Owns the TCP socket and all per-session decode state.
///
/// Intentionally **not** wrapped in `Arc<Mutex<_>>` — the background tokio
/// task holds a single instance exclusively; higher layers only send control
/// commands (keyboard / pointer) through a separate channel.
/// Transport the RFB protocol runs over. Boxed so the same client serves a
/// direct TCP connection and a channel arriving over SSH.
pub trait RfbStream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> RfbStream for T {}

/// Placeholder stream held only while the socket is being wrapped in TLS
/// (`std::mem::replace` cannot leave a hole).
pub(crate) struct NullIo;
impl AsyncRead for NullIo {
  fn poll_read(
    self: std::pin::Pin<&mut Self>,
    _cx: &mut std::task::Context<'_>,
    _buf: &mut tokio::io::ReadBuf<'_>,
  ) -> std::task::Poll<std::io::Result<()>> {
    std::task::Poll::Ready(Ok(()))
  }
}

impl AsyncWrite for NullIo {
  fn poll_write(
    self: std::pin::Pin<&mut Self>,
    _cx: &mut std::task::Context<'_>,
    buf: &[u8],
  ) -> std::task::Poll<std::io::Result<usize>> {
    std::task::Poll::Ready(Ok(buf.len()))
  }
  fn poll_flush(
    self: std::pin::Pin<&mut Self>,
    _cx: &mut std::task::Context<'_>,
  ) -> std::task::Poll<std::io::Result<()>> {
    std::task::Poll::Ready(Ok(()))
  }
  fn poll_shutdown(
    self: std::pin::Pin<&mut Self>,
    _cx: &mut std::task::Context<'_>,
  ) -> std::task::Poll<std::io::Result<()>> {
    std::task::Poll::Ready(Ok(()))
  }
}

/// Accepts any TLS certificate, logging its SHA-256 fingerprint. VNC servers
/// almost always use self-signed certificates and a saved-connection trust
/// store does not exist yet; this guards against passive sniffing only.
#[derive(Debug)]
pub(crate) struct AcceptAnyCert;

impl rustls::client::danger::ServerCertVerifier for AcceptAnyCert {
  fn verify_server_cert(
    &self,
    end_entity: &rustls::pki_types::CertificateDer<'_>,
    _intermediates: &[rustls::pki_types::CertificateDer<'_>],
    _server_name: &rustls::pki_types::ServerName<'_>,
    _ocsp_response: &[u8],
    _now: rustls::pki_types::UnixTime,
  ) -> Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(end_entity.as_ref());
    let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
    eprintln!("[vnc] TLS certificate SHA-256 {hex} (chain not validated)");
    Ok(rustls::client::danger::ServerCertVerified::assertion())
  }

  fn verify_tls12_signature(
    &self,
    message: &[u8],
    cert: &rustls::pki_types::CertificateDer<'_>,
    dss: &rustls::DigitallySignedStruct,
  ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
    rustls::crypto::verify_tls12_signature(
      message,
      cert,
      dss,
      &rustls::crypto::aws_lc_rs::default_provider().signature_verification_algorithms,
    )
  }

  fn verify_tls13_signature(
    &self,
    message: &[u8],
    cert: &rustls::pki_types::CertificateDer<'_>,
    dss: &rustls::DigitallySignedStruct,
  ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
    rustls::crypto::verify_tls13_signature(
      message,
      cert,
      dss,
      &rustls::crypto::aws_lc_rs::default_provider().signature_verification_algorithms,
    )
  }

  fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
    rustls::crypto::aws_lc_rs::default_provider()
      .signature_verification_algorithms
      .supported_schemes()
  }
}

/// Wrap an established stream in TLS, accepting any certificate and logging
/// its SHA-256 fingerprint. Shared by VeNCrypt's X509 sub-types and the SPICE
/// TLS option (both target self-signed servers and have no trust store yet).
pub(crate) async fn wrap_stream_tls(
  stream: Box<dyn RfbStream>,
  server_name: &str,
  what: &str,
) -> Result<Box<dyn RfbStream>, String> {
  let provider = std::sync::Arc::new(rustls::crypto::aws_lc_rs::default_provider());
  let mut config = rustls::ClientConfig::builder_with_provider(provider)
    .with_safe_default_protocol_versions()
    .map_err(|e| format!("{what} TLS config failed: {e}"))?
    .dangerous()
    .with_custom_certificate_verifier(std::sync::Arc::new(AcceptAnyCert))
    .with_no_client_auth();
  config.enable_sni = false;
  let connector = tokio_rustls::TlsConnector::from(std::sync::Arc::new(config));
  let name = rustls::pki_types::ServerName::try_from(server_name.to_string())
    .map_err(|e| format!("{what} TLS server name failed: {e}"))?;
  // A peer that accepts TCP but never answers the ClientHello (a silent
  // socket, not a TLS listener) would otherwise hang the connect command.
  match tokio::time::timeout(HANDSHAKE_STEP_TIMEOUT, connector.connect(name, stream)).await {
    Ok(Ok(tls)) => Ok(Box::new(tls) as Box<dyn RfbStream>),
    Ok(Err(e)) => Err(format!("{what} TLS handshake failed: {e}")),
    Err(_) => Err(format!(
      "{what} TLS handshake timed out after {} s (server never answered — is this really a TLS endpoint?)",
      HANDSHAKE_STEP_TIMEOUT.as_secs()
    )),
  }
}

// ---------------------------------------------------------------------------
// AES-EAX framed transport (UltraVNC RA2)
// ---------------------------------------------------------------------------

/// AES-EAX cipher in either session-key size.
enum EaxCipher {
  Aes128(Box<eax::Eax<aes::Aes128>>),
  Aes256(Box<eax::Eax<aes::Aes256>>),
}

impl EaxCipher {
  fn new(key_bits: usize, key: &[u8]) -> Result<Self, String> {
    use eax::KeyInit;
    match key_bits {
      128 => Ok(Self::Aes128(Box::new(
        eax::Eax::<aes::Aes128>::new_from_slice(&key[..16])
          .map_err(|e| format!("RA2 EAX key rejected: {e}"))?,
      ))),
      256 => Ok(Self::Aes256(Box::new(
        eax::Eax::<aes::Aes256>::new_from_slice(&key[..32])
          .map_err(|e| format!("RA2 EAX key rejected: {e}"))?,
      ))),
      other => Err(format!("Unsupported RA2 AES key size {other}")),
    }
  }

  fn encrypt(&mut self, nonce: &[u8; 16], aad: &[u8], data: &mut [u8]) -> Result<[u8; 16], String> {
    use eax::AeadInPlace;
    let nonce = eax::Nonce::clone_from_slice(nonce);
    let tag = match self {
      EaxCipher::Aes128(c) => c.encrypt_in_place_detached(&nonce, aad, data),
      EaxCipher::Aes256(c) => c.encrypt_in_place_detached(&nonce, aad, data),
    }
    .map_err(|_| "RA2 EAX encrypt failed".to_string())?;
    let mut out = [0u8; 16];
    out.copy_from_slice(&tag);
    Ok(out)
  }

  fn decrypt(
    &mut self,
    nonce: &[u8; 16],
    aad: &[u8],
    data: &mut [u8],
    tag: &[u8; 16],
  ) -> Result<(), String> {
    use eax::AeadInPlace;
    let nonce = eax::Nonce::clone_from_slice(nonce);
    let tag = eax::Tag::clone_from_slice(tag);
    match self {
      EaxCipher::Aes128(c) => c.decrypt_in_place_detached(&nonce, aad, data, &tag),
      EaxCipher::Aes256(c) => c.decrypt_in_place_detached(&nonce, aad, data, &tag),
    }
    .map_err(|_| "RA2 EAX authentication failed (corrupted message)".to_string())
  }
}

/// One EAX frame: `u16 length || ciphertext || 16-byte tag`. The length header
/// is the AAD; the nonce is a 16-byte little-endian counter starting at zero,
/// incremented once per message (TigerVNC `rdr/AESInStream`).
struct EaxFrameIo<S> {
  inner: S,
  read_cipher: EaxCipher,
  write_cipher: EaxCipher,
  read_ctr: [u8; 16],
  write_ctr: [u8; 16],
  header: [u8; 2],
  header_pos: usize,
  body: Vec<u8>,
  body_target: usize,
  plain: Vec<u8>,
  plain_pos: usize,
  pending: Vec<u8>,
  pending_pos: usize,
}

impl<S> EaxFrameIo<S> {
  fn new(inner: S, read_key: &[u8], write_key: &[u8], key_bits: usize) -> Result<Self, String> {
    Ok(Self {
      inner,
      read_cipher: EaxCipher::new(key_bits, read_key)?,
      write_cipher: EaxCipher::new(key_bits, write_key)?,
      read_ctr: [0u8; 16],
      write_ctr: [0u8; 16],
      header: [0u8; 2],
      header_pos: 0,
      body: Vec::new(),
      body_target: 0,
      plain: Vec::new(),
      plain_pos: 0,
      pending: Vec::new(),
      pending_pos: 0,
    })
  }

  fn into_inner(self) -> S {
    self.inner
  }
}

/// Increment a 128-bit little-endian counter (the EAX nonce).
fn bump_eax_ctr(ctr: &mut [u8; 16]) {
  for byte in ctr.iter_mut() {
    *byte = byte.wrapping_add(1);
    if *byte != 0 {
      break;
    }
  }
}

impl<S: AsyncRead + Unpin> AsyncRead for EaxFrameIo<S> {
  fn poll_read(
    self: std::pin::Pin<&mut Self>,
    cx: &mut std::task::Context<'_>,
    buf: &mut tokio::io::ReadBuf<'_>,
  ) -> std::task::Poll<std::io::Result<()>> {
    use std::task::Poll;
    let this = self.get_mut();
    loop {
      if this.plain_pos < this.plain.len() {
        let n = (this.plain.len() - this.plain_pos).min(buf.remaining());
        let chunk = this.plain[this.plain_pos..this.plain_pos + n].to_vec();
        buf.put_slice(&chunk);
        this.plain_pos += n;
        return Poll::Ready(Ok(()));
      }
      // Frame header (2 bytes, big-endian length).
      while this.header_pos < 2 {
        let mut tmp = [0u8; 1];
        let mut rb = tokio::io::ReadBuf::new(&mut tmp);
        match std::pin::Pin::new(&mut this.inner).poll_read(cx, &mut rb) {
          Poll::Ready(Ok(())) if rb.filled().is_empty() => return Poll::Ready(Ok(())), // clean EOF
          Poll::Ready(Ok(())) => {
            this.header[this.header_pos] = tmp[0];
            this.header_pos += 1;
          }
          Poll::Ready(Err(e)) => return Poll::Ready(Err(e)),
          Poll::Pending => return Poll::Pending,
        }
      }
      if this.body_target == 0 {
        let len = u16::from_be_bytes(this.header) as usize;
        if len > 8 * 1024 * 1024 {
          return Poll::Ready(Err(std::io::Error::other("RA2 frame is too large")));
        }
        this.body_target = len + 16;
        this.body.clear();
      }
      while this.body.len() < this.body_target {
        let want = (this.body_target - this.body.len()).min(4096);
        let mut tmp = [0u8; 4096];
        let mut rb = tokio::io::ReadBuf::new(&mut tmp[..want]);
        match std::pin::Pin::new(&mut this.inner).poll_read(cx, &mut rb) {
          Poll::Ready(Ok(())) => {
            let got = rb.filled().len();
            if got == 0 {
              return Poll::Ready(Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "RA2 stream ended mid-frame",
              )));
            }
            this.body.extend_from_slice(&tmp[..got]);
          }
          Poll::Ready(Err(e)) => return Poll::Ready(Err(e)),
          Poll::Pending => return Poll::Pending,
        }
      }
      let payload_len = this.body_target - 16;
      let mut tag = [0u8; 16];
      tag.copy_from_slice(&this.body[payload_len..payload_len + 16]);
      let nonce = this.read_ctr;
      let aad = this.header;
      let decrypted = {
        let data = &mut this.body[..payload_len];
        this.read_cipher.decrypt(&nonce, &aad, data, &tag)
      };
      if let Err(e) = decrypted {
        return Poll::Ready(Err(std::io::Error::other(e)));
      }
      bump_eax_ctr(&mut this.read_ctr);
      this.plain.clear();
      this.plain.extend_from_slice(&this.body[..payload_len]);
      this.plain_pos = 0;
      this.header_pos = 0;
      this.body_target = 0;
      this.body.clear();
      // Loop: hand the plaintext to the caller (a zero-length frame just
      // continues with the next one).
    }
  }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for EaxFrameIo<S> {
  fn poll_write(
    self: std::pin::Pin<&mut Self>,
    cx: &mut std::task::Context<'_>,
    data: &[u8],
  ) -> std::task::Poll<std::io::Result<usize>> {
    use std::task::Poll;
    let this = self.get_mut();
    // Finish anything left over from the previous write first.
    while this.pending_pos < this.pending.len() {
      let chunk = this.pending[this.pending_pos..].to_vec();
      match std::pin::Pin::new(&mut this.inner).poll_write(cx, &chunk) {
        Poll::Ready(Ok(0)) => {
          return Poll::Ready(Err(std::io::Error::from(std::io::ErrorKind::WriteZero)))
        }
        Poll::Ready(Ok(n)) => this.pending_pos += n,
        Poll::Ready(Err(e)) => return Poll::Ready(Err(e)),
        Poll::Pending => return Poll::Pending,
      }
    }
    this.pending.clear();
    this.pending_pos = 0;
    if data.is_empty() {
      return Poll::Ready(Ok(0));
    }
    // Split into <=8 KiB messages (TigerVNC's AESOutStream cap).
    for chunk in data.chunks(8192) {
      let header = (chunk.len() as u16).to_be_bytes();
      let mut enc = chunk.to_vec();
      let nonce = this.write_ctr;
      let tag = match this.write_cipher.encrypt(&nonce, &header, &mut enc) {
        Ok(tag) => tag,
        Err(e) => return Poll::Ready(Err(std::io::Error::other(e))),
      };
      bump_eax_ctr(&mut this.write_ctr);
      this.pending.extend_from_slice(&header);
      this.pending.extend_from_slice(&enc);
      this.pending.extend_from_slice(&tag);
    }
    while this.pending_pos < this.pending.len() {
      let chunk = this.pending[this.pending_pos..].to_vec();
      match std::pin::Pin::new(&mut this.inner).poll_write(cx, &chunk) {
        Poll::Ready(Ok(0)) => {
          return Poll::Ready(Err(std::io::Error::from(std::io::ErrorKind::WriteZero)))
        }
        Poll::Ready(Ok(n)) => this.pending_pos += n,
        Poll::Ready(Err(e)) => return Poll::Ready(Err(e)),
        Poll::Pending => return Poll::Ready(Ok(data.len())), // buffered; flushed later
      }
    }
    Poll::Ready(Ok(data.len()))
  }

  fn poll_flush(
    self: std::pin::Pin<&mut Self>,
    cx: &mut std::task::Context<'_>,
  ) -> std::task::Poll<std::io::Result<()>> {
    use std::task::Poll;
    let this = self.get_mut();
    while this.pending_pos < this.pending.len() {
      let chunk = this.pending[this.pending_pos..].to_vec();
      match std::pin::Pin::new(&mut this.inner).poll_write(cx, &chunk) {
        Poll::Ready(Ok(0)) => {
          return Poll::Ready(Err(std::io::Error::from(std::io::ErrorKind::WriteZero)))
        }
        Poll::Ready(Ok(n)) => this.pending_pos += n,
        Poll::Ready(Err(e)) => return Poll::Ready(Err(e)),
        Poll::Pending => return Poll::Pending,
      }
    }
    this.pending.clear();
    this.pending_pos = 0;
    std::pin::Pin::new(&mut this.inner).poll_flush(cx)
  }

  fn poll_shutdown(
    mut self: std::pin::Pin<&mut Self>,
    cx: &mut std::task::Context<'_>,
  ) -> std::task::Poll<std::io::Result<()>> {
    use std::task::Poll;
    match self.as_mut().poll_flush(cx) {
      Poll::Ready(Ok(())) => {}
      other => return other,
    }
    std::pin::Pin::new(&mut self.get_mut().inner).poll_shutdown(cx)
  }
}

pub struct RfbClient {
  stream: Box<dyn RfbStream>,
  /// Current handshake stage — used in error messages.
  stage: HandshakeStage,
  /// Remote framebuffer dimensions, set by ServerInit.
  width: u32,
  height: u32,
  /// Pixel format we request via SetPixelFormat; decode paths follow it.
  pixel_format: PixelFormat,
  /// When true the connection is half-established but waiting for the
  /// background loop to consume a pending SecurityResult / ServerInit.
  connected: bool,
}

/// Read half of an established session. Only the frame stream runs here.
///
/// Reads are NOT cancellation-safe: a `poll()` future dropped mid-message
/// loses already-consumed bytes and every later message parses as garbage
/// (observed as "Unknown VNC server message type" right after the first
/// mouse move). Callers must keep `poll` out of a `select!` that can fire
/// for other events — input goes through [`RfbWriter`] in a separate task.
pub struct RfbReader {
  stream: tokio::io::ReadHalf<Box<dyn RfbStream>>,
  width: u32,
  height: u32,
  /// Pixel format the server encodes rects in (we always request BGRA32 or
  /// RGB565 via SetPixelFormat before this half exists).
  pixel_format: PixelFormat,
  /// Tight's session-long zlib streams. Stream 0 carries basic (and the
  /// TightVNC gradient filter), stream 1 carries palette indexes; 2 and 3 are
  /// decode state the spec reserves. The streams persist across rects — the
  /// server never re-sends the zlib header unless its reset bit is set.
  tight_zlib: [TightZlib; 4],
  /// Cursor shape decoded inside the current FramebufferUpdate, handed out by
  /// `poll` as part of its outcome instead of being drawn into the frame.
  pending_cursor: Option<CursorShape>,
  /// Xinerama layout decoded inside the current FramebufferUpdate.
  pending_screens: Option<Vec<ScreenRect>>,
  /// `SetColourMapEntries` palette for indexed (`true_colour_flag == 0`)
  /// pixel formats; index i maps to `colour_map[i - colour_map_first]`.
  colour_map: Vec<[u8; 3]>,
  colour_map_first: u16,
}

/// Write half of an established session: keyboard, pointer and update
/// requests. Owned by a single task so packets are never interleaved.
pub struct RfbWriter {
  stream: tokio::io::WriteHalf<Box<dyn RfbStream>>,
}

/// A 16-byte RFB pixel format descriptor (from ServerInit or SetPixelFormat).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PixelFormat {
  pub bits_per_pixel: u8,
  pub depth: u8,
  pub big_endian_flag: u8,
  pub true_colour_flag: u8,
  pub red_max: u16,
  pub green_max: u16,
  pub blue_max: u16,
  pub red_shift: u8,
  pub green_shift: u8,
  pub blue_shift: u8,
}

impl PixelFormat {
  /// BGRA32 (32bpp, little-endian byte order, true colour). This is the
  /// format we advertise to the server via SetPixelFormat; servers that
  /// honour it will send us Raw rects in a layout we can blit straight to
  /// RGBA.
  pub fn bgra32() -> Self {
    Self {
      bits_per_pixel: 32,
      depth: 24,
      big_endian_flag: 0,
      true_colour_flag: 1,
      red_max: 0xff,
      green_max: 0xff,
      blue_max: 0xff,
      // In little-endian byte order "BGRA32" means the LEAST-significant
      // byte is Blue. red_shift=16, green=8, blue=0.
      red_shift: 16,
      green_shift: 8,
      blue_shift: 0,
    }
  }

  /// RGB565 (16bpp, little-endian). Half the bytes of BGRA32 per pixel at the
  /// cost of banded colours — the "reduce quality on a slow link" choice.
  pub fn rgb565() -> Self {
    Self {
      bits_per_pixel: 16,
      depth: 16,
      big_endian_flag: 0,
      true_colour_flag: 1,
      red_max: 0x1f,
      green_max: 0x3f,
      blue_max: 0x1f,
      red_shift: 11,
      green_shift: 5,
      blue_shift: 0,
    }
  }

  /// Bytes per pixel on the wire.
  pub fn bytes_per_pixel(&self) -> usize {
    (self.bits_per_pixel / 8).max(1) as usize
  }

  /// Decode one wire pixel into RGBA8 using the format's channel layout.
  pub fn pixel_to_rgba(&self, bytes: &[u8]) -> [u8; 4] {
    let v: u32 = match self.bytes_per_pixel() {
      1 => bytes[0] as u32,
      2 => {
        if self.big_endian_flag != 0 {
          u16::from_be_bytes([bytes[0], bytes[1]]) as u32
        } else {
          u16::from_le_bytes([bytes[0], bytes[1]]) as u32
        }
      }
      _ => {
        if self.big_endian_flag != 0 {
          u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])
        } else {
          u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])
        }
      }
    };
    let scale = |shift: u8, max: u16| -> u8 {
      if max == 0 {
        return 0;
      }
      let c = (v >> shift) & max as u32;
      ((c * 255 + max as u32 / 2) / max as u32) as u8
    };
    [
      scale(self.red_shift, self.red_max),
      scale(self.green_shift, self.green_max),
      scale(self.blue_shift, self.blue_max),
      0xff,
    ]
  }

  /// Read a PixelFormat from 16 raw bytes (RFB wire layout).
  pub fn from_wire(buf: &[u8]) -> Self {
    Self {
      bits_per_pixel: buf[0],
      depth: buf[1],
      big_endian_flag: buf[2],
      true_colour_flag: buf[3],
      red_max: u16::from_be_bytes([buf[4], buf[5]]),
      green_max: u16::from_be_bytes([buf[6], buf[7]]),
      blue_max: u16::from_be_bytes([buf[8], buf[9]]),
      red_shift: buf[10],
      green_shift: buf[11],
      blue_shift: buf[12],
    }
  }

  /// Serialize to the 16-byte wire layout.
  pub fn to_wire(&self) -> [u8; 16] {
    let mut out = [0u8; 16];
    out[0] = self.bits_per_pixel;
    out[1] = self.depth;
    out[2] = self.big_endian_flag;
    out[3] = self.true_colour_flag;
    let rm = self.red_max.to_be_bytes();
    out[4] = rm[0];
    out[5] = rm[1];
    let gm = self.green_max.to_be_bytes();
    out[6] = gm[0];
    out[7] = gm[1];
    let bm = self.blue_max.to_be_bytes();
    out[8] = bm[0];
    out[9] = bm[1];
    out[10] = self.red_shift;
    out[11] = self.green_shift;
    out[12] = self.blue_shift;
    out
  }
}

/// VNC authentication mode the connection manager selected.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthMode {
  None,
  Vnc,
  VeNCrypt,
  /// Prefer UltraVNC RA2 (RSA-AES), then the Apple DH type.
  Ra2,
  /// Prefer the macOS logins: SRP (36), then RSA1 (33), then DH (30).
  Mac,
}

impl AuthMode {
  pub fn from_str(s: &str) -> Self {
    match s.to_ascii_lowercase().as_str() {
      "none" => AuthMode::None,
      "vnc" | "vncauth" | "password" => AuthMode::Vnc,
      "vencrypt" | "tls" => AuthMode::VeNCrypt,
      "ra2" | "ultravnc" => AuthMode::Ra2,
      "macos" | "mac" | "srp" | "ard" => AuthMode::Mac,
      _ => AuthMode::None,
    }
  }
}

// ---------------------------------------------------------------------------
// New + handshake
// ---------------------------------------------------------------------------

/// Bounded TCP connect so an unreachable host doesn't hang the UI forever.
const CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// Bounded per-step handshake timeout (10 s each — RAKP-style round trips
/// in IPMI land already use this budget; VNC round trips are TCP so we can
/// afford it).
const HANDSHAKE_STEP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

/// RFB servers send their version banner as soon as the connection is
/// accepted. A socket that stays silent this long is taken as a TLS-first
/// console ("VNC over SSL") and wrapped automatically — a conforming server
/// would already have spoken, and a TLS listener never speaks first.
const BANNER_SNIFF_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(1500);

impl RfbClient {
  /// Open a TCP socket to `host:port` and complete the full RFB handshake
  /// (protocol version → auth → ClientInit → ServerInit). Returns a client
  /// ready to `poll()` frames.
  ///
  /// TLS-first consoles are detected here: if the server sends nothing
  /// before [`BANNER_SNIFF_TIMEOUT`] expires, the socket is wrapped in TLS
  /// and the handshake runs inside it. The explicit `tls` option on the
  /// connection skips the wait ([`Self::connect_tls`]).
  pub async fn connect(
    host: &str,
    port: u16,
    auth: AuthMode,
    password: Option<&str>,
    username: Option<&str>,
    color_depth: u32,
  ) -> Result<Self, String> {
    let stream = Self::open_tcp(host, port).await?;
    let mut first = [0u8; 1];
    match tokio::time::timeout(BANNER_SNIFF_TIMEOUT, stream.peek(&mut first)).await {
      Ok(Ok(0)) => Err(format!(
        "VNC connect to {}:{} failed: connection closed before the RFB banner",
        host, port
      )),
      Ok(Ok(_)) => Self::connect_over(stream, auth, password, username, color_depth).await,
      Ok(Err(e)) => Err(format!("VNC connect to {}:{} failed: {e}", host, port)),
      Err(_) => {
        eprintln!(
          "[vnc] {}:{} sent no RFB banner within {} ms — assuming TLS-first (VNC over SSL)",
          host,
          port,
          BANNER_SNIFF_TIMEOUT.as_millis()
        );
        let tls = wrap_stream_tls(Box::new(stream), host, "VNC").await?;
        Self::connect_over(tls, auth, password, username, color_depth).await
      }
    }
  }

  /// Open a TCP socket to `host:port` with a bounded connect timeout and
  /// Nagle disabled (input packets are a handful of bytes; batching them
  /// behind the previous ACK makes the remote pointer feel laggy).
  async fn open_tcp(host: &str, port: u16) -> Result<TcpStream, String> {
    let addr = format!("{}:{}", host, port);
    let stream = match tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(&addr)).await {
      Ok(Ok(s)) => s,
      Ok(Err(e)) => return Err(format!("VNC connect to {} failed: {}", addr, e)),
      Err(_) => return Err(format!("VNC connect to {} timed out", addr)),
    };
    if let Err(e) = stream.set_nodelay(true) {
      eprintln!("[vnc] set_nodelay on {addr} failed: {e} (input may lag)");
    }
    Ok(stream)
  }

  /// "VNC over TLS": complete a TLS handshake **before** any RFB byte, then
  /// run the normal RFB handshake inside it.
  ///
  /// Some consoles (Huawei BMC/KVM with "SSL encryption" enabled) wrap the
  /// whole RFB stream this way, as opposed to VeNCrypt which negotiates TLS
  /// inside the RFB security handshake. Certificates are accepted with their
  /// SHA-256 fingerprint logged (see [`wrap_stream_tls`]) — self-signed
  /// servers are the norm and there is no trust store yet.
  pub async fn connect_tls(
    host: &str,
    port: u16,
    auth: AuthMode,
    password: Option<&str>,
    username: Option<&str>,
    color_depth: u32,
  ) -> Result<Self, String> {
    let stream = Self::open_tcp(host, port).await?;
    let tls = wrap_stream_tls(Box::new(stream), host, "VNC").await?;
    Self::connect_over(tls, auth, password, username, color_depth).await
  }

  /// Complete the RFB handshake over an already-open transport — used when
  /// the socket arrives as an SSH `direct-tcpip` channel (VNC via tunnel).
  ///
  /// `color_depth` picks the pixel format: 16 requests RGB565 (half the wire
  /// bytes), anything else keeps the BGRA32 default.
  pub async fn connect_over<S>(
    stream: S,
    auth: AuthMode,
    password: Option<&str>,
    username: Option<&str>,
    color_depth: u32,
  ) -> Result<Self, String>
  where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
  {
    let pixel_format = if color_depth == 16 {
      PixelFormat::rgb565()
    } else {
      PixelFormat::bgra32()
    };
    let mut client = Self {
      stream: Box::new(stream),
      stage: HandshakeStage::Protocol,
      width: 0,
      height: 0,
      pixel_format,
      connected: false,
    };
    client.do_handshake(auth, password, username).await?;
    client.connected = true;
    Ok(client)
  }

  pub fn width(&self) -> u32 {
    self.width
  }

  pub fn height(&self) -> u32 {
    self.height
  }

  /// Ask the server to enable Continuous Updates (RFB pseudo-encoding -313).
  ///
  /// Opt-in per connection: servers that predate the fence message (248) may
  /// treat it as an unknown client message and drop the link. The update
  /// request loop keeps running, so a server that ignores the fence behaves
  /// exactly as before.
  pub async fn enable_continuous_updates(&mut self) -> Result<(), String> {
    let mut pkt = [0u8; 10];
    pkt[0] = C_CLIENT_FENCE;
    // pkt[1..4] = padding, pkt[4..8] = flags (0)
    pkt[8] = 1; // payload length
    pkt[9] = 1; // enable Continuous Updates
    self
      .stream
      .write_all(&pkt)
      .await
      .map_err(|e| format!("VNC send ClientFence failed: {e}"))?;
    Ok(())
  }

  /// Split an established session: frames decode on the read half while a
  /// separate task pumps input on the write half. This is what makes input
  /// safe — reads must never compete with writes in one `select!`.
  pub fn into_parts(self) -> (RfbReader, RfbWriter) {
    let (read, write) = tokio::io::split(self.stream);
    (
      RfbReader {
        stream: read,
        width: self.width,
        height: self.height,
        pixel_format: self.pixel_format,
        tight_zlib: Default::default(),
        pending_cursor: None,
        pending_screens: None,
        colour_map: Vec::new(),
        colour_map_first: 0,
      },
      RfbWriter { stream: write },
    )
  }

  /// Full RFB handshake. Exposed for testing — callers prefer `connect`.
  async fn do_handshake(
    &mut self,
    auth: AuthMode,
    password: Option<&str>,
    username: Option<&str>,
  ) -> Result<(), String> {
    // 1. Protocol version exchange.
    self.stage = HandshakeStage::Protocol;
    self
      .stream
      .write_all(PROTOCOL_VERSION.as_bytes())
      .await
      .map_err(|e| format!("VNC send ProtocolVersion failed: {e}"))?;
    let mut ver_buf = [0u8; 12];
    read_exact_with_timeout(
      &mut self.stream,
      &mut ver_buf,
      HANDSHAKE_STEP_TIMEOUT,
      "ProtocolVersion",
    )
    .await?;
    let ver_str =
      std::str::from_utf8(&ver_buf).map_err(|e| format!("VNC ProtocolVersion UTF-8 error: {e}"))?;
    let ver = ver_str.trim();
    // Accept 3.3 (server picks None or VNC only, no VeNCrypt).
    if !ver.starts_with("RFB 003.00") {
      return Err(format!("Unsupported RFB version from server: {ver}"));
    }

    // 2. SecurityType negotiation.
    self.stage = HandshakeStage::SecurityType;
    let mut st_count = [0u8];
    read_exact_with_timeout(
      &mut self.stream,
      &mut st_count,
      HANDSHAKE_STEP_TIMEOUT,
      "SecurityType count",
    )
    .await?;
    let mut st_list = vec![0u8; st_count[0] as usize];
    read_exact_with_timeout(
      &mut self.stream,
      &mut st_list,
      HANDSHAKE_STEP_TIMEOUT,
      "SecurityType list",
    )
    .await?;

    // A zero-length list is the server refusing the connection (RFB 3.8): the
    // usual cause is this client's address being blacklisted after repeated
    // authentication failures, and every further attempt extends it.
    if st_count[0] == 0 {
      return Err(auth_failed(
        "VNC server refused the connection before authentication \
         (it may be blacklisting this client after repeated auth failures)",
      ));
    }

    let chosen = pick_auth(&st_list, auth).map_err(auth_failed)?;
    // The Apple SRP/RSA1 branches glue the selector byte to their first
    // message: screensharingd parses whatever arrived with the selector, and a
    // standalone byte is read back as the type byte again on some versions.
    if chosen != AUTH_MAC_SRP && chosen != AUTH_MAC_RSA {
      self
        .stream
        .write_all(&[chosen])
        .await
        .map_err(|e| format!("VNC send SecurityType failed: {e}"))?;
    }

    // 3. Authentication handshake (depends on `chosen`).
    if chosen == AUTH_VENCRYPT {
      self.do_vencrypt_handshake(password).await?;
    } else if chosen == AUTH_VNC {
      self.do_vnc_auth(password).await?;
    } else if is_ra2(chosen) {
      self.do_ra2_auth(password, username, chosen).await?;
    } else if chosen == AUTH_MAC_SRP {
      self.do_macos_srp_auth(password, username).await?;
    } else if chosen == AUTH_MAC_RSA {
      self.do_macos_rsa_auth(password, username).await?;
    } else if chosen == AUTH_DH {
      self.do_ard_auth(password, username).await?;
    }
    // AUTH_NONE → no further auth round-trip before SecurityResult.

    // 4. SecurityResult.
    let mut result = [0u8; 4];
    read_exact_with_timeout(
      &mut self.stream,
      &mut result,
      HANDSHAKE_STEP_TIMEOUT,
      "SecurityResult",
    )
    .await?;
    let code = u32::from_be_bytes(result);
    if code != 0 {
      // If the server sent 0, the next read would be ServerInit — no message body.
      return Err(auth_failed(format!(
        "VNC auth rejected by server (code 0x{code:08x})"
      )));
    }

    // 5. ClientInit. `shared=1` means other clients may also connect; a server
    // that *hates* sharing will disconnect us — but that's rare and the user
    // would see the connection close anyway.
    self.stage = HandshakeStage::ClientInit;
    self
      .stream
      .write_all(&[1u8])
      .await
      .map_err(|e| format!("VNC send ClientInit failed: {e}"))?;

    // 6. ServerInit.
    self.stage = HandshakeStage::ServerInit;
    let mut server_init = [0u8; 24]; // 2+2+16+4 = 24 header before name
    read_exact_with_timeout(
      &mut self.stream,
      &mut server_init,
      HANDSHAKE_STEP_TIMEOUT,
      "ServerInit header",
    )
    .await?;
    self.width = u16::from_be_bytes([server_init[0], server_init[1]]) as u32;
    self.height = u16::from_be_bytes([server_init[2], server_init[3]]) as u32;
    let name_len = u32::from_be_bytes([
      server_init[20],
      server_init[21],
      server_init[22],
      server_init[23],
    ]);
    // Read + discard name (we don't display it).
    if name_len > 0 {
      let mut name_buf = vec![0u8; name_len as usize];
      read_exact_with_timeout(
        &mut self.stream,
        &mut name_buf,
        HANDSHAKE_STEP_TIMEOUT,
        "ServerInit name",
      )
      .await?;
    }

    // 7. Announce our pixel format + encodings, then ask for a full redraw.
    self.send_set_pixel_format(self.pixel_format).await?;
    self.send_set_encodings().await?;
    let pkt = framebuffer_update_request_packet(0, 0, self.width, self.height, false);
    self
      .stream
      .write_all(&pkt)
      .await
      .map_err(|e| format!("VNC send FramebufferUpdateRequest failed: {e}"))?;

    self.stage = HandshakeStage::Established;
    Ok(())
  }

  // --- Authentication sub-protocols ---

  /// VeNCrypt 0.2 sub-handshake. Server sends a list of *inner* auth types
  /// inside VeNCrypt; we search for VNC Auth (2) and reject everything else.
  /// VeNCrypt 0.2 negotiation (TigerVNC `CSecurityVeNCrypt` as the reference).
  ///
  /// The server speaks first: `major u8, minor u8`. The client echoes its
  /// version (0.2) or declines with 0.0; the server then sends a 1-byte accept
  /// flag, a 1-byte count and that many **u32 big-endian** sub-types. The
  /// client picks one with a u32. TLS sub-types (257–262) follow with a
  /// 1-byte readiness flag and a TLS handshake before their inner auth:
  ///
  /// - 261 X509Vnc: TLS + VNC Auth challenge.
  /// - 260 X509None: TLS only.
  /// - 2 VncAuth: legacy plain VeNCrypt sub-type (no TLS).
  ///
  /// Anonymous TLS variants (257 TLSNone / 258 TLSVnc / 259 TLSPlain) are not
  /// supported: rustls cannot speak anonymous cipher suites.
  async fn do_vencrypt_handshake(&mut self, password: Option<&str>) -> Result<(), String> {
    self.stage = HandshakeStage::VeNCryptNegotiate;
    let mut ver = [0u8; 2];
    read_exact_with_timeout(
      &mut self.stream,
      &mut ver,
      HANDSHAKE_STEP_TIMEOUT,
      "VeNCrypt server version",
    )
    .await?;
    if ver[0] != VENCRYPT_MAJOR || ver[1] < VENCRYPT_MINOR {
      // 0.0 tells the server we cannot agree, then bail out.
      let _ = self.stream.write_all(&[0, 0]).await;
      return Err(auth_failed(format!(
        "Unsupported VeNCrypt version from server: {}.{} (need 0.2)",
        ver[0], ver[1]
      )));
    }
    self
      .stream
      .write_all(&[VENCRYPT_MAJOR, VENCRYPT_MINOR])
      .await
      .map_err(|e| format!("VNC send VeNCrypt version failed: {e}"))?;

    let mut result = [0u8; 1];
    read_exact_with_timeout(
      &mut self.stream,
      &mut result,
      HANDSHAKE_STEP_TIMEOUT,
      "VeNCrypt version result",
    )
    .await?;
    if result[0] != 0 {
      return Err(auth_failed("VeNCrypt server rejected version 0.2"));
    }

    let mut count = [0u8];
    read_exact_with_timeout(
      &mut self.stream,
      &mut count,
      HANDSHAKE_STEP_TIMEOUT,
      "VeNCrypt sub-type count",
    )
    .await?;
    let n = count[0] as usize;
    if n == 0 {
      return Err(auth_failed("VeNCrypt server offered no sub-types"));
    }
    let mut raw = vec![0u8; n * 4];
    read_exact_with_timeout(
      &mut self.stream,
      &mut raw,
      HANDSHAKE_STEP_TIMEOUT,
      "VeNCrypt sub-type list",
    )
    .await?;
    let offered: Vec<u32> = raw
      .as_chunks::<4>()
      .0
      .iter()
      .map(|b| u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
      .collect();

    // Prefer encrypted transports over the legacy plain challenge.
    let chosen = [
      VENCRYPT_X509_VNC,
      VENCRYPT_X509_NONE,
      VENCRYPT_VNC_AUTH,
    ]
    .into_iter()
    .find(|t| offered.contains(t))
    .ok_or_else(|| {
      let list: Vec<String> = offered.iter().map(|t| t.to_string()).collect();
      auth_failed(format!(
        "VeNCrypt server offered no supported sub-type (got [{}]; supported: X509Vnc=261, X509None=260, VncAuth=2)",
        list.join(", ")
      ))
    })?;
    self
      .stream
      .write_all(&chosen.to_be_bytes())
      .await
      .map_err(|e| format!("VNC send VeNCrypt sub-type failed: {e}"))?;

    match chosen {
      VENCRYPT_X509_VNC => {
        self.start_vencrypt_tls().await?;
        // Inside TLS the server runs the standard VNC Auth challenge.
        self.do_vnc_auth(password).await?;
      }
      VENCRYPT_X509_NONE => {
        self.start_vencrypt_tls().await?;
        // X509None has no inner credentials; ClientInit follows directly.
      }
      VENCRYPT_VNC_AUTH => self.do_vnc_auth(password).await?,
      _ => unreachable!("only supported sub-types are selected"),
    }
    Ok(())
  }

  /// Wrap the current socket in TLS for an X509 VeNCrypt sub-type.
  ///
  /// The certificate chain is **not** validated: VNC servers overwhelmingly
  /// use self-signed certificates, and there is no trust store to tie them
  /// to a saved connection yet. The SHA-256 fingerprint is logged so an
  /// unexpected certificate is at least visible in the dev terminal; this
  /// protects against passive sniffing, not against an active MITM.
  async fn start_vencrypt_tls(&mut self) -> Result<(), String> {
    // The server signals TLS readiness with one byte (0 = it failed).
    let mut ready = [0u8; 1];
    read_exact_with_timeout(
      &mut self.stream,
      &mut ready,
      HANDSHAKE_STEP_TIMEOUT,
      "VeNCrypt TLS ready",
    )
    .await?;
    if ready[0] == 0 {
      return Err(auth_failed("VeNCrypt server failed to initialise TLS"));
    }

    let raw = std::mem::replace(&mut self.stream, Box::new(NullIo));
    self.stream = wrap_stream_tls(raw, "vnc", "VeNCrypt").await?;
    Ok(())
  }

  /// UltraVNC RA2 / RA2_256 / RA2ne / RA2ne_256 — the RSA-AES exchange from
  /// TigerVNC's `CSecurityRSAAES`:  ///
  /// 1. server RSA public key (u32 bits, then N and E as big-endian blocks),
  /// 2. client RSA key pair of the same size (sent as N || E),
  /// 3. client random * key_size, RSA-encrypted (PKCS#1 v1.5),
  /// 4. server random, RSA-decrypted with the client key,
  /// 5. AES-EAX keys derived with SHA-1 (128-bit) / SHA-256 (256-bit),
  /// 6. key fingerprints both ways, then the credentials.
  ///
  /// RA2 / RA2_256 keep the EAX wrapper for the rest of the session (the
  /// SecurityResult included); RA2ne / RA2ne_256 fall back to the plaintext
  /// stream after the credentials.
  async fn do_ra2_auth(
    &mut self,
    password: Option<&str>,
    username: Option<&str>,
    sec_type: u8,
  ) -> Result<(), String> {
    use rsa::traits::PublicKeyParts as _;
    self.stage = HandshakeStage::Auth;
    let key_bits: usize = match sec_type {
      AUTH_RA2_256 | AUTH_RA2NE_256 => 256,
      _ => 128,
    };
    let all_encrypted = matches!(sec_type, AUTH_RA2 | AUTH_RA2_256);

    let mut head = [0u8; 4];
    read_exact_with_timeout(
      &mut self.stream,
      &mut head,
      HANDSHAKE_STEP_TIMEOUT,
      "RA2 server key size",
    )
    .await?;
    let server_bits = u32::from_be_bytes(head) as usize;
    if !(1024..=8192).contains(&server_bits) {
      return Err(format!(
        "RA2 server RSA key size {server_bits} is out of range"
      ));
    }
    let mod_len = server_bits.div_ceil(8);
    let mut server_n = vec![0u8; mod_len];
    let mut server_e = vec![0u8; mod_len];
    read_exact_with_timeout(
      &mut self.stream,
      &mut server_n,
      HANDSHAKE_STEP_TIMEOUT,
      "RA2 server modulus",
    )
    .await?;
    read_exact_with_timeout(
      &mut self.stream,
      &mut server_e,
      HANDSHAKE_STEP_TIMEOUT,
      "RA2 server exponent",
    )
    .await?;
    let server_pub = rsa::PublicKey::new(
      rsa::BoxedUint::from_be_slice(&server_n, (mod_len as u32) * 8)
        .map_err(|e| format!("RA2 server modulus invalid: {e}"))?,
      rsa::BoxedUint::from_be_slice(&server_e, (mod_len as u32) * 8)
        .map_err(|e| format!("RA2 server exponent invalid: {e}"))?,
    )
    .map_err(|e| format!("RA2 server key invalid: {e}"))?;

    let mut rng = rand10::rngs::SysRng;
    let client_priv = rsa::PrivateKey::new(&mut rng, server_bits)
      .map_err(|e| format!("RA2 client key generation failed: {e}"))?;
    let client_pub = client_priv.to_public_key();
    let client_n = left_pad(&client_pub.n_bytes(), mod_len);
    let client_e = left_pad(&client_pub.e().to_be_bytes_trimmed_vartime(), mod_len);
    let mut out = Vec::with_capacity(4 + mod_len * 2);
    out.extend_from_slice(&(server_bits as u32).to_be_bytes());
    out.extend_from_slice(&client_n);
    out.extend_from_slice(&client_e);
    self
      .stream
      .write_all(&out)
      .await
      .map_err(|e| format!("VNC send RA2 client key failed: {e}"))?;

    let mut client_random = vec![0u8; key_bits / 8];
    getrandom::fill(&mut client_random).map_err(|e| format!("RA2 random failed: {e}"))?;
    let encrypted = server_pub
      .encrypt(&mut rng, rsa::Pkcs1v15Encrypt, &client_random)
      .map_err(|e| format!("RA2 random encryption failed: {e}"))?;
    let mut pkt = Vec::with_capacity(2 + encrypted.len());
    pkt.extend_from_slice(&(encrypted.len() as u16).to_be_bytes());
    pkt.extend_from_slice(&encrypted);
    self
      .stream
      .write_all(&pkt)
      .await
      .map_err(|e| format!("VNC send RA2 random failed: {e}"))?;

    let mut len = [0u8; 2];
    read_exact_with_timeout(
      &mut self.stream,
      &mut len,
      HANDSHAKE_STEP_TIMEOUT,
      "RA2 server random length",
    )
    .await?;
    let ct_len = u16::from_be_bytes(len) as usize;
    if ct_len == 0 || ct_len > mod_len {
      return Err(format!("RA2 server random length {ct_len} is invalid"));
    }
    let mut ciphertext = vec![0u8; ct_len];
    read_exact_with_timeout(
      &mut self.stream,
      &mut ciphertext,
      HANDSHAKE_STEP_TIMEOUT,
      "RA2 server random",
    )
    .await?;
    let server_random = client_priv
      .decrypt(rsa::Pkcs1v15Encrypt, &ciphertext)
      .map_err(|e| format!("RA2 server random decryption failed: {e}"))?;
    if server_random.len() != key_bits / 8 {
      return Err(format!(
        "RA2 server random is {} bytes, expected {}",
        server_random.len(),
        key_bits / 8
      ));
    }

    let (read_key, write_key) = ra2_session_keys(key_bits, &client_random, &server_random);
    let mut eax = EaxFrameIo::new(
      std::mem::replace(&mut self.stream, Box::new(NullIo)),
      &read_key,
      &write_key,
      key_bits,
    )?;

    let client_hash = ra2_key_hash(
      key_bits,
      server_bits,
      &client_n,
      &client_e,
      server_bits,
      &server_n,
      &server_e,
    );
    eax
      .write_all(&client_hash)
      .await
      .map_err(|e| format!("VNC send RA2 key hash failed: {e}"))?;
    eax
      .flush()
      .await
      .map_err(|e| format!("VNC flush RA2 key hash failed: {e}"))?;
    let mut server_hash = vec![0u8; client_hash.len()];
    eax
      .read_exact(&mut server_hash)
      .await
      .map_err(|e| format!("VNC read RA2 key hash failed: {e}"))?;
    let expected = ra2_key_hash(
      key_bits,
      server_bits,
      &server_n,
      &server_e,
      server_bits,
      &client_n,
      &client_e,
    );
    if server_hash != expected {
      return Err(auth_failed("RA2 server key verification failed"));
    }

    let mut subtype = [0u8; 1];
    eax
      .read_exact(&mut subtype)
      .await
      .map_err(|e| format!("VNC read RA2 subtype failed: {e}"))?;
    let user = username.unwrap_or("");
    let pass = password.unwrap_or("");
    let mut creds = Vec::new();
    match subtype[0] {
      1 => {
        // RA2UserPass
        if user.len() > 255 {
          return Err("RA2 username is too long".to_string());
        }
        creds.push(user.len() as u8);
        creds.extend_from_slice(user.as_bytes());
      }
      2 => creds.push(0), // RA2Pass: empty username field
      other => {
        return Err(auth_failed(format!(
          "Unknown RA2 credential subtype {other}"
        )))
      }
    }
    if pass.len() > 255 {
      return Err("RA2 password is too long".to_string());
    }
    creds.push(pass.len() as u8);
    creds.extend_from_slice(pass.as_bytes());
    eax
      .write_all(&creds)
      .await
      .map_err(|e| format!("VNC send RA2 credentials failed: {e}"))?;
    eax
      .flush()
      .await
      .map_err(|e| format!("VNC flush RA2 credentials failed: {e}"))?;

    self.stream = if all_encrypted {
      Box::new(eax)
    } else {
      eax.into_inner()
    };
    Ok(())
  }

  /// Apple Remote Desktop (security type 30, macOS Screen Sharing):
  /// Diffie-Hellman over the server-supplied prime, MD5 of the shared secret
  /// as an AES-128 key, and the credentials encrypted with AES-128-ECB.
  async fn do_ard_auth(
    &mut self,
    password: Option<&str>,
    username: Option<&str>,
  ) -> Result<(), String> {
    use aes::cipher::{BlockEncrypt, KeyInit as _};
    use md5::{Digest as _, Md5};
    use num_bigint::BigUint;
    use num_traits::Zero as _;

    self.stage = HandshakeStage::Auth;
    let mut head = [0u8; 4];
    read_exact_with_timeout(
      &mut self.stream,
      &mut head,
      HANDSHAKE_STEP_TIMEOUT,
      "ARD DH header",
    )
    .await?;
    let generator = u16::from_be_bytes([head[0], head[1]]) as u64;
    let key_len = u16::from_be_bytes([head[2], head[3]]) as usize;
    if !(128..=1024).contains(&key_len) {
      return Err(format!("ARD key length {key_len} is out of range"));
    }
    let mut prime_bytes = vec![0u8; key_len];
    let mut server_pub_bytes = vec![0u8; key_len];
    read_exact_with_timeout(
      &mut self.stream,
      &mut prime_bytes,
      HANDSHAKE_STEP_TIMEOUT,
      "ARD DH prime",
    )
    .await?;
    read_exact_with_timeout(
      &mut self.stream,
      &mut server_pub_bytes,
      HANDSHAKE_STEP_TIMEOUT,
      "ARD DH public key",
    )
    .await?;
    let prime = BigUint::from_bytes_be(&prime_bytes);
    if prime.is_zero() {
      return Err("ARD server sent a zero modulus".to_string());
    }
    let server_pub = BigUint::from_bytes_be(&server_pub_bytes);
    let generator = BigUint::from(generator);

    let mut secret_bytes = vec![0u8; key_len];
    getrandom::fill(&mut secret_bytes).map_err(|e| format!("ARD random failed: {e}"))?;
    secret_bytes[0] |= 1; // never the (useless) zero exponent
    let secret = BigUint::from_bytes_be(&secret_bytes);
    let shared = server_pub.modpow(&secret, &prime);
    let client_pub = generator.modpow(&secret, &prime);

    let shared_bytes = left_pad(&shared.to_bytes_be(), key_len);
    let key: [u8; 16] = Md5::digest(&shared_bytes).into();

    let user = username.unwrap_or("");
    let pass = password.unwrap_or("");
    if user.len() >= 64 {
      return Err("ARD username is too long (64-byte field)".to_string());
    }
    if pass.len() >= 64 {
      return Err("ARD password is too long (64-byte field)".to_string());
    }
    let mut creds = [0u8; 128];
    creds[..user.len()].copy_from_slice(user.as_bytes());
    creds[64..64 + pass.len()].copy_from_slice(pass.as_bytes());
    let cipher =
      aes::Aes128::new_from_slice(&key).map_err(|e| format!("ARD AES key rejected: {e}"))?;
    for block in creds.as_chunks_mut::<16>().0 {
      cipher.encrypt_block(block.as_mut_slice().into());
    }

    let mut out = Vec::with_capacity(128 + key_len);
    out.extend_from_slice(&creds);
    out.extend_from_slice(&left_pad(&client_pub.to_bytes_be(), key_len));
    self
      .stream
      .write_all(&out)
      .await
      .map_err(|e| format!("VNC send ARD credentials failed: {e}"))?;
    Ok(())
  }

  /// macOS direct SRP-6a login (security type 36, `screensharingd` path).
  ///
  /// Every message is a SASL buffer inside a double length: `u32 inner+4 ||
  /// u32 inner || fields`. The selector byte must travel glued to message 1.
  /// After the exchange the Mac sends SecurityResult and the session continues
  /// in plain RFB (we never negotiate its record layer).
  async fn do_macos_srp_auth(
    &mut self,
    password: Option<&str>,
    username: Option<&str>,
  ) -> Result<(), String> {
    self.stage = HandshakeStage::Auth;
    let user = username.unwrap_or("");
    if user.len() > 255 {
      return Err("macOS SRP username is too long".to_string());
    }
    let pass = password.unwrap_or("");
    if pass.len() > 1024 {
      return Err("macOS SRP password is too long".to_string());
    }

    // Message 1: { utf8(U) utf8(I) utf8(sid) os(cn) } with U = I = account.
    let mut fields = Vec::new();
    push_u16_str(&mut fields, user.as_bytes());
    push_u16_str(&mut fields, user.as_bytes());
    push_u16_str(&mut fields, b"");
    fields.push(0);
    let mut out = vec![AUTH_MAC_SRP];
    push_sasl_frame(&mut out, &fields);
    self
      .stream
      .write_all(&out)
      .await
      .map_err(|e| format!("VNC send macOS SRP login failed: {e}"))?;

    // Message 2: challenge.
    let outer = read_u32_framed(&mut self.stream, "macOS SRP challenge").await?;
    let inner = unframe_sasl(&outer, "macOS SRP challenge")?;
    let challenge = parse_mac_srp_challenge(inner)?;
    let computed = mac_srp_compute(pass, &challenge)?;

    // Message 3: { mpi(A) os(M1) utf8(o) os(cIV) }.
    let mut fields = Vec::new();
    push_u16_str(&mut fields, &computed.padded_a);
    fields.push(computed.m1.len() as u8);
    fields.extend_from_slice(&computed.m1);
    push_u16_str(&mut fields, MAC_SRP_OPTIONS.as_bytes());
    fields.push(0);
    let mut out = Vec::new();
    push_sasl_frame(&mut out, &fields);
    self
      .stream
      .write_all(&out)
      .await
      .map_err(|e| format!("VNC send macOS SRP proof failed: {e}"))?;

    // Message 4: { os(M2) os(sIV) utf8(sid) u32(ttl) }, then SecurityResult.
    // A refusal is the result word alone, so a tiny outer length means the
    // password/account was rejected.
    let outer = read_u32_framed(&mut self.stream, "macOS SRP verdict").await?;
    if outer.len() < 8 {
      return Err(auth_failed(
        "macOS SRP login refused (check the account name and password)",
      ));
    }
    let inner = unframe_sasl(&outer, "macOS SRP verdict")?;
    let mut r = SliceReader::new(inner);
    let m2 = r.u8_prefixed()?;
    if m2 != computed.m2 {
      return Err(auth_failed(
        "macOS SRP server proof mismatch — the server does not know this account",
      ));
    }
    Ok(())
  }

  /// Apple RSA1 login (security type 33). The SRP transcript is wrapped in an
  /// RSA envelope, with the credentials encrypted under the Mac's public key
  /// (PKCS#1 v1.5, RSA-2048).
  async fn do_macos_rsa_auth(
    &mut self,
    password: Option<&str>,
    username: Option<&str>,
  ) -> Result<(), String> {
    self.stage = HandshakeStage::Auth;
    let user = username.unwrap_or("");
    if user.len() > 255 {
      return Err("macOS RSA login username is too long".to_string());
    }
    let pass = password.unwrap_or("");
    if pass.len() > 1024 {
      return Err("macOS RSA login password is too long".to_string());
    }

    // Selector + public-key request (authtype 0) in one write.
    let mut out = vec![AUTH_MAC_RSA];
    out.extend(rsa_envelope(0, &[], 0));
    self
      .stream
      .write_all(&out)
      .await
      .map_err(|e| format!("VNC send macOS RSA key request failed: {e}"))?;

    // Response: u32 (n+7) || u32_le 0x100 || u16 n || DER[n] || 0.
    let raw = read_u32_framed(&mut self.stream, "macOS RSA public key").await?;
    if raw.len() < 7 || raw[0..4] != [0, 1, 0, 0] {
      return Err("macOS RSA key response is malformed".to_string());
    }
    let n = u16::from_be_bytes([raw[4], raw[5]]) as usize;
    if raw.len() < 6 + n {
      return Err("macOS RSA key response is truncated".to_string());
    }
    let public = parse_mac_rsa_public_key(&raw[6..6 + n])?;

    // Packet-1: identity { payload_len, username } under PKCS#1 v1.5.
    let mut identity = Vec::new();
    identity.extend_from_slice(&((user.len() as u32) + 7).to_be_bytes());
    identity.extend_from_slice(&(user.len() as u32).to_be_bytes());
    identity.extend_from_slice(user.as_bytes());
    identity.extend_from_slice(&[0, 0]);
    identity.push(0);
    let mut rng = rand10::rngs::SysRng;
    let cipher = public
      .encrypt(&mut rng, rsa::Pkcs1v15Encrypt, &identity)
      .map_err(|e| format!("macOS RSA credential encryption failed: {e}"))?;
    let mut body = cipher.clone();
    body.resize(cipher.len() + 384, 0); // the captured packets pad to 640 bytes
    self
      .stream
      .write_all(&rsa_envelope(2, &body, cipher.len() as u16))
      .await
      .map_err(|e| format!("VNC send macOS RSA login failed: {e}"))?;

    // Server SRP challenge inside the RSA1 outer framing.
    let outer = read_u32_framed(&mut self.stream, "macOS RSA SRP challenge").await?;
    if outer.len() < 9 {
      return Err(auth_failed(
        "macOS RSA login refused (check the account name and password)",
      ));
    }
    let payload = unwrap_mac_rsa_outer(&outer)?;
    let challenge = parse_mac_srp_challenge(payload)?;
    let computed = mac_srp_compute(pass, &challenge)?;

    // Packet-2: { mpi(A) os(M1) utf8(options) os(client_random) }.
    let mut inner = Vec::new();
    push_u16_str(&mut inner, &computed.padded_a);
    inner.push(computed.m1.len() as u8);
    inner.extend_from_slice(&computed.m1);
    push_u16_str(&mut inner, MAC_SRP_OPTIONS.as_bytes());
    let mut client_random = [0u8; 16];
    getrandom::fill(&mut client_random).map_err(|e| format!("macOS RSA random failed: {e}"))?;
    inner.push(client_random.len() as u8);
    inner.extend_from_slice(&client_random);
    let inner_len = inner.len() as u16;
    let mut body = Vec::with_capacity(4 + inner.len());
    body.extend_from_slice(&0u16.to_be_bytes());
    body.extend_from_slice(&inner_len.to_be_bytes());
    body.extend_from_slice(&inner);
    self
      .stream
      .write_all(&rsa_envelope(2, &body, inner_len + 4))
      .await
      .map_err(|e| format!("VNC send macOS RSA proof failed: {e}"))?;

    // Final proof: { os(M2) os(server_random) utf8("") u32(0) }.
    let outer = read_u32_framed(&mut self.stream, "macOS RSA verdict").await?;
    if outer.len() < 9 {
      return Err(auth_failed(
        "macOS RSA login refused (check the account name and password)",
      ));
    }
    let payload = unwrap_mac_rsa_outer(&outer)?;
    let mut r = SliceReader::new(payload);
    let m2 = r.u8_prefixed()?;
    if m2 != computed.m2 {
      return Err(auth_failed(
        "macOS RSA server proof mismatch — the server does not know this account",
      ));
    }
    Ok(())
  }

  /// Plain-text VNC Auth challenge-response. Server sends 16 random bytes;
  /// we encrypt them with DES(key=password_padded_reversed, ECB) and send
  /// back.
  async fn do_vnc_auth(&mut self, password: Option<&str>) -> Result<(), String> {
    self.stage = HandshakeStage::Auth;
    let mut challenge = [0u8; 16];
    read_exact_with_timeout(
      &mut self.stream,
      &mut challenge,
      HANDSHAKE_STEP_TIMEOUT,
      "VNC Auth challenge",
    )
    .await?;

    let pass = password.ok_or_else(|| auth_failed("VNC password is required for VNC Auth"))?;
    let response = des_vnc_response(pass, &challenge);
    self
      .stream
      .write_all(&response)
      .await
      .map_err(|e| format!("VNC send VNC Auth response failed: {e}"))?;
    Ok(())
  }

  // --- Client → Server commands ---

  async fn send_set_pixel_format(&mut self, pf: PixelFormat) -> Result<(), String> {
    let mut pkt = [0u8; 20];
    pkt[0] = C_SET_PIXEL_FORMAT;
    // pkt[1] = pad
    let pf_bytes = pf.to_wire();
    pkt[4..20].copy_from_slice(&pf_bytes);
    self
      .stream
      .write_all(&pkt)
      .await
      .map_err(|e| format!("VNC send SetPixelFormat failed: {e}"))?;
    Ok(())
  }

  async fn send_set_encodings(&mut self) -> Result<(), String> {
    // Bandwidth preference order; servers pick the first one they support.
    // Tight and Hextile carry the bulk of the traffic; Raw is the universal
    // fallback and CopyRect the text-scroll optimisation. Cursor is a
    // pseudo-encoding: the server sends its pointer shape as a pseudo-rect
    // instead of drawing it into the framebuffer.
    let encs: [i32; 8] = [
      ENC_TIGHT,
      ENC_HEXTILE,
      ENC_RAW,
      ENC_COPYRECT,
      ENC_CURSOR,
      ENC_XINERAMA,
      ENC_CONTINUOUS_UPDATES,
      ENC_LAST_RECT,
    ];
    let n = encs.len() as u16;
    let mut pkt = Vec::with_capacity(4 + n as usize * 4);
    pkt.push(C_SET_ENCODINGS);
    pkt.push(0); // pad
    pkt.extend_from_slice(&n.to_be_bytes());
    for e in encs {
      pkt.extend_from_slice(&e.to_be_bytes());
    }
    self
      .stream
      .write_all(&pkt)
      .await
      .map_err(|e| format!("VNC send SetEncodings failed: {e}"))?;
    Ok(())
  }
}

impl RfbWriter {
  /// Ask the server for a new frame. `incremental=false` means "send me the
  /// whole screen"; `incremental=true` means "only send rects that changed
  /// since last time". The initial post-handshake request is non-incremental.
  pub async fn send_framebuffer_update_request(
    &mut self,
    x: u32,
    y: u32,
    w: u32,
    h: u32,
    incremental: bool,
  ) -> Result<(), String> {
    let pkt = framebuffer_update_request_packet(x, y, w, h, incremental);
    self
      .stream
      .write_all(&pkt)
      .await
      .map_err(|e| format!("VNC send FramebufferUpdateRequest failed: {e}"))?;
    Ok(())
  }

  pub async fn send_key(&mut self, keysym: u32, down: bool) -> Result<(), String> {
    let mut pkt = [0u8; 8];
    pkt[0] = C_KEY_EVENT;
    pkt[1] = down as u8;
    // pkt[2..4] = pad
    pkt[4..8].copy_from_slice(&keysym.to_be_bytes());
    self
      .stream
      .write_all(&pkt)
      .await
      .map_err(|e| format!("VNC send KeyEvent failed: {e}"))?;
    Ok(())
  }

  /// Push the host clipboard to the server (`ClientCutText`).
  ///
  /// Sent as UTF-8 — RFB does not pin the charset down and every server we
  /// target (TigerVNC, RealVNC, x11vnc) accepts UTF-8, which is what makes
  /// non-Latin-1 text survive the trip.
  pub async fn send_client_cut_text(&mut self, text: &str) -> Result<(), String> {
    let mut len = text.len().min(MAX_CUT_TEXT_BYTES as usize);
    // Truncating mid-character would leave the server decoding a torn tail.
    while len > 0 && !text.is_char_boundary(len) {
      len -= 1;
    }
    let mut pkt = Vec::with_capacity(8 + len);
    pkt.push(C_CLIENT_CUT_TEXT);
    pkt.extend_from_slice(&[0u8; 3]);
    pkt.extend_from_slice(&(len as u32).to_be_bytes());
    pkt.extend_from_slice(&text.as_bytes()[..len]);
    self
      .stream
      .write_all(&pkt)
      .await
      .map_err(|e| format!("VNC send ClientCutText failed: {e}"))?;
    Ok(())
  }

  pub async fn send_pointer(&mut self, x: u32, y: u32, button_mask: u8) -> Result<(), String> {
    let mut pkt = [0u8; 6];
    pkt[0] = C_POINTER_EVENT;
    pkt[1] = button_mask;
    pkt[2..4].copy_from_slice(&(x.min(u16::MAX as u32) as u16).to_be_bytes());
    pkt[4..6].copy_from_slice(&(y.min(u16::MAX as u32) as u16).to_be_bytes());
    self
      .stream
      .write_all(&pkt)
      .await
      .map_err(|e| format!("VNC send PointerEvent failed: {e}"))?;
    Ok(())
  }
}

impl RfbReader {
  // --- Server → Client frame consumption ---

  /// Read and fully decode the next server message. Rects are applied to the
  /// persistent full-frame buffer. `ServerCutText` and a Cursor pseudo-rect
  /// come back as fields of the returned event; Bell / colour-map messages are
  /// consumed silently.
  pub async fn poll(&mut self, full_frame: &mut FullFrame) -> Result<PollEvent, String> {
    let mut msg_type = [0u8];
    // No timeout here — the server can sit idle for minutes (e.g. a display
    // with no input). The caller handles connection loss separately.
    let n = self
      .stream
      .read(&mut msg_type)
      .await
      .map_err(|e| format!("VNC read msg type failed: {e}"))?;
    if n == 0 {
      return Err("VNC server closed connection".into());
    }
    match msg_type[0] {
      MSG_FRAMEBUFFER_UPDATE => {
        self.consume_framebuffer_update(full_frame).await?;
        Ok(PollEvent {
          frame: true,
          cursor: self.pending_cursor.take(),
          cut_text: None,
          screens: self.pending_screens.take(),
        })
      }
      MSG_BELL => Ok(PollEvent::default()),
      MSG_SERVER_CUT_TEXT => Ok(PollEvent {
        cut_text: Some(self.consume_server_cut_text().await?),
        ..PollEvent::default()
      }),
      MSG_SET_COLOR_MAP_ENTRIES => {
        self.consume_color_map().await?;
        Ok(PollEvent::default())
      }
      // Continuous Updates ended: updates are request-driven again (the
      // session loop never stopped requesting, so nothing else to do).
      MSG_END_OF_CONTINUOUS_UPDATES => Ok(PollEvent::default()),
      // ServerFence (CU acknowledgement / sync marker): flags + payload.
      MSG_SERVER_FENCE => {
        let mut head = [0u8; 8];
        read_exact(&mut self.stream, &mut head)
          .await
          .map_err(|e| format!("VNC read ServerFence header failed: {e}"))?;
        let len = head[7] as usize;
        if len > 0 {
          let mut payload = vec![0u8; len];
          read_exact(&mut self.stream, &mut payload)
            .await
            .map_err(|e| format!("VNC read ServerFence payload failed: {e}"))?;
        }
        Ok(PollEvent::default())
      }
      other => Err(format!("Unknown VNC server message type 0x{other:02x}")),
    }
  }

  async fn consume_framebuffer_update(&mut self, full_frame: &mut FullFrame) -> Result<(), String> {
    // 1 byte padding + 2 bytes rect count (the type byte was consumed by poll)
    let mut header = [0u8; 3];
    read_exact(&mut self.stream, &mut header)
      .await
      .map_err(|e| format!("VNC read FramebufferUpdate header failed: {e}"))?;
    let n = u16::from_be_bytes([header[1], header[2]]);

    for _ in 0..n {
      let mut rect_hdr = [0u8; 12];
      read_exact(&mut self.stream, &mut rect_hdr)
        .await
        .map_err(|e| format!("VNC read rect header failed: {e}"))?;
      let x = u16::from_be_bytes([rect_hdr[0], rect_hdr[1]]) as u32;
      let y = u16::from_be_bytes([rect_hdr[2], rect_hdr[3]]) as u32;
      let w = u16::from_be_bytes([rect_hdr[4], rect_hdr[5]]) as u32;
      let h = u16::from_be_bytes([rect_hdr[6], rect_hdr[7]]) as u32;
      let enc = i32::from_be_bytes([rect_hdr[8], rect_hdr[9], rect_hdr[10], rect_hdr[11]]);
      // A count of 0xFFFF is "unknown, ended by LastRect" — the server sends
      // the marker as a zero-size rect with encoding -224.
      if enc == ENC_LAST_RECT {
        break;
      }
      self.decode_rect(enc, x, y, w, h, full_frame).await?;
    }
    Ok(())
  }

  /// Read a ServerCutText body and decode it. The wire layout after the type
  /// byte is 3 bytes padding + 4 bytes length + text (RFB 3.8 §7.6.4).
  async fn consume_server_cut_text(&mut self) -> Result<String, String> {
    let mut header = [0u8; 7];
    read_exact(&mut self.stream, &mut header)
      .await
      .map_err(|e| format!("VNC read ServerCutText header failed: {e}"))?;
    let len = u32::from_be_bytes([header[3], header[4], header[5], header[6]]);
    if len > MAX_CUT_TEXT_BYTES {
      // Drain instead of allocating: one bogus length must not exhaust memory
      // or desync every following message.
      eprintln!("[vnc] dropping oversized ServerCutText ({len} bytes)");
      let mut limited = (&mut self.stream).take(len as u64);
      tokio::io::copy(&mut limited, &mut tokio::io::sink())
        .await
        .map_err(|e| format!("VNC drain oversized ServerCutText failed: {e}"))?;
      return Ok(String::new());
    }
    let mut buf = vec![0u8; len as usize];
    if len > 0 {
      read_exact(&mut self.stream, &mut buf)
        .await
        .map_err(|e| format!("VNC read ServerCutText body failed: {e}"))?;
    }
    Ok(decode_cut_text(&buf))
  }

  async fn consume_color_map(&mut self) -> Result<(), String> {
    // The message type byte was already consumed by `poll`; what remains is
    // padding(1) + first colour(2) + colour count(2), then the RGB triples.
    let mut header = [0u8; 5];
    read_exact(&mut self.stream, &mut header)
      .await
      .map_err(|e| format!("VNC read color map header failed: {e}"))?;
    let first = u16::from_be_bytes([header[1], header[2]]);
    let count = u16::from_be_bytes([header[3], header[4]]) as usize;
    let mut body = vec![0u8; count * 3];
    if !body.is_empty() {
      read_exact(&mut self.stream, &mut body)
        .await
        .map_err(|e| format!("VNC read color map body failed: {e}"))?;
    }
    // Keep the palette so indexed pixel formats can be decoded; a server that
    // sends several chunks extends the map from `first`.
    if self.colour_map_first != first || self.colour_map.len() < first as usize {
      self.colour_map_first = first;
      self.colour_map.clear();
    }
    let start = first as usize - self.colour_map_first as usize;
    if self.colour_map.len() < start + count {
      self.colour_map.resize(start + count, [0, 0, 0]);
    }
    for (i, rgb) in body.chunks_exact(3).enumerate() {
      self.colour_map[start + i] = [rgb[0], rgb[1], rgb[2]];
    }
    Ok(())
  }

  /// Decode one wire pixel. Indexed formats use the server's colour map;
  /// true-colour formats go through the pixel format's channel shifts.
  fn pixel_rgba(&self, bytes: &[u8]) -> [u8; 4] {
    if self.pixel_format.true_colour_flag != 0 {
      return self.pixel_format.pixel_to_rgba(bytes);
    }
    let raw: u32 = match self.pixel_format.bytes_per_pixel() {
      1 => bytes[0] as u32,
      2 => {
        if self.pixel_format.big_endian_flag != 0 {
          u16::from_be_bytes([bytes[0], bytes[1]]) as u32
        } else {
          u16::from_le_bytes([bytes[0], bytes[1]]) as u32
        }
      }
      _ => {
        if self.pixel_format.big_endian_flag != 0 {
          u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])
        } else {
          u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])
        }
      }
    };
    let index = raw.saturating_sub(self.colour_map_first as u32) as usize;
    match self.colour_map.get(index) {
      Some(rgb) => [rgb[0], rgb[1], rgb[2], 0xff],
      None => [0, 0, 0, 0xff],
    }
  }

  // --- Encoding decoders ---

  async fn decode_rect(
    &mut self,
    encoding: i32,
    x: u32,
    y: u32,
    w: u32,
    h: u32,
    full_frame: &mut FullFrame,
  ) -> Result<(), String> {
    match encoding {
      ENC_RAW => self.decode_raw(x, y, w, h, full_frame).await,
      ENC_RRE => self.decode_rre(x, y, w, h, full_frame).await,
      ENC_COPYRECT => {
        let mut src = [0u8; 4];
        read_exact(&mut self.stream, &mut src)
          .await
          .map_err(|e| format!("VNC read CopyRect payload failed: {e}"))?;
        let sx = u16::from_be_bytes([src[0], src[1]]) as u32;
        let sy = u16::from_be_bytes([src[2], src[3]]) as u32;
        copy_rect(full_frame, x, y, w, h, sx, sy);
        Ok(())
      }
      ENC_TIGHT => self.decode_tight(x, y, w, h, full_frame).await,
      ENC_HEXTILE => self.decode_hextile(x, y, w, h, full_frame).await,
      ENC_CURSOR => {
        // Cursor pseudo-rect: hotspot in (x, y), pixels in the current pixel
        // format, then a 1-bit-per-pixel visibility mask (MSB first, rows
        // padded to whole bytes). A 0×0 rect means "hide the cursor" and
        // carries no payload.
        if w == 0 || h == 0 {
          self.pending_cursor = Some(CursorShape::default());
          return Ok(());
        }
        let px = (w * h) as usize;
        let bpp = self.pixel_format.bytes_per_pixel();
        let mut buf = vec![0u8; px * bpp];
        read_exact(&mut self.stream, &mut buf)
          .await
          .map_err(|e| format!("VNC read Cursor pixels failed: {e}"))?;
        // The mask must be consumed even though only the alpha matters here:
        // leaving it unread desyncs the stream on every cursor-shape change,
        // which is what made the session drop the moment the mouse moved.
        let mask_row = w.div_ceil(8) as usize;
        let mut mask = vec![0u8; mask_row * h as usize];
        read_exact(&mut self.stream, &mut mask)
          .await
          .map_err(|e| format!("VNC read Cursor mask failed: {e}"))?;
        let row_px = w as usize;
        let mut rgba = Vec::with_capacity(px * 4);
        for (i, p) in buf.chunks_exact(bpp).enumerate() {
          let mut c = self.pixel_rgba(p);
          let col = i % row_px;
          let bit = (mask[(i / row_px) * mask_row + col / 8] >> (7 - col % 8)) & 1;
          c[3] = if bit == 1 { 0xff } else { 0 };
          rgba.extend_from_slice(&c);
        }
        self.pending_cursor = Some(CursorShape {
          hot_x: x as u16,
          hot_y: y as u16,
          width: w,
          height: h,
          rgba,
        });
        Ok(())
      }
      ENC_XINERAMA => {
        // Pseudo-rect: u32 screen count, then count × (x, y, w, h) as u16 BE.
        let mut cnt = [0u8; 4];
        read_exact(&mut self.stream, &mut cnt)
          .await
          .map_err(|e| format!("VNC read Xinerama count failed: {e}"))?;
        let n = u32::from_be_bytes(cnt);
        if n > 64 {
          return Err(format!("VNC Xinerama advertised {n} screens — refusing"));
        }
        let mut screens = Vec::with_capacity(n as usize);
        for _ in 0..n {
          let mut b = [0u8; 8];
          read_exact(&mut self.stream, &mut b)
            .await
            .map_err(|e| format!("VNC read Xinerama screen failed: {e}"))?;
          screens.push(ScreenRect {
            x: u16::from_be_bytes([b[0], b[1]]) as u32,
            y: u16::from_be_bytes([b[2], b[3]]) as u32,
            width: u16::from_be_bytes([b[4], b[5]]) as u32,
            height: u16::from_be_bytes([b[6], b[7]]) as u32,
          });
        }
        self.pending_screens = Some(screens);
        Ok(())
      }
      ENC_DESKTOP_RESIZE => {
        let mut sz = [0u8; 4];
        read_exact(&mut self.stream, &mut sz)
          .await
          .map_err(|e| format!("VNC read DesktopResize failed: {e}"))?;
        let new_w = u16::from_be_bytes([sz[0], sz[1]]) as u32;
        let new_h = u16::from_be_bytes([sz[2], sz[3]]) as u32;
        // Reallocate the framebuffer for the new resolution, preserving
        // anything we can (or just zero-fill — the next non-incremental
        // request from the caller will repaint everything).
        let old = std::mem::replace(full_frame, FullFrame::blank(new_w, new_h));
        // Best-effort copy overlapping top-left region.
        let copy_w = old.width.min(new_w);
        let copy_h = old.height.min(new_h);
        for row in 0..copy_h {
          let old_off = (row * old.width) as usize * 4;
          let new_off = (row * new_w) as usize * 4;
          full_frame.rgba[new_off..new_off + (copy_w as usize * 4)]
            .copy_from_slice(&old.rgba[old_off..old_off + (copy_w as usize * 4)]);
        }
        self.width = new_w;
        self.height = new_h;
        // No repaint request here — the session loop sees the new dimensions
        // through `width()`/`height()` and asks for the next frame itself
        // (this read half has no write side).
        Ok(())
      }
      ENC_LAST_RECT => Ok(()), // placeholder pseudo-encoding
      other => Err(format!("Unsupported VNC encoding {other}")),
    }
  }

  /// RRE (encoding 2): a background pixel plus N coloured subrects.
  async fn decode_rre(
    &mut self,
    x: u32,
    y: u32,
    w: u32,
    h: u32,
    full_frame: &mut FullFrame,
  ) -> Result<(), String> {
    let mut buf = [0u8; 4];
    read_exact(&mut self.stream, &mut buf)
      .await
      .map_err(|e| format!("VNC read RRE subrect count failed: {e}"))?;
    let count = u32::from_be_bytes(buf);
    let bpp = self.pixel_format.bytes_per_pixel();
    let mut px = vec![0u8; bpp];
    read_exact(&mut self.stream, &mut px)
      .await
      .map_err(|e| format!("VNC read RRE background failed: {e}"))?;
    fill_rgba_rect(full_frame, x, y, w, h, self.pixel_rgba(&px));
    // Each entry is a pixel plus 8 geometry bytes; refuse bogus counts
    // instead of looping on a desynced stream.
    if count > 4_000_000 {
      return Err(format!("VNC RRE subrect count {count} is implausible"));
    }
    for _ in 0..count {
      read_exact(&mut self.stream, &mut px)
        .await
        .map_err(|e| format!("VNC read RRE colour failed: {e}"))?;
      let colour = self.pixel_rgba(&px);
      let mut geo = [0u8; 8];
      read_exact(&mut self.stream, &mut geo)
        .await
        .map_err(|e| format!("VNC read RRE subrect geometry failed: {e}"))?;
      let sx = u16::from_be_bytes([geo[0], geo[1]]) as u32;
      let sy = u16::from_be_bytes([geo[2], geo[3]]) as u32;
      let sw = u16::from_be_bytes([geo[4], geo[5]]) as u32;
      let sh = u16::from_be_bytes([geo[6], geo[7]]) as u32;
      if sx >= w || sy >= h || sw == 0 || sh == 0 {
        continue;
      }
      fill_rgba_rect(
        full_frame,
        x + sx,
        y + sy,
        sw.min(w - sx),
        sh.min(h - sy),
        colour,
      );
    }
    Ok(())
  }

  async fn decode_raw(
    &mut self,
    x: u32,
    y: u32,
    w: u32,
    h: u32,
    full_frame: &mut FullFrame,
  ) -> Result<(), String> {
    // Rect pixels are in the format we requested via SetPixelFormat.
    let px_count = (w * h) as usize;
    let bpp = self.pixel_format.bytes_per_pixel();
    let mut buf = vec![0u8; px_count * bpp];
    read_exact(&mut self.stream, &mut buf)
      .await
      .map_err(|e| format!("VNC read Raw payload failed: {e}"))?;
    let mut rgba = Vec::with_capacity(px_count * 4);
    for px in buf.chunks_exact(bpp) {
      rgba.extend_from_slice(&self.pixel_rgba(px));
    }
    blit_rgba_rect(full_frame, x, y, w, h, &rgba);
    Ok(())
  }

  /// Tight (encoding 7).
  ///
  /// The rect starts with a *compression-control* byte (rfbproto, "Tight
  /// encoding"):
  ///   bits 0..3 — independently reset zlib streams 0..3 (NOTE1: honoured for
  ///               every compression type, fill and JPEG included)
  ///   bit 7 = 0 — BasicCompression; bits 5-4 pick the zlib stream, bit 6
  ///               says a filter-id byte follows (0 copy, 1 palette,
  ///               2 gradient)
  ///   bits 7-4 = 0x8 — FillCompression (one TPIXEL)
  ///              0x9 — JpegCompression (compact length + JFIF)
  ///              0xA — BasicCompression without zlib
  ///              0xE — BasicCompression without zlib + filter-id
  ///              anything else is invalid
  ///
  /// Filtered pixel data goes through the session-long zlib stream, except
  /// when the filtered size is under 12 bytes — the spec then sends it raw
  /// with no compact length, which the decoder decides from the expected size.
  async fn decode_tight(
    &mut self,
    x: u32,
    y: u32,
    w: u32,
    h: u32,
    full_frame: &mut FullFrame,
  ) -> Result<(), String> {
    let mut ctrl = [0u8; 1];
    read_exact(&mut self.stream, &mut ctrl)
      .await
      .map_err(|e| format!("VNC read Tight control byte failed: {e}"))?;
    let ctrl = ctrl[0];
    for (i, stream) in self.tight_zlib.iter_mut().enumerate() {
      if ctrl & (1 << i) != 0 {
        stream.reset();
      }
    }

    let rect_px = (w * h) as usize;
    match ctrl & 0xf0 {
      0x00..=0x70 => {
        // BasicCompression: bit 6 carries the read-filter-id flag.
        let stream_id = ((ctrl >> 4) & 0x03) as usize;
        let filter = if ctrl & 0x40 != 0 {
          let mut f = [0u8; 1];
          read_exact(&mut self.stream, &mut f)
            .await
            .map_err(|e| format!("VNC read Tight filter id failed: {e}"))?;
          f[0]
        } else {
          0
        };
        self
          .decode_tight_basic(stream_id, filter, x, y, w, h, true, full_frame)
          .await
      }
      0x80 => {
        // Solid fill: one TPIXEL for the whole rect.
        let colour = self.read_tight_tpixel().await?;
        fill_rgba_rect(full_frame, x, y, w, h, colour);
        Ok(())
      }
      0x90 => {
        // JPEG: compact length + JFIF scan, independent of the zlib streams.
        let jpeg = read_tight_zlib(&mut self.stream).await?;
        let rgba = jpeg_decode(&jpeg).map_err(|e| format!("VNC Tight JPEG decode failed: {e}"))?;
        if rgba.len() != rect_px * 4 {
          return Err(format!(
            "VNC Tight JPEG size mismatch: expected {} bytes, got {}",
            rect_px * 4,
            rgba.len()
          ));
        }
        blit_rgba_rect(full_frame, x, y, w, h, &rgba);
        Ok(())
      }
      0xA0 => {
        // BasicCompression without zlib: copy filter, raw TPIXEL data.
        self
          .decode_tight_basic(0, 0, x, y, w, h, false, full_frame)
          .await
      }
      0xE0 => {
        // BasicCompression without zlib, explicit filter id.
        let mut f = [0u8; 1];
        read_exact(&mut self.stream, &mut f)
          .await
          .map_err(|e| format!("VNC read Tight filter id failed: {e}"))?;
        self
          .decode_tight_basic(0, f[0], x, y, w, h, false, full_frame)
          .await
      }
      other => Err(format!(
        "Invalid Tight compression-control byte 0x{ctrl:02x} (type 0x{other:02x})"
      )),
    }
  }

  /// BasicCompression body: copy or palette filter, optionally zlib-wrapped.
  #[allow(clippy::too_many_arguments)]
  async fn decode_tight_basic(
    &mut self,
    stream_id: usize,
    filter: u8,
    x: u32,
    y: u32,
    w: u32,
    h: u32,
    zlib: bool,
    full_frame: &mut FullFrame,
  ) -> Result<(), String> {
    let rect_px = (w * h) as usize;
    let tpx = self.tpixel_bytes();
    match filter {
      0 => {
        let raw = self
          .read_tight_payload(stream_id, rect_px * tpx, zlib)
          .await?;
        let mut rgba = Vec::with_capacity(rect_px * 4);
        for px in raw.chunks_exact(tpx) {
          rgba.extend_from_slice(&self.tpixel_rgba(px));
        }
        blit_rgba_rect(full_frame, x, y, w, h, &rgba);
        Ok(())
      }
      1 => {
        // Palette: colour count minus one, the TPIXEL palette, then indexes —
        // 1 bit per pixel for two colours, 8 bits otherwise, MSB first, each
        // row padded to a byte boundary. Indexes ride the zlib stream named by
        // the control byte like any other basic rect: TigerVNC keeps them
        // continuous per stream (2-colour on stream 1, indexed on stream 2);
        // decoders that hardcode stream 1 desync the moment an indexed rect
        // arrives.
        let mut count = [0u8; 1];
        read_exact(&mut self.stream, &mut count)
          .await
          .map_err(|e| format!("VNC read Tight palette size failed: {e}"))?;
        let ncolors = count[0] as usize + 1;
        let mut palette = Vec::with_capacity(ncolors * 4);
        for _ in 0..ncolors {
          palette.extend_from_slice(&self.read_tight_tpixel().await?);
        }
        let bits = if ncolors == 2 { 1 } else { 8 };
        let row_bytes = (w as usize * bits).div_ceil(8);
        let indexes = self
          .read_tight_payload(stream_id, row_bytes * h as usize, zlib)
          .await?;
        let mut rgba = Vec::with_capacity(rect_px * 4);
        for row in 0..h as usize {
          let row_bits = &indexes[row * row_bytes..(row + 1) * row_bytes];
          let mut pos = 0usize;
          for _ in 0..w {
            let mut value = 0usize;
            for bit in 0..bits {
              let p = pos + bit;
              let on = (row_bits[p >> 3] >> (7 - (p & 7))) & 1;
              value = (value << 1) | on as usize;
            }
            pos += bits;
            let c = value * 4;
            let Some(px) = palette.get(c..c + 4) else {
              return Err(format!("VNC Tight palette index {value} is out of range"));
            };
            rgba.extend_from_slice(px);
          }
        }
        blit_rgba_rect(full_frame, x, y, w, h, &rgba);
        Ok(())
      }
      2 => Err("Unsupported Tight gradient filter (not implemented)".to_string()),
      other => Err(format!("Unsupported Tight filter id {other}")),
    }
  }

  /// Read one filtered Tight payload of exactly `expected` bytes.
  ///
  /// A filtered blob under 12 bytes is sent raw (no compact length); anything
  /// larger is a compact-length-prefixed zlib blob. `zlib = false` selects the
  /// "BasicCompression Without Zlib" variants.
  async fn read_tight_payload(
    &mut self,
    stream_id: usize,
    expected: usize,
    zlib: bool,
  ) -> Result<Vec<u8>, String> {
    if !zlib || expected < 12 {
      let mut buf = vec![0u8; expected];
      read_exact(&mut self.stream, &mut buf)
        .await
        .map_err(|e| format!("VNC read Tight raw payload failed: {e}"))?;
      return Ok(buf);
    }
    let compressed = read_tight_zlib(&mut self.stream).await?;
    self.tight_zlib[stream_id].decode(&compressed, expected)
  }

  /// True when the negotiated pixel format uses Tight's compact 3-byte TPIXEL
  /// (true colour, 32bpp, depth 24, all channels 8 bits).
  fn tpixel_is_rgb24(&self) -> bool {
    let pf = &self.pixel_format;
    pf.true_colour_flag != 0
      && pf.bits_per_pixel == 32
      && pf.depth == 24
      && pf.red_max == 0xff
      && pf.green_max == 0xff
      && pf.blue_max == 0xff
  }

  fn tpixel_bytes(&self) -> usize {
    if self.tpixel_is_rgb24() {
      3
    } else {
      self.pixel_format.bytes_per_pixel()
    }
  }

  fn tpixel_rgba(&self, bytes: &[u8]) -> [u8; 4] {
    if self.tpixel_is_rgb24() {
      [bytes[0], bytes[1], bytes[2], 0xff]
    } else {
      self.pixel_format.pixel_to_rgba(bytes)
    }
  }

  async fn read_tight_tpixel(&mut self) -> Result<[u8; 4], String> {
    let n = self.tpixel_bytes();
    let mut buf = [0u8; 4];
    read_exact(&mut self.stream, &mut buf[..n])
      .await
      .map_err(|e| format!("VNC read Tight pixel failed: {e}"))?;
    Ok(self.tpixel_rgba(&buf[..n]))
  }

  /// Hextile (encoding 5): 16×16 tiles, each carrying a flags byte.
  /// Background/foreground colours persist across tiles until re-specified.
  async fn decode_hextile(
    &mut self,
    x: u32,
    y: u32,
    w: u32,
    h: u32,
    full_frame: &mut FullFrame,
  ) -> Result<(), String> {
    let bpp = self.pixel_format.bytes_per_pixel();
    let mut bg = [0u8; 4];
    let mut fg = [0u8; 4];
    let mut ty = 0u32;
    while ty < h {
      let th = 16.min(h - ty);
      let mut tx = 0u32;
      while tx < w {
        let tw = 16.min(w - tx);
        let mut flags = [0u8; 1];
        read_exact(&mut self.stream, &mut flags)
          .await
          .map_err(|e| format!("VNC read Hextile tile flags failed: {e}"))?;
        let flags = flags[0];
        if flags & 1 != 0 {
          // Raw tile: w*h pixels in the negotiated pixel format.
          let px = (tw * th) as usize;
          let mut raw = vec![0u8; px * bpp];
          read_exact(&mut self.stream, &mut raw)
            .await
            .map_err(|e| format!("VNC read Hextile raw tile failed: {e}"))?;
          let mut rgba = Vec::with_capacity(px * 4);
          for chunk in raw.chunks_exact(bpp) {
            rgba.extend_from_slice(&self.pixel_rgba(chunk));
          }
          blit_rgba_rect(full_frame, x + tx, y + ty, tw, th, &rgba);
        } else {
          if flags & 2 != 0 {
            let mut c = vec![0u8; bpp];
            read_exact(&mut self.stream, &mut c)
              .await
              .map_err(|e| format!("VNC read Hextile background failed: {e}"))?;
            bg = self.pixel_rgba(&c);
          }
          if flags & 4 != 0 {
            let mut c = vec![0u8; bpp];
            read_exact(&mut self.stream, &mut c)
              .await
              .map_err(|e| format!("VNC read Hextile foreground failed: {e}"))?;
            fg = self.pixel_rgba(&c);
          }
          fill_rgba_rect(full_frame, x + tx, y + ty, tw, th, bg);
          if flags & 8 != 0 {
            let mut count = [0u8; 1];
            read_exact(&mut self.stream, &mut count)
              .await
              .map_err(|e| format!("VNC read Hextile subrect count failed: {e}"))?;
            for _ in 0..count[0] {
              let color = if flags & 16 != 0 {
                let mut c = vec![0u8; bpp];
                read_exact(&mut self.stream, &mut c)
                  .await
                  .map_err(|e| format!("VNC read Hextile subrect colour failed: {e}"))?;
                self.pixel_rgba(&c)
              } else {
                fg
              };
              let mut xywh = [0u8; 2];
              read_exact(&mut self.stream, &mut xywh)
                .await
                .map_err(|e| format!("VNC read Hextile subrect header failed: {e}"))?;
              let sx = (xywh[0] >> 4) as u32;
              let sy = (xywh[0] & 0x0f) as u32;
              let sw = ((xywh[1] >> 4) + 1) as u32;
              let sh = ((xywh[1] & 0x0f) + 1) as u32;
              // Clip to the tile — some servers overrun by a pixel or two.
              let cw = sw.min(tw.saturating_sub(sx));
              let ch = sh.min(th.saturating_sub(sy));
              if cw > 0 && ch > 0 {
                fill_rgba_rect(full_frame, x + tx + sx, y + ty + sy, cw, ch, color);
              }
            }
          }
        }
        tx += tw;
      }
      ty += th;
    }
    Ok(())
  }

  pub fn width(&self) -> u32 {
    self.width
  }
  pub fn height(&self) -> u32 {
    self.height
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// Pick the best auth type the server offers, respecting user preference.
///
/// Fallback order is: preferred → next-best → None (always a safe last resort,
/// since servers *always* support it in the RFB 3.3 fallback case).
fn pick_auth(offered: &[u8], preferred: AuthMode) -> Result<u8, String> {
  // RA2 family, strongest first: AES-256 whole-session, AES-256 auth-only,
  // AES-128 whole-session, AES-128 auth-only.
  const RA2_ORDER: [u8; 4] = [AUTH_RA2_256, AUTH_RA2NE_256, AUTH_RA2, AUTH_RA2NE];
  // macOS logins: SRP (recommended by Apple), RSA1, then the weak DH.
  const MAC_ORDER: [u8; 3] = [AUTH_MAC_SRP, AUTH_MAC_RSA, AUTH_DH];
  let order: Vec<u8> = match preferred {
    AuthMode::None => [
      vec![AUTH_NONE],
      vec![AUTH_VNC, AUTH_VENCRYPT],
      RA2_ORDER.to_vec(),
      MAC_ORDER.to_vec(),
    ]
    .concat(),
    AuthMode::Vnc => [
      vec![AUTH_VNC],
      vec![AUTH_VENCRYPT, AUTH_NONE],
      RA2_ORDER.to_vec(),
      MAC_ORDER.to_vec(),
    ]
    .concat(),
    AuthMode::VeNCrypt => [
      vec![AUTH_VENCRYPT],
      vec![AUTH_VNC, AUTH_NONE],
      RA2_ORDER.to_vec(),
      MAC_ORDER.to_vec(),
    ]
    .concat(),
    AuthMode::Ra2 => [
      RA2_ORDER.to_vec(),
      vec![AUTH_VNC, AUTH_VENCRYPT, AUTH_NONE],
      MAC_ORDER.to_vec(),
    ]
    .concat(),
    AuthMode::Mac => [
      MAC_ORDER.to_vec(),
      vec![AUTH_VNC, AUTH_VENCRYPT, AUTH_NONE],
      RA2_ORDER.to_vec(),
    ]
    .concat(),
  };
  order
    .into_iter()
    .find(|t| offered.contains(t))
    .ok_or_else(|| format!("VNC server offers no supported auth type (got {offered:?})"))
}

/// DES-based VNC Auth response — self-contained ECB implementation, no
/// external crypto crate. Key derivation follows the RFC: pad password to
/// 8 bytes NUL then reverse the bit order of each byte. Two 8-byte ECB
/// blocks encrypt the 16-byte challenge.
fn des_vnc_response(password: &str, challenge: &[u8; 16]) -> [u8; 16] {
  let mut key = [0u8; 8];
  let pw_bytes = password.as_bytes();
  for i in 0..8 {
    if i < pw_bytes.len() {
      key[i] = pw_bytes[i];
    }
    key[i] = key[i].reverse_bits();
  }
  let block1 = des_ecb_encrypt(&key, &challenge[0..8]);
  let block2 = des_ecb_encrypt(&key, &challenge[8..16]);
  let mut out = [0u8; 16];
  out[0..8].copy_from_slice(&block1);
  out[8..16].copy_from_slice(&block2);
  out
}

/// DES ECB on a single 8-byte block. Full 16-round Feistel.
fn des_ecb_encrypt(key: &[u8; 8], block_in: &[u8]) -> [u8; 8] {
  // Convert key to C[0] and D[0] (PC1 permutation, 56 bits total).
  let (mut c, mut d) = des_pc1(key);
  let mut subkeys = [0u64; 16];
  for i in 0..16u32 {
    // Left-shift schedule: 1,1,2,2,2,2,2,2,1,2,2,2,2,2,2,1
    let shift = match i {
      0 | 1 | 8 | 15 => 1,
      _ => 2,
    };
    c = rotl28(c, shift);
    d = rotl28(d, shift);
    subkeys[i as usize] = des_pc2(c, d);
  }

  // IP on input block. The permutation's first 32 output bits are L0, the
  // last 32 are R0.
  let r = des_ip(block_in);
  let mut left = (r >> 32) & 0xFFFFFFFF;
  let mut right = r & 0xFFFFFFFF;

  // 16 rounds Feistel.
  for sk in &subkeys {
    let expanded = des_e_expand(right);
    let xored = expanded ^ *sk;
    let sbox_out = des_sbox(xored);
    let permuted = des_p_permute(sbox_out);
    let new_left = right;
    right = (permuted ^ left) & 0xFFFFFFFF;
    left = new_left;
  }

  // FP permutation (undo IP) on (right | left) — note order swap back.
  let combined = ((right as u64) << 32) | (left as u64);
  des_fp(&combined.to_be_bytes())
}

fn rotl28(v: u64, n: u32) -> u64 {
  let mask = (1u64 << 28) - 1;
  ((v << n) | (v >> (28 - n))) & mask
}

/// PC1: 64-bit key → 56 bits (drop 8 parity bits, rearrange).
/// Returns (C[0], D[0]) as two 28-bit values.
fn des_pc1(key: &[u8; 8]) -> (u64, u64) {
  let k = u64::from_be_bytes(*key);
  let mut c: u64 = 0;
  let mut d: u64 = 0;
  // PC1 table maps bit positions 1-64 → 1-56. Entry n tells us the source
  // bit for output bit (n+1).
  const PC1: [u8; 56] = [
    57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35, 27, 19, 11, 3, 60,
    52, 44, 36, 63, 55, 47, 39, 31, 23, 15, 7, 62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29,
    21, 13, 5, 28, 20, 12, 4,
  ];
  for (i, &src_bit) in PC1.iter().enumerate() {
    // src_bit is 1-indexed from the MSB of the 64-bit key.
    let val = (k >> (64 - src_bit)) & 1;
    if i < 28 {
      c = (c << 1) | val;
    } else {
      d = (d << 1) | val;
    }
  }
  (c, d)
}

/// PC2: (C[round], D[round]) → 48-bit subkey.
fn des_pc2(c: u64, d: u64) -> u64 {
  let combined = ((c & 0x0FFFFFFF) << 28) | (d & 0x0FFFFFFF); // 56 bits
  const PC2: [u8; 48] = [
    14, 17, 11, 24, 1, 5, 3, 28, 15, 6, 21, 10, 23, 19, 12, 4, 26, 8, 16, 7, 27, 20, 13, 2, 41, 52,
    31, 37, 47, 55, 30, 40, 51, 45, 33, 48, 44, 49, 39, 56, 34, 53, 46, 42, 50, 36, 29, 32,
  ];
  let mut out: u64 = 0;
  for &src_bit in &PC2 {
    let val = (combined >> (56 - src_bit)) & 1;
    out = (out << 1) | val;
  }
  out
}

/// IP permutation of an 8-byte block → 64-bit integer, upper=left half, lower=right half.
fn des_ip(block: &[u8]) -> u64 {
  let n = u64::from_be_bytes([
    block[0], block[1], block[2], block[3], block[4], block[5], block[6], block[7],
  ]);
  const IP: [u8; 64] = [
    58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4, 62, 54, 46, 38, 30, 22, 14, 6,
    64, 56, 48, 40, 32, 24, 16, 8, 57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3, 61,
    53, 45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7,
  ];
  let mut out: u64 = 0;
  for &src_bit in &IP {
    let val = (n >> (64 - src_bit)) & 1;
    out = (out << 1) | val;
  }
  out
}

/// FP = inv(IP).
fn des_fp(block: &[u8]) -> [u8; 8] {
  let n = u64::from_be_bytes([
    block[0], block[1], block[2], block[3], block[4], block[5], block[6], block[7],
  ]);
  const FP: [u8; 64] = [
    40, 8, 48, 16, 56, 24, 64, 32, 39, 7, 47, 15, 55, 23, 63, 31, 38, 6, 46, 14, 54, 22, 62, 30,
    37, 5, 45, 13, 53, 21, 61, 29, 36, 4, 44, 12, 52, 20, 60, 28, 35, 3, 43, 11, 51, 19, 59, 27,
    34, 2, 42, 10, 50, 18, 58, 26, 33, 1, 41, 9, 49, 17, 57, 25,
  ];
  let mut out: u64 = 0;
  for &src_bit in &FP {
    let val = (n >> (64 - src_bit)) & 1;
    out = (out << 1) | val;
  }
  out.to_be_bytes()
}

/// E-expansion: 32-bit → 48-bit.
fn des_e_expand(v: u64) -> u64 {
  const E: [u8; 48] = [
    32, 1, 2, 3, 4, 5, 4, 5, 6, 7, 8, 9, 8, 9, 10, 11, 12, 13, 12, 13, 14, 15, 16, 17, 16, 17, 18,
    19, 20, 21, 20, 21, 22, 23, 24, 25, 24, 25, 26, 27, 28, 29, 28, 29, 30, 31, 32, 1,
  ];
  let v = v & 0xFFFFFFFF;
  let mut out: u64 = 0;
  for &src_bit in &E {
    let val = (v >> (32 - src_bit)) & 1;
    out = (out << 1) | val;
  }
  out
}

/// S-box substitution: 48-bit → 32-bit (8 × 4-bit nibbles from S[0]..S[7]).
fn des_sbox(v: u64) -> u64 {
  let v = v & 0xFFFFFFFFFFFF; // 48 bits
  let mut out: u64 = 0;
  // S-box 表: 8 个表，每个 4 行 × 16 列。
  const S: [[[u8; 16]; 4]; 8] = [
    // S1
    [
      [14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7],
      [0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11, 9, 5, 3, 8],
      [4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0],
      [15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13],
    ],
    // S2
    [
      [15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10],
      [3, 13, 4, 7, 15, 2, 8, 14, 12, 0, 1, 10, 6, 9, 11, 5],
      [0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15],
      [13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9],
    ],
    // S3
    [
      [10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8],
      [13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12, 11, 15, 1],
      [13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7],
      [1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12],
    ],
    // S4
    [
      [7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15],
      [13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1, 10, 14, 9],
      [10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4],
      [3, 15, 0, 6, 10, 1, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14],
    ],
    // S5
    [
      [2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9],
      [14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10, 3, 9, 8, 6],
      [4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14],
      [11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3],
    ],
    // S6
    [
      [12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11],
      [10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14, 0, 11, 3, 8],
      [9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6],
      [4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13],
    ],
    // S7
    [
      [4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1],
      [13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12, 2, 15, 8, 6],
      [1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2],
      [6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12],
    ],
    // S8
    [
      [13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7],
      [1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11, 0, 14, 9, 2],
      [7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8],
      [2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11],
    ],
  ];
  for i in 0..8 {
    // 6 input bits per S-box: row = b5 + b0, col = b4..b1
    let base = (48 - (i + 1) * 6) as usize;
    let row = ((v >> (base + 5)) & 1) << 1 | ((v >> base) & 1);
    let col = (v >> (base + 1)) & 0xF;
    let sval = S[i][row as usize][col as usize] as u64;
    out = (out << 4) | sval;
  }
  out
}

/// P permutation: 32-bit → 32-bit (4-bit nibbles from S-box rearranged).
fn des_p_permute(v: u64) -> u64 {
  const P: [u8; 32] = [
    16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10, 2, 8, 24, 14, 32, 27, 3, 9, 19,
    13, 30, 6, 22, 11, 4, 25,
  ];
  let v = v & 0xFFFFFFFF;
  let mut out: u64 = 0;
  for &src_bit in &P {
    let val = (v >> (32 - src_bit)) & 1;
    out = (out << 1) | val;
  }
  out
}

/// The SRP options string macOS challenges carry; the client must echo it.
const MAC_SRP_OPTIONS: &str = "mda=SHA-512,replay_detection,kdf=SALTED-SHA512-PBKDF2";

/// RFC 5054 appendix A, 4096-bit group (generator 5) — what a Mac offers.
const MAC_SRP_4096_HEX: &str = concat!(
  "FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74",
  "020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F1437",
  "4FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED",
  "EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF05",
  "98DA48361C55D39A69163FA8FD24CF5F83655D23DCA3AD961C62F356208552BB",
  "9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B",
  "E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF695581718",
  "3995497CEA956AE515D2261898FA051015728E5A8AAAC42DAD33170D04507A33",
  "A85521ABDF1CBA64ECFB850458DBEF0A8AEA71575D060C7DB3970F85A6E1E4C7",
  "ABF5AE8CDB0933D71E8C94E04A25619DCEE3D2261AD2EE6BF12FFA06D98A0864",
  "D87602733EC86A64521F2B18177B200CBBE117577A615D6C770988C0BAD946E2",
  "08E24FA074E5AB3143DB5BFCE0FD108E4B82D120A92108011A723C12A787E6D7",
  "88719A10BDBA5B2699C327186AF4E23C1A946834B6150BDA2583E9CA2AD44CE8",
  "DBBBC2DB04DE8EF92E8EFC141FBECAA6287C59474E6BC05D99B2964FA090C3A2",
  "233BA186515BE7ED1F612970CEE2D7AFB81BDD762170481CD0069127D5B05AA9",
  "93B4EA988D8FDDC186FFB7DC90A6C08F4DF435C934063199FFFFFFFFFFFFFFFF",
);

/// RFC 5054 appendix A, 2048-bit group (generator 2) — wayshare offers it.
const MAC_SRP_2048_HEX: &str = concat!(
  "AC6BDB41324A9A9BF166DE5E1389582FAF72B6651987EE07FC3192943DB56050",
  "A37329CBB4A099ED8193E0757767A13DD52312AB4B03310DCD7F48A9DA04FD50",
  "E8083969EDB767B0CF6095179A163AB3661A05FBD5FAAAE82918A9962F0B93B8",
  "55F97993EC975EEAA80D740ADBF4FF747359D041D5C33EA71D281E446B14773B",
  "CA97B43A23FB801676BD207A436C6481F1D2B9078717461A5B9D32E688F87748",
  "544523B524B0D57D5EA77A2775D2ECFA032CFBDBF52FB3786160279004E57AE6",
  "AF874E7303CE53299CCC041C7BC308D82A5698F3A8D0C38271AE35F8E9DBFBB6",
  "94B5C803D89F7AE435DE236D525F54759B65E372FCD68EF20FA7111F9E4AFF73",
);

fn hex_to_bytes(hex: &str) -> Vec<u8> {
  let clean: Vec<u8> = hex.bytes().filter(|b| b.is_ascii_hexdigit()).collect();
  clean
    .as_chunks::<2>()
    .0
    .iter()
    .map(|pair| {
      let hi = (pair[0] as char).to_digit(16).unwrap_or(0) as u8;
      let lo = (pair[1] as char).to_digit(16).unwrap_or(0) as u8;
      (hi << 4) | lo
    })
    .collect()
}

/// Big-endian field reader for the macOS SASL/SRP buffers.
struct SliceReader<'a> {
  buf: &'a [u8],
  pos: usize,
}

impl<'a> SliceReader<'a> {
  fn new(buf: &'a [u8]) -> Self {
    Self { buf, pos: 0 }
  }
  fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
    if self.pos + n > self.buf.len() {
      return Err("macOS authentication message is truncated".to_string());
    }
    let out = &self.buf[self.pos..self.pos + n];
    self.pos += n;
    Ok(out)
  }
  fn u8(&mut self) -> Result<u8, String> {
    Ok(self.take(1)?[0])
  }
  fn u8_prefixed(&mut self) -> Result<&'a [u8], String> {
    let n = self.u8()? as usize;
    self.take(n)
  }
  fn u16(&mut self) -> Result<u16, String> {
    let b = self.take(2)?;
    Ok(u16::from_be_bytes([b[0], b[1]]))
  }
  fn u16_prefixed(&mut self) -> Result<&'a [u8], String> {
    let n = self.u16()? as usize;
    self.take(n)
  }
  fn u32(&mut self) -> Result<u32, String> {
    let b = self.take(4)?;
    Ok(u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
  }
  fn u64(&mut self) -> Result<u64, String> {
    let b = self.take(8)?;
    Ok(u64::from_be_bytes([
      b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
    ]))
  }
}

/// Read one `u32 length || body` message from the stream.
async fn read_u32_framed<S>(stream: &mut S, what: &str) -> Result<Vec<u8>, String>
where
  S: AsyncRead + Unpin + ?Sized,
{
  let mut len = [0u8; 4];
  read_exact(stream, &mut len)
    .await
    .map_err(|e| format!("VNC read {what} length failed: {e}"))?;
  let n = u32::from_be_bytes(len) as usize;
  if n > 1 << 20 {
    return Err(format!("{what} is too large ({n} bytes)"));
  }
  let mut body = vec![0u8; n];
  if n > 0 {
    read_exact(stream, &mut body)
      .await
      .map_err(|e| format!("VNC read {what} body failed: {e}"))?;
  }
  Ok(body)
}

/// Split a SASL frame: `u32 inner+4 || u32 inner || fields`.
fn unframe_sasl<'a>(outer: &'a [u8], what: &str) -> Result<&'a [u8], String> {
  let mut r = SliceReader::new(outer);
  let inner_len = r.u32()? as usize;
  if inner_len + 4 != outer.len() {
    return Err(format!(
      "{what}: inner length {inner_len} does not match the {} byte message",
      outer.len()
    ));
  }
  r.take(inner_len)
}

fn push_sasl_frame(out: &mut Vec<u8>, fields: &[u8]) {
  out.extend_from_slice(&((fields.len() as u32) + 4).to_be_bytes());
  out.extend_from_slice(&(fields.len() as u32).to_be_bytes());
  out.extend_from_slice(fields);
}

fn push_u16_str(out: &mut Vec<u8>, bytes: &[u8]) {
  out.extend_from_slice(&(bytes.len() as u16).to_be_bytes());
  out.extend_from_slice(bytes);
}

struct MacSrpChallenge {
  n: Vec<u8>,
  g: Vec<u8>,
  salt: Vec<u8>,
  b: Vec<u8>,
  iterations: u64,
  options: String,
}

fn parse_mac_srp_challenge(inner: &[u8]) -> Result<MacSrpChallenge, String> {
  let mut r = SliceReader::new(inner);
  if r.u8()? != 0 {
    return Err("macOS SRP challenge asks to reuse a session".to_string());
  }
  Ok(MacSrpChallenge {
    n: r.u16_prefixed()?.to_vec(),
    g: r.u16_prefixed()?.to_vec(),
    salt: r.u8_prefixed()?.to_vec(),
    b: r.u16_prefixed()?.to_vec(),
    iterations: r.u64()?,
    options: String::from_utf8_lossy(r.u16_prefixed()?).into_owned(),
  })
}

struct MacSrpComputed {
  padded_a: Vec<u8>,
  m1: Vec<u8>,
  m2: Vec<u8>,
}

/// SRP-6a over RFC 5054's groups with SHA-512, as corecrypto computes it:
/// `x = H(salt || H(":" || PBKDF2(password, salt, iterations, 128)))`.
fn mac_srp_compute(password: &str, ch: &MacSrpChallenge) -> Result<MacSrpComputed, String> {
  use num_bigint::BigUint;
  use num_traits::Zero as _;
  use sha2::{Digest as _, Sha512};

  let n = BigUint::from_bytes_be(&ch.n);
  let g = BigUint::from_bytes_be(&ch.g);
  let mut group = None;
  for (hex, generator) in [(MAC_SRP_4096_HEX, 5u32), (MAC_SRP_2048_HEX, 2u32)] {
    let modulus = BigUint::from_bytes_be(&hex_to_bytes(hex));
    if modulus == n && g == BigUint::from(generator) {
      group = Some((modulus, BigUint::from(generator), hex.len() / 2));
      break;
    }
  }
  let (n, g, len) = group.ok_or_else(|| "macOS SRP offered an unexpected group".to_string())?;
  let opts = ch.options.to_ascii_lowercase();
  if !opts.contains("mda=sha-512") || !opts.contains("kdf=salted-sha512-pbkdf2") {
    return Err(format!(
      "macOS SRP offered unsupported options: {}",
      ch.options
    ));
  }
  if !(1_000..=20_000_000).contains(&ch.iterations) {
    return Err(format!(
      "macOS SRP asked for {} PBKDF2 rounds",
      ch.iterations
    ));
  }
  if ch.salt.is_empty() {
    return Err("macOS SRP sent an empty salt".to_string());
  }
  let b = BigUint::from_bytes_be(&ch.b);
  if b.is_zero() || b >= n {
    return Err("macOS SRP server key is degenerate".to_string());
  }
  let pad = |v: &BigUint| left_pad(&v.to_bytes_be(), len);

  let stretched = pbkdf2_hmac_sha512(password.as_bytes(), &ch.salt, ch.iterations as u32, 128);
  let mut inner = Vec::with_capacity(129);
  inner.push(b':');
  inner.extend_from_slice(&stretched);
  let inner_hash = Sha512::digest(&inner);
  let mut x_input = ch.salt.clone();
  x_input.extend_from_slice(&inner_hash);
  let x = BigUint::from_bytes_be(&Sha512::digest(&x_input));

  let k = BigUint::from_bytes_be(&Sha512::digest(
    [pad(&n).as_slice(), pad(&g).as_slice()].concat(),
  ));
  let mut a_bytes = [0u8; 64];
  getrandom::fill(&mut a_bytes).map_err(|e| format!("macOS SRP random failed: {e}"))?;
  let a = {
    let v = BigUint::from_bytes_be(&a_bytes);
    if v.is_zero() {
      BigUint::from(1u32)
    } else {
      v
    }
  };
  let big_a = g.modpow(&a, &n);
  let padded_a = pad(&big_a);
  let padded_b = pad(&b);
  let u = BigUint::from_bytes_be(&Sha512::digest(
    [padded_a.as_slice(), padded_b.as_slice()].concat(),
  ));
  if u.is_zero() {
    return Err("macOS SRP scrambling parameter is zero".to_string());
  }
  let gx = g.modpow(&x, &n);
  let kgx = (k * gx) % &n;
  let base = (&b + &n - kgx) % &n;
  let s = base.modpow(&(a + u * x), &n);
  let kk = Sha512::digest(pad(&s));
  let hash_n = Sha512::digest(pad(&n));
  let hash_g = Sha512::digest(pad(&g));
  let mixed: Vec<u8> = hash_n
    .iter()
    .zip(hash_g.iter())
    .map(|(l, r)| l ^ r)
    .collect();
  let mut m1_input = Vec::new();
  m1_input.extend_from_slice(&mixed);
  m1_input.extend_from_slice(&Sha512::digest(b""));
  m1_input.extend_from_slice(&ch.salt);
  m1_input.extend_from_slice(&padded_a);
  m1_input.extend_from_slice(&padded_b);
  m1_input.extend_from_slice(&kk);
  let m1 = Sha512::digest(&m1_input);
  let mut m2_input = Vec::new();
  m2_input.extend_from_slice(&padded_a);
  m2_input.extend_from_slice(&m1);
  m2_input.extend_from_slice(&kk);
  let m2 = Sha512::digest(&m2_input);
  Ok(MacSrpComputed {
    padded_a,
    m1: m1.to_vec(),
    m2: m2.to_vec(),
  })
}

fn pbkdf2_hmac_sha512(password: &[u8], salt: &[u8], iterations: u32, dk_len: usize) -> Vec<u8> {
  use hmac::{Hmac, Mac};
  use sha2::Sha512;
  let mut out = Vec::with_capacity(dk_len + 64);
  let mut block = 1u32;
  while out.len() < dk_len {
    let mut mac = Hmac::<Sha512>::new_from_slice(password).expect("HMAC accepts any key length");
    mac.update(salt);
    mac.update(&block.to_be_bytes());
    let mut u = mac.finalize().into_bytes();
    let mut t = u;
    for _ in 1..iterations {
      let mut mac = Hmac::<Sha512>::new_from_slice(password).expect("HMAC accepts any key length");
      mac.update(&u);
      u = mac.finalize().into_bytes();
      for (i, byte) in u.iter().enumerate() {
        t[i] ^= byte;
      }
    }
    out.extend_from_slice(&t);
    block += 1;
  }
  out.truncate(dk_len);
  out
}

/// `u32 total || u16 version || "RSA1" || u16 authtype || u16 inner_len || body`
fn rsa_envelope(authtype: u16, body: &[u8], inner_len: u16) -> Vec<u8> {
  let total = 2 + 4 + 2 + 2 + body.len();
  let mut out = Vec::with_capacity(4 + total);
  out.extend_from_slice(&(total as u32).to_be_bytes());
  out.extend_from_slice(&0x0100u16.to_be_bytes());
  out.extend_from_slice(b"RSA1");
  out.extend_from_slice(&authtype.to_be_bytes());
  out.extend_from_slice(&inner_len.to_be_bytes());
  out.extend_from_slice(body);
  out
}

/// RSA1 server messages: `u32 total || u8 step || u32 x || u32 payload_len ||
/// payload`, with `x = payload_len + 4`.
fn unwrap_mac_rsa_outer(outer: &[u8]) -> Result<&[u8], String> {
  let mut r = SliceReader::new(outer);
  let _step = r.u8()?;
  let x = r.u32()?;
  let payload_len = r.u32()?;
  if x != payload_len + 4 {
    return Err("macOS RSA framing length mismatch".to_string());
  }
  r.take(payload_len as usize)
}

fn parse_mac_rsa_public_key(der: &[u8]) -> Result<rsa::PublicKey, String> {
  use rsa::pkcs1::DecodeRsaPublicKey;
  use rsa::pkcs8::DecodePublicKey;
  if let Ok(key) = rsa::PublicKey::from_public_key_der(der) {
    return Ok(key);
  }
  rsa::PublicKey::from_pkcs1_der(der)
    .map_err(|e| format!("macOS RSA public key could not be parsed: {e}"))
}

/// Left-pad a big-endian integer to `len` bytes. Values longer than `len`
/// are truncated to the low bytes (only broken servers would send that).
fn left_pad(bytes: &[u8], len: usize) -> Vec<u8> {
  if bytes.len() >= len {
    return bytes[bytes.len() - len..].to_vec();
  }
  let mut out = vec![0u8; len];
  out[len - bytes.len()..].copy_from_slice(bytes);
  out
}

/// RA2 AES-EAX keys: read = SHA(client || server), write = SHA(server || client).
fn ra2_session_keys(
  key_bits: usize,
  client_random: &[u8],
  server_random: &[u8],
) -> (Vec<u8>, Vec<u8>) {
  let key_len = key_bits / 8;
  if key_bits == 128 {
    use sha1::{Digest, Sha1};
    let mut read = Sha1::new();
    read.update(client_random);
    read.update(server_random);
    let read = read.finalize()[..key_len].to_vec();
    let mut write = Sha1::new();
    write.update(server_random);
    write.update(client_random);
    (read, write.finalize()[..key_len].to_vec())
  } else {
    use sha2::{Digest, Sha256};
    let mut read = Sha256::new();
    read.update(client_random);
    read.update(server_random);
    let read = read.finalize()[..key_len].to_vec();
    let mut write = Sha256::new();
    write.update(server_random);
    write.update(client_random);
    (read, write.finalize()[..key_len].to_vec())
  }
}

/// RA2 key fingerprint: SHA over `len1 || n1 || e1 || len2 || n2 || e2`.
fn ra2_key_hash(
  key_bits: usize,
  first_bits: usize,
  first_n: &[u8],
  first_e: &[u8],
  second_bits: usize,
  second_n: &[u8],
  second_e: &[u8],
) -> Vec<u8> {
  let mut input = Vec::with_capacity(8 + first_n.len() + first_e.len() + second_n.len());
  input.extend_from_slice(&(first_bits as u32).to_be_bytes());
  input.extend_from_slice(first_n);
  input.extend_from_slice(first_e);
  input.extend_from_slice(&(second_bits as u32).to_be_bytes());
  input.extend_from_slice(second_n);
  input.extend_from_slice(second_e);
  if key_bits == 128 {
    use sha1::{Digest, Sha1};
    Sha1::digest(&input).to_vec()
  } else {
    use sha2::{Digest, Sha256};
    Sha256::digest(&input).to_vec()
  }
}

/// Copy a w×h RGBA rect into the framebuffer at (x, y).
fn blit_rgba_rect(frame: &mut FullFrame, x: u32, y: u32, w: u32, h: u32, rgba: &[u8]) {
  for row in 0..h as usize {
    let src = row * w as usize * 4;
    let dst = ((y as usize + row) * frame.width as usize + x as usize) * 4;
    frame.rgba[dst..dst + w as usize * 4].copy_from_slice(&rgba[src..src + w as usize * 4]);
  }
}

/// Fill a w×h rect with one RGBA colour.
fn fill_rgba_rect(frame: &mut FullFrame, x: u32, y: u32, w: u32, h: u32, rgba: [u8; 4]) {
  for row in 0..h as usize {
    let off = ((y as usize + row) * frame.width as usize + x as usize) * 4;
    for col in 0..w as usize {
      frame.rgba[off + col * 4..off + col * 4 + 4].copy_from_slice(&rgba);
    }
  }
}

/// One of Tight's four session-long zlib inflaters. The inflate dictionary
/// persists across rects; the server only re-sends a zlib header when its
/// control byte carries the reset bit.
struct TightZlib {
  dec: flate2::Decompress,
}

impl Default for TightZlib {
  fn default() -> Self {
    Self {
      dec: flate2::Decompress::new(true),
    }
  }
}

impl TightZlib {
  fn reset(&mut self) {
    self.dec.reset(true);
  }

  /// Feed one rect's compressed bytes and produce exactly `out_len` bytes.
  ///
  /// The whole input is consumed — the Z_SYNC_FLUSH trailer included — even
  /// after the output is complete, or the next rect would start mid-block.
  fn decode(&mut self, input: &[u8], out_len: usize) -> Result<Vec<u8>, String> {
    let mut out = vec![0u8; out_len];
    let mut scratch = [0u8; 1];
    let mut in_pos = 0usize;
    let mut out_pos = 0usize;
    while in_pos < input.len() {
      let before_in = self.dec.total_in() as usize;
      let before_out = self.dec.total_out() as usize;
      let dst: &mut [u8] = if out_pos < out_len {
        &mut out[out_pos..]
      } else {
        &mut scratch[..]
      };
      let status = self
        .dec
        .decompress(&input[in_pos..], dst, flate2::FlushDecompress::Sync)
        .map_err(|e| format!("VNC Tight zlib inflate failed: {e}"))?;
      let consumed = self.dec.total_in() as usize - before_in;
      let produced = self.dec.total_out() as usize - before_out;
      in_pos += consumed;
      out_pos += produced;
      if out_pos > out_len {
        return Err("VNC Tight zlib produced more bytes than the rect holds".into());
      }
      if status == flate2::Status::StreamEnd || (consumed == 0 && produced == 0) {
        break;
      }
    }
    if out_pos != out_len {
      return Err(format!(
        "VNC Tight zlib produced {out_pos} bytes, rect needs {out_len} (stream desync)"
      ));
    }
    Ok(out)
  }
}

/// Decode a JPEG stream to RGBA8, returning its own dimensions (JPEG scans
/// carry them; both VNC's Tight sub-encoding and SPICE's JPEG image type
/// trust these).
pub(crate) fn jpeg_decode_rgba(data: &[u8]) -> Result<(u32, u32, Vec<u8>), String> {
  let mut decoder = jpeg_decoder::Decoder::new(Cursor::new(data));
  let pixels = decoder.decode().map_err(|e| format!("JPEG decode: {e}"))?;
  let info = decoder
    .info()
    .ok_or_else(|| "JPEG decode produced no info".to_string())?;
  // jpeg-decoder returns 8-bit RGB; we want RGBA8.
  let w = info.width as usize;
  let h = info.height as usize;
  let mut rgba = Vec::with_capacity(w * h * 4);
  for row in 0..h {
    let row_off = row * w * 3;
    for col in 0..w {
      let p = row_off + col * 3;
      rgba.extend_from_slice(&[pixels[p], pixels[p + 1], pixels[p + 2], 0xff]);
    }
  }
  Ok((info.width as u32, info.height as u32, rgba))
}

fn jpeg_decode(data: &[u8]) -> Result<Vec<u8>, String> {
  jpeg_decode_rgba(data).map(|(_, _, rgba)| rgba)
}

/// Read Tight's 7-bit RLE length-prefixed payload — identical for BasicZlib
/// and JPEG sub-types. Returns the raw compressed bytes.
async fn read_tight_zlib<S>(stream: &mut S) -> Result<Vec<u8>, String>
where
  S: AsyncRead + Unpin + ?Sized,
{
  let mut len: u32 = 0;
  let mut shift = 0;
  loop {
    let mut b = [0u8];
    read_exact(stream, &mut b)
      .await
      .map_err(|e| format!("VNC read Tight length byte failed: {e}"))?;
    len |= (b[0] as u32 & 0x7f) << shift;
    if (b[0] & 0x80) == 0 {
      break;
    }
    shift += 7;
    if shift > 28 {
      return Err("VNC Tight length overflow".into());
    }
  }
  let len = len as usize;
  let mut buf = vec![0u8; len];
  if len > 0 {
    read_exact(stream, &mut buf)
      .await
      .map_err(|e| format!("VNC read Tight body failed: {e}"))?;
  }
  Ok(buf)
}

fn copy_rect(frame: &mut FullFrame, x: u32, y: u32, w: u32, h: u32, sx: u32, sy: u32) {
  // CopyRect can reference the *same* region we're writing into when there
  // is overlap. Snapshot each source row to avoid the borrow conflict.
  for row in 0..h as usize {
    let src_row = ((sy as usize + row) * frame.width as usize + sx as usize) * 4;
    let dst_row = ((y as usize + row) * frame.width as usize + x as usize) * 4;
    let len = w as usize * 4;
    let tmp: Vec<u8> = frame.rgba[src_row..src_row + len].to_vec();
    frame.rgba[dst_row..dst_row + len].copy_from_slice(&tmp);
  }
}

// ---------------------------------------------------------------------------
// FullFrame helpers
// ---------------------------------------------------------------------------

impl FullFrame {
  pub fn blank(width: u32, height: u32) -> Self {
    let px = (width as usize) * (height as usize) * 4;
    // Opaque black, not zeroed RGBA: the window is transparent, so any pixel
    // left at alpha 0 would let the desktop show through the canvas.
    let mut rgba = vec![0u8; px];
    for px in rgba.chunks_exact_mut(4) {
      px[3] = 255;
    }
    Self {
      width,
      height,
      rgba,
    }
  }

  /// Copy one rectangle out as packed RGBA rows (what a delta frame carries).
  pub fn region_rgba(&self, rect: UpdateRect) -> Vec<u8> {
    let mut out = Vec::with_capacity((rect.w as usize) * (rect.h as usize) * 4);
    for row in rect.y..rect.y + rect.h {
      let start = ((row as usize) * (self.width as usize) + rect.x as usize) * 4;
      out.extend_from_slice(&self.rgba[start..start + rect.w as usize * 4]);
    }
    out
  }
}

// ---------------------------------------------------------------------------
// Low-level buffered readers
// ---------------------------------------------------------------------------

/// `stream.read_exact(buf)` wrapped with a 15 s deadline so a dead/stalling
/// server surfaces as a clear error rather than silently freezing the task.
async fn read_exact_with_timeout<S>(
  stream: &mut S,
  buf: &mut [u8],
  timeout: std::time::Duration,
  stage: &str,
) -> Result<(), String>
where
  S: AsyncRead + Unpin + ?Sized,
{
  match tokio::time::timeout(timeout, stream.read_exact(buf)).await {
    Ok(Ok(_)) => Ok(()),
    Ok(Err(e)) => Err(format!("VNC {stage} I/O error: {e}")),
    Err(_) => Err(format!("VNC did not respond to {stage} within {timeout:?}")),
  }
}

async fn read_exact<S>(stream: &mut S, buf: &mut [u8]) -> Result<(), String>
where
  S: AsyncRead + Unpin + ?Sized,
{
  let _ = stream
    .read_exact(buf)
    .await
    .map_err(|e| format!("VNC I/O error: {e}"))?;
  Ok(())
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn pixel_format_roundtrip() {
    let pf = PixelFormat::bgra32();
    let wire = pf.to_wire();
    let back = PixelFormat::from_wire(&wire);
    assert_eq!(pf, back);
  }

  #[test]
  fn des_vnc_response_deterministic() {
    let pw = "secret";
    let challenge = [
      0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f,
      0x10,
    ];
    let a = des_vnc_response(pw, &challenge);
    let b = des_vnc_response(pw, &challenge);
    assert_eq!(a, b);
    assert_eq!(a.len(), 16);
  }

  #[test]
  fn auth_mode_from_str() {
    assert_eq!(AuthMode::from_str("none"), AuthMode::None);
    assert_eq!(AuthMode::from_str("vnc"), AuthMode::Vnc);
    assert_eq!(AuthMode::from_str("VNCAuth"), AuthMode::Vnc);
    assert_eq!(AuthMode::from_str("VeNCrypt"), AuthMode::VeNCrypt);
  }

  #[test]
  fn video_ring_publish_and_pull() {
    let mut ring = VideoRing::default();
    let frame = FullFrame::blank(2, 2);
    ring.publish_full(&frame);
    let pulled = ring.pull_newest(0).unwrap();
    assert_eq!(pulled.seq, 1);
    assert_eq!(
      pulled.rect,
      UpdateRect {
        x: 0,
        y: 0,
        w: 2,
        h: 2
      }
    );
    assert!(ring.pull_newest(1).is_none()); // already seen

    // A partial update is refused while an earlier one is still untaken…
    ring.publish_full(&frame);
    assert!(!ring.publish_delta(
      &frame,
      UpdateRect {
        x: 0,
        y: 0,
        w: 1,
        h: 1
      },
      vec![0; 4]
    ));
    let pulled = ring.pull_newest(1).unwrap();
    assert_eq!(pulled.seq, 2);

    // …and accepted once the consumer caught up; the delta carries the rect.
    assert!(ring.publish_delta(
      &frame,
      UpdateRect {
        x: 1,
        y: 1,
        w: 1,
        h: 1
      },
      vec![7; 4]
    ));
    let pulled = ring.pull_newest(2).unwrap();
    assert_eq!(pulled.seq, 3);
    assert_eq!(
      pulled.rect,
      UpdateRect {
        x: 1,
        y: 1,
        w: 1,
        h: 1
      }
    );
    assert_eq!(pulled.rgba, vec![7; 4]);
  }

  #[test]
  fn region_rgba_copies_rows_at_the_offset() {
    let mut frame = FullFrame::blank(4, 3);
    // Mark pixel (1,1) with a recognisable colour.
    let off = (1 * 4 + 1) * 4;
    frame.rgba[off..off + 4].copy_from_slice(&[10, 20, 30, 255]);
    let region = frame.region_rgba(UpdateRect {
      x: 1,
      y: 1,
      w: 2,
      h: 1,
    });
    assert_eq!(region.len(), 2 * 4);
    assert_eq!(&region[..4], &[10, 20, 30, 255]);
    assert_eq!(&region[4..], &[0, 0, 0, 255]);
  }

  #[test]
  fn pick_auth_prefers_user_choice() {
    // Server offers both.
    assert_eq!(pick_auth(&[1, 2, 19], AuthMode::None).unwrap(), 1);
    assert_eq!(pick_auth(&[1, 2, 19], AuthMode::Vnc).unwrap(), 2);
    assert_eq!(pick_auth(&[1, 2, 19], AuthMode::VeNCrypt).unwrap(), 19);
    // Server only offers None, user wants VNC — we fall back to None rather
    // than fail silently.
    assert_eq!(pick_auth(&[1], AuthMode::Vnc).unwrap(), 1);
    // Server has nothing we know → error (3 = an old RealVNC type, 16 = Tight).
    assert!(pick_auth(&[3, 16], AuthMode::None).is_err());
    // RA2 variants are picked strongest-first, and auto mode falls back to
    // them when nothing else is offered.
    assert_eq!(pick_auth(&[5, 6, 129, 130], AuthMode::None).unwrap(), 129);
    assert_eq!(pick_auth(&[5, 6], AuthMode::Ra2).unwrap(), 5);
    assert_eq!(pick_auth(&[6], AuthMode::None).unwrap(), 6);
    // macOS logins: SRP first, RSA1 next, DH last.
    assert_eq!(pick_auth(&[30], AuthMode::Vnc).unwrap(), 30);
    assert_eq!(pick_auth(&[30, 33, 36, 2], AuthMode::Mac).unwrap(), 36);
    assert_eq!(pick_auth(&[30, 33, 2], AuthMode::Mac).unwrap(), 33);
    assert_eq!(pick_auth(&[30, 2], AuthMode::Mac).unwrap(), 30);
    // Auto mode prefers SRP over the weak DH when the Mac offers both.
    assert_eq!(pick_auth(&[30, 33, 36], AuthMode::Vnc).unwrap(), 36);
    assert_eq!(pick_auth(&[2, 30], AuthMode::Ra2).unwrap(), 2);
  }

  #[test]
  fn pixel_format_converts_bgra32_and_rgb565() {
    let bgra = PixelFormat::bgra32();
    assert_eq!(bgra.pixel_to_rgba(&[10, 20, 30, 255]), [30, 20, 10, 255]);
    let rgb565 = PixelFormat::rgb565();
    // Pure red = 0xF800, little-endian bytes [0x00, 0xF8].
    assert_eq!(rgb565.pixel_to_rgba(&[0x00, 0xf8]), [255, 0, 0, 255]);
    // Pure green = 0x07E0.
    assert_eq!(rgb565.pixel_to_rgba(&[0xe0, 0x07]), [0, 255, 0, 255]);
  }

  #[test]
  fn copy_rect_overlapping_is_safe() {
    let mut frame = FullFrame::blank(4, 2);
    // Write some stripes to row 0.
    for col in 0..4usize {
      let off = col * 4;
      frame.rgba[off] = col as u8;
      frame.rgba[off + 1] = 0;
      frame.rgba[off + 2] = 0;
      frame.rgba[off + 3] = 255;
    }
    // Copy row 0 to row 1 (non-overlap).
    copy_rect(&mut frame, 0, 1, 4, 1, 0, 0);
    for col in 0..4usize {
      let off = 4 * 4 + col * 4; // row 1
      assert_eq!(frame.rgba[off], col as u8);
    }
    // Overlapping: copy row 0→0 starting at col 1 (source col 0, dest col 2).
    // With the non-overlap path this would corrupt; our impl snapshots so it's fine.
    frame.rgba[0] = 100;
    frame.rgba[4] = 200;
    frame.rgba[8] = 30;
    frame.rgba[12] = 40;
    copy_rect(&mut frame, 2, 0, 2, 1, 0, 0);
    assert_eq!(frame.rgba[8], 100); // was 30 → copied 100
    assert_eq!(frame.rgba[12], 200); // was 40 → copied 200
  }
}

#[cfg(test)]
mod des_known_answer_tests {
  use super::*;

  fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
  }

  // FIPS 46-3 Appendix B vector. Catches any permutation/round bug
  // (an L/R swap at load time shipped once and broke every VNC password).
  #[test]
  fn des_ecb_matches_fips_vector() {
    let key: [u8; 8] = [0x13, 0x34, 0x57, 0x79, 0x9b, 0xbc, 0xdf, 0xf1];
    let pt: [u8; 8] = [0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef];
    assert_eq!(hex(&des_ecb_encrypt(&key, &pt)), "85e813540f0ab405");
  }

  // Cross-checked against openssl des-ecb with the bit-reversed key
  // (ae46ae762eae0000), which is what VNC's d3des effectively computes.
  #[test]
  fn des_vnc_response_known_answer() {
    let mut challenge = [0u8; 16];
    for (i, b) in challenge.iter_mut().enumerate() {
      *b = (i + 1) as u8;
    }
    assert_eq!(
      hex(&des_vnc_response("ubuntu", &challenge)),
      "915c219135ca68fb88f7a7e08e197cc6"
    );
  }
}

#[cfg(test)]
mod cut_text_tests {
  use super::*;

  fn reader_on(
    stream: Box<dyn RfbStream>,
  ) -> (RfbReader, tokio::io::WriteHalf<Box<dyn RfbStream>>) {
    let (read, write) = tokio::io::split(stream);
    (
      RfbReader {
        stream: read,
        width: 8,
        height: 8,
        pixel_format: PixelFormat::bgra32(),
        tight_zlib: Default::default(),
        pending_cursor: None,
        pending_screens: None,
        colour_map: Vec::new(),
        colour_map_first: 0,
      },
      write,
    )
  }

  // The header after the type byte is 3 bytes padding + 4 bytes length; an
  // off-by-one here desyncs the whole RFB stream on the first server copy.
  #[tokio::test]
  async fn server_cut_text_is_decoded_and_stream_stays_in_sync() {
    let (client, mut server) = tokio::io::duplex(1024);
    let (mut reader, _write) = reader_on(Box::new(client));
    let text = "剪贴板 ✓";
    let mut pkt = vec![MSG_SERVER_CUT_TEXT, 0, 0, 0];
    pkt.extend_from_slice(&(text.len() as u32).to_be_bytes());
    pkt.extend_from_slice(text.as_bytes());
    server.write_all(&pkt).await.unwrap();

    let mut frame = FullFrame::blank(8, 8);
    assert_eq!(
      reader.poll(&mut frame).await.unwrap(),
      PollEvent {
        cut_text: Some(text.to_string()),
        ..PollEvent::default()
      }
    );

    // A Bell right after must parse cleanly — proving no bytes were eaten.
    server.write_all(&[MSG_BELL]).await.unwrap();
    assert_eq!(reader.poll(&mut frame).await.unwrap(), PollEvent::default());
  }

  #[tokio::test]
  async fn colour_map_entries_are_stored() {
    let (client, mut server) = tokio::io::duplex(128);
    let (mut reader, _write) = reader_on(Box::new(client));
    let mut pkt = vec![MSG_SET_COLOR_MAP_ENTRIES, 0];
    pkt.extend_from_slice(&5u16.to_be_bytes()); // first colour
    pkt.extend_from_slice(&2u16.to_be_bytes()); // count
    pkt.extend_from_slice(&[10, 20, 30, 40, 50, 60]);
    server.write_all(&pkt).await.unwrap();
    let mut frame = FullFrame::blank(8, 8);
    assert_eq!(reader.poll(&mut frame).await.unwrap(), PollEvent::default());
    assert_eq!(reader.colour_map_first, 5);
    assert_eq!(reader.colour_map, vec![[10, 20, 30], [40, 50, 60]]);
  }

  #[tokio::test]
  async fn indexed_pixels_follow_the_colour_map() {
    let (client, _server) = tokio::io::duplex(64);
    let (mut reader, _write) = reader_on(Box::new(client));
    reader.pixel_format = PixelFormat {
      bits_per_pixel: 8,
      depth: 8,
      big_endian_flag: 0,
      true_colour_flag: 0,
      red_max: 0,
      green_max: 0,
      blue_max: 0,
      red_shift: 0,
      green_shift: 0,
      blue_shift: 0,
    };
    reader.colour_map_first = 10;
    reader.colour_map = vec![[1, 2, 3], [4, 5, 6]];
    assert_eq!(reader.pixel_rgba(&[10]), [1, 2, 3, 255]);
    assert_eq!(reader.pixel_rgba(&[11]), [4, 5, 6, 255]);
    // A pixel outside the map stays black instead of panicking.
    assert_eq!(reader.pixel_rgba(&[12]), [0, 0, 0, 255]);

    // True-colour formats ignore the map entirely.
    reader.pixel_format = PixelFormat::bgra32();
    assert_eq!(reader.pixel_rgba(&[0, 0, 255, 0]), [255, 0, 0, 255]);
  }

  #[tokio::test]
  async fn server_cut_text_falls_back_to_latin1() {
    let (client, mut server) = tokio::io::duplex(1024);
    let (mut reader, _write) = reader_on(Box::new(client));
    // "é test" in Latin-1 — not valid UTF-8.
    let body = [0xe9u8, b' ', b't', b'e', b's', b't'];
    let mut pkt = vec![MSG_SERVER_CUT_TEXT, 0, 0, 0];
    pkt.extend_from_slice(&(body.len() as u32).to_be_bytes());
    pkt.extend_from_slice(&body);
    server.write_all(&pkt).await.unwrap();

    let mut frame = FullFrame::blank(8, 8);
    assert_eq!(
      reader.poll(&mut frame).await.unwrap(),
      PollEvent {
        cut_text: Some("é test".to_string()),
        ..PollEvent::default()
      }
    );
  }

  #[tokio::test]
  async fn client_cut_text_uses_the_wire_layout() {
    let (client, mut server) = tokio::io::duplex(1024);
    let (_read, write) = tokio::io::split(Box::new(client) as Box<dyn RfbStream>);
    let mut writer = RfbWriter { stream: write };

    writer.send_client_cut_text("hi").await.unwrap();

    let mut buf = [0u8; 10];
    server.read_exact(&mut buf).await.unwrap();
    assert_eq!(buf[0], C_CLIENT_CUT_TEXT);
    assert_eq!(&buf[1..4], &[0, 0, 0]);
    assert_eq!(&buf[4..8], &2u32.to_be_bytes());
    assert_eq!(&buf[8..10], b"hi");
  }
}

#[cfg(test)]
mod encoding_tests {
  use super::*;

  type Rect = (u16, u16, u16, u16, i32, Vec<u8>);

  fn update_packet(rects: &[Rect]) -> Vec<u8> {
    let mut pkt = vec![MSG_FRAMEBUFFER_UPDATE, 0];
    pkt.extend_from_slice(&(rects.len() as u16).to_be_bytes());
    for (x, y, w, h, enc, payload) in rects {
      for v in [x, y, w, h] {
        pkt.extend_from_slice(&v.to_be_bytes());
      }
      pkt.extend_from_slice(&enc.to_be_bytes());
      pkt.extend_from_slice(payload);
    }
    pkt
  }

  fn make_reader(stream: Box<dyn RfbStream>, w: u32, h: u32) -> RfbReader {
    make_reader_fmt(stream, w, h, PixelFormat::bgra32())
  }

  fn make_reader_fmt(stream: Box<dyn RfbStream>, w: u32, h: u32, pf: PixelFormat) -> RfbReader {
    let (read, _write) = tokio::io::split(stream);
    RfbReader {
      stream: read,
      width: w,
      height: h,
      pixel_format: pf,
      tight_zlib: Default::default(),
      pending_cursor: None,
      pending_screens: None,
      colour_map: Vec::new(),
      colour_map_first: 0,
    }
  }

  /// 16bpp RGB565 Raw: half the wire bytes per pixel, channels expanded
  /// through the negotiated pixel format.
  #[tokio::test]
  async fn raw_rgb565_decodes() {
    let (client, mut server) = tokio::io::duplex(1024);
    let mut reader = make_reader_fmt(Box::new(client), 2, 1, PixelFormat::rgb565());
    // Pure red 0xF800 and pure green 0x07E0, little-endian on the wire.
    let payload = vec![0x00, 0xf8, 0xe0, 0x07];
    feed(
      &mut server,
      &update_packet(&[(0, 0, 2, 1, ENC_RAW, payload)]),
    )
    .await;
    let mut frame = FullFrame::blank(2, 1);
    reader.poll(&mut frame).await.unwrap();
    assert_eq!(px(&frame, 0, 0), [255, 0, 0, 255]);
    assert_eq!(px(&frame, 1, 0), [0, 255, 0, 255]);
  }

  async fn feed(server: &mut tokio::io::DuplexStream, pkt: &[u8]) {
    server.write_all(pkt).await.unwrap();
  }

  fn px(frame: &FullFrame, x: u32, y: u32) -> [u8; 4] {
    let off = ((y * frame.width + x) as usize) * 4;
    [
      frame.rgba[off],
      frame.rgba[off + 1],
      frame.rgba[off + 2],
      frame.rgba[off + 3],
    ]
  }

  /// Hextile: one raw 16×16 tile plus one background/subrect tile.
  #[tokio::test]
  async fn hextile_raw_and_subrect_tiles_decode() {
    let (client, mut server) = tokio::io::duplex(4096);
    let mut reader = make_reader(Box::new(client), 32, 16);

    // Tile 1 (left, raw): solid red in BGRA.
    let mut payload = vec![1u8];
    payload.extend(std::iter::repeat_n([0u8, 0, 255, 0], 16 * 16).flatten());
    // Tile 2 (right): bg blue, then one green 1×1 subrect at (0, 0).
    payload.push(2 | 8 | 16); // BackgroundSpecified | AnySubrects | SubrectsColoured
    payload.extend_from_slice(&[255, 0, 0, 0]); // bg = blue (BGRA)
    payload.push(1); // one subrect
    payload.extend_from_slice(&[0, 255, 0, 0]); // subrect colour = green
    payload.extend_from_slice(&[0x00, 0x00]); // x=0 y=0, w=1 h=1

    feed(
      &mut server,
      &update_packet(&[(0, 0, 32, 16, ENC_HEXTILE, payload)]),
    )
    .await;
    let mut frame = FullFrame::blank(32, 16);
    let event = reader.poll(&mut frame).await.unwrap();
    assert!(event.frame);
    assert_eq!(px(&frame, 0, 0), [255, 0, 0, 255]); // red tile
    assert_eq!(px(&frame, 15, 15), [255, 0, 0, 255]);
    assert_eq!(px(&frame, 16, 0), [0, 255, 0, 255]); // green subrect
    assert_eq!(px(&frame, 17, 0), [0, 0, 255, 255]); // blue background
    assert_eq!(px(&frame, 31, 15), [0, 0, 255, 255]);
  }

  /// RRE: background fill plus coloured subrects.
  #[tokio::test]
  async fn rre_background_and_subrects_decode() {
    let (client, mut server) = tokio::io::duplex(1024);
    let mut reader = make_reader(Box::new(client), 4, 4);

    let mut payload = Vec::new();
    payload.extend_from_slice(&2u32.to_be_bytes());
    payload.extend_from_slice(&[0, 0, 0, 0]); // background: black (BGRA)
    payload.extend_from_slice(&[0, 0, 255, 0]); // subrect 1: red
    for v in [1u16, 1, 2, 2] {
      payload.extend_from_slice(&v.to_be_bytes());
    }
    payload.extend_from_slice(&[0, 255, 0, 0]); // subrect 2: green
    for v in [3u16, 3, 1, 1] {
      payload.extend_from_slice(&v.to_be_bytes());
    }

    feed(
      &mut server,
      &update_packet(&[(0, 0, 4, 4, ENC_RRE, payload)]),
    )
    .await;
    let mut frame = FullFrame::blank(4, 4);
    reader.poll(&mut frame).await.unwrap();
    assert_eq!(px(&frame, 0, 0), [0, 0, 0, 255]);
    assert_eq!(px(&frame, 1, 1), [255, 0, 0, 255]);
    assert_eq!(px(&frame, 2, 2), [255, 0, 0, 255]);
    assert_eq!(px(&frame, 3, 0), [0, 0, 0, 255]);
    assert_eq!(px(&frame, 3, 3), [0, 255, 0, 255]);
  }

  /// Tight fill compression: one TPIXEL (RGB) for the whole rect.
  #[tokio::test]
  async fn tight_fill_decodes() {
    let (client, mut server) = tokio::io::duplex(1024);
    let mut reader = make_reader(Box::new(client), 4, 4);

    let payload = vec![0x80, 10, 20, 30]; // ctrl 0x8X: fill; then TPIXEL RGB
    feed(
      &mut server,
      &update_packet(&[(0, 0, 4, 4, ENC_TIGHT, payload)]),
    )
    .await;
    let mut frame = FullFrame::blank(4, 4);
    let event = reader.poll(&mut frame).await.unwrap();
    assert!(event.frame);
    assert_eq!(px(&frame, 0, 0), [10, 20, 30, 255]);
    assert_eq!(px(&frame, 3, 3), [10, 20, 30, 255]);
  }

  /// The zlib half on its own: two sync-flushed chunks through one inflater.
  #[test]
  fn tight_zlib_stream_decodes_interleaved_chunks() {
    use flate2::{Compress, Compression, FlushCompress};

    fn deflate_chunk(enc: &mut Compress, data: &[u8]) -> Vec<u8> {
      let mut out = Vec::new();
      let mut in_pos = 0usize;
      let mut buf = [0u8; 4096];
      loop {
        let before_in = enc.total_in() as usize;
        let before_out = enc.total_out() as usize;
        enc
          .compress(&data[in_pos..], &mut buf, FlushCompress::Sync)
          .unwrap();
        let consumed = enc.total_in() as usize - before_in;
        let produced = enc.total_out() as usize - before_out;
        in_pos += consumed;
        out.extend_from_slice(&buf[..produced]);
        // A sync flush ends with a byte-aligned marker. Once the output buffer
        // was not filled to the brim the flush is complete — calling compress
        // again with no input would append another empty marker forever.
        if produced < buf.len() {
          break;
        }
      }
      out
    }

    let mut enc = Compress::new(Compression::default(), true);
    let a = deflate_chunk(&mut enc, &[1u8; 64]);
    let b = deflate_chunk(&mut enc, &[2u8; 64]);
    assert!(!a.is_empty() && !b.is_empty());
    let mut z = TightZlib::default();
    assert_eq!(z.decode(&a, 64).unwrap(), vec![1u8; 64]);
    assert_eq!(z.decode(&b, 64).unwrap(), vec![2u8; 64]);
  }

  /// Tight basic + zlib, two rects sharing one persistent stream. This is the
  /// exact path the old decoder got wrong (it inflated each rect as a fresh
  /// zlib stream, which desyncs on the second rect). The second rect carries
  /// reset bit 0, so its payload is a fresh zlib stream.
  #[tokio::test]
  async fn tight_basic_zlib_keeps_the_stream_across_rects() {
    use flate2::{Compress, Compression, FlushCompress};

    fn deflate_chunk(enc: &mut Compress, data: &[u8]) -> Vec<u8> {
      let mut out = Vec::new();
      let mut in_pos = 0usize;
      let mut buf = [0u8; 4096];
      loop {
        let before_in = enc.total_in() as usize;
        let before_out = enc.total_out() as usize;
        enc
          .compress(&data[in_pos..], &mut buf, FlushCompress::Sync)
          .unwrap();
        let consumed = enc.total_in() as usize - before_in;
        let produced = enc.total_out() as usize - before_out;
        in_pos += consumed;
        out.extend_from_slice(&buf[..produced]);
        if produced < buf.len() {
          break;
        }
      }
      out
    }

    fn tight_len(mut n: usize) -> Vec<u8> {
      let mut out = vec![];
      loop {
        let mut b = (n & 0x7f) as u8;
        n >>= 7;
        if n > 0 {
          b |= 0x80;
        }
        out.push(b);
        if n == 0 {
          return out;
        }
      }
    }

    let (client, mut server) = tokio::io::duplex(65536);
    let mut reader = make_reader(Box::new(client), 8, 4);

    // TPIXEL is 3-byte RGB for the negotiated BGRA32 format.
    let red: Vec<u8> = std::iter::repeat_n([255u8, 0, 0], 4 * 4)
      .flatten()
      .collect();
    let green: Vec<u8> = std::iter::repeat_n([0u8, 255, 0], 4 * 4)
      .flatten()
      .collect();

    let chunk1 = deflate_chunk(&mut Compress::new(Compression::default(), true), &red);
    let chunk2 = deflate_chunk(&mut Compress::new(Compression::default(), true), &green);

    // ctrl 0x00: basic, stream 0, copy filter (no filter-id byte).
    let mut p1 = vec![0x00];
    p1.extend_from_slice(&tight_len(chunk1.len()));
    p1.extend_from_slice(&chunk1);
    // ctrl 0x01: same, with reset bit for stream 0 only.
    let mut p2 = vec![0x01];
    p2.extend_from_slice(&tight_len(chunk2.len()));
    p2.extend_from_slice(&chunk2);

    feed(
      &mut server,
      &update_packet(&[(0, 0, 4, 4, ENC_TIGHT, p1), (4, 0, 4, 4, ENC_TIGHT, p2)]),
    )
    .await;

    let mut frame = FullFrame::blank(8, 4);
    let event = reader.poll(&mut frame).await.unwrap();
    assert!(event.frame);
    assert_eq!(px(&frame, 0, 0), [255, 0, 0, 255]);
    assert_eq!(px(&frame, 3, 3), [255, 0, 0, 255]);
    assert_eq!(px(&frame, 4, 0), [0, 255, 0, 255]);
    assert_eq!(px(&frame, 7, 3), [0, 255, 0, 255]);
  }

  /// Tight palette filter: count byte, TPIXEL palette, 8-bit indexes. The
  /// 8 index bytes are under 12, so the spec sends them raw.
  #[tokio::test]
  async fn tight_palette_unpacks_indexes() {
    let (client, mut server) = tokio::io::duplex(1024);
    let mut reader = make_reader(Box::new(client), 4, 2);

    // ctrl 0x40: basic, read-filter-id; filter 1 = palette.
    let mut payload = vec![0x40, 1];
    payload.push(3); // four colours (count minus one)
                     // Palette in TPIXEL RGB: red, green, blue, white.
    payload.extend_from_slice(&[255, 0, 0]);
    payload.extend_from_slice(&[0, 255, 0]);
    payload.extend_from_slice(&[0, 0, 255]);
    payload.extend_from_slice(&[255, 255, 255]);
    // 8-bit indexes, one byte per pixel, row 0 = 0,1,2,3; row 1 = 3,2,1,0.
    payload.extend_from_slice(&[0, 1, 2, 3, 3, 2, 1, 0]);

    feed(
      &mut server,
      &update_packet(&[(0, 0, 4, 2, ENC_TIGHT, payload)]),
    )
    .await;
    let mut frame = FullFrame::blank(4, 2);
    reader.poll(&mut frame).await.unwrap();
    assert_eq!(px(&frame, 0, 0), [255, 0, 0, 255]);
    assert_eq!(px(&frame, 1, 0), [0, 255, 0, 255]);
    assert_eq!(px(&frame, 2, 0), [0, 0, 255, 255]);
    assert_eq!(px(&frame, 3, 0), [255, 255, 255, 255]);
    assert_eq!(px(&frame, 0, 1), [255, 255, 255, 255]);
    assert_eq!(px(&frame, 3, 1), [255, 0, 0, 255]);
  }

  /// TigerVNC routes palette indexes through the stream named by the control
  /// byte — 1 for two-colour rects, 2 for indexed ones — and keeps each stream
  /// continuous for the whole session. This mixes an indexed rect, a large
  /// two-colour rect and another indexed rect exactly like a real desktop
  /// update; hardcoding stream 1 for palette indexes poisons that inflater and
  /// the two-colour payload then fails to inflate (or worse, desyncs).
  #[tokio::test]
  async fn tight_palette_uses_the_control_byte_stream() {
    use flate2::{Compress, Compression, FlushCompress};

    fn deflate_chunk(enc: &mut Compress, data: &[u8]) -> Vec<u8> {
      let mut out = Vec::new();
      let mut in_pos = 0usize;
      let mut buf = [0u8; 4096];
      loop {
        let before_in = enc.total_in() as usize;
        let before_out = enc.total_out() as usize;
        enc
          .compress(&data[in_pos..], &mut buf, FlushCompress::Sync)
          .unwrap();
        let consumed = enc.total_in() as usize - before_in;
        let produced = enc.total_out() as usize - before_out;
        in_pos += consumed;
        out.extend_from_slice(&buf[..produced]);
        if produced < buf.len() {
          break;
        }
      }
      out
    }

    fn tight_len(mut n: usize) -> Vec<u8> {
      let mut out = vec![];
      loop {
        let mut b = (n & 0x7f) as u8;
        n >>= 7;
        if n > 0 {
          b |= 0x80;
        }
        out.push(b);
        if n == 0 {
          return out;
        }
      }
    }

    let (client, mut server) = tokio::io::duplex(65536);
    let mut reader = make_reader(Box::new(client), 20, 8);

    // Indexed palette rect: ctrl 0x60 = stream 2 + explicit filter, filter 1.
    let indexed_palette = |count: u8, pal: &[[u8; 3]]| {
      let mut p = vec![0x60, 1, count];
      for c in pal {
        p.extend_from_slice(c);
      }
      p
    };
    let idx_pal = [[255u8, 0, 0], [0, 255, 0], [0, 0, 255]];
    let idx1: Vec<u8> = vec![0, 1, 2, 0, 1, 2, 0, 1, 2, 0, 1, 2, 0, 1, 2, 0];
    let idx2: Vec<u8> = vec![2, 2, 1, 1, 0, 0, 2, 2, 1, 1, 0, 0, 2, 1, 0, 2];

    // Two-colour rect on stream 1: ctrl 0x50, filter 1, two TPIXEL colours,
    // then 16x8 1-bit indexes (2 bytes per row, 16 bytes total — zlib path).
    let mono_pal = [[10u8, 20, 30], [200, 100, 50]];
    let mono_rows: Vec<u8> = std::iter::repeat_n([0x80u8, 0x00], 8).flatten().collect();

    let mut stream2 = Compress::new(Compression::default(), true);
    let mut stream1 = Compress::new(Compression::default(), true);
    let chunk_idx1 = deflate_chunk(&mut stream2, &idx1);
    let chunk_mono = deflate_chunk(&mut stream1, &mono_rows);
    let chunk_idx2 = deflate_chunk(&mut stream2, &idx2);

    let mut r1 = indexed_palette(2, &idx_pal);
    r1.extend_from_slice(&tight_len(chunk_idx1.len()));
    r1.extend_from_slice(&chunk_idx1);

    let mut rm = vec![0x50, 1, 1];
    for c in &mono_pal {
      rm.extend_from_slice(c);
    }
    rm.extend_from_slice(&tight_len(chunk_mono.len()));
    rm.extend_from_slice(&chunk_mono);

    let mut r3 = indexed_palette(2, &idx_pal);
    r3.extend_from_slice(&tight_len(chunk_idx2.len()));
    r3.extend_from_slice(&chunk_idx2);

    feed(
      &mut server,
      &update_packet(&[
        (0, 0, 4, 4, ENC_TIGHT, r1),
        (4, 0, 16, 8, ENC_TIGHT, rm),
        (0, 4, 4, 4, ENC_TIGHT, r3),
      ]),
    )
    .await;

    let mut frame = FullFrame::blank(20, 8);
    let event = reader.poll(&mut frame).await.unwrap();
    assert!(event.frame);
    assert_eq!(px(&frame, 0, 0), [255, 0, 0, 255]);
    assert_eq!(px(&frame, 1, 0), [0, 255, 0, 255]);
    assert_eq!(px(&frame, 0, 4), [0, 0, 255, 255]);
    // Mono rect: first pixel's bit is set (0x80) so it takes palette[1].
    assert_eq!(px(&frame, 4, 0), [200, 100, 50, 255]);
    assert_eq!(px(&frame, 5, 0), [10, 20, 30, 255]);
    assert_eq!(px(&frame, 0, 7), [0, 0, 255, 255]); // idx2 row 3 col 0
  }

  /// Cursor pseudo-rect: decoded into the event, never drawn into the frame,
  /// and its trailing visibility mask is consumed so following rects in the
  /// same update stay aligned.
  #[tokio::test]
  async fn cursor_pseudo_rect_is_surfaced_not_drawn() {
    let (client, mut server) = tokio::io::duplex(1024);
    let mut reader = make_reader(Box::new(client), 8, 8);

    // 2×2 cursor, hotspot (1, 1), all magenta BGRA plus a 2-row mask:
    // (0,0) and (1,1) visible, (1,0) and (0,1) transparent.
    let mut payload = Vec::new();
    payload.extend(std::iter::repeat_n([255u8, 0, 255, 0], 4).flatten());
    payload.extend_from_slice(&[0b1000_0000, 0b0100_0000]);
    // A raw rect behind the cursor rect: if the mask were left unread this
    // header would be parsed from mask bytes and the poll would fail.
    let raw = vec![9u8, 9, 9, 255];
    feed(
      &mut server,
      &update_packet(&[
        (1, 1, 2, 2, ENC_CURSOR, payload),
        (5, 5, 1, 1, ENC_RAW, raw),
      ]),
    )
    .await;

    let mut frame = FullFrame::blank(8, 8);
    let event = reader.poll(&mut frame).await.unwrap();
    assert!(event.frame);
    let cursor = event.cursor.expect("cursor shape");
    assert_eq!((cursor.hot_x, cursor.hot_y), (1, 1));
    assert_eq!((cursor.width, cursor.height), (2, 2));
    assert_eq!(&cursor.rgba[0..4], &[255, 0, 255, 255]);
    assert_eq!(cursor.rgba[3], 255); // mask bit set → visible
    assert_eq!(cursor.rgba[7], 0); // (1,0) transparent
    assert_eq!(cursor.rgba[11], 0); // (0,1) transparent
    assert_eq!(cursor.rgba[15], 255); // (1,1) visible
    assert_eq!(px(&frame, 1, 1), [0, 0, 0, 255]); // untouched blank frame
    assert_eq!(px(&frame, 5, 5), [9, 9, 9, 255]); // aligned after the mask
  }

  /// Xinerama pseudo-rect: u32 count followed by 8-byte screen records.
  #[tokio::test]
  async fn xinerama_pseudo_rect_lists_screens() {
    let (client, mut server) = tokio::io::duplex(1024);
    let mut reader = make_reader(Box::new(client), 8, 8);
    let mut payload = 2u32.to_be_bytes().to_vec();
    for [x, y, w, h] in [[0u16, 0, 800, 600], [800, 0, 1024, 768]] {
      for v in [x, y, w, h] {
        payload.extend_from_slice(&v.to_be_bytes());
      }
    }
    feed(
      &mut server,
      &update_packet(&[(0, 0, 0, 0, ENC_XINERAMA, payload)]),
    )
    .await;
    let mut frame = FullFrame::blank(8, 8);
    let event = reader.poll(&mut frame).await.unwrap();
    assert!(event.frame);
    assert_eq!(
      event.screens,
      Some(vec![
        ScreenRect {
          x: 0,
          y: 0,
          width: 800,
          height: 600
        },
        ScreenRect {
          x: 800,
          y: 0,
          width: 1024,
          height: 768
        }
      ])
    );
  }
}

#[cfg(test)]
mod vencrypt_tests {
  use super::*;

  /// The VeNCrypt 0.2 wire flow: the server sends its version first, the
  /// client echoes it, reads the 1-byte accept flag, then a 1-byte count and
  /// **u32** sub-types, and answers with a u32. The old implementation sent a
  /// client-first init, skipped the accept flag and parsed 1-byte sub-types —
  /// none of which any conforming server accepts.
  #[tokio::test]
  async fn vencrypt_02_negotiates_vnc_auth() {
    let (client, mut server) = tokio::io::duplex(4096);
    let mut rfbc = RfbClient {
      stream: Box::new(client),
      stage: HandshakeStage::Protocol,
      width: 0,
      height: 0,
      pixel_format: PixelFormat::bgra32(),
      connected: false,
    };

    let server_task = tokio::spawn(async move {
      server.write_all(&[0, 2]).await.unwrap(); // server version 0.2
      let mut echo = [0u8; 2];
      server.read_exact(&mut echo).await.unwrap();
      assert_eq!(echo, [0, 2]);
      server.write_all(&[0]).await.unwrap(); // version accepted
      server.write_all(&[1]).await.unwrap(); // one sub-type
      server.write_all(&2u32.to_be_bytes()).await.unwrap(); // VncAuth
      let mut chosen = [0u8; 4];
      server.read_exact(&mut chosen).await.unwrap();
      assert_eq!(u32::from_be_bytes(chosen), 2);
      let challenge: [u8; 16] = std::array::from_fn(|i| (i + 1) as u8);
      server.write_all(&challenge).await.unwrap();
      let mut response = [0u8; 16];
      server.read_exact(&mut response).await.unwrap();
      server.write_all(&0u32.to_be_bytes()).await.unwrap(); // SecurityResult
      response
    });

    rfbc.do_vencrypt_handshake(Some("ubuntu")).await.unwrap();
    let response = server_task.await.unwrap();
    let hex: String = response.iter().map(|b| format!("{b:02x}")).collect();
    assert_eq!(hex, "915c219135ca68fb88f7a7e08e197cc6");
  }

  #[tokio::test]
  async fn vencrypt_declines_an_old_server_version() {
    let (client, mut server) = tokio::io::duplex(1024);
    let mut rfbc = RfbClient {
      stream: Box::new(client),
      stage: HandshakeStage::Protocol,
      width: 0,
      height: 0,
      pixel_format: PixelFormat::bgra32(),
      connected: false,
    };
    let server_task = tokio::spawn(async move {
      server.write_all(&[0, 1]).await.unwrap(); // server 0.1
      let mut decline = [0u8; 2];
      server.read_exact(&mut decline).await.unwrap();
      assert_eq!(decline, [0, 0]);
    });
    let err = rfbc.do_vencrypt_handshake(None).await.unwrap_err();
    assert!(err.contains("Unsupported VeNCrypt version"), "{err}");
    server_task.await.unwrap();
  }

  /// X509Vnc end to end: real TLS handshake over the duplex with a
  /// self-signed certificate (accepted by the fingerprint-only verifier),
  /// then the VNC Auth challenge inside TLS.
  #[tokio::test]
  async fn vencrypt_x509_vnc_runs_tls_then_vnc_auth() {
    use std::sync::Arc;

    let cert = rcgen::generate_simple_self_signed(vec!["localhost".to_string()]).unwrap();
    let cert_der = rustls::pki_types::CertificateDer::from(cert.cert.der().to_vec());
    let key_der =
      rustls::pki_types::PrivateKeyDer::try_from(cert.key_pair.serialize_der()).unwrap();
    let server_config = rustls::ServerConfig::builder_with_provider(Arc::new(
      rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_no_client_auth()
    .with_single_cert(vec![cert_der], key_der)
    .unwrap();
    let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(server_config));

    let (client, mut server) = tokio::io::duplex(65536);
    let mut rfbc = RfbClient {
      stream: Box::new(client),
      stage: HandshakeStage::Protocol,
      width: 0,
      height: 0,
      pixel_format: PixelFormat::bgra32(),
      connected: false,
    };

    let server_task = tokio::spawn(async move {
      server.write_all(&[0, 2]).await.unwrap();
      let mut echo = [0u8; 2];
      server.read_exact(&mut echo).await.unwrap();
      assert_eq!(echo, [0, 2]);
      server.write_all(&[0]).await.unwrap(); // version OK
      server.write_all(&[1]).await.unwrap(); // one sub-type
      server
        .write_all(&VENCRYPT_X509_VNC.to_be_bytes())
        .await
        .unwrap();
      let mut chosen = [0u8; 4];
      server.read_exact(&mut chosen).await.unwrap();
      assert_eq!(u32::from_be_bytes(chosen), VENCRYPT_X509_VNC);
      server.write_all(&[1]).await.unwrap(); // TLS ready

      let mut tls = acceptor.accept(server).await.unwrap();
      let challenge: [u8; 16] = std::array::from_fn(|i| (i + 1) as u8);
      tls.write_all(&challenge).await.unwrap();
      let mut response = [0u8; 16];
      tls.read_exact(&mut response).await.unwrap();
      tls.write_all(&0u32.to_be_bytes()).await.unwrap(); // SecurityResult
      response
    });

    rfbc.do_vencrypt_handshake(Some("ubuntu")).await.unwrap();
    let response = server_task.await.unwrap();
    let hex: String = response.iter().map(|b| format!("{b:02x}")).collect();
    assert_eq!(hex, "915c219135ca68fb88f7a7e08e197cc6");
  }
}

#[cfg(test)]
mod auto_tls_tests {
  use super::*;
  use tokio::io::{AsyncReadExt, AsyncWriteExt};

  /// Minimal server side of an RFB 3.8 handshake with security type None:
  /// banner → version → security list → SecurityResult → ServerInit 800x600.
  async fn serve_none_auth<S: AsyncRead + AsyncWrite + Unpin>(mut s: S) {
    s.write_all(b"RFB 003.008\n").await.unwrap();
    let mut ver = [0u8; 12];
    s.read_exact(&mut ver).await.unwrap();
    assert_eq!(&ver, b"RFB 003.008\n");
    s.write_all(&[1, 1]).await.unwrap(); // one type: None
    let mut chosen = [0u8; 1];
    s.read_exact(&mut chosen).await.unwrap();
    assert_eq!(chosen[0], 1);
    s.write_all(&0u32.to_be_bytes()).await.unwrap(); // SecurityResult OK
    let mut shared = [0u8; 1];
    s.read_exact(&mut shared).await.unwrap();
    let mut init = [0u8; 24];
    init[0..2].copy_from_slice(&800u16.to_be_bytes());
    init[2..4].copy_from_slice(&600u16.to_be_bytes());
    s.write_all(&init).await.unwrap(); // no name
                                       // Give the client's post-handshake writes a moment before the socket
                                       // drops, so they do not race the close.
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
  }

  fn tls_acceptor() -> tokio_rustls::TlsAcceptor {
    use std::sync::Arc;
    let cert = rcgen::generate_simple_self_signed(vec!["localhost".to_string()]).unwrap();
    let cert_der = rustls::pki_types::CertificateDer::from(cert.cert.der().to_vec());
    let key_der =
      rustls::pki_types::PrivateKeyDer::try_from(cert.key_pair.serialize_der()).unwrap();
    let config = rustls::ServerConfig::builder_with_provider(Arc::new(
      rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_no_client_auth()
    .with_single_cert(vec![cert_der], key_der)
    .unwrap();
    tokio_rustls::TlsAcceptor::from(Arc::new(config))
  }

  /// A console that wraps RFB in TLS never sends the banner in cleartext;
  /// `connect` must notice the silence and retry inside TLS.
  #[tokio::test]
  async fn connect_auto_wraps_tls_when_server_stays_silent() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let acceptor = tls_acceptor();
    let server = tokio::spawn(async move {
      let (sock, _) = listener.accept().await.unwrap();
      let tls = acceptor.accept(sock).await.unwrap();
      serve_none_auth(tls).await;
    });

    let client = RfbClient::connect("127.0.0.1", port, AuthMode::None, None, None, 32)
      .await
      .expect("TLS-first console must connect through the auto wrap");
    assert_eq!((client.width(), client.height()), (800, 600));
    server.await.unwrap();
  }

  /// A conforming server greets immediately; the sniffer must not touch TLS.
  #[tokio::test]
  async fn connect_keeps_plain_rfb_when_banner_arrives() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
      let (sock, _) = listener.accept().await.unwrap();
      serve_none_auth(sock).await;
    });

    let client = RfbClient::connect("127.0.0.1", port, AuthMode::None, None, None, 32)
      .await
      .expect("plain RFB server must connect without TLS");
    assert_eq!((client.width(), client.height()), (800, 600));
    server.await.unwrap();
  }
}

#[cfg(test)]
mod ard_ra2_tests {
  use super::*;

  fn hex_bytes(s: &str) -> Vec<u8> {
    let s: String = s.chars().filter(|c| !c.is_whitespace()).collect();
    (0..s.len())
      .step_by(2)
      .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
      .collect()
  }

  fn client_with(stream: tokio::io::DuplexStream) -> RfbClient {
    RfbClient {
      stream: Box::new(stream),
      stage: HandshakeStage::Protocol,
      width: 0,
      height: 0,
      pixel_format: PixelFormat::bgra32(),
      connected: false,
    }
  }

  /// Apple ARD (DH type 30): the server-side check derives the same MD5 key
  /// from the client's public value and decrypts the AES-128-ECB credentials.
  #[tokio::test]
  async fn ard_dh_exchanges_credentials() {
    use aes::cipher::{BlockDecrypt, KeyInit as _};
    use md5::{Digest as _, Md5};
    use num_bigint::BigUint;

    // RFC 2409 1024-bit MODP group 2 prime, 128 bytes.
    let prime = hex_bytes(
      "FFFFFFFF FFFFFFFF C90FDAA2 2168C234 C4C6628B 80DC1CD1 29024E08 8A67CC74 \
       020BBEA6 3B139B22 514A0879 8E3404DD EF9519B3 CD3A431B 302B0A6D F25F1437 \
       4FE1356D 6D51C245 E485B576 625E7EC6 F44C42E9 A637ED6B 0BFF5CB6 F406B7ED \
       EE386BFB 5A899FA5 AE9F2411 7C4B1FE6 49286651 ECE65381 FFFFFFFF FFFFFFFF",
    );
    assert_eq!(prime.len(), 128);

    let (client, mut server) = tokio::io::duplex(8192);
    let mut rfbc = client_with(client);
    let server_task = tokio::spawn(async move {
      let p = BigUint::from_bytes_be(&prime);
      let g = BigUint::from(2u32);
      let x = BigUint::from_bytes_be(&[0x11u8; 16]);
      let server_pub = g.modpow(&x, &p);
      server.write_all(&2u16.to_be_bytes()).await.unwrap();
      server
        .write_all(&(prime.len() as u16).to_be_bytes())
        .await
        .unwrap();
      server.write_all(&prime).await.unwrap();
      server
        .write_all(&left_pad(&server_pub.to_bytes_be(), 128))
        .await
        .unwrap();

      let mut creds = [0u8; 128];
      server.read_exact(&mut creds).await.unwrap();
      let mut client_pub = [0u8; 128];
      server.read_exact(&mut client_pub).await.unwrap();
      let shared = BigUint::from_bytes_be(&client_pub).modpow(&x, &p);
      let key: [u8; 16] = Md5::digest(left_pad(&shared.to_bytes_be(), 128)).into();
      let cipher = aes::Aes128::new_from_slice(&key).unwrap();
      for block in creds.as_chunks_mut::<16>().0 {
        cipher.decrypt_block(block.as_mut_slice().into());
      }
      (creds[..5].to_vec(), creds[64..70].to_vec())
    });

    rfbc
      .do_ard_auth(Some("secret"), Some("alice"))
      .await
      .unwrap();
    let (user, pass) = server_task.await.unwrap();
    assert_eq!(&user, b"alice");
    assert_eq!(&pass, b"secret");
  }

  /// UltraVNC RA2_256: full RSA-AES handshake plus the credentials over the
  /// EAX stream. The simulated server verifies the client key hash and
  /// decrypts the credentials through the same framing.
  #[tokio::test]
  async fn ra2_256_exchanges_credentials_over_eax() {
    use rsa::traits::PublicKeyParts as _;

    let mut rng = rand10::rngs::SysRng;
    let server_priv = rsa::PrivateKey::new(&mut rng, 1024).unwrap();
    let server_pub = server_priv.to_public_key();
    let mod_len = server_pub.size();
    let server_n = left_pad(&server_pub.n_bytes(), mod_len);
    let server_e = left_pad(&server_pub.e().to_be_bytes_trimmed_vartime(), mod_len);

    let (client, mut server) = tokio::io::duplex(65536);
    let mut rfbc = client_with(client);
    let server_task = tokio::spawn(async move {
      server.write_all(&1024u32.to_be_bytes()).await.unwrap();
      server.write_all(&server_n).await.unwrap();
      server.write_all(&server_e).await.unwrap();

      let mut head = [0u8; 4];
      server.read_exact(&mut head).await.unwrap();
      assert_eq!(u32::from_be_bytes(head), 1024);
      let mut cn = vec![0u8; 128];
      let mut ce = vec![0u8; 128];
      server.read_exact(&mut cn).await.unwrap();
      server.read_exact(&mut ce).await.unwrap();
      let client_pub = rsa::PublicKey::new(
        rsa::BoxedUint::from_be_slice(&cn, 1024).unwrap(),
        rsa::BoxedUint::from_be_slice(&ce, 1024).unwrap(),
      )
      .unwrap();

      let mut l = [0u8; 2];
      server.read_exact(&mut l).await.unwrap();
      let mut ct = vec![0u8; u16::from_be_bytes(l) as usize];
      server.read_exact(&mut ct).await.unwrap();
      let client_random = server_priv.decrypt(rsa::Pkcs1v15Encrypt, &ct).unwrap();

      let mut server_random = vec![0u8; 32];
      getrandom::fill(&mut server_random).unwrap();
      let reply = client_pub
        .encrypt(&mut rng, rsa::Pkcs1v15Encrypt, &server_random)
        .unwrap();
      server
        .write_all(&(reply.len() as u16).to_be_bytes())
        .await
        .unwrap();
      server.write_all(&reply).await.unwrap();

      // Server side of the EAX stream: read = client write, write = client read.
      let (client_read_key, client_write_key) =
        ra2_session_keys(256, &client_random, &server_random);
      let mut eax = EaxFrameIo::new(server, &client_write_key, &client_read_key, 256).unwrap();

      let mut client_hash = vec![0u8; 32];
      eax.read_exact(&mut client_hash).await.unwrap();
      assert_eq!(
        client_hash,
        ra2_key_hash(256, 1024, &cn, &ce, 1024, &server_n, &server_e)
      );

      let server_hash = ra2_key_hash(256, 1024, &server_n, &server_e, 1024, &cn, &ce);
      eax.write_all(&server_hash).await.unwrap();
      eax.write_all(&[1u8]).await.unwrap(); // RA2UserPass

      let mut ulen = [0u8; 1];
      eax.read_exact(&mut ulen).await.unwrap();
      let mut user = vec![0u8; ulen[0] as usize];
      eax.read_exact(&mut user).await.unwrap();
      let mut plen = [0u8; 1];
      eax.read_exact(&mut plen).await.unwrap();
      let mut pass = vec![0u8; plen[0] as usize];
      eax.read_exact(&mut pass).await.unwrap();
      (user, pass)
    });

    rfbc
      .do_ra2_auth(Some("hunter2"), Some("bob"), AUTH_RA2_256)
      .await
      .unwrap();
    let (user, pass) = server_task.await.unwrap();
    assert_eq!(user, b"bob");
    assert_eq!(pass, b"hunter2");
  }
}

#[cfg(test)]
mod macos_auth_tests {
  use super::*;
  use num_bigint::BigUint;
  use sha2::{Digest as _, Sha512};

  const ITER: u64 = 1_000;

  fn client_with_mac(stream: tokio::io::DuplexStream) -> RfbClient {
    RfbClient {
      stream: Box::new(stream),
      stage: HandshakeStage::Protocol,
      width: 0,
      height: 0,
      pixel_format: PixelFormat::bgra32(),
      connected: false,
    }
  }

  fn n_bytes() -> Vec<u8> {
    hex_to_bytes(MAC_SRP_2048_HEX)
  }

  fn pad(v: &BigUint) -> Vec<u8> {
    left_pad(&v.to_bytes_be(), n_bytes().len())
  }

  /// Server-side verifier and k for the 2048-bit group.
  fn server_params(password: &str, salt: &[u8], g: &BigUint, n: &BigUint) -> (BigUint, BigUint) {
    let stretched = pbkdf2_hmac_sha512(password.as_bytes(), salt, ITER as u32, 128);
    let mut inner = vec![b':'];
    inner.extend_from_slice(&stretched);
    let mut x_in = salt.to_vec();
    x_in.extend_from_slice(&Sha512::digest(&inner));
    let x = BigUint::from_bytes_be(&Sha512::digest(&x_in));
    let k = BigUint::from_bytes_be(&Sha512::digest(
      [pad(n).as_slice(), pad(g).as_slice()].concat(),
    ));
    (g.modpow(&x, n), k)
  }

  /// Server proof from the client's padded A: (expected M1, M2).
  fn server_finish(
    b: &BigUint,
    n: &BigUint,
    v: &BigUint,
    a_padded: &[u8],
    b_padded: &[u8],
    salt: &[u8],
  ) -> (Vec<u8>, Vec<u8>) {
    let a = BigUint::from_bytes_be(a_padded);
    let u = BigUint::from_bytes_be(&Sha512::digest([a_padded, b_padded].concat()));
    let s = ((&a * v.modpow(&u, n)) % n).modpow(b, n);
    let kk = Sha512::digest(pad(&s));
    let mixed: Vec<u8> = Sha512::digest(pad(n))
      .iter()
      .zip(Sha512::digest(pad(&BigUint::from(2u32))).iter())
      .map(|(l, r)| l ^ r)
      .collect();
    let mut m1_in = mixed;
    m1_in.extend_from_slice(&Sha512::digest(b""));
    m1_in.extend_from_slice(salt);
    m1_in.extend_from_slice(a_padded);
    m1_in.extend_from_slice(b_padded);
    m1_in.extend_from_slice(&kk);
    let m1 = Sha512::digest(&m1_in);
    let mut m2_in = a_padded.to_vec();
    m2_in.extend_from_slice(&m1);
    m2_in.extend_from_slice(&kk);
    (m1.to_vec(), Sha512::digest(&m2_in).to_vec())
  }

  #[tokio::test]
  async fn macos_srp_login_completes() {
    let n = BigUint::from_bytes_be(&n_bytes());
    let g = BigUint::from(2u32);
    let salt = vec![0x5au8; 32];
    let (v, k) = server_params("secret", &salt, &g, &n);
    let b = BigUint::from_bytes_be(&[0x21u8; 32]);
    let big_b = (k * v.clone() + g.modpow(&b, &n)) % &n;
    let b_padded = pad(&big_b);

    let (client, mut server) = tokio::io::duplex(65536);
    let mut rfbc = client_with_mac(client);
    let server_task = tokio::spawn(async move {
      // Selector glued to message 1.
      let mut sel = [0u8; 1];
      server.read_exact(&mut sel).await.unwrap();
      assert_eq!(sel[0], AUTH_MAC_SRP);
      let outer = read_u32_framed(&mut server, "msg1").await.unwrap();
      let inner = unframe_sasl(&outer, "msg1").unwrap();
      let mut r = SliceReader::new(inner);
      assert_eq!(r.u16_prefixed().unwrap(), b"alice");
      assert_eq!(r.u16_prefixed().unwrap(), b"alice");
      assert_eq!(r.u16_prefixed().unwrap(), b"");

      let mut fields = vec![0u8];
      push_u16_str(&mut fields, &n_bytes());
      push_u16_str(&mut fields, &[2u8]);
      fields.push(salt.len() as u8);
      fields.extend_from_slice(&salt);
      push_u16_str(&mut fields, &b_padded);
      fields.extend_from_slice(&ITER.to_be_bytes());
      push_u16_str(&mut fields, MAC_SRP_OPTIONS.as_bytes());
      let mut out = Vec::new();
      push_sasl_frame(&mut out, &fields);
      server.write_all(&out).await.unwrap();

      let outer = read_u32_framed(&mut server, "msg3").await.unwrap();
      let inner = unframe_sasl(&outer, "msg3").unwrap();
      let mut r = SliceReader::new(inner);
      let a_padded = r.u16_prefixed().unwrap().to_vec();
      let m1 = r.u8_prefixed().unwrap().to_vec();
      let (m1_expected, m2) = server_finish(&b, &n, &v, &a_padded, &b_padded, &salt);
      assert_eq!(m1, m1_expected);

      let mut fields = Vec::new();
      fields.push(m2.len() as u8);
      fields.extend_from_slice(&m2);
      fields.push(1);
      fields.push(0x77);
      push_u16_str(&mut fields, b"");
      fields.extend_from_slice(&0u32.to_be_bytes());
      let mut out = Vec::new();
      push_sasl_frame(&mut out, &fields);
      server.write_all(&out).await.unwrap();
    });

    rfbc
      .do_macos_srp_auth(Some("secret"), Some("alice"))
      .await
      .unwrap();
    server_task.await.unwrap();
  }

  #[tokio::test]
  async fn macos_rsa_login_completes() {
    use rsa::pkcs8::EncodePublicKey as _;

    let mut rng = rand10::rngs::SysRng;
    let server_priv = rsa::PrivateKey::new(&mut rng, 2048).unwrap();
    let der = server_priv
      .to_public_key()
      .to_public_key_der()
      .unwrap()
      .as_bytes()
      .to_vec();

    let n = BigUint::from_bytes_be(&n_bytes());
    let g = BigUint::from(2u32);
    let salt = vec![0x33u8; 16];
    let (v, k) = server_params("secret", &salt, &g, &n);
    let b = BigUint::from_bytes_be(&[0x24u8; 32]);
    let big_b = (k * v.clone() + g.modpow(&b, &n)) % &n;
    let b_padded = pad(&big_b);

    let (client, mut server) = tokio::io::duplex(1 << 18);
    let mut rfbc = client_with_mac(client);
    let server_task = tokio::spawn(async move {
      let mut sel = [0u8; 1];
      server.read_exact(&mut sel).await.unwrap();
      assert_eq!(sel[0], AUTH_MAC_RSA);
      let req = read_u32_framed(&mut server, "key request").await.unwrap();
      assert_eq!(&req[0..2], &0x0100u16.to_be_bytes());
      assert_eq!(&req[2..6], b"RSA1");
      assert_eq!(u16::from_be_bytes([req[6], req[7]]), 0);

      let mut resp = Vec::new();
      resp.extend_from_slice(&((der.len() as u32) + 7).to_be_bytes());
      resp.extend_from_slice(&[0, 1, 0, 0]);
      resp.extend_from_slice(&(der.len() as u16).to_be_bytes());
      resp.extend_from_slice(&der);
      resp.push(0);
      server.write_all(&resp).await.unwrap();

      let p1 = read_u32_framed(&mut server, "packet1").await.unwrap();
      assert_eq!(&p1[0..2], &0x0100u16.to_be_bytes());
      assert_eq!(&p1[2..6], b"RSA1");
      assert_eq!(u16::from_be_bytes([p1[6], p1[7]]), 2);
      let aux = u16::from_be_bytes([p1[8], p1[9]]) as usize;
      let cipher = &p1[10..10 + aux];
      let identity = server_priv.decrypt(rsa::Pkcs1v15Encrypt, cipher).unwrap();
      let mut r = SliceReader::new(&identity);
      let _payload_len = r.u32().unwrap();
      let ulen = r.u32().unwrap() as usize;
      assert_eq!(r.take(ulen).unwrap(), b"alice");

      let mut payload = vec![0u8];
      push_u16_str(&mut payload, &n_bytes());
      push_u16_str(&mut payload, &[2u8]);
      payload.push(salt.len() as u8);
      payload.extend_from_slice(&salt);
      push_u16_str(&mut payload, &b_padded);
      payload.extend_from_slice(&ITER.to_be_bytes());
      push_u16_str(&mut payload, MAC_SRP_OPTIONS.as_bytes());
      let mut outer = Vec::new();
      outer.extend_from_slice(&((9 + payload.len()) as u32).to_be_bytes());
      outer.push(0);
      outer.extend_from_slice(&(((payload.len() as u32) + 4).to_be_bytes()));
      outer.extend_from_slice(&(payload.len() as u32).to_be_bytes());
      outer.extend_from_slice(&payload);
      server.write_all(&outer).await.unwrap();

      let p2 = read_u32_framed(&mut server, "packet2").await.unwrap();
      let mut br = SliceReader::new(&p2[10..]);
      assert_eq!(br.u16().unwrap(), 0);
      let inner_len = br.u16().unwrap() as usize;
      let inner = br.take(inner_len).unwrap();
      let mut r = SliceReader::new(inner);
      let a_padded = r.u16_prefixed().unwrap().to_vec();
      let m1 = r.u8_prefixed().unwrap().to_vec();
      let (m1_expected, m2) = server_finish(&b, &n, &v, &a_padded, &b_padded, &salt);
      assert_eq!(m1, m1_expected);

      let mut payload = Vec::new();
      payload.push(m2.len() as u8);
      payload.extend_from_slice(&m2);
      payload.push(1);
      payload.push(0x66);
      push_u16_str(&mut payload, b"");
      payload.extend_from_slice(&0u32.to_be_bytes());
      let mut outer = Vec::new();
      outer.extend_from_slice(&((9 + payload.len()) as u32).to_be_bytes());
      outer.push(0);
      outer.extend_from_slice(&(((payload.len() as u32) + 4).to_be_bytes()));
      outer.extend_from_slice(&(payload.len() as u32).to_be_bytes());
      outer.extend_from_slice(&payload);
      server.write_all(&outer).await.unwrap();
    });

    rfbc
      .do_macos_rsa_auth(Some("secret"), Some("alice"))
      .await
      .unwrap();
    server_task.await.unwrap();
  }
}
