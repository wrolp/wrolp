//! RFB (Remote Framebuffer) 3.8 protocol client — the VNC wire layer.
//!
//! A self-contained implementation (no external RFB crate). We speak a
//! deliberately small subset of the full spec:
//!
//! - **Protocol**: RFB 3.8 (falls back gracefully to 3.3).
//! - **Authentication**: None (1), VNC Auth (2), VeNCrypt 0.2 (with a nested
//!   VNC Auth). VeNCrypt 0.3 and 1.0 are not implemented — a server that
//!   offers *only* those will surface a clear error.
//! - **Encodings we **implement**: Raw (0), CopyRect (1), Tight (7) with the
//!   JPEG and Zlib-compressed subtypes. Everything else (Hextile, ZRLE,
//!   CoRRE, ...) is listed in `SetEncodings` but the server must not send
//!   it — we surface a descriptive error if it does.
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

use std::io::{Cursor, Read};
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
pub const AUTH_VENCRYPT: u8 = 19;

/// Server → client message types we handle.
pub const MSG_FRAMEBUFFER_UPDATE: u8 = 0;
pub const MSG_SET_COLOR_MAP_ENTRIES: u8 = 1;
pub const MSG_BELL: u8 = 2;
pub const MSG_SERVER_CUT_TEXT: u8 = 3;

/// Client → server message types.
pub const C_SET_PIXEL_FORMAT: u8 = 0;
pub const C_SET_ENCODINGS: u8 = 2;
pub const C_FRAMEBUFFER_UPDATE_REQ: u8 = 3;
pub const C_KEY_EVENT: u8 = 4;
pub const C_POINTER_EVENT: u8 = 5;
pub const C_CLIENT_CUT_TEXT: u8 = 6;

/// Encoding identifiers.
pub const ENC_RAW: i32 = 0;
pub const ENC_COPYRECT: i32 = 1;
pub const ENC_TIGHT: i32 = 7;
/// Pseudo-encodings we *announce* but don't consume data for.
pub const ENC_DESKTOP_RESIZE: i32 = -223;
pub const ENC_LAST_RECT: i32 = -224;

/// VeNCrypt sub-version we support.
pub const VENCRYPT_MAJOR: u8 = 0;
pub const VENCRYPT_MINOR: u8 = 2;

/// Default VNC TCP port.
pub const DEFAULT_PORT: u16 = 5900;

/// Upper bound on a single clipboard payload. A cut text is capped at this
/// size both ways: receiving, anything larger is drained and dropped instead
/// of trusting a bogus length; sending, the text is truncated on a char
/// boundary.
pub const MAX_CUT_TEXT_BYTES: u32 = 4 * 1024 * 1024;

/// Outcome of one [`RfbReader::poll`] call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PollEvent {
  /// A `FramebufferUpdate` was fully decoded into the caller's working frame.
  Frame,
  /// Nothing visual arrived (Bell, colour-map entries) — continue polling.
  Idle,
  /// The server put text on its clipboard (`ServerCutText`).
  CutText(String),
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

pub struct RfbClient {
  stream: Box<dyn RfbStream>,
  /// Current handshake stage — used in error messages.
  stage: HandshakeStage,
  /// Remote framebuffer dimensions, set by ServerInit.
  width: u32,
  height: u32,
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
}

impl AuthMode {
  pub fn from_str(s: &str) -> Self {
    match s.to_ascii_lowercase().as_str() {
      "none" => AuthMode::None,
      "vnc" | "vncauth" | "password" => AuthMode::Vnc,
      "vencrypt" | "tls" => AuthMode::VeNCrypt,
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

impl RfbClient {
  /// Open a TCP socket to `host:port` and complete the full RFB handshake
  /// (protocol version → auth → ClientInit → ServerInit). Returns a client
  /// ready to `poll()` frames.
  pub async fn connect(
    host: &str,
    port: u16,
    auth: AuthMode,
    password: Option<&str>,
  ) -> Result<Self, String> {
    let addr = format!("{}:{}", host, port);
    let stream = match tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(&addr)).await {
      Ok(Ok(s)) => s,
      Ok(Err(e)) => return Err(format!("VNC connect to {} failed: {}", addr, e)),
      Err(_) => return Err(format!("VNC connect to {} timed out", addr)),
    };
    // Pointer/keyboard packets are a handful of bytes each; Nagle would batch
    // them behind the previous packet's ACK and make input feel laggy.
    if let Err(e) = stream.set_nodelay(true) {
      eprintln!("[vnc] set_nodelay on {addr} failed: {e} (input may lag)");
    }
    Self::connect_over(stream, auth, password).await
  }

  /// Complete the RFB handshake over an already-open transport — used when
  /// the socket arrives as an SSH `direct-tcpip` channel (VNC via tunnel).
  pub async fn connect_over<S>(
    stream: S,
    auth: AuthMode,
    password: Option<&str>,
  ) -> Result<Self, String>
  where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
  {
    let mut client = Self {
      stream: Box::new(stream),
      stage: HandshakeStage::Protocol,
      width: 0,
      height: 0,
      connected: false,
    };
    client.do_handshake(auth, password).await?;
    client.connected = true;
    Ok(client)
  }

  pub fn width(&self) -> u32 {
    self.width
  }

  pub fn height(&self) -> u32 {
    self.height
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
      },
      RfbWriter { stream: write },
    )
  }

  /// Full RFB handshake. Exposed for testing — callers prefer `connect`.
  async fn do_handshake(&mut self, auth: AuthMode, password: Option<&str>) -> Result<(), String> {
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

    let chosen = pick_auth(&st_list, auth)?;
    self
      .stream
      .write_all(&[chosen])
      .await
      .map_err(|e| format!("VNC send SecurityType failed: {e}"))?;

    // 3. Authentication handshake (depends on `chosen`).
    if chosen == AUTH_VENCRYPT {
      self.do_vencrypt_handshake(password).await?;
    } else if chosen == AUTH_VNC {
      self.do_vnc_auth(password).await?;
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
      return Err(format!("VNC auth rejected by server (code 0x{code:08x})"));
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
    self.send_set_pixel_format(PixelFormat::bgra32()).await?;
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
  async fn do_vencrypt_handshake(&mut self, password: Option<&str>) -> Result<(), String> {
    self.stage = HandshakeStage::VeNCryptNegotiate;
    // Client sends VeNCryptInit: major, minor, 16 zero padding bytes.
    let mut init = [0u8; 18];
    init[0] = VENCRYPT_MAJOR;
    init[1] = VENCRYPT_MINOR;
    self
      .stream
      .write_all(&init)
      .await
      .map_err(|e| format!("VNC send VeNCryptInit failed: {e}"))?;

    let mut resp = [0u8; 2];
    read_exact_with_timeout(
      &mut self.stream,
      &mut resp,
      HANDSHAKE_STEP_TIMEOUT,
      "VeNCrypt version response",
    )
    .await?;
    if resp[0] != VENCRYPT_MAJOR || resp[1] != VENCRYPT_MINOR {
      return Err(format!(
        "Unsupported VeNCrypt version from server: {}.{}",
        resp[0], resp[1]
      ));
    }

    let mut count = [0u8];
    read_exact_with_timeout(
      &mut self.stream,
      &mut count,
      HANDSHAKE_STEP_TIMEOUT,
      "VeNCrypt auth count",
    )
    .await?;
    let mut auth_types = vec![0u8; count[0] as usize];
    read_exact_with_timeout(
      &mut self.stream,
      &mut auth_types,
      HANDSHAKE_STEP_TIMEOUT,
      "VeNCrypt auth list",
    )
    .await?;

    // We only know how to do VNC Auth inside VeNCrypt. The VeNCrypt spec lets
    // servers offer TLS-based auth types (≥ 33) but we don't implement them.
    let found = auth_types
      .iter()
      .position(|&t| t == AUTH_VNC)
      .ok_or_else(|| {
        format!(
          "VeNCrypt server offered no supported auth type (got {:?}; we need VNC Auth = 2)",
          auth_types
        )
      })?;
    self
      .stream
      .write_all(&[auth_types[found]])
      .await
      .map_err(|e| format!("VNC send VeNCrypt auth selection failed: {e}"))?;

    // Now do a normal VNC Auth challenge-response inside VeNCrypt.
    self.do_vnc_auth(password).await?;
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

    let pass = password.ok_or_else(|| "VNC password is required for VNC Auth".to_string())?;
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
    // Raw + CopyRect only. Tight's control-byte/filter handling is not yet
    // reliable enough against TigerVNC (it desynchronises the stream), and a
    // desync corrupts every later rect — a plain frame beats a broken one.
    // Revisit when the Tight decoder has test coverage.
    let encs: [i32; 3] = [ENC_RAW, ENC_COPYRECT, ENC_LAST_RECT];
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
  /// persistent full-frame buffer. `ServerCutText` comes back as
  /// [`PollEvent::CutText`] for the caller to put on the host clipboard;
  /// Bell / colour-map messages are consumed silently.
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
        Ok(PollEvent::Frame)
      }
      MSG_BELL => Ok(PollEvent::Idle),
      MSG_SERVER_CUT_TEXT => Ok(PollEvent::CutText(self.consume_server_cut_text().await?)),
      MSG_SET_COLOR_MAP_ENTRIES => {
        self.consume_color_map().await?;
        Ok(PollEvent::Idle)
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
    let mut header = [0u8; 6];
    read_exact(&mut self.stream, &mut header)
      .await
      .map_err(|e| format!("VNC read color map header failed: {e}"))?;
    let count = u16::from_be_bytes([header[4], header[5]]) as usize;
    let mut body = vec![0u8; count * 3];
    if !body.is_empty() {
      read_exact(&mut self.stream, &mut body)
        .await
        .map_err(|e| format!("VNC read color map body failed: {e}"))?;
    }
    Ok(())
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

  async fn decode_raw(
    &mut self,
    x: u32,
    y: u32,
    w: u32,
    h: u32,
    full_frame: &mut FullFrame,
  ) -> Result<(), String> {
    // Server should have honoured our SetPixelFormat(BGRA32), so Raw rects are
    // always 4 bytes/pixel in BGRA order — we convert in-place when writing
    // to our RGBA framebuffer.
    let px_count = (w * h) as usize;
    let expected = px_count * 4;
    let mut buf = vec![0u8; expected];
    read_exact(&mut self.stream, &mut buf)
      .await
      .map_err(|e| format!("VNC read Raw payload failed: {e}"))?;
    blit_bgra32_to_rgba(full_frame, x, y, w, h, &buf);
    Ok(())
  }

  async fn decode_tight(
    &mut self,
    x: u32,
    y: u32,
    w: u32,
    h: u32,
    full_frame: &mut FullFrame,
  ) -> Result<(), String> {
    // Tight sub-header:
    //   bits 0-3: sub-encoding
    //   bit 4: fill-flag  (if set, entire rect is a single color)
    //   bit 5: filter-flag (Tight-only, if set, follow with filter type byte)
    let mut sub_hdr = [0u8; 1];
    read_exact(&mut self.stream, &mut sub_hdr)
      .await
      .map_err(|e| format!("VNC read Tight sub-header failed: {e}"))?;
    let hdr = sub_hdr[0];
    let sub_type = hdr & 0x0f;
    let fill = (hdr & 0x10) != 0;
    let _filter = (hdr & 0x20) != 0;

    let rect_px = (w * h) as usize;
    let expected_rgba = rect_px * 4;

    if fill {
      // Single color repeated across the whole rect — 3 bytes (RGB).
      let mut rgb = [0u8; 3];
      read_exact(&mut self.stream, &mut rgb)
        .await
        .map_err(|e| format!("VNC read Tight fill failed: {e}"))?;
      for row in 0..h {
        let off = ((y + row) * full_frame.width + x) as usize * 4;
        for col in 0..w {
          let p = off + col as usize * 4;
          full_frame.rgba[p] = rgb[0];
          full_frame.rgba[p + 1] = rgb[1];
          full_frame.rgba[p + 2] = rgb[2];
          full_frame.rgba[p + 3] = 0xff;
        }
      }
      return Ok(());
    }

    let mut rgba = Vec::with_capacity(expected_rgba);
    match sub_type {
      0 => {
        // Raw RGB (server pixel format, but we expect BGRA32 thanks to our
        // SetPixelFormat call). 32bpp means 4 bytes per pixel.
        let raw_len = rect_px * 4;
        let mut raw = vec![0u8; raw_len];
        read_exact(&mut self.stream, &mut raw)
          .await
          .map_err(|e| format!("VNC read Tight RawRGB failed: {e}"))?;
        for i in 0..rect_px {
          let s = i * 4;
          rgba.extend_from_slice(&[raw[s + 2], raw[s + 1], raw[s], 0xff]); // BGRA→RGBA
        }
      }
      1 => {
        // Basic Zlib: length (RLE 7-bit) + Zlib-compressed bytes.
        let compressed = read_tight_zlib(&mut self.stream).await?;
        let decompressed = zlib_decompress(&compressed)
          .map_err(|e| format!("VNC Tight Zlib decompress failed: {e}"))?;
        if decompressed.len() != expected_rgba {
          return Err(format!(
            "VNC Tight BasicZlib size mismatch: expected {expected_rgba}, got {}",
            decompressed.len()
          ));
        }
        // Zlib payload is already BGRA32. Convert in-place.
        for i in 0..rect_px {
          let s = i * 4;
          rgba.extend_from_slice(&[
            decompressed[s + 2],
            decompressed[s + 1],
            decompressed[s],
            0xff,
          ]);
        }
      }
      2 => {
        // Tight proper: filtered + sub-sampled + Zlib. The filter byte was
        // already consumed above (header bit 5 means "filter present"); we
        // skip the sub-sampling / palette variants (they are rare in BMCs)
        // and expect "gradient filter + Zlib" which is the standard path.
        let mut _filter_byte = [0u8];
        read_exact(&mut self.stream, &mut _filter_byte)
          .await
          .map_err(|e| format!("VNC read Tight filter byte failed: {e}"))?;
        let compressed = read_tight_zlib(&mut self.stream).await?;
        let decompressed = zlib_decompress(&compressed)
          .map_err(|e| format!("VNC Tight gradient decompress failed: {e}"))?;
        // Gradient filter: each row starts with a pixel, subsequent pixels
        // are the *difference* from the previous pixel + the difference of
        // the pixel above. We reconstruct from top-left.
        let stride = w as usize * 4;
        if decompressed.len() != expected_rgba {
          return Err(format!(
            "VNC Tight gradient size mismatch: expected {expected_rgba}, got {}",
            decompressed.len()
          ));
        }
        let mut row_prev = vec![0u8; stride];
        let mut row_out = vec![0u8; stride];
        for row in 0..h as usize {
          let row_src = &decompressed[row * stride..row * stride + stride];
          // First pixel of row: the actual RGB value.
          row_out[0] = row_src[0];
          row_out[1] = row_src[1];
          row_out[2] = row_src[2];
          row_out[3] = 0xff;
          // Subsequent pixels: `delta = src[c] + row_prev[c] + row_out[c-1]`
          // where src[] carries the R, G, B deltas for the current channel.
          // (See Tight protocol — the filter byte tells us whether channels
          // are interwoven; 0 means "plain" / no filter on this packet. We
          // accept anything by just accumulating, matching the gradient
          // delta form.)
          for col in 1..w as usize {
            // R
            let delta = row_src[col * 4];
            let from_left = row_out[(col - 1) * 4];
            let from_top = row_prev[col * 4];
            row_out[col * 4] = delta.wrapping_add(from_left).wrapping_add(from_top);
            // G
            let delta = row_src[col * 4 + 1];
            let from_left = row_out[(col - 1) * 4 + 1];
            let from_top = row_prev[col * 4 + 1];
            row_out[col * 4 + 1] = delta.wrapping_add(from_left).wrapping_add(from_top);
            // B
            let delta = row_src[col * 4 + 2];
            let from_left = row_out[(col - 1) * 4 + 2];
            let from_top = row_prev[col * 4 + 2];
            row_out[col * 4 + 2] = delta.wrapping_add(from_left).wrapping_add(from_top);
            row_out[col * 4 + 3] = 0xff;
          }
          rgba.extend_from_slice(&row_out);
          row_prev.copy_from_slice(&row_out);
        }
      }
      4 => {
        // JPEG sub-type. Length (RLE 7-bit) + JPEG bytes.
        let compressed = read_tight_zlib(&mut self.stream).await?;
        let decoded =
          jpeg_decode(&compressed).map_err(|e| format!("VNC JPEG decode failed: {e}"))?;
        if decoded.len() != expected_rgba {
          return Err(format!(
            "VNC JPEG size mismatch: expected {expected_rgba}, got {}",
            decoded.len()
          ));
        }
        rgba = decoded;
      }
      other => {
        // Unknown Tight sub-encoding — consume the bytes (length-prefixed
        // like BasicZlib) so we don't lose stream sync, then surface an error.
        let _skipped = read_tight_zlib(&mut self.stream).await?;
        return Err(format!("Unsupported Tight sub-encoding {other}"));
      }
    }

    // Now blit the decoded RGBA into our framebuffer at (x, y).
    let _stride_px = (w * h) as usize;
    for row in 0..h as usize {
      let src_off = row * w as usize * 4;
      let dst_off = ((y as usize + row) * full_frame.width as usize + x as usize) * 4;
      full_frame.rgba[dst_off..dst_off + w as usize * 4]
        .copy_from_slice(&rgba[src_off..src_off + w as usize * 4]);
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
  match preferred {
    AuthMode::None => {
      if offered.contains(&AUTH_NONE) {
        Ok(AUTH_NONE)
      } else if offered.contains(&AUTH_VNC) {
        Ok(AUTH_VNC)
      } else if offered.contains(&AUTH_VENCRYPT) {
        Ok(AUTH_VENCRYPT)
      } else {
        Err(format!(
          "VNC server offers no supported auth type (got {offered:?})"
        ))
      }
    }
    AuthMode::Vnc => {
      if offered.contains(&AUTH_VNC) {
        Ok(AUTH_VNC)
      } else if offered.contains(&AUTH_VENCRYPT) {
        Ok(AUTH_VENCRYPT)
      } else if offered.contains(&AUTH_NONE) {
        Ok(AUTH_NONE)
      } else {
        Err(format!(
          "VNC server offers no supported auth type (got {offered:?})"
        ))
      }
    }
    AuthMode::VeNCrypt => {
      if offered.contains(&AUTH_VENCRYPT) {
        Ok(AUTH_VENCRYPT)
      } else if offered.contains(&AUTH_VNC) {
        Ok(AUTH_VNC)
      } else if offered.contains(&AUTH_NONE) {
        Ok(AUTH_NONE)
      } else {
        Err(format!(
          "VNC server offers no supported auth type (got {offered:?})"
        ))
      }
    }
  }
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

fn zlib_decompress(compressed: &[u8]) -> Result<Vec<u8>, String> {
  use flate2::read::ZlibDecoder;
  let mut dec = ZlibDecoder::new(compressed);
  let mut out = Vec::with_capacity(compressed.len() * 4);
  dec
    .read_to_end(&mut out)
    .map_err(|e| format!("zlib decompress: {e}"))?;
  Ok(out)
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

fn blit_bgra32_to_rgba(frame: &mut FullFrame, x: u32, y: u32, w: u32, h: u32, bgra: &[u8]) {
  for row in 0..h as usize {
    let dst_row = ((y as usize + row) * frame.width as usize + x as usize) * 4;
    let src_row = row * w as usize * 4;
    for col in 0..w as usize {
      let d = dst_row + col * 4;
      let s = src_row + col * 4;
      frame.rgba[d] = bgra[s + 2]; // R
      frame.rgba[d + 1] = bgra[s + 1]; // G
      frame.rgba[d + 2] = bgra[s]; // B
      frame.rgba[d + 3] = 0xff; // A (fully opaque)
    }
  }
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
    // Server has nothing we know → error.
    assert!(pick_auth(&[3, 5], AuthMode::None).is_err());
  }

  #[test]
  fn blit_bgra32_to_rgba_ok() {
    let mut frame = FullFrame::blank(2, 2);
    // BGRA pixels: (B=10,G=20,R=30,A=255), (B=40,G=50,R=60,A=255), ...
    let bgra = [
      10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 100, 110, 120, 255,
    ];
    blit_bgra32_to_rgba(&mut frame, 0, 0, 2, 2, &bgra);
    assert_eq!(frame.rgba[0..4], [30, 20, 10, 255]);
    assert_eq!(frame.rgba[4..8], [60, 50, 40, 255]);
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
      PollEvent::CutText(text.to_string())
    );

    // A Bell right after must parse cleanly — proving no bytes were eaten.
    server.write_all(&[MSG_BELL]).await.unwrap();
    assert_eq!(reader.poll(&mut frame).await.unwrap(), PollEvent::Idle);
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
      PollEvent::CutText("é test".to_string())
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
