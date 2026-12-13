//! Minimal SPICE client — enough to view a QEMU/libvirt virtual machine's
//! console and drive its keyboard/mouse.
//!
//! Implemented subset (matching a `-spice ...,disable-ticketing=on` server):
//! - plain link handshake on the main / display / inputs channels (no caps)
//! - display channel: surface create/destroy, mode, draw fill/opaque/copy/
//!   blackness/whiteness/invers, copy_bits; images only as uncompressed
//!   bitmaps (32bpp / 8bpp+palette) — the server is expected to run with
//!   `image-compression=off`
//! - inputs channel: scancode key down/up, absolute pointer positions with
//!   button state (client mouse mode is requested when the server offers it)
//! - common messages on every channel: SET_ACK → ACK_SYNC + a window of ACKs,
//!   PING → PONG. Skipping these wedges the channel: spice-server stops sending
//!   after twice the announced window and stops consuming our input with it.
//!
//! Not implemented (yet): ticket/tls auth, audio, streaming video codecs,
//! cursor channel. Those are ignored, not fatal.
//!
//! Wire structures follow `spice.proto` / spice-common. All integers are
//! little-endian; pointers on the wire are u32 offsets from the start of the
//! message payload.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex as StdMutex};

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Notify;

use crate::ssh_session::{SpicePortMsg, SshHandler};
use crate::vnc_rfb::{FullFrame, RfbStream, ScreenRect, UpdateRect};

/// Tag an error as an authentication failure, reusing the VNC client's marker:
/// the frontend stops auto-reconnecting when it sees the prefix.
fn auth_failed(message: impl Into<String>) -> String {
  format!("{}{}", crate::vnc_rfb::AUTH_FAILURE_MARK, message.into())
}

// ---------------------------------------------------------------------------
// Protocol constants
// ---------------------------------------------------------------------------

const MAGIC: u32 = 0x5144_4552; // "REDQ"
const LINK_MAJOR: u32 = 2;
const LINK_MINOR: u32 = 2;

// Common to every channel (spice/protocol enums.h). The server counts every
// message it sends and stops sending once `window` of them are unacknowledged,
// so a channel that never answers SET_ACK/PING or never ACKs wedges — the
// display freezes and key events stop being consumed.
const MSG_COMMON_SET_ACK: u16 = 3;
const MSG_COMMON_PING: u16 = 4;
const MSGC_COMMON_ACK_SYNC: u16 = 1;
const MSGC_COMMON_ACK: u16 = 2;
const MSGC_COMMON_PONG: u16 = 3;

pub const CHANNEL_MAIN: u8 = 1;
pub const CHANNEL_DISPLAY: u8 = 2;
pub const CHANNEL_INPUTS: u8 = 3;
pub const CHANNEL_CURSOR: u8 = 4;
pub const CHANNEL_PLAYBACK: u8 = 5;
pub const CHANNEL_PORT: u8 = 10;
pub const CHANNEL_WEBDAV: u8 = 11;
pub const CHANNEL_SMARTCARD: u8 = 8;
pub const CHANNEL_USBREDIR: u8 = 9;

/// Smartcard channel data message (server → client and client → server).
pub(crate) const MSG_SMARTCARD_DATA: u16 = 101;
pub(crate) const MSGC_SMARTCARD_DATA: u16 = 101;

// Playback channel (server → client). The server sends raw PCM because our
// link message advertises no channel caps (no OPUS / CELT support).
pub(crate) const MSG_PLAYBACK_DATA: u16 = 101;
pub(crate) const MSG_PLAYBACK_MODE: u16 = 102;
pub(crate) const MSG_PLAYBACK_START: u16 = 103;
pub(crate) const MSG_PLAYBACK_STOP: u16 = 104;
pub(crate) const MSG_PLAYBACK_VOLUME: u16 = 105;
pub(crate) const MSG_PLAYBACK_MUTE: u16 = 106;
pub(crate) const PLAYBACK_FORMAT_S16: u32 = 1;

// Server → client, main channel
const MSG_MAIN_INIT: u16 = 103;
const MSG_MAIN_MOUSE_MODE: u16 = 105;
/// The guest's VDagent attached (or re-attached) to the virtio port. QEMU
/// routes vdagent over the main channel: PORT channels are for named
/// `spiceport` chardevs (webdav and friends), so there is no vdagent port.
const MSG_MAIN_AGENT_CONNECTED: u16 = 107;
const MSG_MAIN_AGENT_DISCONNECTED: u16 = 108;
/// A slice of a VDAgent message (20-byte header + body, split at 2048 bytes).
const MSG_MAIN_AGENT_DATA: u16 = 109;
/// Send credits replenished by the server as the guest consumes our data.
const MSG_MAIN_AGENT_TOKEN: u16 = 110;
// Client → server, main channel
const MSGC_MAIN_ATTACH_CHANNELS: u16 = 104;
const MSGC_MAIN_MOUSE_MODE_REQUEST: u16 = 105;
/// `SpiceMsgcMainAgentStart { uint32 num_tokens }` — how many agent messages
/// the *server* may send us. Every client grants the whole window at once.
const MSGC_MAIN_AGENT_START: u16 = 106;
const MSGC_MAIN_AGENT_DATA: u16 = 107;

// Server → client, display channel
const MSG_DISPLAY_MODE: u16 = 101;
const MSG_DISPLAY_MARK: u16 = 102;
const MSG_DISPLAY_RESET: u16 = 103;
const MSG_DISPLAY_COPY_BITS: u16 = 104;
const MSG_DISPLAY_DRAW_FILL: u16 = 302;
const MSG_DISPLAY_DRAW_OPAQUE: u16 = 303;
const MSG_DISPLAY_DRAW_COPY: u16 = 304;
const MSG_DISPLAY_DRAW_BLEND: u16 = 305;
const MSG_DISPLAY_DRAW_BLACKNESS: u16 = 306;
const MSG_DISPLAY_DRAW_WHITENESS: u16 = 307;
const MSG_DISPLAY_DRAW_INVERS: u16 = 308;
const MSG_DISPLAY_DRAW_TEXT: u16 = 311;
const MSG_DISPLAY_SURFACE_CREATE: u16 = 314;
const MSG_DISPLAY_MONITORS_CONFIG: u16 = 317;
const MSG_DISPLAY_STREAM_CREATE: u16 = 122;
const MSG_DISPLAY_STREAM_DATA: u16 = 123;
const MSG_DISPLAY_STREAM_CLIP: u16 = 124;
const MSG_DISPLAY_STREAM_DESTROY: u16 = 125;
const MSG_DISPLAY_STREAM_DESTROY_ALL: u16 = 126;
const MSG_DISPLAY_STREAM_DATA_SIZED: u16 = 316;
const MSG_DISPLAY_INVAL_ALL_PIXMAPS: u16 = 106;

/// `SPICE_VIDEO_CODEC_TYPE_*` — the stream codecs this client decodes.
const VIDEO_CODEC_MJPEG: u8 = 1;
const VIDEO_CODEC_VP8: u8 = 2;
const VIDEO_CODEC_H264: u8 = 3;
const VIDEO_CODEC_VP9: u8 = 4;

// SPICE_IMAGE_FLAGS_* — `CACHE_ME` asks the client to keep the image under its
// descriptor id; a later `SPICE_IMAGE_TYPE_FROM_CACHE` reference then carries
// no pixels at all. A client that advertises a pixmap cache in DISPLAY_INIT and
// then ignores cached references paints nothing for them, so the screen keeps
// whatever was there before.
const IMAGE_FLAGS_CACHE_ME: u8 = 1 << 0;
const IMAGE_FLAGS_CACHE_REPLACE_ME: u8 = 1 << 1;

// Server → client, cursor channel
const MSG_CURSOR_INIT: u16 = 101;
const MSG_CURSOR_RESET: u16 = 102;
const MSG_CURSOR_SET: u16 = 103;
const MSG_CURSOR_MOVE: u16 = 104;
const MSG_CURSOR_HIDE: u16 = 105;
const MSG_CURSOR_INVALIDATE_ONE: u16 = 107;
const MSG_CURSOR_INVALIDATE_ALL: u16 = 108;
// SPICE_CURSOR_FLAGS_* / SPICE_CURSOR_TYPE_*
const CURSOR_FLAG_NONE: u16 = 1 << 0;
const CURSOR_FLAG_CACHE_ME: u16 = 1 << 1;
const CURSOR_FLAG_FROM_CACHE: u16 = 1 << 2;
const CURSOR_TYPE_ALPHA: u8 = 0;
const CURSOR_TYPE_COLOR24: u8 = 5;

// VDAgent bytes ride these frames on the spicevmc channels (server → client /
// client → server share 101 in their own namespaces).
pub(crate) const MSG_SPICEVMC_DATA: u16 = 101;
pub(crate) const MSGC_SPICEVMC_DATA: u16 = 101;

// VDagent protocol (spice-vdagent). Each message is a 20-byte header
// (protocol u32, type u32, opaque u64, size u32) followed by `size` bytes.
const VD_AGENT_PROTOCOL: u32 = 1;
const VD_AGENT_ANNOUNCE_CAPABILITIES: u32 = 6;
const VD_AGENT_CLIPBOARD_GRAB: u32 = 7;
const VD_AGENT_CLIPBOARD_REQUEST: u32 = 8;
const VD_AGENT_CLIPBOARD_DATA: u32 = 9;

const CLIPBOARD_SELECTION_CLIPBOARD: u32 = 0;
const CLIPBOARD_UTF8_TEXT: u32 = 1;
// VD_AGENT_CAP_* bit indexes: clipboard, by-demand grab/request, and the
// selection-aware message layout our parsers expect. Advertising only the old
// `CLIPBOARD` bit makes a modern agent send selection-less bodies, which the
// grab/request parsers would misread.
const VD_AGENT_CAP_CLIPBOARD: u32 = 1 << 3;
const VD_AGENT_CAP_CLIPBOARD_BY_DEMAND: u32 = 1 << 5;
const VD_AGENT_CAP_CLIPBOARD_SELECTION: u32 = 1 << 6;
/// One main-channel AGENT_DATA frame carries at most 2048 bytes of the agent
/// message stream (`VD_AGENT_DATA_MAX_SIZE`); longer messages are split.
const VD_AGENT_MAX_DATA_SIZE: usize = 2048;
/// Sanity bound for one reassembled agent message.
const VD_AGENT_MAX_MESSAGE: usize = 16 * 1024 * 1024;

// SPICE_STRING_FLAGS_*
const STRING_RASTER_A1: u8 = 1 << 0;
const STRING_RASTER_A4: u8 = 1 << 1;
const STRING_RASTER_A8: u8 = 1 << 2;
const STRING_RASTER_TOP_DOWN: u8 = 1 << 3;
// SPICE_ROPD_OP_PUT — with a solid back brush this means "opaque text".
const ROPD_OP_PUT: u16 = 1 << 3;
const MSG_DISPLAY_SURFACE_DESTROY: u16 = 315;

// Client → server, display channel
const MSGC_DISPLAY_INIT: u16 = 101;
/// Ask the server to use a specific image compression. Only valid after the
/// server advertised `SPICE_DISPLAY_CAP_PREF_COMPRESSION`.
const MSGC_DISPLAY_PREFERRED_COMPRESSION: u16 = 103;
/// Display channel capabilities are ordinal bit indexes (`spice/protocol.h`).
const DISPLAY_CAP_SIZED_STREAM: u32 = 1 << 0;
const DISPLAY_CAP_MONITORS_CONFIG: u32 = 1 << 1;
const DISPLAY_CAP_MULTI_CODEC: u32 = 1 << 8;
const DISPLAY_CAP_CODEC_MJPEG: u32 = 1 << 9;
const DISPLAY_CAP_CODEC_VP8: u32 = 1 << 10;
const DISPLAY_CAP_CODEC_H264: u32 = 1 << 11;
const DISPLAY_CAP_CODEC_VP9: u32 = 1 << 13;
const DISPLAY_CAP_PREF_COMPRESSION: u32 = 1 << 6;

// Server → client, inputs channel. `KEY_MODIFIERS` is the guest reporting its
// *applied* modifier state: the one message that proves inbound key events are
// reaching the guest rather than being swallowed somewhere on the way.
const MSG_INPUTS_KEY_MODIFIERS: u16 = 102;

// Client → server, inputs channel
//
// `KEY_DOWN`/`KEY_UP` carry the wire scancode (see `encode_scancode`) as a
// u32 the server feeds to the guest low byte first. `KEY_SCANCODE` (104) is a
// different message whose body is a raw byte array running to the end of the
// message, so a u32 sent there would push zero scancodes into the guest.
const MSGC_INPUTS_KEY_DOWN: u16 = 101;
const MSGC_INPUTS_KEY_UP: u16 = 102;
const MSGC_INPUTS_MOUSE_MOTION: u16 = 111;
const MSGC_INPUTS_MOUSE_POSITION: u16 = 112;
const MSGC_INPUTS_MOUSE_PRESS: u16 = 113;
const MSGC_INPUTS_MOUSE_RELEASE: u16 = 114;

// Image / brush enum values (spice/protocol enums.h)
const BRUSH_TYPE_SOLID: u8 = 1;
const IMAGE_TYPE_BITMAP: u8 = 0;
/// `SPICE_IMAGE_TYPE_FROM_CACHE` — a reference to an image the server expects
/// the client to have cached. We keep no image cache, so it draws nothing.
const IMAGE_TYPE_FROM_CACHE: u8 = 103;
const IMAGE_TYPE_SURFACE: u8 = 104;
/// `SPICE_IMAGE_TYPE_QUIC` — the predictor-based lossy codec the server picks
/// for gradual (photo-like) bitmaps under an auto-* compression setting.
const IMAGE_TYPE_QUIC: u8 = 102;
/// `SPICE_IMAGE_TYPE_LZ_RGB` — the stateless LZ codec every server falls back
/// to for UI content.
const IMAGE_TYPE_LZ_RGB: u8 = 101;
/// `SPICE_IMAGE_TYPE_JPEG` — photo-like regions under an auto-* compression
/// setting (the server encodes them lossy).
const IMAGE_TYPE_JPEG: u8 = 105;

/// `SPICE_BITMAP_FMT_1BIT_LE` / `_BE` / `4BIT_LE` / `_BE` — paletted glyph and
/// mask bitmaps. Expanded into 8-bit indices at parse time so the blit path
/// stays the same.
const BITMAP_FMT_1BIT_LE: u8 = 1;
const BITMAP_FMT_1BIT_BE: u8 = 2;
const BITMAP_FMT_4BIT_LE: u8 = 3;
const BITMAP_FMT_4BIT_BE: u8 = 4;
const BITMAP_FMT_8BIT: u8 = 5;
/// `SPICE_BITMAP_FMT_16BIT` — RGB565. A surface created at 16bpp makes every
/// bitmap arrive in this format, and skipping them leaves the picture frozen
/// while input keeps working.
const BITMAP_FMT_16BIT: u8 = 6;
/// `SPICE_BITMAP_FMT_24BIT` — 3 bytes per pixel, B/G/R on the wire.
const BITMAP_FMT_24BIT: u8 = 7;
const BITMAP_FMT_32BIT: u8 = 8;
const BITMAP_FMT_RGBA: u8 = 9;

const BITMAP_FLAGS_PAL_FROM_CACHE: u8 = 1 << 1;
const BITMAP_FLAGS_TOP_DOWN: u8 = 1 << 2;

// SPICE_MOUSE_MODE_* (enums.h): 1 = server/relative, 2 = client/absolute.
// These are bits in `supported_modes` and plain values in `current_mode`.
#[allow(dead_code)] // only referenced by the mouse-mode tests below
const MOUSE_MODE_SERVER: u32 = 1;
const MOUSE_MODE_CLIENT: u32 = 2;

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

/// How long obtaining one channel socket may take. A tunneled open is
/// confirmed by the jump host only after *its* TCP connect to the SPICE port
/// succeeded, so a target that never answers (a firewall dropping SYNs, a port
/// that stops accepting connections) leaves sshd waiting — and with it this
/// await. Unbounded, that froze the whole session on "connecting" with no
/// error, because the optional cursor/audio/redirection channels are opened
/// before the display task starts.
const CHANNEL_OPEN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// How one SPICE channel socket is obtained. SPICE opens a separate TCP
/// connection per channel, so this is called once per channel.
pub enum SpiceTransport {
  Direct {
    host: String,
    port: u16,
    /// Wrap each channel socket in TLS before the link handshake.
    tls: bool,
  },
  /// Channels ride `direct-tcpip` channels over one authenticated SSH session
  /// (the same mechanism the VNC "via tunnel" feature uses).
  Ssh {
    handle: Arc<russh::client::Handle<SshHandler>>,
    host: String,
    port: u16,
    /// The endpoint inside the tunnel speaks TLS.
    tls: bool,
  },
}

impl SpiceTransport {
  async fn open(&self) -> Result<Box<dyn RfbStream>, String> {
    let (tls, stream): (bool, Box<dyn RfbStream>) = match self {
      SpiceTransport::Direct { host, port, tls } => {
        let addr = format!("{host}:{port}");
        let stream = match tokio::time::timeout(
          std::time::Duration::from_secs(10),
          tokio::net::TcpStream::connect(&addr),
        )
        .await
        {
          Ok(Ok(s)) => s,
          Ok(Err(e)) => return Err(format!("SPICE connect to {addr} failed: {e}")),
          Err(_) => return Err(format!("SPICE connect to {addr} timed out")),
        };
        // Interactive channel: a keystroke is a few bytes, and Nagle would hold
        // it until the previous one is ACKed.
        if let Err(e) = stream.set_nodelay(true) {
          eprintln!("[spice] set_nodelay on {addr} failed: {e} (typing may lag)");
        }
        (*tls, Box::new(stream))
      }
      SpiceTransport::Ssh {
        handle,
        host,
        port,
        tls,
      } => {
        // Bounded: the confirmation only arrives once the jump host's own TCP
        // connect to host:port succeeds. Without this the await can hang
        // forever (see CHANNEL_OPEN_TIMEOUT).
        let channel = tokio::time::timeout(
          CHANNEL_OPEN_TIMEOUT,
          handle.channel_open_direct_tcpip(host, *port as u32, "127.0.0.1", 0),
        )
        .await
        .map_err(|_| {
          format!(
            "SPICE tunnel channel to {host}:{port} timed out after {}s (the jump host never \
             confirmed the channel; it could not reach that port)",
            CHANNEL_OPEN_TIMEOUT.as_secs()
          )
        })?
        .map_err(|e| format!("SPICE tunnel channel to {host}:{port} failed: {e}"))?;
        (*tls, Box::new(channel.into_stream()))
      }
    };
    if tls {
      crate::vnc_rfb::wrap_stream_tls(stream, "spice", "SPICE").await
    } else {
      Ok(stream)
    }
  }
}

// ---------------------------------------------------------------------------
// Channel plumbing
// ---------------------------------------------------------------------------

/// The channel caps from a SpiceLinkReply, or empty when the caps section is
/// malformed (the caller then simply declines cap-gated features).
fn parse_reply_caps(reply: &[u8]) -> Vec<u32> {
  const PUBKEY_LEN: usize = 1024 / 8 + 34;
  let head = 4 + PUBKEY_LEN;
  if reply.len() < head + 12 {
    return Vec::new();
  }
  let word =
    |at: usize| u32::from_le_bytes([reply[at], reply[at + 1], reply[at + 2], reply[at + 3]]);
  let common = word(head) as usize;
  let channel = word(head + 4) as usize;
  let total = common.saturating_add(channel);
  if total == 0 || total > 256 {
    return Vec::new();
  }
  // caps_offset is normally sizeof(SpiceLinkReply); fall back to that layout
  // if a server reports something the reply cannot satisfy.
  let reported = word(head + 8) as usize;
  let default = head + 12;
  let offset = if reported >= default && reported + total * 4 <= reply.len() {
    reported
  } else {
    default
  };
  if offset + total * 4 > reply.len() {
    return Vec::new();
  }
  (common..total).map(|i| word(offset + i * 4)).collect()
}

pub(crate) struct Channel {
  stream: Box<dyn RfbStream>,
  /// Bytes read from the socket that do not yet form a whole message.
  rx: Vec<u8>,
  /// Messages the server may send before it waits for an `ACK` (0 = no
  /// window announced yet).
  ack_window: u32,
  /// Every message received on this channel, common ones included — that is
  /// what the server counts.
  msg_count: u64,
  last_ack: u64,
  /// Channel capabilities the server advertised in its link reply (empty when
  /// the reply's caps section could not be read).
  server_caps: Vec<u32>,
}

impl Channel {
  /// Link handshake on a fresh stream.
  ///
  /// Advertising `PROTOCOL_AUTH_SELECTION` is mandatory for modern
  /// spice-server ("Peer doesn't support AUTH selection" otherwise). The
  /// server then always expects one RSA-OAEP encrypted ticket — even with
  /// ticketing disabled (the password is simply not checked). We deliberately
  /// do NOT advertise `MINI_HEADER`: frames then use the fixed 18-byte
  /// SpiceDataHeader.
  async fn open(
    transport: &SpiceTransport,
    channel_type: u8,
    connection_id: u32,
    ticket: Option<&str>,
  ) -> Result<Self, String> {
    // Every read during the handshake is bounded: a server that accepts the
    // TCP connection and then says nothing used to leave the tab on
    // "connecting" forever.
    const LINK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
    let mut stream = transport.open().await?;
    let mut body = Vec::with_capacity(22);
    // The main channel is identified by 0; every other channel must carry the
    // session id the server returned in MAIN_INIT.
    body.extend_from_slice(&connection_id.to_le_bytes());
    body.push(channel_type);
    body.push(0); // channel id
                  // Display channel caps: MONITORS_CONFIG makes the server send the
                  // head layout; SIZED_STREAM keeps frames whose rectangle moved or
                  // resized on the stream path; MULTI_CODEC + the codec caps choose
                  // the stream encoder (only codecs we can decode are advertised).
    let channel_caps: u32 = if channel_type == CHANNEL_DISPLAY {
      DISPLAY_CAP_SIZED_STREAM
        | DISPLAY_CAP_MONITORS_CONFIG
        | DISPLAY_CAP_MULTI_CODEC
        | DISPLAY_CAP_CODEC_MJPEG
        | DISPLAY_CAP_CODEC_VP8
        | DISPLAY_CAP_CODEC_H264
        | DISPLAY_CAP_CODEC_VP9
    } else {
      0
    };
    body.extend_from_slice(&1u32.to_le_bytes()); // num common caps
    body.extend_from_slice(&(if channel_caps != 0 { 1u32 } else { 0 }).to_le_bytes());
    body.extend_from_slice(&18u32.to_le_bytes()); // caps offset
    body.extend_from_slice(&(1u32 << 0).to_le_bytes()); // PROTOCOL_AUTH_SELECTION
    if channel_caps != 0 {
      body.extend_from_slice(&channel_caps.to_le_bytes());
    }

    let mut pkt = Vec::with_capacity(16 + body.len());
    pkt.extend_from_slice(&MAGIC.to_le_bytes());
    pkt.extend_from_slice(&LINK_MAJOR.to_le_bytes());
    pkt.extend_from_slice(&LINK_MINOR.to_le_bytes());
    pkt.extend_from_slice(&(body.len() as u32).to_le_bytes());
    pkt.extend_from_slice(&body);
    stream
      .write_all(&pkt)
      .await
      .map_err(|e| format!("SPICE channel {channel_type} send link message failed: {e}"))?;

    let mut hdr = [0u8; 16];
    tokio::time::timeout(LINK_TIMEOUT, read_exact(&mut stream, &mut hdr))
      .await
      .map_err(|_| format!("SPICE channel {channel_type}: link reply timed out"))??;
    let reply_magic = u32::from_le_bytes(hdr[0..4].try_into().unwrap());
    if reply_magic != MAGIC {
      return Err(format!(
        "SPICE channel {channel_type}: server not speaking REDQ (magic 0x{reply_magic:08x})"
      ));
    }
    let size = u32::from_le_bytes(hdr[12..16].try_into().unwrap()) as usize;
    let mut reply = vec![0u8; size];
    tokio::time::timeout(LINK_TIMEOUT, read_exact(&mut stream, &mut reply))
      .await
      .map_err(|_| format!("SPICE channel {channel_type}: link reply body timed out"))??;
    if reply.len() < 4 {
      return Err("SPICE link reply truncated".into());
    }
    let error = u32::from_le_bytes(reply[0..4].try_into().unwrap());
    if error != 0 {
      return Err(format!(
        "SPICE channel {channel_type}: link refused (error {error}); the server may require TLS"
      ));
    }
    // SpiceLinkReply: error(4) + pub_key[162] + num_common_caps +
    // num_channel_caps + caps_offset, then the caps bitmaps (common caps
    // first, this channel's caps after them).
    const PUBKEY_LEN: usize = 1024 / 8 + 34; // SPICE_TICKET_PUBKEY_BYTES
    if reply.len() < 4 + PUBKEY_LEN {
      return Err("SPICE link reply carries no ticket key".into());
    }
    let server_caps = parse_reply_caps(&reply);

    // AUTH selection: pick SPICE (1).
    stream
      .write_all(&1u32.to_le_bytes())
      .await
      .map_err(|e| format!("SPICE send auth mechanism failed: {e}"))?;

    // Ticket: RSA-OAEP(SHA-1) over the password with the server's public key.
    // With ticketing disabled any password is accepted; a protected server
    // checks it like every other client.
    let pub_der = &reply[4..4 + PUBKEY_LEN];
    let public_key = {
      use rsa::pkcs8::DecodePublicKey;
      rsa::PublicKey::from_public_key_der(pub_der)
        .map_err(|e| format!("SPICE ticket key invalid: {e}"))?
    };
    let mut plaintext = ticket.unwrap_or("").as_bytes().to_vec();
    plaintext.push(0); // C string terminator, as spice-gtk sends
    let padding = rsa::Oaep::<sha1_11::Sha1>::new();
    let mut rng = rand10::rngs::SysRng;
    let ciphertext = public_key
      .encrypt(&mut rng, padding, &plaintext)
      .map_err(|e| format!("SPICE ticket encrypt failed: {e}"))?;
    stream
      .write_all(&ciphertext)
      .await
      .map_err(|e| format!("SPICE send ticket failed: {e}"))?;

    let mut link_result = [0u8; 4];
    tokio::time::timeout(LINK_TIMEOUT, read_exact(&mut stream, &mut link_result))
      .await
      .map_err(|_| format!("SPICE channel {channel_type}: auth result timed out"))??;
    let result = u32::from_le_bytes(link_result);
    if result != 0 {
      return Err(auth_failed(format!(
        "SPICE channel {channel_type}: authentication failed (link result {result}); check the ticket password"
      )));
    }
    eprintln!("[spice] channel type {channel_type} link ok");
    Ok(Self {
      stream,
      rx: Vec::new(),
      ack_window: 0,
      msg_count: 0,
      last_ack: 0,
      server_caps,
    })
  }

  fn has_cap(&self, bit: u32) -> bool {
    self
      .server_caps
      .get((bit / 32) as usize)
      .is_some_and(|word| word & (1 << (bit % 32)) != 0)
  }

  pub(crate) async fn write_msg(&mut self, msg_type: u16, payload: &[u8]) -> Result<(), String> {
    // SpiceDataHeader: serial u64, type u16, size u32, sub_list u32.
    //
    // Header and body go out in a single `write_all`: as two writes they were
    // two small TCP segments, and Nagle (still on by default) holds the second
    // one until the first is ACKed — with the peer's delayed ACK that is the
    // classic 40 ms stall, felt as one keystroke per hiccup on a console where
    // every character needs a visible echo.
    let mut out = Vec::with_capacity(18 + payload.len());
    out.extend_from_slice(&[0u8; 8]); // serial (unused by the server)
    out.extend_from_slice(&msg_type.to_le_bytes());
    out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes()); // sub_list
    out.extend_from_slice(payload);
    self
      .stream
      .write_all(&out)
      .await
      .map_err(|e| format!("SPICE write failed: {e}"))
  }

  /// Read one message off the socket. Buffered, so dropping this future
  /// mid-read (inside a `select!`) loses nothing: whatever arrived stays in
  /// `rx` and the socket keeps the rest.
  async fn read_one(&mut self) -> Result<(u16, Vec<u8>), String> {
    loop {
      if let Some(msg) = self.take_msg()? {
        return Ok(msg);
      }
      let mut chunk = [0u8; 16 * 1024];
      let n = self
        .stream
        .read(&mut chunk)
        .await
        .map_err(|e| format!("SPICE socket read failed: {e}"))?;
      if n == 0 {
        return Err("SPICE socket closed".to_string());
      }
      self.rx.extend_from_slice(&chunk[..n]);
    }
  }

  /// Take one complete message out of `rx`, if the buffer holds one.
  fn take_msg(&mut self) -> Result<Option<(u16, Vec<u8>)>, String> {
    if self.rx.len() < 18 {
      return Ok(None);
    }
    let msg_type = u16::from_le_bytes([self.rx[8], self.rx[9]]);
    let size = u32::from_le_bytes([self.rx[10], self.rx[11], self.rx[12], self.rx[13]]) as usize;
    if size > 64 * 1024 * 1024 {
      return Err(format!("SPICE message too large ({size} bytes)"));
    }
    if self.rx.len() < 18 + size {
      return Ok(None);
    }
    let payload = self.rx[18..18 + size].to_vec();
    self.rx.drain(..18 + size);
    Ok(Some((msg_type, payload)))
  }

  /// Read the next channel-specific message, answering the common ones on the
  /// way. Never returns a common message: the channel handler above only knows
  /// its own opcodes.
  pub(crate) async fn read_msg(&mut self) -> Result<(u16, Vec<u8>), String> {
    loop {
      let (msg_type, payload) = self.read_one().await?;
      self.msg_count += 1;
      let common = self.answer_common(msg_type, &payload).await?;
      self.maybe_ack().await?;
      if !common {
        return Ok((msg_type, payload));
      }
    }
  }

  /// Answer the messages every channel shares. Returns true when the message
  /// was one of them and must not reach the channel-specific handler.
  async fn answer_common(&mut self, msg_type: u16, payload: &[u8]) -> Result<bool, String> {
    match msg_type {
      MSG_COMMON_SET_ACK => {
        let mut c = Cur::new(payload, 0);
        let generation = c.u32();
        self.ack_window = c.u32();
        // The server restarts its own counter with every SET_ACK, so restart
        // ours too: acknowledging against the old baseline would ask it to
        // subtract a whole window from a counter that has just been reset.
        self.last_ack = self.msg_count;
        // The server ignores ACKs whose generation it has not been told yet,
        // so this reply is what reopens the window.
        self
          .write_msg(MSGC_COMMON_ACK_SYNC, &generation.to_le_bytes())
          .await?;
        Ok(true)
      }
      MSG_COMMON_PING => {
        // id (u32) + timestamp (u64), echoed back.
        let mut pong = [0u8; 12];
        let n = payload.len().min(12);
        pong[..n].copy_from_slice(&payload[..n]);
        self.write_msg(MSGC_COMMON_PONG, &pong).await?;
        Ok(true)
      }
      _ => Ok(false),
    }
  }

  /// Acknowledge once the server has sent a whole window of messages: it
  /// blocks the channel after twice that many, which freezes the picture and
  /// stops it consuming our input.
  async fn maybe_ack(&mut self) -> Result<(), String> {
    if self.ack_window > 0 && self.msg_count - self.last_ack >= u64::from(self.ack_window) {
      self.write_msg(MSGC_COMMON_ACK, &[]).await?;
      self.last_ack = self.msg_count;
    }
    Ok(())
  }
}

/// Open a channel the session can live without (pointer / clipboard).
///
/// Bounded by [`CHANNEL_OPEN_TIMEOUT`]: a tunneled open is confirmed only once
/// the jump host's own TCP connect to the SPICE port succeeded, and a target
/// that never answers would otherwise leave the session on "connecting"
/// forever. `None` means "carry on without it".
async fn open_optional(
  transport: &SpiceTransport,
  channel_type: u8,
  session_id: u32,
  ticket: Option<&str>,
  what: &str,
) -> Option<Channel> {
  match tokio::time::timeout(
    CHANNEL_OPEN_TIMEOUT,
    Channel::open(transport, channel_type, session_id, ticket),
  )
  .await
  {
    Ok(Ok(channel)) => Some(channel),
    Ok(Err(e)) => {
      eprintln!("[spice] {what} channel unavailable: {e} (continuing without it)");
      None
    }
    Err(_) => {
      eprintln!(
        "[spice] {what} channel open timed out after {}s (continuing without it)",
        CHANNEL_OPEN_TIMEOUT.as_secs()
      );
      None
    }
  }
}

async fn read_exact(stream: &mut Box<dyn RfbStream>, buf: &mut [u8]) -> Result<(), String> {
  stream
    .read_exact(buf)
    .await
    .map(|_| ())
    .map_err(|e| format!("SPICE socket read failed: {e}"))
}

// ---------------------------------------------------------------------------
// Payload cursor (little-endian, offsets are absolute within the payload)
// ---------------------------------------------------------------------------

struct Cur<'a> {
  buf: &'a [u8],
  pos: usize,
}

impl<'a> Cur<'a> {
  fn new(buf: &'a [u8], pos: usize) -> Self {
    Self { buf, pos }
  }
  // Every read is bounds-safe and still advances the cursor: a message whose
  // layout we mis-guess must not panic the display task (that freezes the
  // picture while the session stays up — it reads as "the console stopped
  // answering").
  fn u8(&mut self) -> u8 {
    let v = self.buf.get(self.pos).copied().unwrap_or(0);
    self.pos += 1;
    v
  }
  fn u16(&mut self) -> u16 {
    let v = self
      .buf
      .get(self.pos..self.pos + 2)
      .map(|b| u16::from_le_bytes([b[0], b[1]]))
      .unwrap_or(0);
    self.pos += 2;
    v
  }
  fn i16(&mut self) -> i16 {
    let v = self
      .buf
      .get(self.pos..self.pos + 2)
      .map(|b| i16::from_le_bytes([b[0], b[1]]))
      .unwrap_or(0);
    self.pos += 2;
    v
  }
  fn u32(&mut self) -> u32 {
    let v = self.peek_u32();
    self.pos += 4;
    v
  }
  fn peek_u32(&self) -> u32 {
    self
      .buf
      .get(self.pos..self.pos + 4)
      .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
      .unwrap_or(0)
  }
  fn i32(&mut self) -> i32 {
    self.u32() as i32
  }
  fn u64(&mut self) -> u64 {
    let v = self
      .buf
      .get(self.pos..self.pos + 8)
      .map(|b| u64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]))
      .unwrap_or(0);
    self.pos += 8;
    v
  }
  fn rect(&mut self) -> Rect {
    // Wire order: top, left, bottom, right.
    let top = self.i32();
    let left = self.i32();
    let bottom = self.i32();
    let right = self.i32();
    Rect {
      left,
      top,
      right,
      bottom,
    }
  }
  fn remaining(&self) -> &'a [u8] {
    &self.buf[self.pos.min(self.buf.len())..]
  }
}

#[derive(Debug, Clone, Copy, Default)]
struct Rect {
  left: i32,
  top: i32,
  right: i32,
  bottom: i32,
}

impl Rect {
  fn w(&self) -> i32 {
    (self.right - self.left).max(0)
  }
  fn h(&self) -> i32 {
    (self.bottom - self.top).max(0)
  }
  fn intersect(&self, other: &Rect) -> Option<Rect> {
    let r = Rect {
      left: self.left.max(other.left),
      top: self.top.max(other.top),
      right: self.right.min(other.right),
      bottom: self.bottom.min(other.bottom),
    };
    if r.w() > 0 && r.h() > 0 {
      Some(r)
    } else {
      None
    }
  }
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

pub struct SpiceClient {
  main: Option<Channel>,
  display: Channel,
  /// `None` after `into_parts()` — inputs then live in the [`SpiceWriter`].
  inputs: Option<Channel>,
  /// `None` after `spawn_cursor_task()`.
  cursor_channel: Option<Channel>,
  /// VDagent state from MAIN_INIT: the guest agent was already connected, and
  /// how many agent messages the server lets this client send before it must
  /// wait for AGENT_TOKEN credits. The agent itself rides the main channel.
  agent_connected: bool,
  agent_tokens: u32,
  /// `None` after `take_playback_channel()` — the audio stream.
  playback_channel: Option<Channel>,
  /// `None` after `take_webdav_channel()` — the shared-folder HTTP stream.
  webdav_channel: Option<Channel>,
  /// `None` after `take_usbredir_channel()` — the USB redirection stream.
  usbredir_channel: Option<Channel>,
  /// `None` after `take_smartcard_channel()` — the VSC smartcard stream.
  smartcard_channel: Option<Channel>,
  cursor: Arc<StdMutex<CursorState>>,
  /// Signalled whenever the pointer moved or changed shape, so the display
  /// loop can republish a frame even when no draw message arrived.
  cursor_notify: Arc<Notify>,
  /// Images the server asked us to keep (`SPICE_IMAGE_FLAGS_CACHE_ME`), served
  /// later by `SPICE_IMAGE_TYPE_FROM_CACHE` references.
  pixmap_cache: HashMap<u64, Bitmap>,
  cache_order: VecDeque<u64>,
  cache_bytes: usize,
  /// Display opcodes / image types we do not decode, logged once each: a
  /// desktop that repaints with one of them leaves stale pixels behind.
  unhandled_msgs: HashSet<u16>,
  unhandled_images: HashSet<u8>,
  cache_misses: u32,
  /// The last thing this client had to skip (an undecodable image, an unknown
  /// op, a cache miss). The session loop drains it into the tab's diagnostics so
  /// the canvas can show *why* a frame stopped updating.
  last_skip: Option<String>,
  /// Desktop size as announced by mode / surface create.
  width: u32,
  height: u32,
  /// Head layout from MONITORS_CONFIG: each head is a viewport into the
  /// primary surface. Empty until the server sends one.
  monitors: Vec<ScreenRect>,
  /// Set when `monitors` changed since the last [`Self::take_monitors`].
  monitors_dirty: bool,
  /// Active video streams, keyed by stream id. The server streams movie
  /// rectangles instead of sending full-frame bitmaps for them.
  streams: HashMap<u32, ActiveStream>,
  /// Video codecs already reported as unsupported (diagnostics throttling).
  unsupported_codecs: HashSet<u8>,
  /// Negotiated mouse mode (SPICE_MOUSE_MODE_*), shared with the input pump:
  /// it picks the pointer message the server currently honours. Updated from
  /// MAIN_INIT and every MOUSE_MODE message.
  mouse_mode: Arc<AtomicU32>,
  /// Type of the most recently consumed display message (diagnostics).
  last_type: u16,
}

/// Parse `SPICE_MSG_MAIN_MOUSE_MODE`: two `flags16` fields, (supported,
/// current) — NOT two u32s.
fn parse_mouse_mode(payload: &[u8]) -> (u32, u32) {
  let mut c = Cur::new(payload, 0);
  (c.u16() as u32, c.u16() as u32)
}

/// `(channels, format, frequency)` from a PLAYBACK_START payload.
pub(crate) fn parse_playback_start(payload: &[u8]) -> Option<(u16, u32, u32)> {
  if payload.len() < 12 {
    return None;
  }
  Some((
    u32::from_le_bytes([payload[0], payload[1], payload[2], payload[3]]) as u16,
    u32::from_le_bytes([payload[4], payload[5], payload[6], payload[7]]),
    u32::from_le_bytes([payload[8], payload[9], payload[10], payload[11]]),
  ))
}

/// The average of the per-channel 16-bit volumes in a PLAYBACK_VOLUME payload.
pub(crate) fn parse_playback_volume(payload: &[u8]) -> Option<u16> {
  let count = *payload.first()? as usize;
  if count == 0 || payload.len() < 1 + count * 2 {
    return None;
  }
  let mut sum = 0u32;
  for i in 0..count {
    sum += u16::from_le_bytes([payload[1 + i * 2], payload[2 + i * 2]]) as u32;
  }
  Some((sum / count as u32) as u16)
}

/// PLAYBACK_MUTE payload: one byte, non-zero = muted.
pub(crate) fn parse_playback_mute(payload: &[u8]) -> bool {
  payload.first().is_some_and(|b| *b != 0)
}

/// Parse `SPICE_MSG_DISPLAY_MONITORS_CONFIG` into head rectangles.
///
/// Payload: u16 count, u16 max_allowed, then one 28-byte head per monitor
/// (monitor id, surface id, width, height, x, y, flags). Disabled heads
/// (zero-sized) are dropped; an empty config keeps the previous layout.
pub(crate) fn parse_monitors_config(payload: &[u8]) -> Option<Vec<ScreenRect>> {
  if payload.len() < 4 {
    return None;
  }
  let count = u16::from_le_bytes([payload[0], payload[1]]) as usize;
  if count == 0 {
    return None;
  }
  // The canvas offers at most 16 screens, and a hostile count must not turn
  // into a huge allocation (spice-gtk caps at 256).
  let count = count.min(16);
  if payload.len() < 4 + count * 28 {
    return None;
  }
  let word = |at: usize| {
    u32::from_le_bytes([
      payload[at],
      payload[at + 1],
      payload[at + 2],
      payload[at + 3],
    ])
  };
  let mut out = Vec::with_capacity(count);
  for i in 0..count {
    let at = 4 + i * 28;
    let width = word(at + 8);
    let height = word(at + 12);
    if width == 0 || height == 0 {
      continue;
    }
    out.push(ScreenRect {
      x: word(at + 16),
      y: word(at + 20),
      width,
      height,
    });
  }
  if out.is_empty() {
    return None;
  }
  Some(out)
}

#[cfg(test)]
mod monitor_tests {
  use super::{parse_monitors_config, ScreenRect};

  fn push_head(v: &mut Vec<u8>, id: u32, surface: u32, w: u32, h: u32, x: u32, y: u32) {
    for n in [id, surface, w, h, x, y, 1] {
      v.extend_from_slice(&n.to_le_bytes());
    }
  }

  #[test]
  fn monitors_config_yields_visible_heads() {
    let mut p = Vec::new();
    p.extend_from_slice(&2u16.to_le_bytes()); // count
    p.extend_from_slice(&2u16.to_le_bytes()); // max_allowed
    push_head(&mut p, 0, 0, 1920, 1080, 0, 0);
    push_head(&mut p, 1, 0, 1280, 1024, 1920, 0);
    assert_eq!(
      parse_monitors_config(&p),
      Some(vec![
        ScreenRect {
          x: 0,
          y: 0,
          width: 1920,
          height: 1080,
        },
        ScreenRect {
          x: 1920,
          y: 0,
          width: 1280,
          height: 1024,
        },
      ])
    );
  }

  #[test]
  fn disabled_heads_are_skipped() {
    let mut p = Vec::new();
    p.extend_from_slice(&2u16.to_le_bytes());
    p.extend_from_slice(&2u16.to_le_bytes());
    push_head(&mut p, 0, 0, 0, 0, 0, 0);
    push_head(&mut p, 1, 0, 800, 600, 0, 0);
    assert_eq!(
      parse_monitors_config(&p),
      Some(vec![ScreenRect {
        x: 0,
        y: 0,
        width: 800,
        height: 600,
      }])
    );
    // An empty or truncated config must not clear the layout.
    assert_eq!(parse_monitors_config(&[]), None);
    assert_eq!(parse_monitors_config(&[1, 0, 1, 0, 0, 0]), None);
  }
}

/// Map the connection editor's image-quality choice onto the wire
/// `image_compression` enum. `None` keeps the server's default.
pub(crate) fn compression_preference(choice: &str) -> Option<u8> {
  match choice {
    // Raw bitmaps: no server-side compression, best fidelity, most traffic.
    "quality" => Some(1),
    // Lossless LZ: smaller than raw without lossy artifacts.
    "balanced" => Some(6),
    // QUIC: lossy but cheap, for slow links.
    "low" => Some(4),
    _ => None,
  }
}

#[cfg(test)]
mod compression_tests {
  use super::{compression_preference, parse_reply_caps};

  #[test]
  fn quality_choices_map_to_the_wire_enum() {
    // Values from spice.proto image_compression.
    assert_eq!(compression_preference("quality"), Some(1)); // OFF
    assert_eq!(compression_preference("balanced"), Some(6)); // LZ
    assert_eq!(compression_preference("low"), Some(4)); // QUIC
    assert_eq!(compression_preference("auto"), None);
    assert_eq!(compression_preference("garbage"), None);
  }

  #[test]
  fn reply_caps_skip_the_common_bitmap() {
    let mut reply = vec![0u8; 178 + 8];
    reply[166..170].copy_from_slice(&1u32.to_le_bytes()); // common words
    reply[170..174].copy_from_slice(&1u32.to_le_bytes()); // channel words
    reply[174..178].copy_from_slice(&178u32.to_le_bytes()); // caps offset
    reply[178..182].copy_from_slice(&(1u32 << 0).to_le_bytes()); // AUTH_SELECTION
    reply[182..186].copy_from_slice(&(1u32 << 6).to_le_bytes()); // PREF_COMPRESSION
    assert_eq!(parse_reply_caps(&reply), vec![1 << 6]);
  }
}

impl SpiceClient {
  pub async fn connect(transport: SpiceTransport, ticket: Option<&str>) -> Result<Self, String> {
    let mut main = Channel::open(&transport, CHANNEL_MAIN, 0, ticket).await?;
    // INIT arrives immediately on the main channel; it carries the mouse mode
    // and tells us the server is ready for channel attachment.
    let (init_type, init_payload) =
      tokio::time::timeout(std::time::Duration::from_secs(10), main.read_msg())
        .await
        .map_err(|_| "SPICE main channel: INIT timed out".to_string())??;
    if init_type != MSG_MAIN_INIT {
      return Err(format!(
        "SPICE main channel: expected INIT, got message {init_type}"
      ));
    }
    let mut c = Cur::new(&init_payload, 0);
    let session_id = c.u32();
    let _display_channels_hint = c.u32();
    let supported_mouse_modes = c.u32();
    let current_mouse_mode = c.u32();
    // VDagent state, carried by the same INIT: whether the guest agent is
    // attached, and the server's send credits for our agent messages.
    let agent_connected = c.u32() != 0;
    let agent_tokens = c.u32();
    // Tell the server the channel set is complete (what every client does on
    // INIT); this is what starts display output.
    main.write_msg(MSGC_MAIN_ATTACH_CHANNELS, &[]).await?;
    // The canvas sends absolute pointer positions. Those are honoured only in
    // client (absolute) mode, so ask for it when the server offers it; the
    // input pump falls back to relative deltas otherwise.
    if supported_mouse_modes & MOUSE_MODE_CLIENT != 0 && current_mouse_mode != MOUSE_MODE_CLIENT {
      // `SpiceMsgcMainMouseModeRequest.mode` is a flags16: exactly two bytes.
      // A u32 here ships two extra bytes that some servers reject.
      main
        .write_msg(
          MSGC_MAIN_MOUSE_MODE_REQUEST,
          &(MOUSE_MODE_CLIENT as u16).to_le_bytes(),
        )
        .await?;
    }
    eprintln!(
      "[spice] main INIT ok, session {session_id}; mouse mode: supported=0x{supported_mouse_modes:x} current={current_mouse_mode}"
    );

    let mut display = Channel::open(&transport, CHANNEL_DISPLAY, session_id, ticket).await?;
    let inputs = Channel::open(&transport, CHANNEL_INPUTS, session_id, ticket).await?;
    // The guest's pointer lives on its own channel, the sound on the playback
    // channel and the optional redirections on theirs. All are optional — a
    // server that refuses them (or a tunnel that cannot open another
    // connection to the SPICE port) must not take the whole console down with
    // it, so they are opened concurrently and under one deadline instead of
    // gating the session one after the other. The VDagent is *not* one of
    // them: it rides the main channel (see `spawn_main_task`).
    let (cursor_channel, playback_channel, webdav_channel, usbredir_channel, smartcard_channel) = tokio::join!(
      open_optional(&transport, CHANNEL_CURSOR, session_id, ticket, "cursor"),
      open_optional(&transport, CHANNEL_PLAYBACK, session_id, ticket, "playback"),
      open_optional(&transport, CHANNEL_WEBDAV, session_id, ticket, "webdav"),
      open_optional(&transport, CHANNEL_USBREDIR, session_id, ticket, "usbredir"),
      open_optional(
        &transport,
        CHANNEL_SMARTCARD,
        session_id,
        ticket,
        "smartcard"
      ),
    );
    // DISPLAY_INIT is what makes the server start streaming, and nothing reads
    // the display socket until the session task starts. Sent before the
    // channels above were opened, the first full repaint could fill the SSH
    // window / socket buffers while we were still opening them — a tunneled
    // open is confirmed only after the jump host's own TCP connect, and a
    // blocked server stops accepting new connections, so the last channel
    // waited forever and the console stayed on "connecting". Announcing the
    // cache parameters last keeps every channel open ahead of the stream.
    //
    // The GLZ dictionary window is declared as **zero**: spice-server only
    // compresses with GLZ while `x * y < window_size`, so a zero window keeps
    // every image on the LZ path, which this client can decode. (The
    // dictionary itself still creates fine — a refused DISPLAY_INIT would kill
    // the channel.)
    {
      let mut p = Vec::with_capacity(14);
      p.push(1u8); // pixmap cache id
      p.extend_from_slice(&(2_621_440i64).to_le_bytes()); // 10 MiB / 4 pixels
      p.push(1u8); // glz dictionary id
      p.extend_from_slice(&0i32.to_le_bytes()); // window 0 → GLZ disabled
      display.write_msg(MSGC_DISPLAY_INIT, &p).await?;
    }

    Ok(Self {
      main: Some(main),
      display,
      inputs: Some(inputs),
      cursor_channel,
      agent_connected,
      agent_tokens,
      playback_channel,
      webdav_channel,
      usbredir_channel,
      smartcard_channel,
      cursor: Arc::new(StdMutex::new(CursorState::default())),
      cursor_notify: Arc::new(Notify::new()),
      pixmap_cache: HashMap::new(),
      cache_order: VecDeque::new(),
      cache_bytes: 0,
      unhandled_msgs: HashSet::new(),
      unhandled_images: HashSet::new(),
      cache_misses: 0,
      last_skip: None,
      width: 0,
      height: 0,
      monitors: Vec::new(),
      monitors_dirty: false,
      streams: HashMap::new(),
      unsupported_codecs: HashSet::new(),
      mouse_mode: Arc::new(AtomicU32::new(current_mouse_mode)),
      last_type: 0,
    })
  }

  /// Hand the main channel to the task that owns the VDagent stream.
  ///
  /// QEMU/libvirt route the guest agent over this channel (PORT channels are
  /// for named `spiceport` chardevs and never carry a vdagent), so clipboard
  /// sync lives here:
  ///
  /// - INIT → `AGENT_START` grants the server its receive window and announces
  ///   our clipboard capabilities.
  /// - `AGENT_CONNECTED` (the agent attached after we connected) repeats that
  ///   handshake; `AGENT_DISCONNECTED` flips the shared flag so paste falls
  ///   back to typing.
  /// - `AGENT_DATA` slices are reassembled into whole VDAgent messages and
  ///   answered; outbound messages are split into 2048-byte frames and only
  ///   sent while the server's `AGENT_TOKEN` credits last.
  pub fn spawn_main_task(
    &mut self,
    grab_rx: tokio::sync::mpsc::UnboundedReceiver<SpicePortMsg>,
    connected: Arc<AtomicBool>,
    sync_master: Arc<AtomicBool>,
    sync_in: Arc<AtomicBool>,
  ) {
    let Some(mut channel) = self.main.take() else {
      return;
    };
    let mode = self.mouse_mode.clone();
    let mut agent = SpiceAgent {
      clipboard: String::new(),
      sync_master,
      sync_in,
    };
    let mut tx = AgentTx::new(self.agent_tokens);
    let mut partial: Vec<u8> = Vec::new();
    let mut have_agent = self.agent_connected;
    let mut grab_rx = grab_rx;
    tokio::spawn(async move {
      if have_agent {
        connected.store(true, Ordering::Relaxed);
        if let Err(e) = agent_start(&mut channel, &mut agent, &mut tx).await {
          eprintln!("[spice] VDagent start failed: {e}");
          return;
        }
      }
      loop {
        tokio::select! {
          msg = channel.read_msg() => {
            let Ok((msg_type, payload)) = msg else {
              eprintln!("[spice] main channel closed");
              break;
            };
            match msg_type {
              MSG_MAIN_MOUSE_MODE => {
                // spice.proto declares both fields as flags16: two u16s, not u32s.
                // Reading them as one u32 yields e.g. 0x10003 for supported 3 /
                // current 1, i.e. a "current" that never equals CLIENT.
                let (supported, current) = parse_mouse_mode(&payload);
                eprintln!("[spice] mouse mode message: supported=0x{supported:x} current={current}");
                mode.store(current, Ordering::Relaxed);
                // A guest reboot can drop the server back to relative mode; ask
                // again so absolute pointer positions keep being honoured.
                if supported & MOUSE_MODE_CLIENT != 0 && current != MOUSE_MODE_CLIENT {
                  let _ = channel
                    .write_msg(
                      MSGC_MAIN_MOUSE_MODE_REQUEST,
                      &(MOUSE_MODE_CLIENT as u16).to_le_bytes(),
                    )
                    .await;
                }
              }
              MSG_MAIN_AGENT_CONNECTED => {
                have_agent = true;
                connected.store(true, Ordering::Relaxed);
                eprintln!("[spice] VDagent connected (main channel)");
                if let Err(e) = agent_start(&mut channel, &mut agent, &mut tx).await {
                  eprintln!("[spice] VDagent re-start failed: {e}");
                  break;
                }
              }
              MSG_MAIN_AGENT_DISCONNECTED => {
                have_agent = false;
                connected.store(false, Ordering::Relaxed);
                partial.clear();
                tx.queue.clear();
                let reason = payload
                  .get(..4)
                  .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
                  .unwrap_or(0);
                eprintln!("[spice] VDagent disconnected (reason {reason})");
              }
              MSG_MAIN_AGENT_TOKEN => {
                if let Some(b) = payload.get(..4) {
                  tx.tokens = tx.tokens.saturating_add(u32::from_le_bytes([b[0], b[1], b[2], b[3]]));
                  if let Err(e) = tx.flush(&mut channel).await {
                    eprintln!("[spice] VDagent token flush failed: {e}");
                    break;
                  }
                }
              }
              MSG_MAIN_AGENT_DATA => {
                partial.extend_from_slice(&payload);
                for message in take_agent_messages(&mut partial) {
                  match agent.handle_agent(&message).await {
                    Ok(replies) => {
                      for reply in replies {
                        tx.enqueue(reply);
                      }
                    }
                    Err(e) => eprintln!("[spice] VDagent message failed: {e}"),
                  }
                }
                if let Err(e) = tx.flush(&mut channel).await {
                  eprintln!("[spice] VDagent send failed: {e}");
                  break;
                }
              }
              _ => {}
            }
          }
          Some(msg) = grab_rx.recv() => {
            // A clipboard announcement is only useful while the agent is
            // attached; queueing it otherwise would grow without a consumer.
            if have_agent {
              let SpicePortMsg::Grab { text } = msg;
              tx.enqueue(agent.grab(&text));
              if let Err(e) = tx.flush(&mut channel).await {
                eprintln!("[spice] VDagent grab failed: {e}");
                break;
              }
            }
          }
        }
      }
    });
  }

  /// Read the cursor channel in its own task. It only carries the pointer
  /// shape and position, and the display loop must not block on it.
  ///
  /// The guest's "hide the pointer" (CURSOR_HIDE, `visible = 0` in INIT/SET)
  /// is deliberately ignored: login managers hide the pointer over password
  /// fields, and over a remote console that is exactly when the user needs to
  /// see where they are pointing.
  pub fn spawn_cursor_task(&mut self) {
    let Some(mut channel) = self.cursor_channel.take() else {
      return;
    };
    let state = self.cursor.clone();
    let notify = self.cursor_notify.clone();
    tokio::spawn(async move {
      let mut seen = 0u32;
      while let Ok((msg_type, payload)) = channel.read_msg().await {
        seen += 1;
        {
          let mut st = state.lock().unwrap();
          let mut c = Cur::new(&payload, 0);
          match msg_type {
            MSG_CURSOR_INIT => {
              st.x = c.i16() as i32;
              st.y = c.i16() as i32;
              let _trail_length = c.u16();
              let _trail_frequency = c.u16();
              let _visible = c.u8();
              st.pos_known = true;
              st.pos_seq += 1;
              parse_cursor(&mut c, &mut st);
            }
            MSG_CURSOR_SET => {
              st.x = c.i16() as i32;
              st.y = c.i16() as i32;
              let _visible = c.u8();
              st.pos_known = true;
              st.pos_seq += 1;
              parse_cursor(&mut c, &mut st);
            }
            MSG_CURSOR_MOVE => {
              st.x = c.i16() as i32;
              st.y = c.i16() as i32;
              st.pos_known = true;
              st.pos_seq += 1;
            }
            MSG_CURSOR_HIDE => {
              // Ignored on purpose — see the doc comment above.
            }
            MSG_CURSOR_RESET | MSG_CURSOR_INVALIDATE_ALL => st.cache.clear(),
            MSG_CURSOR_INVALIDATE_ONE => {
              let id = c.u64();
              st.cache.remove(&id);
            }
            _ => {}
          }
          if seen <= 6 || msg_type == MSG_CURSOR_HIDE {
            eprintln!(
              "[spice] cursor msg {msg_type} → pos=({},{}) shape={}",
              st.x,
              st.y,
              st.image.is_some()
            );
          }
        }
        notify.notify_one();
      }
      eprintln!("[spice] cursor channel closed");
    });
  }

  /// Shared pointer state, for the frontend's overlay: the canvas draws the
  /// pointer itself, so frame updates carry screen content only.
  pub(crate) fn cursor_handle(&self) -> Arc<StdMutex<CursorState>> {
    self.cursor.clone()
  }

  /// Hand the playback channel (audio) to its own task.
  pub(crate) fn take_playback_channel(&mut self) -> Option<Channel> {
    self.playback_channel.take()
  }

  /// Hand the webdav channel (shared folder) to its own task.
  pub(crate) fn take_webdav_channel(&mut self) -> Option<Channel> {
    self.webdav_channel.take()
  }

  /// Hand the usbredir channel (USB redirection) to its own task.
  pub(crate) fn take_usbredir_channel(&mut self) -> Option<Channel> {
    self.usbredir_channel.take()
  }

  /// Hand the smartcard channel (VSC redirection) to its own task.
  pub(crate) fn take_smartcard_channel(&mut self) -> Option<Channel> {
    self.smartcard_channel.take()
  }

  /// The head layout changed since the caller's last check. The session loop
  /// mirrors it into shared state so the canvas can offer a screen picker.
  pub fn take_monitors(&mut self) -> Option<Vec<ScreenRect>> {
    if !self.monitors_dirty {
      return None;
    }
    self.monitors_dirty = false;
    Some(self.monitors.clone())
  }

  /// Ask the server to use `compression` for image updates (`spice.proto`
  /// `image_compression`: OFF = 1, QUIC = 4, LZ = 6). Refused when the server
  /// did not advertise the capability — an unknown client message is not worth
  /// risking on an older server.
  pub async fn set_preferred_compression(&mut self, compression: u8) -> Result<(), String> {
    if !self.display.has_cap(DISPLAY_CAP_PREF_COMPRESSION) {
      return Err("server does not support preferred image compression".to_string());
    }
    self
      .display
      .write_msg(MSGC_DISPLAY_PREFERRED_COMPRESSION, &[compression])
      .await
  }

  /// Keep one image for later `FROM_CACHE` references, within the cache size we
  /// advertised in `DISPLAY_INIT`.
  fn cache_image(&mut self, id: u64, bmp: Bitmap) {
    const MAX_BYTES: usize = 8 * 1024 * 1024;
    const MAX_ENTRIES: usize = 256;
    let bytes = |b: &Bitmap| b.rgba.len() + b.indexed.len() + b.palette.len() * 4;
    let size = bytes(&bmp);
    if size > MAX_BYTES {
      return;
    }
    match self.pixmap_cache.insert(id, bmp) {
      Some(old) => self.cache_bytes -= bytes(&old),
      None => self.cache_order.push_back(id),
    }
    self.cache_bytes += size;
    while self.cache_bytes > MAX_BYTES || self.pixmap_cache.len() > MAX_ENTRIES {
      let Some(victim) = self.cache_order.pop_front() else {
        break;
      };
      if let Some(b) = self.pixmap_cache.remove(&victim) {
        self.cache_bytes -= bytes(&b);
      }
    }
  }

  /// Cache an image when the server asked for it. An id that is already cached
  /// is only replaced when `CACHE_REPLACE_ME` says so.
  fn maybe_cache_image(&mut self, meta: &ImageMeta, bmp: Bitmap) {
    if meta.flags & IMAGE_FLAGS_CACHE_ME == 0 {
      return;
    }
    if meta.flags & IMAGE_FLAGS_CACHE_REPLACE_ME == 0 && self.pixmap_cache.contains_key(&meta.id) {
      return;
    }
    self.cache_image(meta.id, bmp);
  }

  /// Draw one parsed image into `dst`, resolving `FROM_CACHE` references
  /// against our pixmap cache. `src_area` crops the image (DRAW_COPY); `None`
  /// draws all of it.
  fn draw_image(
    &mut self,
    frame: &mut FullFrame,
    dst: &Rect,
    src_area: Option<Rect>,
    img: &ParsedImage,
  ) {
    let bmp = match img {
      ParsedImage::Bitmap(bmp) => Some(bmp),
      ParsedImage::FromCache(id) => match self.pixmap_cache.get(id) {
        Some(bmp) => Some(bmp),
        None => {
          let note = format!("pixmap cache miss for image {id} — nothing drawn for it");
          if self.cache_misses < 5 {
            self.cache_misses += 1;
            eprintln!("[spice] {note}");
          }
          self.last_skip = Some(note);
          None
        }
      },
      _ => None,
    };
    let Some(bmp) = bmp else {
      return;
    };
    let src = src_area.unwrap_or(Rect {
      left: 0,
      top: 0,
      right: bmp.width as i32,
      bottom: bmp.height as i32,
    });
    blit_bitmap(frame, dst, &src, bmp);
  }

  /// Note an image type we cannot decode, once per type.
  fn note_unhandled_image(&mut self, img: &ParsedImage, meta: &ImageMeta) {
    if !matches!(img, ParsedImage::Other) {
      return;
    }
    // Always recorded (not only once per type): the canvas shows it, and the
    // whole point is that a picture which stops updating names its own reason.
    let note = match meta.fmt {
      Some(fmt) => format!(
        "image type {} (bitmap format {fmt}) in message {} is not decoded — its pixels are skipped",
        meta.img_type, self.last_type
      ),
      None => format!(
        "image type {} in message {} is not decoded — its pixels are skipped",
        meta.img_type, self.last_type
      ),
    };
    if self.unhandled_images.insert(meta.img_type) {
      eprintln!("[spice] {note}");
    }
    self.last_skip = Some(note);
  }

  /// Note a display opcode we do not decode, once per opcode.
  fn note_unhandled_msg(&mut self, msg_type: u16) {
    let note = format!("display message {msg_type} is not decoded — its pixels are skipped");
    if self.unhandled_msgs.insert(msg_type) {
      eprintln!("[spice] {note}");
    }
    self.last_skip = Some(note);
  }

  /// Take the last "pixels were skipped" reason, if any. Drained by the session
  /// loop into the tab's diagnostics (shown on the canvas while it is not
  /// repainting).
  pub fn take_skip_note(&mut self) -> Option<String> {
    self.last_skip.take()
  }

  pub fn last_msg_type(&self) -> u16 {
    self.last_type
  }

  pub fn width(&self) -> u32 {
    self.width
  }
  pub fn height(&self) -> u32 {
    self.height
  }

  /// Read and apply one display-channel message. Returns the rectangle of the
  /// framebuffer it touched (None when nothing was painted), so the session
  /// loop can publish only what changed.
  pub async fn poll_display(
    &mut self,
    frame: &mut FullFrame,
  ) -> Result<Option<UpdateRect>, String> {
    // Drain main-channel chatter opportunistically is NOT done here: reading
    // two sockets in one select would risk cancelling mid-message.
    let (msg_type, payload) = self.display.read_msg().await?;
    self.last_type = msg_type;
    let mut touched: Option<Rect> = None;
    let paint = |touched: &mut Option<Rect>, targets: Vec<Rect>| {
      for t in targets {
        touch_rect(touched, t);
      }
    };
    match msg_type {
      MSG_DISPLAY_MODE => {
        let mut c = Cur::new(&payload, 0);
        let w = c.u32();
        let h = c.u32();
        let _bits = c.u32();
        self.ensure_surface(frame, w, h);
        return Ok(Some(whole_update(frame)));
      }
      MSG_DISPLAY_SURFACE_CREATE => {
        let mut c = Cur::new(&payload, 0);
        let surface_id = c.u32();
        let w = c.u32();
        let h = c.u32();
        let _format = c.u32();
        let _flags = c.u32();
        if surface_id == 0 {
          self.ensure_surface(frame, w, h);
          return Ok(Some(whole_update(frame)));
        }
        return Ok(None);
      }
      MSG_DISPLAY_SURFACE_DESTROY => return Ok(None),
      MSG_DISPLAY_MONITORS_CONFIG => {
        if let Some(screens) = parse_monitors_config(&payload) {
          self.monitors = screens;
          self.monitors_dirty = true;
        }
        return Ok(None);
      }
      MSG_DISPLAY_INVAL_ALL_PIXMAPS => {
        self.pixmap_cache.clear();
        self.cache_order.clear();
        self.cache_bytes = 0;
        return Ok(None);
      }
      MSG_DISPLAY_MARK => return Ok(None),
      MSG_DISPLAY_RESET => {
        self.streams.clear();
        return Ok(None);
      }
      MSG_DISPLAY_COPY_BITS => {
        let mut c = Cur::new(&payload, 0);
        let base = parse_base(&mut c);
        if base.surface_id != 0 {
          return Ok(None);
        }
        let src_x = c.i32();
        let src_y = c.i32();
        for t in base.targets() {
          // Clipping the destination moves the source with it.
          copy_surface_rect(
            frame,
            &t,
            src_x + (t.left - base.box_.left),
            src_y + (t.top - base.box_.top),
          );
          touch_rect(&mut touched, t);
        }
      }
      MSG_DISPLAY_DRAW_FILL => {
        let mut c = Cur::new(&payload, 0);
        let base = parse_base(&mut c);
        if base.surface_id != 0 {
          return Ok(None);
        }
        let brush_type = c.u8();
        let color = c.u32();
        let _rop = c.u16();
        let _mask = parse_mask(&mut c);
        if brush_type == BRUSH_TYPE_SOLID {
          let rgba = xrgb_to_rgba(color);
          for t in base.targets() {
            fill_rect(frame, &t, rgba);
            touch_rect(&mut touched, t);
          }
        }
      }
      MSG_DISPLAY_DRAW_OPAQUE => {
        let mut c = Cur::new(&payload, 0);
        let base = parse_base(&mut c);
        if base.surface_id != 0 {
          return Ok(None);
        }
        let img_off = c.u32() as usize;
        let _src_area = c.rect();
        let brush_type = c.u8();
        let color = c.u32();
        let _rop = c.u16();
        let _scale = c.u8();
        let _mask = parse_mask(&mut c);
        let img = if img_off != 0 {
          parse_image(&payload, img_off)
        } else {
          None
        };
        for t in base.targets() {
          if brush_type == BRUSH_TYPE_SOLID {
            fill_rect(frame, &t, xrgb_to_rgba(color));
          }
          if let Some((img, _)) = &img {
            self.draw_image(frame, &t, None, img);
          }
          touch_rect(&mut touched, t);
        }
        if let Some((img, meta)) = img {
          self.note_unhandled_image(&img, &meta);
          if let ParsedImage::Bitmap(bmp) = img {
            self.maybe_cache_image(&meta, bmp);
          }
        }
      }
      MSG_DISPLAY_DRAW_COPY => {
        let mut c = Cur::new(&payload, 0);
        let base = parse_base(&mut c);
        if base.surface_id != 0 {
          return Ok(None);
        }
        let img_off = c.u32() as usize;
        let src_area = c.rect();
        let _rop = c.u16();
        let _scale = c.u8();
        let _mask = parse_mask(&mut c);
        if img_off != 0 {
          if let Some((img, meta)) = parse_image(&payload, img_off) {
            for t in base.targets() {
              let dx = t.left - base.box_.left;
              let dy = t.top - base.box_.top;
              match &img {
                ParsedImage::Bitmap(_) | ParsedImage::FromCache(_) => {
                  let src = Rect {
                    left: src_area.left + dx,
                    top: src_area.top + dy,
                    right: src_area.left + dx + t.w(),
                    bottom: src_area.top + dy + t.h(),
                  };
                  self.draw_image(frame, &t, Some(src), &img);
                }
                // A copy whose source is the primary surface: this is how QXL
                // scrolls a console, so dropping it leaves every old line on
                // screen underneath the new ones.
                ParsedImage::Surface(id) if *id == 0 => {
                  copy_surface_rect(frame, &t, src_area.left + dx, src_area.top + dy);
                }
                _ => {}
              }
              touch_rect(&mut touched, t);
            }
            self.note_unhandled_image(&img, &meta);
            if let ParsedImage::Bitmap(bmp) = img {
              self.maybe_cache_image(&meta, bmp);
            }
          }
        }
      }
      // Not decoded: painting the source unmodified would put wrong pixels
      // where the ROP decides the result.
      MSG_DISPLAY_DRAW_BLEND => {
        self.note_unhandled_msg(msg_type);
        return Ok(None);
      }
      MSG_DISPLAY_DRAW_BLACKNESS => {
        let mut c = Cur::new(&payload, 0);
        let base = parse_base(&mut c);
        let _mask = parse_mask(&mut c);
        if base.surface_id == 0 {
          for t in base.targets() {
            fill_rect(frame, &t, [0, 0, 0, 255]);
            touch_rect(&mut touched, t);
          }
        }
      }
      MSG_DISPLAY_DRAW_WHITENESS => {
        let mut c = Cur::new(&payload, 0);
        let base = parse_base(&mut c);
        let _mask = parse_mask(&mut c);
        if base.surface_id == 0 {
          for t in base.targets() {
            fill_rect(frame, &t, [255, 255, 255, 255]);
            touch_rect(&mut touched, t);
          }
        }
      }
      MSG_DISPLAY_DRAW_INVERS => {
        let mut c = Cur::new(&payload, 0);
        let base = parse_base(&mut c);
        let _mask = parse_mask(&mut c);
        if base.surface_id == 0 {
          for t in base.targets() {
            invert_rect(frame, &t);
            touch_rect(&mut touched, t);
          }
        }
      }
      MSG_DISPLAY_DRAW_TEXT => {
        let mut c = Cur::new(&payload, 0);
        let base = parse_base(&mut c);
        if base.surface_id != 0 {
          return Ok(None);
        }
        let targets = base.targets();
        draw_text(frame, &payload, &mut c, &targets);
        paint(&mut touched, targets);
      }
      MSG_DISPLAY_STREAM_CREATE => {
        if let Some((id, stream)) = parse_stream_create(&payload) {
          let decoder = make_stream_decoder(stream.codec);
          if matches!(decoder, StreamDecoder::Unsupported)
            && self.unsupported_codecs.insert(stream.codec)
          {
            let note = format!(
              "video stream codec {} is not supported — its frames are skipped",
              stream.codec
            );
            eprintln!("[spice] {note}");
            self.last_skip = Some(note);
          }
          self.streams.insert(
            id,
            ActiveStream {
              meta: stream,
              decoder,
            },
          );
        }
        return Ok(None);
      }
      MSG_DISPLAY_STREAM_DATA => {
        if payload.len() < 12 {
          return Ok(None);
        }
        let id = u32::from_le_bytes(payload[0..4].try_into().unwrap());
        let size = u32::from_le_bytes(payload[8..12].try_into().unwrap()) as usize;
        let end = 12usize.saturating_add(size);
        if size > 16 * 1024 * 1024 || payload.len() < end {
          return Ok(None);
        }
        return Ok(self.stream_frame(frame, id, &payload[12..end], None));
      }
      MSG_DISPLAY_STREAM_DATA_SIZED => {
        // id, mm_time, width, height, dest, data_size, data
        if payload.len() < 36 {
          return Ok(None);
        }
        let id = u32::from_le_bytes(payload[0..4].try_into().unwrap());
        let width = u32::from_le_bytes(payload[8..12].try_into().unwrap());
        let height = u32::from_le_bytes(payload[12..16].try_into().unwrap());
        let dest = Rect {
          top: i32::from_le_bytes(payload[16..20].try_into().unwrap()),
          left: i32::from_le_bytes(payload[20..24].try_into().unwrap()),
          bottom: i32::from_le_bytes(payload[24..28].try_into().unwrap()),
          right: i32::from_le_bytes(payload[28..32].try_into().unwrap()),
        };
        let size = u32::from_le_bytes(payload[32..36].try_into().unwrap()) as usize;
        let end = 36usize.saturating_add(size);
        if size > 16 * 1024 * 1024 || payload.len() < end {
          return Ok(None);
        }
        return Ok(self.stream_frame(frame, id, &payload[36..end], Some((width, height, dest))));
      }
      MSG_DISPLAY_STREAM_CLIP => {
        let mut c = Cur::new(&payload, 0);
        let id = c.u32();
        let clip = parse_clip(&mut c);
        if let Some(active) = self.streams.get_mut(&id) {
          active.meta.clip = clip;
        }
        return Ok(None);
      }
      MSG_DISPLAY_STREAM_DESTROY => {
        if payload.len() >= 4 {
          let id = u32::from_le_bytes(payload[0..4].try_into().unwrap());
          self.streams.remove(&id);
        }
        return Ok(None);
      }
      MSG_DISPLAY_STREAM_DESTROY_ALL => {
        self.streams.clear();
        return Ok(None);
      }
      // Unsupported/uninteresting display messages (rop3, stroke, composite,
      // invalidation, …) are fully consumed and ignored.
      _ => {
        // Anything that paints is worth naming: a desktop that repaints with an
        // op we skip leaves stale pixels on screen.
        if msg_type >= 300 {
          self.note_unhandled_msg(msg_type);
        }
        return Ok(None);
      }
    }
    Ok(clipped_update(touched, frame))
  }

  /// Decode one stream frame and paint it at the stream's destination.
  fn stream_frame(
    &mut self,
    frame: &mut FullFrame,
    id: u32,
    data: &[u8],
    sized: Option<(u32, u32, Rect)>,
  ) -> Option<UpdateRect> {
    let outcome = {
      let Some(active) = self.streams.get_mut(&id) else {
        return None;
      };
      if let Some((width, height, dest)) = sized {
        active.meta.width = width;
        active.meta.height = height;
        active.meta.dest = dest;
      }
      let meta = active.meta.clone();
      decode_stream_frame(&mut active.decoder, data)
        .map(|decoded| decoded.map(|(width, height, rgba)| (meta, width, height, rgba)))
    };
    match outcome {
      Ok(Some((meta, width, height, rgba))) => {
        clipped_update(paint_stream(frame, &meta, width, height, &rgba), frame)
      }
      Ok(None) => None,
      Err(e) => {
        self.last_skip = Some(e);
        None
      }
    }
  }

  fn ensure_surface(&mut self, frame: &mut FullFrame, w: u32, h: u32) {
    if self.width == w && self.height == h {
      return;
    }
    self.width = w;
    self.height = h;
    *frame = FullFrame::blank(w, h);
  }

  pub fn mouse_mode(&self) -> u32 {
    self.mouse_mode.load(Ordering::Relaxed)
  }

  /// Whether MAIN_INIT reported the guest's VDagent as attached. Updated live
  /// by the main-channel task through the shared `agent_available` flag.
  pub fn agent_connected(&self) -> bool {
    self.agent_connected
  }
}

/// Write half: keyboard/mouse events on the inputs channel.
///
/// Like the RFB client, display reads on [`SpiceClient`] are NOT
/// cancellation-safe — input writes live here, in their own task, so a mouse
/// move can never cancel a frame read mid-message.
pub struct SpiceWriter {
  inputs: Channel,
  buttons: u16,
  /// Negotiated pointer mode, shared with the main-channel drain.
  mouse_mode: Arc<AtomicU32>,
  /// The guest's pointer position, as the cursor channel reports it: the
  /// reference point for the relative-mode feedback loop.
  cursor: Arc<StdMutex<CursorState>>,
  /// Woken on every cursor-channel update so the pump can keep steering.
  cursor_notify: Arc<Notify>,
  /// Last host target (framebuffer pixels) the frontend asked for.
  last_target: Option<(i32, i32)>,
  /// Last mode we acted on (for the one-line-per-transition diagnostics).
  acted_mode: u32,
  /// Sent pointer samples, for the first-few diagnostics.
  pos_sent: u32,
}

impl SpiceClient {
  /// Split the session: display reads stay on the client, input writes move
  /// to the returned writer.
  pub fn into_parts(mut self) -> (SpiceClient, SpiceWriter) {
    let inputs = self
      .inputs
      .take()
      .expect("into_parts called twice on a SPICE client");
    let mouse_mode = self.mouse_mode.clone();
    let cursor = self.cursor.clone();
    let cursor_notify = self.cursor_notify.clone();
    (
      self,
      SpiceWriter {
        inputs,
        buttons: 0,
        mouse_mode,
        cursor,
        cursor_notify,
        last_target: None,
        acted_mode: u32::MAX,
        pos_sent: 0,
      },
    )
  }
}

impl SpiceWriter {
  /// Send one key event. `code` is a PC set-1 scancode whose extended keys
  /// carry `0x100` (the same convention as `SpiceInputsChannel` in spice-gtk).
  ///
  /// The wire `code` is NOT the raw value: spice-gtk's `spice_make_scancode`
  /// folds the pressed/released bit into it (`| 0x80` when released) and turns
  /// extended keys into their two-byte `0xe0 xx` PS/2 sequence, byte-swapped
  /// into a little-endian u16. Sending the plain scancode for both messages
  /// makes the guest see every keyup as another keydown — which is how a
  /// single Enter ends up as an endlessly re-printed `login:`.
  pub async fn send_key(&mut self, code: u32, down: bool) -> Result<(), String> {
    let msg = if down {
      MSGC_INPUTS_KEY_DOWN
    } else {
      MSGC_INPUTS_KEY_UP
    };
    self
      .inputs
      .write_msg(msg, &encode_scancode(code, !down).to_le_bytes())
      .await
  }

  /// Release the modifier keys the host user may still be holding.
  ///
  /// Both Ctrl variants are included: only V is intercepted in the paste
  /// shortcut, so whichever Ctrl the user pressed is down in the guest.
  async fn release_modifiers(&mut self) -> Result<(), String> {
    for modifier in [0x1du32, 0x11d, 0x2a, 0x38] {
      self.send_key(modifier, false).await?;
    }
    Ok(())
  }

  /// Type a string as a burst of key events (the no-agent paste fallback). Each
  /// character is translated with [`char_to_scancode`] (US layout); shifted
  /// characters get an explicit Shift press/release around them, and characters
  /// with no mapping are skipped silently.
  pub async fn type_text(&mut self, text: &str) -> Result<(), String> {
    const SHIFT: u32 = 0x2a;
    // The canvas fires the paste on the modifier's keyup, so the guest should
    // already have Ctrl released. This release + settle is the safety net for
    // the other order (the paste command overtaking that keyup through the
    // IPC): without it the first characters arrive as Ctrl+L / Ctrl+S and only
    // the tail of the text appears.
    self.release_modifiers().await?;
    tokio::time::sleep(std::time::Duration::from_millis(60)).await;
    let mut skipped = 0usize;
    for ch in text.chars() {
      let Some((code, shift)) = char_to_scancode(ch) else {
        skipped += 1;
        continue;
      };
      if shift {
        self.send_key(SHIFT, true).await?;
      }
      self.send_key(code, true).await?;
      self.send_key(code, false).await?;
      if shift {
        self.send_key(SHIFT, false).await?;
      }
      // A real keyboard cannot emit a key every few microseconds; spacing the
      // synthetic events gives a slow guest (installer, loaded VM, emulated
      // PS/2 controller) a chance to consume each one instead of coalescing or
      // dropping it. A 6-character password costs ~50 ms — invisible next to the
      // clipboard read that precedes it.
      tokio::time::sleep(std::time::Duration::from_millis(8)).await;
    }
    if skipped > 0 {
      eprintln!(
        "[spice] {skipped} of {} character(s) were skipped: the typing fallback only covers \
         US-layout ASCII (install spice-vdagent in the guest for real clipboard support)",
        text.chars().count()
      );
    }
    // Always logged (no text, only counts): when nothing shows up in the guest
    // this line is the difference between "the client never sent it" and "the
    // guest is not accepting keyboard input at all".
    eprintln!(
      "[spice] typed {} char(s) as key events — keyboard input goes out on the same \
       channel as Ctrl+V",
      text.chars().count() - skipped
    );
    Ok(())
  }

  /// Read and answer one message the server sent on the inputs channel
  /// (SET_ACK / PING, plus INIT, KEY_MODIFIERS and MOUSE_MOTION_ACK, which we
  /// ignore). The inputs socket is otherwise never read, and an unread socket
  /// eventually blocks the server's inputs thread — which is what stops it
  /// consuming our key events.
  pub async fn read_and_handle(&mut self) -> Result<(), String> {
    let (msg_type, payload) = self.inputs.read_one().await?;
    self.inputs.msg_count += 1;
    let common = self.inputs.answer_common(msg_type, &payload).await?;
    self.inputs.maybe_ack().await?;
    if !common && msg_type == MSG_INPUTS_KEY_MODIFIERS {
      // The guest telling us the modifier state it now holds is the only direct
      // evidence that our key events were applied. Typing plain letters does not
      // produce one, but pressing Shift (or any modifier) does — which is what
      // makes "no input" vs "no echo" separable from the log.
      let modifiers = if payload.len() >= 2 {
        u16::from_le_bytes([payload[0], payload[1]])
      } else {
        0
      };
      eprintln!("[spice] guest key modifiers=0x{modifiers:04x} (input reached the guest)");
    }
    Ok(())
  }

  pub async fn send_mouse_position(&mut self, x: u32, y: u32) -> Result<(), String> {
    let mode = self.mouse_mode.load(Ordering::Relaxed);
    if mode != self.acted_mode {
      self.acted_mode = mode;
      // A mode change invalidates the guest-position reference.
      self.last_target = None;
      eprintln!(
        "[spice] mouse mode is {} — sending {} positions",
        if mode == MOUSE_MODE_CLIENT {
          "client"
        } else {
          "server"
        },
        if mode == MOUSE_MODE_CLIENT {
          "absolute"
        } else {
          "relative"
        },
      );
    }
    if mode == MOUSE_MODE_CLIENT {
      if self.pos_sent < 5 {
        self.pos_sent += 1;
        eprintln!("[spice] mouse send #{} absolute x={x} y={y}", self.pos_sent);
      }
      let mut p = Vec::with_capacity(11);
      p.extend_from_slice(&x.to_le_bytes());
      p.extend_from_slice(&y.to_le_bytes());
      p.extend_from_slice(&self.buttons.to_le_bytes());
      p.push(0); // display id
      return self.inputs.write_msg(MSGC_INPUTS_MOUSE_POSITION, &p).await;
    }
    // Server (relative) mode: absolute positions are dropped by the server.
    // Steer the guest pointer toward the target with a closed loop instead —
    // the guest cursor position comes back on the cursor channel, so each step
    // closes part of the remaining error and the pointer tracks the host mouse.
    self.last_target = Some((x as i32, y as i32));
    if self.pos_sent < 5 {
      self.pos_sent += 1;
      let st = self.cursor.lock().unwrap();
      eprintln!(
        "[spice] mouse send #{} target=({x},{y}) guest=({},{}) pos_known={}",
        self.pos_sent, st.x, st.y, st.pos_known
      );
    }
    self.step_toward_target().await
  }

  /// Compute one corrective relative step toward the last host target. `None`
  /// when there is nothing to send: no target yet, the guest position is still
  /// unknown, or the remaining error is inside the dead zone.
  fn correction_step(&self) -> Option<(i32, i32)> {
    // Gain below 1: the guest applies its own pointer acceleration to these
    // deltas, and a full-error step could overshoot and oscillate forever.
    const GAIN_NUM: i32 = 2;
    const GAIN_DEN: i32 = 5;
    const MAX_STEP: i32 = 80;
    const DEAD_ZONE: i32 = 3;
    let (tx, ty) = self.last_target?;
    let st = self.cursor.lock().unwrap();
    if !st.pos_known {
      return None;
    }
    let ex = tx - st.x;
    let ey = ty - st.y;
    drop(st);
    if ex.abs() <= DEAD_ZONE && ey.abs() <= DEAD_ZONE {
      return None;
    }
    let mut dx = ex * GAIN_NUM / GAIN_DEN;
    let mut dy = ey * GAIN_NUM / GAIN_DEN;
    if dx.abs() > MAX_STEP {
      dx = MAX_STEP * dx.signum();
    }
    if dy.abs() > MAX_STEP {
      dy = MAX_STEP * dy.signum();
    }
    Some((dx, dy))
  }

  /// Send one corrective step. The input pump calls this on every cursor
  /// update, so the pointer keeps converging even while the host mouse is
  /// still — the loop ends by itself once the error is inside the dead zone.
  pub async fn step_toward_target(&mut self) -> Result<(), String> {
    let Some((dx, dy)) = self.correction_step() else {
      return Ok(());
    };
    let mut p = Vec::with_capacity(10);
    p.extend_from_slice(&dx.to_le_bytes());
    p.extend_from_slice(&dy.to_le_bytes());
    p.extend_from_slice(&self.buttons.to_le_bytes());
    self.inputs.write_msg(MSGC_INPUTS_MOUSE_MOTION, &p).await
  }

  /// Notify handle for the pump's select loop.
  pub fn cursor_notify_handle(&self) -> Arc<Notify> {
    self.cursor_notify.clone()
  }

  pub async fn send_mouse_button(&mut self, button: u8, down: bool) -> Result<(), String> {
    // The frontend numbers buttons 0..4 (left, middle, right, wheel up, wheel
    // down). `buttons_state` carries the *mask* bits (1, 2, 4, 8, 16), while
    // the message's `button` field carries the *id* (LEFT=1 … DOWN=5) — a raw
    // 0 there is SPICE_MOUSE_BUTTON_INVALID and the server drops the click.
    let bit = match button {
      0 => 1u16,
      1 => 2u16,
      2 => 4u16,
      3 => 8u16,
      4 => 16u16,
      _ => 0,
    };
    let id = match button {
      0 => 1u8,
      1 => 2u8,
      2 => 3u8,
      3 => 4u8,
      4 => 5u8,
      _ => 0,
    };
    if down {
      self.buttons |= bit;
    } else {
      self.buttons &= !bit;
    }
    let mut p = Vec::with_capacity(4);
    p.push(id);
    p.extend_from_slice(&self.buttons.to_le_bytes());
    p.push(0); // display id
    let msg = if down {
      MSGC_INPUTS_MOUSE_PRESS
    } else {
      MSGC_INPUTS_MOUSE_RELEASE
    };
    self.inputs.write_msg(msg, &p).await
  }
}

// ---------------------------------------------------------------------------
// VDagent (clipboard over the main channel)
// ---------------------------------------------------------------------------

/// Protocol half of the VDagent stream. The transport (main channel, tokens,
/// framing) lives in [`SpiceClient::spawn_main_task`]; this struct owns the
/// host clipboard text and answers the guest's requests.
pub struct SpiceAgent {
  /// Cached host clipboard text (UTF-8), announced to the guest on demand.
  pub(crate) clipboard: String,
  /// Clipboard sync switches (Settings → Security, shared with VNC):
  /// `sync_master` gates everything, `sync_in` the remote → host direction.
  /// Read per incoming message: while either is off, guest copies are not
  /// written to the host clipboard and the guest is not answered with the
  /// host text. An explicit paste still caches its text through `grab` and is
  /// answered.
  pub(crate) sync_master: Arc<AtomicBool>,
  pub(crate) sync_in: Arc<AtomicBool>,
}

impl SpiceAgent {
  /// Announce the clipboard capabilities the guest should use. `request = 1`
  /// asks the agent to announce its own set back.
  pub(crate) fn announce_caps(&self) -> Vec<u8> {
    let caps =
      VD_AGENT_CAP_CLIPBOARD | VD_AGENT_CAP_CLIPBOARD_BY_DEMAND | VD_AGENT_CAP_CLIPBOARD_SELECTION;
    let mut body = Vec::with_capacity(12);
    body.extend_from_slice(&1u32.to_le_bytes()); // request
    body.extend_from_slice(&4u32.to_le_bytes()); // one u32 capability bitmap
    body.extend_from_slice(&caps.to_le_bytes());
    agent_msg(VD_AGENT_ANNOUNCE_CAPABILITIES, 0, &body)
  }

  /// Cache a new host clipboard and produce the client-side GRAB. The guest
  /// only asks for the text when something pastes, so the data itself stays
  /// here until then.
  pub(crate) fn grab(&mut self, text: &str) -> Vec<u8> {
    eprintln!(
      "[spice] clipboard grab announced ({} chars, {} bytes) — the guest asked for data only if it pastes",
      text.chars().count(),
      text.len()
    );
    self.clipboard.clear();
    self.clipboard.push_str(text);
    let mut body = Vec::with_capacity(8);
    body.extend_from_slice(&CLIPBOARD_SELECTION_CLIPBOARD.to_le_bytes());
    body.extend_from_slice(&CLIPBOARD_UTF8_TEXT.to_le_bytes());
    agent_msg(VD_AGENT_CLIPBOARD_GRAB, 0, &body)
  }

  /// Parse one VDAgent message and return the agent messages to send back.
  ///
  /// Both clipboard directions live here:
  ///
  /// - `REQUEST`: the guest wants the text we announced, so reply with the
  ///   host clipboard (host → guest paste).
  /// - `GRAB`: the guest copied something. Ask for the UTF-8 text; the answer
  ///   arrives as `DATA` and is written to the host clipboard (guest → host).
  async fn handle_agent(&mut self, msg: &[u8]) -> Result<Vec<Vec<u8>>, String> {
    if msg.len() < 20 {
      return Ok(Vec::new());
    }
    let typ = u32::from_le_bytes([msg[4], msg[5], msg[6], msg[7]]);
    let opaque = u64::from_le_bytes([
      msg[8], msg[9], msg[10], msg[11], msg[12], msg[13], msg[14], msg[15],
    ]);
    let size = u32::from_le_bytes([msg[16], msg[17], msg[18], msg[19]]) as usize;
    let data = &msg[20..(20 + size).min(msg.len())];
    match typ {
      VD_AGENT_CLIPBOARD_REQUEST => {
        // Answer only the UTF-8 / clipboard-selection request we advertise.
        if let Some((selection, req_type)) = clipboard_selection_type(data) {
          if selection != CLIPBOARD_SELECTION_CLIPBOARD || req_type != CLIPBOARD_UTF8_TEXT {
            return Ok(Vec::new());
          }
        }
        // A pasted document is capped: the queue would otherwise hold several
        // copies of it while tokens trickle in.
        if self.clipboard.len() > 4 * 1024 * 1024 {
          eprintln!(
            "[spice] clipboard too large to send ({} bytes) — skipped",
            self.clipboard.len()
          );
          return Ok(Vec::new());
        }
        let mut body = Vec::with_capacity(8 + self.clipboard.len());
        body.extend_from_slice(&CLIPBOARD_SELECTION_CLIPBOARD.to_le_bytes());
        body.extend_from_slice(&CLIPBOARD_UTF8_TEXT.to_le_bytes());
        body.extend_from_slice(self.clipboard.as_bytes());
        let reply = agent_msg(VD_AGENT_CLIPBOARD_DATA, opaque, &body);
        eprintln!(
          "[spice] guest clipboard request answered ({} bytes) — the paste reached the agent",
          self.clipboard.len()
        );
        Ok(vec![reply])
      }
      VD_AGENT_CLIPBOARD_GRAB => {
        // Sync off: do not pull the guest's copy — it could not be written to
        // the host clipboard anyway.
        if !self.sync_master.load(Ordering::Relaxed) || !self.sync_in.load(Ordering::Relaxed) {
          return Ok(Vec::new());
        }
        if !grab_offers_utf8(data) {
          return Ok(Vec::new());
        }
        // Ask for the text; the guest answers with CLIPBOARD_DATA.
        let mut body = Vec::with_capacity(8);
        body.extend_from_slice(&CLIPBOARD_SELECTION_CLIPBOARD.to_le_bytes());
        body.extend_from_slice(&CLIPBOARD_UTF8_TEXT.to_le_bytes());
        eprintln!("[spice] guest copied — requesting the clipboard text");
        Ok(vec![agent_msg(VD_AGENT_CLIPBOARD_REQUEST, 0, &body)])
      }
      VD_AGENT_CLIPBOARD_DATA => {
        let Some(text) = clipboard_text(data) else {
          return Ok(Vec::new());
        };
        // The GRAB above is skipped while sync is off, but a request issued
        // just before the switch flipped can still land here.
        if !self.sync_master.load(Ordering::Relaxed) || !self.sync_in.load(Ordering::Relaxed) {
          return Ok(Vec::new());
        }
        // Empty, or the echo of the host clipboard we just announced (the guest
        // grabs it right back after applying our grab): writing it to the host
        // would only churn the sequence number and can bounce again.
        if text.is_empty() || text == self.clipboard {
          return Ok(Vec::new());
        }
        eprintln!(
          "[spice] guest clipboard received ({} chars) — writing the host clipboard",
          text.chars().count()
        );
        // The write is a blocking Win32 call with retries; keep it off the
        // async workers.
        let _ = tokio::task::spawn_blocking(move || {
          crate::commands::clipboard::write_text_blocking(&text)
        })
        .await;
        Ok(Vec::new())
      }
      _ => Ok(Vec::new()),
    }
  }
}

/// Outbound agent queue. `tokens` are the server's send credits: each
/// `AGENT_DATA` frame spends one, and `AGENT_TOKEN` replenishes them.
struct AgentTx {
  tokens: u32,
  /// One entry per whole VDAgent message, pre-split into ≤2048-byte frames.
  /// Dropping the oldest *whole* message keeps the framing intact.
  queue: VecDeque<VecDeque<Vec<u8>>>,
}

impl AgentTx {
  fn new(tokens: u32) -> Self {
    Self {
      tokens,
      queue: VecDeque::new(),
    }
  }

  fn enqueue(&mut self, message: Vec<u8>) {
    self.queue.push_back(split_agent_message(&message));
    while self.queue.len() > 8 {
      self.queue.pop_front();
    }
  }

  async fn flush(&mut self, channel: &mut Channel) -> Result<(), String> {
    loop {
      if self.tokens == 0 {
        break;
      }
      let Some(front) = self.queue.front_mut() else {
        break;
      };
      let Some(frame) = front.pop_front() else {
        self.queue.pop_front();
        continue;
      };
      channel.write_msg(MSGC_MAIN_AGENT_DATA, &frame).await?;
      self.tokens -= 1;
      if self.queue.front().is_some_and(|f| f.is_empty()) {
        self.queue.pop_front();
      }
    }
    Ok(())
  }
}

/// `AGENT_START` + our capability announcement. The start message itself is
/// not token-counted (it grants the server its window, `~0` like spice-gtk).
async fn agent_start(
  channel: &mut Channel,
  agent: &SpiceAgent,
  tx: &mut AgentTx,
) -> Result<(), String> {
  channel
    .write_msg(MSGC_MAIN_AGENT_START, &u32::MAX.to_le_bytes())
    .await?;
  tx.enqueue(agent.announce_caps());
  tx.flush(channel).await
}

/// Split one VDAgent message into the 2048-byte frames the main channel
/// carries; the receiver reassembles them from the 20-byte header's size.
fn split_agent_message(message: &[u8]) -> VecDeque<Vec<u8>> {
  message
    .chunks(VD_AGENT_MAX_DATA_SIZE)
    .map(|chunk| chunk.to_vec())
    .collect()
}

/// Reassemble whole VDAgent messages from a run of `AGENT_DATA` slices.
fn take_agent_messages(partial: &mut Vec<u8>) -> Vec<Vec<u8>> {
  let mut out = Vec::new();
  loop {
    if partial.len() < 20 {
      break;
    }
    let size = u32::from_le_bytes([partial[16], partial[17], partial[18], partial[19]]) as usize;
    if size > VD_AGENT_MAX_MESSAGE {
      // A corrupt length would otherwise stall the stream forever.
      partial.clear();
      break;
    }
    let total = 20 + size;
    if partial.len() < total {
      break;
    }
    out.push(partial.drain(..total).collect());
  }
  out
}

/// `(selection, type)` — the first two u32 of a clipboard request/answer body.
fn clipboard_selection_type(payload: &[u8]) -> Option<(u32, u32)> {
  if payload.len() < 8 {
    return None;
  }
  Some((
    u32::from_le_bytes([payload[0], payload[1], payload[2], payload[3]]),
    u32::from_le_bytes([payload[4], payload[5], payload[6], payload[7]]),
  ))
}

/// A GRAB body is `selection` followed by one or more offered types (u32s), so
/// anything UTF-8-capable triggers a request even when it is not listed first.
fn grab_offers_utf8(payload: &[u8]) -> bool {
  if payload.len() < 8 {
    return false;
  }
  let selection = u32::from_le_bytes([payload[0], payload[1], payload[2], payload[3]]);
  if selection != CLIPBOARD_SELECTION_CLIPBOARD {
    return false;
  }
  payload[4..]
    .chunks_exact(4)
    .any(|t| u32::from_le_bytes([t[0], t[1], t[2], t[3]]) == CLIPBOARD_UTF8_TEXT)
}

/// Decode a `CLIPBOARD_DATA` body: `selection`, `type`, then the UTF-8 bytes.
fn clipboard_text(payload: &[u8]) -> Option<String> {
  let (selection, ctype) = clipboard_selection_type(payload)?;
  if selection != CLIPBOARD_SELECTION_CLIPBOARD || ctype != CLIPBOARD_UTF8_TEXT {
    return None;
  }
  Some(String::from_utf8_lossy(&payload[8..]).into_owned())
}

/// Build one VDAgent message: 20-byte header + payload.
fn agent_msg(typ: u32, opaque: u64, payload: &[u8]) -> Vec<u8> {
  let mut out = Vec::with_capacity(20 + payload.len());
  out.extend_from_slice(&VD_AGENT_PROTOCOL.to_le_bytes());
  out.extend_from_slice(&typ.to_le_bytes());
  out.extend_from_slice(&opaque.to_le_bytes());
  out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
  out.extend_from_slice(payload);
  out
}

/// US-layout character → (set-1 scancode, needs Shift). Only printable ASCII and
/// a few control characters (space / tab / enter) are typed; everything else
/// (CJK, accents, emoji) returns `None` and is skipped — a real keyboard layout
/// would need IME / dead-key composition the fallback deliberately avoids.
fn char_to_scancode(ch: char) -> Option<(u32, bool)> {
  let (code, shift) = match ch {
    ' ' => (0x39, false),
    '\t' => (0x0f, false),
    '\n' | '\r' => (0x1c, false), // Enter
    'a' => (0x1e, false),
    'A' => (0x1e, true),
    'b' => (0x30, false),
    'B' => (0x30, true),
    'c' => (0x2e, false),
    'C' => (0x2e, true),
    'd' => (0x20, false),
    'D' => (0x20, true),
    'e' => (0x12, false),
    'E' => (0x12, true),
    'f' => (0x21, false),
    'F' => (0x21, true),
    'g' => (0x22, false),
    'G' => (0x22, true),
    'h' => (0x23, false),
    'H' => (0x23, true),
    'i' => (0x17, false),
    'I' => (0x17, true),
    'j' => (0x24, false),
    'J' => (0x24, true),
    'k' => (0x25, false),
    'K' => (0x25, true),
    'l' => (0x26, false),
    'L' => (0x26, true),
    'm' => (0x32, false),
    'M' => (0x32, true),
    'n' => (0x31, false),
    'N' => (0x31, true),
    'o' => (0x18, false),
    'O' => (0x18, true),
    'p' => (0x19, false),
    'P' => (0x19, true),
    'q' => (0x10, false),
    'Q' => (0x10, true),
    'r' => (0x13, false),
    'R' => (0x13, true),
    's' => (0x1f, false),
    'S' => (0x1f, true),
    't' => (0x14, false),
    'T' => (0x14, true),
    'u' => (0x16, false),
    'U' => (0x16, true),
    'v' => (0x2f, false),
    'V' => (0x2f, true),
    'w' => (0x11, false),
    'W' => (0x11, true),
    'x' => (0x2d, false),
    'X' => (0x2d, true),
    'y' => (0x15, false),
    'Y' => (0x15, true),
    'z' => (0x2c, false),
    'Z' => (0x2c, true),
    '0' => (0x0b, false),
    ')' => (0x0b, true),
    '1' => (0x02, false),
    '!' => (0x02, true),
    '2' => (0x03, false),
    '@' => (0x03, true),
    '3' => (0x04, false),
    '#' => (0x04, true),
    '4' => (0x05, false),
    '$' => (0x05, true),
    '5' => (0x06, false),
    '%' => (0x06, true),
    '6' => (0x07, false),
    '^' => (0x07, true),
    '7' => (0x08, false),
    '&' => (0x08, true),
    '8' => (0x09, false),
    '*' => (0x09, true),
    '9' => (0x0a, false),
    '(' => (0x0a, true),
    '-' => (0x0c, false),
    '_' => (0x0c, true),
    '=' => (0x0d, false),
    '+' => (0x0d, true),
    '[' => (0x1a, false),
    '{' => (0x1a, true),
    ']' => (0x1b, false),
    '}' => (0x1b, true),
    '\\' => (0x2b, false),
    '|' => (0x2b, true),
    ';' => (0x27, false),
    ':' => (0x27, true),
    '\'' => (0x28, false),
    '"' => (0x28, true),
    '`' => (0x29, false),
    '~' => (0x29, true),
    ',' => (0x33, false),
    '<' => (0x33, true),
    '.' => (0x34, false),
    '>' => (0x34, true),
    '/' => (0x35, false),
    '?' => (0x35, true),
    _ => return None,
  };
  Some((code, shift))
}

/// Wire form of one keyboard event, mirroring spice-gtk's
/// `spice_make_scancode` (see [`SpiceWriter::send_key`]).
fn encode_scancode(scancode: u32, release: bool) -> u32 {
  let mut sc = scancode & 0x37f;
  if release {
    sc |= 0x80;
  }
  if sc < 0x100 {
    sc
  } else {
    // Two-byte PS/2 sequence 0xe0 <low byte>, as an LE u16.
    let seq = 0xe000u16 | ((sc - 0x100) as u16);
    seq.swap_bytes() as u32
  }
}

#[cfg(test)]
mod draw_text_tests {
  use super::*;

  /// Builds a minimal DRAW_TEXT payload (one A1 glyph) with the exact wire
  /// sequence the server's `spice_marshall_Text` produces, and checks the
  /// raster lands in the frame: opaque back brush fills the area, the A1 mask
  /// paints foreground pixels. Glyph rows are stored bottom-up.
  #[test]
  fn draw_text_paints_a1_glyph_over_opaque_background() {
    let mut p: Vec<u8> = Vec::new();
    // base: surface_id, box(top,left,bottom,right), clip type 0
    p.extend_from_slice(&0u32.to_le_bytes());
    for v in [0i32, 0, 8, 8] {
      p.extend_from_slice(&v.to_le_bytes());
    }
    p.push(0); // clip NONE
    let base_len = p.len(); // 21
                            // str offset placeholder (filled below), back_area, brushes, modes
    p.extend_from_slice(&0u32.to_le_bytes()); // back_area rect? no — str offset first
                                              // correction: str offset is a single u32; back_area follows
    for v in [0i32, 0, 8, 8] {
      p.extend_from_slice(&v.to_le_bytes());
    }
    // fore brush: SOLID, white
    p.push(BRUSH_TYPE_SOLID);
    p.extend_from_slice(&0x00ff_ffffu32.to_le_bytes());
    // back brush: SOLID, black
    p.push(BRUSH_TYPE_SOLID);
    p.extend_from_slice(&0x0000_0000u32.to_le_bytes());
    p.extend_from_slice(&0u16.to_le_bytes()); // fore_mode
    p.extend_from_slice(&ROPD_OP_PUT.to_le_bytes()); // back_mode: opaque
    let str_off = p.len() as u32;
    p[base_len..base_len + 4].copy_from_slice(&str_off.to_le_bytes());
    // SpiceString: length=1, flags=A1
    p.extend_from_slice(&1u16.to_le_bytes());
    p.push(STRING_RASTER_A1);
    // glyph: render_pos(0,0), origin(0,0), 8x8, A1 rows (1 byte each)
    for v in [0i32, 0, 0, 0] {
      p.extend_from_slice(&v.to_le_bytes());
    }
    p.extend_from_slice(&8u16.to_le_bytes());
    p.extend_from_slice(&8u16.to_le_bytes());
    // bottom-up: storage row 7 is the TOP row → light it fully.
    let mut rows = [0u8; 8];
    rows[7] = 0xff;
    p.extend_from_slice(&rows);

    let mut frame = FullFrame::blank(16, 16);
    let mut c = Cur::new(&p, base_len);
    let targets = [Rect {
      left: 0,
      top: 0,
      right: 8,
      bottom: 8,
    }];
    draw_text(&mut frame, &p, &mut c, &targets);

    let px = |x: usize, y: usize| {
      let o = (y * 16 + x) * 4;
      [
        frame.rgba[o],
        frame.rgba[o + 1],
        frame.rgba[o + 2],
        frame.rgba[o + 3],
      ]
    };
    // Top row of the glyph is white…
    assert_eq!(px(0, 0), [255, 255, 255, 255]);
    assert_eq!(px(7, 0), [255, 255, 255, 255]);
    // …the other glyph rows keep the opaque black background…
    assert_eq!(px(0, 1), [0, 0, 0, 255]);
    // …and outside the string stays untouched (opaque black blank frame).
    assert_eq!(px(0, 9), [0, 0, 0, 255]);
  }
}

#[cfg(test)]
mod cursor_tests {
  use super::*;

  /// One `SpiceCursor` body: flags, header, then shape data to the end.
  fn cursor(flags: u16, id: u64, width: u16, height: u16, hot: (u16, u16), data: &[u8]) -> Vec<u8> {
    let mut p = Vec::new();
    p.extend_from_slice(&flags.to_le_bytes());
    p.extend_from_slice(&id.to_le_bytes());
    p.push(CURSOR_TYPE_ALPHA);
    p.extend_from_slice(&width.to_le_bytes());
    p.extend_from_slice(&height.to_le_bytes());
    p.extend_from_slice(&hot.0.to_le_bytes());
    p.extend_from_slice(&hot.1.to_le_bytes());
    p.extend_from_slice(data);
    p
  }

  #[test]
  fn alpha_cursor_is_decoded_from_bgra() {
    // One pixel, wire order B G R A.
    let body = cursor(
      CURSOR_FLAG_CACHE_ME,
      7,
      1,
      1,
      (2, 3),
      &[0x11, 0x22, 0x33, 0x80],
    );
    let mut st = CursorState::default();
    parse_cursor(&mut Cur::new(&body, 0), &mut st);

    let img = st.image.expect("cursor decoded");
    assert_eq!((img.width, img.height), (1, 1));
    assert_eq!((img.hot_x, img.hot_y), (2, 3));
    assert_eq!(img.rgba, vec![0x33, 0x22, 0x11, 0x80]);
    // CACHE_ME keeps it for a later FROM_CACHE reference.
    assert!(st.cache.contains_key(&7));
  }

  #[test]
  fn from_cache_reuses_the_shape_and_none_keeps_it() {
    let cached = cursor(CURSOR_FLAG_CACHE_ME, 9, 1, 1, (3, 4), &[1, 2, 3, 255]);
    let mut st = CursorState::default();
    parse_cursor(&mut Cur::new(&cached, 0), &mut st);

    // A FROM_CACHE cursor carries no pixels at all.
    let reference = cursor(CURSOR_FLAG_FROM_CACHE, 9, 1, 1, (3, 4), &[]);
    let mut st2 = CursorState {
      cache: st.cache,
      ..CursorState::default()
    };
    parse_cursor(&mut Cur::new(&reference, 0), &mut st2);
    let served = st2.image.take().expect("served from cache");
    assert_eq!(served.hot_x, 3);

    // FLAG_NONE means "no shape": whatever is on screen stays.
    let mut none = Vec::new();
    none.extend_from_slice(&CURSOR_FLAG_NONE.to_le_bytes());
    let mut st3 = CursorState {
      image: Some(served),
      ..CursorState::default()
    };
    parse_cursor(&mut Cur::new(&none, 0), &mut st3);
    assert!(st3.image.is_some());
  }

  #[test]
  fn short_shape_data_is_refused() {
    let body = cursor(0, 1, 4, 4, (0, 0), &[0u8; 8]);
    let mut st = CursorState::default();
    parse_cursor(&mut Cur::new(&body, 0), &mut st);
    assert!(st.image.is_none());
  }
}

#[cfg(test)]
mod scancode_tests {
  use super::{char_to_scancode, encode_scancode};

  #[test]
  fn plain_keys_keep_their_set1_code() {
    assert_eq!(encode_scancode(0x1c, false), 0x1c); // Enter down
    assert_eq!(encode_scancode(0x1c, true), 0x9c); // Enter up (|0x80)
    assert_eq!(encode_scancode(0x1e, false), 0x1e); // 'a' down
    assert_eq!(encode_scancode(0x1e, true), 0x9e); // 'a' up
  }

  #[test]
  fn char_to_scancode_maps_us_layout_and_shift() {
    // Letters: lowercase unshifted, uppercase shifted, same physical key.
    assert_eq!(char_to_scancode('a'), Some((0x1e, false)));
    assert_eq!(char_to_scancode('A'), Some((0x1e, true)));
    assert_eq!(char_to_scancode('z'), Some((0x2c, false)));
    // Digits and their shifted symbols.
    assert_eq!(char_to_scancode('1'), Some((0x02, false)));
    assert_eq!(char_to_scancode('!'), Some((0x02, true)));
    assert_eq!(char_to_scancode('0'), Some((0x0b, false)));
    assert_eq!(char_to_scancode(')'), Some((0x0b, true)));
    // Punctuation pairs.
    assert_eq!(char_to_scancode(';'), Some((0x27, false)));
    assert_eq!(char_to_scancode(':'), Some((0x27, true)));
    assert_eq!(char_to_scancode('/'), Some((0x35, false)));
    assert_eq!(char_to_scancode('?'), Some((0x35, true)));
    // Control characters.
    assert_eq!(char_to_scancode(' '), Some((0x39, false)));
    assert_eq!(char_to_scancode('\n'), Some((0x1c, false)));
    // Unsupported (CJK / accented) is refused rather than mis-typed.
    assert_eq!(char_to_scancode('中'), None);
    assert_eq!(char_to_scancode('é'), None);
  }

  #[test]
  fn extended_keys_become_ps2_sequences() {
    // ArrowUp: 0xe0 48 on the wire → LE u16 0x48e0.
    assert_eq!(encode_scancode(0x148, false), 0x48e0);
    // Released: base | 0x80 → 0xe0 c8.
    assert_eq!(encode_scancode(0x148, true), 0xc8e0);
    // Home: 0xe0 47 / 0xe0 c7.
    assert_eq!(encode_scancode(0x147, false), 0x47e0);
    assert_eq!(encode_scancode(0x147, true), 0xc7e0);
  }
}

#[cfg(test)]
mod agent_clipboard_tests {
  use super::{clipboard_selection_type, clipboard_text, grab_offers_utf8};

  fn body(selection: u32, kind: u32) -> Vec<u8> {
    let mut p = Vec::new();
    p.extend_from_slice(&selection.to_le_bytes());
    p.extend_from_slice(&kind.to_le_bytes());
    p
  }

  #[test]
  fn a_grab_offering_utf8_is_answered() {
    assert!(grab_offers_utf8(&body(0, 1)));
    // Several offered types: UTF-8 does not have to be first.
    let mut multi = body(0, 4);
    multi.extend_from_slice(&1u32.to_le_bytes());
    assert!(grab_offers_utf8(&multi));
  }

  #[test]
  fn a_grab_without_utf8_is_ignored() {
    assert!(!grab_offers_utf8(&body(0, 4))); // RTF only
    assert!(!grab_offers_utf8(&body(1, 1))); // primary selection
    assert!(!grab_offers_utf8(&[0, 0, 0, 0]));
  }

  #[test]
  fn clipboard_data_decodes_utf8_text() {
    let mut payload = body(0, 1);
    payload.extend_from_slice("中文 ok".as_bytes());
    assert_eq!(clipboard_text(&payload).as_deref(), Some("中文 ok"));
    // Only the advertised selection/type pair is accepted.
    let mut wrong_type = body(0, 4);
    wrong_type.extend_from_slice(b"x");
    assert!(clipboard_text(&wrong_type).is_none());
    assert!(clipboard_text(&body(0, 1)).is_some()); // empty text is still text
  }

  #[test]
  fn selection_and_type_are_the_first_two_u32s() {
    assert_eq!(clipboard_selection_type(&body(3, 7)), Some((3, 7)));
    assert_eq!(clipboard_selection_type(&[0, 0, 0]), None);
  }
}

#[cfg(test)]
mod main_agent_tests {
  use super::*;

  fn agent() -> SpiceAgent {
    SpiceAgent {
      clipboard: String::new(),
      sync_master: Arc::new(AtomicBool::new(true)),
      sync_in: Arc::new(AtomicBool::new(true)),
    }
  }

  #[test]
  fn announce_caps_advertises_the_selection_layout() {
    let msg = agent().announce_caps();
    assert_eq!(
      u32::from_le_bytes(msg[4..8].try_into().unwrap()),
      VD_AGENT_ANNOUNCE_CAPABILITIES
    );
    assert_eq!(u32::from_le_bytes(msg[20..24].try_into().unwrap()), 1); // request
    let caps = u32::from_le_bytes(msg[28..32].try_into().unwrap());
    assert_ne!(caps & VD_AGENT_CAP_CLIPBOARD, 0);
    assert_ne!(caps & VD_AGENT_CAP_CLIPBOARD_BY_DEMAND, 0);
    assert_ne!(caps & VD_AGENT_CAP_CLIPBOARD_SELECTION, 0);
  }

  #[tokio::test]
  async fn a_request_is_answered_with_the_cached_text() {
    let mut agent = agent();
    let grab = agent.grab("hello 世界");
    assert_eq!(
      u32::from_le_bytes(grab[4..8].try_into().unwrap()),
      VD_AGENT_CLIPBOARD_GRAB
    );

    let mut request_body = Vec::new();
    request_body.extend_from_slice(&CLIPBOARD_SELECTION_CLIPBOARD.to_le_bytes());
    request_body.extend_from_slice(&CLIPBOARD_UTF8_TEXT.to_le_bytes());
    let request = agent_msg(VD_AGENT_CLIPBOARD_REQUEST, 7, &request_body);

    let replies = agent.handle_agent(&request).await.unwrap();
    assert_eq!(replies.len(), 1);
    let reply = &replies[0];
    assert_eq!(
      u32::from_le_bytes(reply[4..8].try_into().unwrap()),
      VD_AGENT_CLIPBOARD_DATA
    );
    assert_eq!(u64::from_le_bytes(reply[8..16].try_into().unwrap()), 7);
    assert_eq!(reply[20..24], CLIPBOARD_SELECTION_CLIPBOARD.to_le_bytes());
    assert_eq!(reply[24..28], CLIPBOARD_UTF8_TEXT.to_le_bytes());
    assert_eq!(&reply[28..], "hello 世界".as_bytes());
  }

  #[tokio::test]
  async fn a_guest_grab_is_pulled_only_while_sync_is_on() {
    let mut agent = agent();
    let mut grab_body = Vec::new();
    grab_body.extend_from_slice(&CLIPBOARD_SELECTION_CLIPBOARD.to_le_bytes());
    grab_body.extend_from_slice(&CLIPBOARD_UTF8_TEXT.to_le_bytes());
    let grab = agent_msg(VD_AGENT_CLIPBOARD_GRAB, 0, &grab_body);

    let replies = agent.handle_agent(&grab).await.unwrap();
    assert_eq!(replies.len(), 1);
    assert_eq!(
      u32::from_le_bytes(replies[0][4..8].try_into().unwrap()),
      VD_AGENT_CLIPBOARD_REQUEST
    );

    agent.sync_in.store(false, Ordering::Relaxed);
    assert!(agent.handle_agent(&grab).await.unwrap().is_empty());
  }

  #[test]
  fn agent_messages_are_split_at_the_wire_limit() {
    let msg = agent_msg(VD_AGENT_CLIPBOARD_DATA, 0, &vec![7u8; 5000]);
    let frames: Vec<Vec<u8>> = split_agent_message(&msg).into_iter().collect();
    assert_eq!(frames.len(), 3); // 2048 + 2048 + 924
    assert!(frames.iter().all(|f| f.len() <= VD_AGENT_MAX_DATA_SIZE));
    let joined: Vec<u8> = frames.into_iter().flatten().collect();
    assert_eq!(joined, msg);
  }

  #[test]
  fn sliced_messages_are_reassembled() {
    let msg = agent_msg(VD_AGENT_CLIPBOARD_DATA, 3, &vec![9u8; 3000]);
    let frames: Vec<Vec<u8>> = split_agent_message(&msg).into_iter().collect();
    let mut partial = Vec::new();
    let mut out = Vec::new();
    for (i, frame) in frames.iter().enumerate() {
      if i == frames.len() - 1 {
        // Split the last frame in half: the first half must not complete it.
        let (head, tail) = frame.split_at(frame.len() / 2);
        partial.extend_from_slice(head);
        out.extend(take_agent_messages(&mut partial));
        assert!(out.is_empty());
        partial.extend_from_slice(tail);
      } else {
        partial.extend_from_slice(frame);
      }
      out.extend(take_agent_messages(&mut partial));
    }
    assert_eq!(out, vec![msg]);
    assert!(partial.is_empty());
  }

  #[test]
  fn a_corrupt_length_resets_the_buffer() {
    let mut partial = vec![0u8; 20];
    partial[16..20].copy_from_slice(&u32::MAX.to_le_bytes());
    assert!(take_agent_messages(&mut partial).is_empty());
    assert!(partial.is_empty());
  }
}

#[cfg(test)]
mod lz_tests {
  use super::*;

  /// The 28-byte big-endian LZ header.
  fn lz_header(width: u32, height: u32, stride: u32, top_down: bool) -> Vec<u8> {
    let mut h = Vec::new();
    h.extend_from_slice(b"  ZL");
    h.extend_from_slice(&[0, 1, 0, 0]); // version 1.0
    h.extend_from_slice(&[0, 0, 0]); // padding
    h.push(0); // image type RGB
    h.extend_from_slice(&width.to_be_bytes());
    h.extend_from_slice(&height.to_be_bytes());
    h.extend_from_slice(&stride.to_be_bytes());
    h.extend_from_slice(&(top_down as u32).to_be_bytes());
    h
  }

  #[test]
  fn literal_then_back_reference_decodes_to_rgba() {
    // 2×1 top-down: one BGR literal, then a one-pixel reference with
    // distance one (offset byte 0) — the standard repeat-the-last-pixel case.
    let mut data = lz_header(2, 1, 8, true);
    data.extend_from_slice(&[0x00, 10, 20, 30]); // ctrl 0 → 1 literal, B=10 G=20 R=30
    data.extend_from_slice(&[0x20, 0x00]); // ctrl 0x20 → ref len 1, distance 1
    let bmp = decompress_lz(&data).expect("decodes");
    assert_eq!((bmp.width, bmp.height), (2, 1));
    assert!(bmp.top_down);
    assert_eq!(bmp.rgba, vec![30, 20, 10, 255, 30, 20, 10, 255]);
  }

  #[test]
  fn back_reference_before_the_image_start_is_refused() {
    let mut data = lz_header(2, 1, 8, true);
    data.extend_from_slice(&[0x00, 10, 20, 30]);
    // Distance 2 from pixel 1 points one pixel before the first pixel.
    data.extend_from_slice(&[0x20, 0x01]);
    assert!(decompress_lz(&data).is_none());
  }

  #[test]
  fn absurd_dimensions_are_refused_before_allocating() {
    let mut data = lz_header(65535, 65535, 0, true);
    data.extend_from_slice(&[0x00, 1, 2, 3]);
    assert!(decompress_lz(&data).is_none());
  }

  #[test]
  fn a_non_rgb_type_byte_is_refused() {
    let mut data = lz_header(1, 1, 4, true);
    data[11] = 1; // RGBA / palette variants are not produced for us
    data.extend_from_slice(&[0x00, 1, 2, 3]);
    assert!(decompress_lz(&data).is_none());
  }
}

#[cfg(test)]
mod base_clip_tests {
  use super::*;

  #[test]
  fn a_rect_clip_is_parsed_inline() {
    // DisplayBase: surface id, box, clip type, then the clip body.
    let mut p = Vec::new();
    p.extend_from_slice(&0u32.to_le_bytes());
    for v in [0i32, 0, 720, 400] {
      p.extend_from_slice(&v.to_le_bytes());
    }
    p.push(1); // SPICE_CLIP_TYPE_RECTS
    p.extend_from_slice(&1u32.to_le_bytes()); // num_rects
                                              // A rect whose coordinates look like a plausible offset — the shape that
                                              // used to make the parser skip the array. Wire order is top, left, bottom,
                                              // right.
    for v in [208i32, 136, 224, 152] {
      p.extend_from_slice(&v.to_le_bytes());
    }
    p.extend_from_slice(&0xdead_beefu32.to_le_bytes()); // field after the clip
                                                        // Enough trailing payload that `top` (208) fits inside the message: the old
                                                        // heuristic accepted the offset reading only in that case.
    p.extend_from_slice(&[0u8; 256]);

    let mut c = Cur::new(&p, 0);
    let base = parse_base(&mut c);

    assert_eq!(base.clip.len(), 1);
    assert_eq!(base.clip[0].left, 136);
    assert_eq!(base.clip[0].top, 208);
    // The next field must start right after the inline rect, not four bytes
    // into it: that offset drove DRAW_COPY to read its image from nowhere.
    assert_eq!(c.u32(), 0xdead_beef);
  }
}

#[cfg(test)]
mod bitmap_format_tests {
  use super::*;

  /// One `SpiceImage` descriptor carrying an uncompressed bitmap.
  fn bitmap_descriptor(fmt: u8, w: u32, h: u32, stride: u32, pixels: &[u8]) -> Vec<u8> {
    let mut p = Vec::new();
    p.extend_from_slice(&1u64.to_le_bytes()); // image id
    p.push(IMAGE_TYPE_BITMAP);
    p.push(0); // image flags
    p.extend_from_slice(&w.to_le_bytes()); // descriptor width
    p.extend_from_slice(&h.to_le_bytes()); // descriptor height
    p.push(fmt);
    p.push(0); // bitmap flags: no palette, bottom-up
    p.extend_from_slice(&w.to_le_bytes());
    p.extend_from_slice(&h.to_le_bytes());
    p.extend_from_slice(&stride.to_le_bytes());
    p.extend_from_slice(&0u32.to_le_bytes()); // palette offset (none)
    p.extend_from_slice(pixels);
    p
  }

  #[test]
  fn a_16bpp_bitmap_is_unpacked_into_bgra() {
    // One pixel of pure red in RGB565.
    let payload = bitmap_descriptor(BITMAP_FMT_16BIT, 1, 1, 2, &[0x00, 0xf8]);
    match parse_image(&payload, 0) {
      Some((ParsedImage::Bitmap(bmp), _)) => {
        // Packed into the 32-bit path's layout so `blit_bitmap` needs no new arm.
        assert_eq!(bmp.format, BITMAP_FMT_32BIT);
        assert_eq!(bmp.rgba, vec![0x00, 0x00, 0xff, 0xff]);
      }
      _ => panic!("a 16bpp bitmap must decode: a 16bpp surface sends only these"),
    }
  }

  #[test]
  fn a_4bpp_bitmap_expands_into_nibble_order() {
    // Little-endian packing: pixel 0 is the low nibble of the first byte.
    let payload = bitmap_descriptor(BITMAP_FMT_4BIT_LE, 2, 1, 1, &[0x21]);
    match parse_image(&payload, 0) {
      Some((ParsedImage::Bitmap(bmp), _)) => {
        assert_eq!(bmp.format, BITMAP_FMT_8BIT);
        assert_eq!(bmp.indexed, vec![1, 2]);
      }
      _ => panic!("a 4bpp bitmap must decode"),
    }
  }

  #[test]
  fn a_24bpp_bitmap_is_unpacked_into_bgra() {
    let payload = bitmap_descriptor(BITMAP_FMT_24BIT, 1, 1, 3, &[0x10, 0x20, 0x30]);
    match parse_image(&payload, 0) {
      Some((ParsedImage::Bitmap(bmp), _)) => {
        assert_eq!(bmp.rgba, vec![0x10, 0x20, 0x30, 0xff]);
      }
      _ => panic!("a 24bpp bitmap must decode"),
    }
  }
}

#[cfg(test)]
mod stream_tests {
  use super::*;

  fn px(frame: &FullFrame, x: usize, y: usize) -> [u8; 3] {
    let o = (y * frame.width as usize + x) * 4;
    [frame.rgba[o], frame.rgba[o + 1], frame.rgba[o + 2]]
  }

  #[test]
  fn a_stream_create_packet_decodes_its_geometry() {
    let mut p = Vec::new();
    p.extend_from_slice(&0u32.to_le_bytes()); // surface 0
    p.extend_from_slice(&7u32.to_le_bytes()); // stream id
    p.push(1); // SPICE_STREAM_FLAGS_TOP_DOWN
    p.push(VIDEO_CODEC_MJPEG);
    p.extend_from_slice(&0u64.to_le_bytes()); // stamp
    p.extend_from_slice(&64u32.to_le_bytes()); // stream width
    p.extend_from_slice(&32u32.to_le_bytes()); // stream height
    p.extend_from_slice(&64u32.to_le_bytes()); // src width
    p.extend_from_slice(&32u32.to_le_bytes()); // src height
    for n in [20i32, 10, 52, 74] {
      // Rect: top, left, bottom, right
      p.extend_from_slice(&n.to_le_bytes());
    }
    p.push(1); // SPICE_CLIP_TYPE_RECTS
    p.extend_from_slice(&1u32.to_le_bytes());
    for n in [20i32, 10, 52, 74] {
      p.extend_from_slice(&n.to_le_bytes());
    }

    let (id, stream) = parse_stream_create(&p).expect("stream create parses");
    assert_eq!(id, 7);
    assert!(stream.top_down);
    assert_eq!(stream.codec, VIDEO_CODEC_MJPEG);
    assert_eq!((stream.width, stream.height), (64, 32));
    assert_eq!(
      (
        stream.dest.left,
        stream.dest.top,
        stream.dest.right,
        stream.dest.bottom
      ),
      (10, 20, 74, 52)
    );
    assert_eq!(stream.clip.len(), 1);
  }

  #[test]
  fn a_stream_on_another_surface_is_ignored() {
    let mut p = Vec::new();
    p.extend_from_slice(&3u32.to_le_bytes()); // surface 3
    p.extend_from_slice(&1u32.to_le_bytes());
    p.push(1);
    p.push(VIDEO_CODEC_MJPEG);
    p.extend_from_slice(&0u64.to_le_bytes());
    for n in [8u32, 8, 8, 8] {
      p.extend_from_slice(&n.to_le_bytes());
    }
    for n in [0i32, 0, 8, 8] {
      p.extend_from_slice(&n.to_le_bytes());
    }
    p.push(0); // no clip
    assert!(parse_stream_create(&p).is_none());
  }

  #[test]
  fn painting_scales_and_honours_clip() {
    let mut frame = FullFrame::blank(16, 16);
    let stream = VideoStream {
      codec: VIDEO_CODEC_MJPEG,
      dest: Rect {
        left: 4,
        top: 4,
        right: 12,
        bottom: 12,
      },
      top_down: true,
      width: 4,
      height: 4,
      clip: vec![Rect {
        left: 4,
        top: 4,
        right: 8,
        bottom: 8,
      }],
    };
    // 4×4 red image scaled into the 8×8 destination, clipped to its top-left
    // quadrant.
    let rgba = vec![255u8, 0, 0, 255].repeat(16);
    let touched = paint_stream(&mut frame, &stream, 4, 4, &rgba).expect("paints");
    assert_eq!(
      (touched.left, touched.top, touched.right, touched.bottom),
      (4, 4, 8, 8)
    );
    assert_eq!(px(&frame, 5, 5), [255, 0, 0]);
    assert_eq!(px(&frame, 10, 10), [0, 0, 0]); // outside the clip
  }

  #[test]
  fn bottom_up_streams_are_flipped() {
    let mut frame = FullFrame::blank(4, 4);
    let stream = VideoStream {
      codec: VIDEO_CODEC_MJPEG,
      dest: Rect {
        left: 0,
        top: 0,
        right: 1,
        bottom: 4,
      },
      top_down: false,
      width: 1,
      height: 4,
      clip: vec![],
    };
    // Memory rows are the image bottom-up: row 0 blue (image bottom), row 3
    // red (image top).
    let mut rgba = Vec::new();
    rgba.extend_from_slice(&[0, 0, 255, 255]);
    rgba.extend_from_slice(&[0, 0, 255, 255]);
    rgba.extend_from_slice(&[0, 0, 255, 255]);
    rgba.extend_from_slice(&[255, 0, 0, 255]);
    paint_stream(&mut frame, &stream, 1, 4, &rgba).expect("paints");
    assert_eq!(px(&frame, 0, 0), [255, 0, 0]);
    assert_eq!(px(&frame, 0, 3), [0, 0, 255]);
  }

  #[test]
  fn i420_conversion_produces_black_and_white() {
    let (width, height) = (4usize, 4usize);
    let chroma = vec![128u8; (width / 2) * (height / 2)];
    // Limited-range black is Y=16; white is Y=235.
    let y = vec![16u8; width * height];
    let rgba = i420_to_rgba(&y, &chroma, &chroma, width, height, width, width / 2).unwrap();
    assert!(
      rgba[0] <= 2 && rgba[1] <= 2 && rgba[2] <= 2,
      "{:?}",
      &rgba[..4]
    );
    let alpha = rgba[3];
    assert_eq!(alpha, 255);
    // Limited-range white.
    let y = vec![235u8; width * height];
    let rgba = i420_to_rgba(&y, &chroma, &chroma, width, height, width, width / 2).unwrap();
    assert!(
      rgba[0] >= 252 && rgba[1] >= 252 && rgba[2] >= 252,
      "{:?}",
      &rgba[..4]
    );
  }

  #[test]
  fn unknown_codecs_are_declined() {
    assert!(matches!(
      make_stream_decoder(VIDEO_CODEC_MJPEG),
      StreamDecoder::Mjpeg
    ));
    assert!(matches!(
      make_stream_decoder(VIDEO_CODEC_H264),
      StreamDecoder::H264(_)
    ));
    assert!(matches!(
      make_stream_decoder(VIDEO_CODEC_VP8),
      StreamDecoder::Vp8(_)
    ));
    assert!(matches!(
      make_stream_decoder(VIDEO_CODEC_VP9),
      StreamDecoder::Vp9(_)
    ));
    assert!(matches!(make_stream_decoder(5), StreamDecoder::Unsupported));
  }

  #[test]
  fn h264_encoder_output_decodes_back() {
    use openh264::encoder::Encoder;
    use openh264::formats::YUVBuffer;
    let (width, height) = (64usize, 64usize);
    // Limited-range grey: Y=128, U=V=128.
    let mut yuv = vec![128u8; width * height];
    yuv.resize(width * height * 3 / 2, 128);
    let buffer = YUVBuffer::from_vec(yuv, width, height);
    let mut encoder = Encoder::new().expect("create H.264 encoder");
    let bitstream = encoder.encode(&buffer).expect("encode").to_vec();
    assert!(!bitstream.is_empty());

    let mut decoder = make_stream_decoder(VIDEO_CODEC_H264);
    let frame = decode_stream_frame(&mut decoder, &bitstream)
      .expect("decode")
      .expect("a decoded frame");
    assert_eq!((frame.0, frame.1), (width as u32, height as u32));
    let pixel = &frame.2[..4];
    assert!(
      pixel[0].abs_diff(128) < 8 && pixel[1].abs_diff(128) < 8 && pixel[2].abs_diff(128) < 8,
      "grey frame decoded as {pixel:?}"
    );
  }
}

#[cfg(test)]
mod jpeg_tests {
  use super::*;
  use base64::Engine as _;

  /// 16×16 JPEG: left half red, right half blue (quality 95 — compare with
  /// tolerance; JPEG is lossy and 4:2:0 subsampling blurs the seam).
  const JPEG_B64: &str = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCAAQABADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD4vr5Dr68r5Dr+qP2Zf/NV/wDcj/7uH9qftDP+aZ/7nf8A3UP/2Q==";

  #[test]
  fn spice_jpeg_image_decodes_to_a_bitmap() {
    let jpeg = base64::engine::general_purpose::STANDARD
      .decode(JPEG_B64)
      .expect("fixture decodes");
    // The image entry as DRAW_COPY carries it: descriptor, then the sized
    // JPEG blob.
    let mut p: Vec<u8> = Vec::new();
    p.extend_from_slice(&7u64.to_le_bytes()); // id
    p.push(IMAGE_TYPE_JPEG);
    p.push(0); // flags
    p.extend_from_slice(&16u32.to_le_bytes()); // descriptor width
    p.extend_from_slice(&16u32.to_le_bytes()); // descriptor height
    p.extend_from_slice(&(jpeg.len() as u32).to_le_bytes());
    p.extend_from_slice(&jpeg);

    let (img, meta) = parse_image(&p, 0).expect("parses");
    assert_eq!(meta.img_type, IMAGE_TYPE_JPEG);
    let ParsedImage::Bitmap(bmp) = img else {
      panic!("expected a bitmap");
    };
    assert_eq!((bmp.width, bmp.height), (16, 16));
    assert!(bmp.top_down);
    let px = |x: usize, y: usize| {
      let i = (y * 16 + x) * 4;
      [bmp.rgba[i], bmp.rgba[i + 1], bmp.rgba[i + 2]]
    };
    let left = px(2, 8);
    assert!(
      left[0] > 200 && left[1] < 80 && left[2] < 80,
      "left pixel should be red-ish: {left:?}"
    );
    let right = px(13, 8);
    assert!(
      right[2] > 200 && right[0] < 80 && right[1] < 80,
      "right pixel should be blue-ish: {right:?}"
    );
  }
}

#[cfg(test)]
mod channel_tests {
  use super::*;

  /// `spice/protocol.h` `SpiceChannelType` numbers these in declaration order:
  /// … TUNNEL, SMARTCARD, USBREDIR, PORT, WEBDAV. Swapping the last four makes
  /// the link land on the wrong server channel (a real 5902 probe caught
  /// SMARTCARD/USBREDIR exchanged: usbredir came up as "smartcard").
  #[test]
  fn channel_types_match_the_protocol_enum() {
    assert_eq!(CHANNEL_SMARTCARD, 8);
    assert_eq!(CHANNEL_USBREDIR, 9);
    assert_eq!(CHANNEL_PORT, 10);
    assert_eq!(CHANNEL_WEBDAV, 11);
  }

  impl Channel {
    fn over_stream(stream: Box<dyn RfbStream>) -> Self {
      Self {
        stream,
        rx: Vec::new(),
        ack_window: 0,
        msg_count: 0,
        last_ack: 0,
        server_caps: Vec::new(),
      }
    }
  }

  /// One framed message as the server writes it (fixed 18-byte header).
  fn msg(msg_type: u16, payload: &[u8]) -> Vec<u8> {
    let mut m = Vec::with_capacity(18 + payload.len());
    m.extend_from_slice(&0u64.to_le_bytes()); // serial
    m.extend_from_slice(&msg_type.to_le_bytes());
    m.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    m.extend_from_slice(&0u32.to_le_bytes()); // sub list
    m.extend_from_slice(payload);
    m
  }

  async fn client_msg(server: &mut tokio::io::DuplexStream) -> (u16, Vec<u8>) {
    let mut hdr = [0u8; 18];
    server.read_exact(&mut hdr).await.unwrap();
    let msg_type = u16::from_le_bytes([hdr[8], hdr[9]]);
    let size = u32::from_le_bytes([hdr[10], hdr[11], hdr[12], hdr[13]]) as usize;
    let mut payload = vec![0u8; size];
    server.read_exact(&mut payload).await.unwrap();
    (msg_type, payload)
  }

  /// The server grants a fixed number of agent messages; the rest wait for
  /// `AGENT_TOKEN` credits instead of being written ahead of the window.
  #[tokio::test]
  async fn agent_frames_wait_for_server_tokens() {
    let (mut server, client) = tokio::io::duplex(16 * 1024);
    let mut channel = Channel::over_stream(Box::new(client));
    let mut tx = AgentTx::new(1);
    tx.enqueue(agent_msg(VD_AGENT_CLIPBOARD_DATA, 0, &vec![1u8; 3000]));
    tx.flush(&mut channel).await.unwrap();

    let (msg_type, payload) = client_msg(&mut server).await;
    assert_eq!(msg_type, MSGC_MAIN_AGENT_DATA);
    assert_eq!(payload.len(), VD_AGENT_MAX_DATA_SIZE);
    assert_eq!(tx.tokens, 0);
    // No credit left: the remaining frame stays queued.
    tx.flush(&mut channel).await.unwrap();
    assert_eq!(tx.queue.len(), 1);

    tx.tokens = 1;
    tx.flush(&mut channel).await.unwrap();
    let (msg_type, payload) = client_msg(&mut server).await;
    assert_eq!(msg_type, MSGC_MAIN_AGENT_DATA);
    assert_eq!(payload.len(), 3020 - VD_AGENT_MAX_DATA_SIZE);
    assert!(tx.queue.is_empty());
  }

  /// spice-server blocks a channel whose client never acknowledges: it stops
  /// sending once twice the announced window is outstanding, and it ignores
  /// ACKs until an ACK_SYNC names the generation.
  #[tokio::test]
  async fn answers_set_ack_and_acknowledges_every_window() {
    let (mut server, client) = tokio::io::duplex(4096);
    let mut set_ack = Vec::new();
    set_ack.extend_from_slice(&7u32.to_le_bytes()); // generation
    set_ack.extend_from_slice(&2u32.to_le_bytes()); // window
    server
      .write_all(&msg(MSG_COMMON_SET_ACK, &set_ack))
      .await
      .unwrap();
    server.write_all(&msg(MSG_DISPLAY_MARK, &[])).await.unwrap();
    server.write_all(&msg(MSG_DISPLAY_MARK, &[])).await.unwrap();

    let mut channel = Channel::over_stream(Box::new(client));
    // The common message never reaches the display handler.
    assert_eq!(channel.read_msg().await.unwrap().0, MSG_DISPLAY_MARK);
    assert_eq!(channel.read_msg().await.unwrap().0, MSG_DISPLAY_MARK);

    let (msg_type, payload) = client_msg(&mut server).await;
    assert_eq!(msg_type, MSGC_COMMON_ACK_SYNC);
    assert_eq!(u32::from_le_bytes(payload[..4].try_into().unwrap()), 7);
    // Two messages received, window of two → one ACK.
    let (msg_type, payload) = client_msg(&mut server).await;
    assert_eq!(msg_type, MSGC_COMMON_ACK);
    assert!(payload.is_empty());
  }

  #[tokio::test]
  async fn answers_ping_with_pong() {
    let (mut server, client) = tokio::io::duplex(4096);
    let mut ping = Vec::new();
    ping.extend_from_slice(&3u32.to_le_bytes()); // id
    ping.extend_from_slice(&9u64.to_le_bytes()); // timestamp
    server
      .write_all(&msg(MSG_COMMON_PING, &ping))
      .await
      .unwrap();
    server.write_all(&msg(MSG_DISPLAY_MARK, &[])).await.unwrap();

    let mut channel = Channel::over_stream(Box::new(client));
    assert_eq!(channel.read_msg().await.unwrap().0, MSG_DISPLAY_MARK);

    let (msg_type, payload) = client_msg(&mut server).await;
    assert_eq!(msg_type, MSGC_COMMON_PONG);
    assert_eq!(u32::from_le_bytes(payload[0..4].try_into().unwrap()), 3);
    assert_eq!(u64::from_le_bytes(payload[4..12].try_into().unwrap()), 9);
  }

  fn writer(client: tokio::io::DuplexStream, mode: u32) -> SpiceWriter {
    SpiceWriter {
      inputs: Channel::over_stream(Box::new(client)),
      buttons: 1,
      mouse_mode: Arc::new(AtomicU32::new(mode)),
      cursor: Arc::new(StdMutex::new(CursorState {
        pos_known: true,
        ..CursorState::default()
      })),
      cursor_notify: Arc::new(Notify::new()),
      last_target: None,
      acted_mode: u32::MAX,
      pos_sent: 0,
    }
  }

  fn set_guest(writer: &SpiceWriter, x: i32, y: i32) {
    let mut st = writer.cursor.lock().unwrap();
    st.x = x;
    st.y = y;
  }

  /// The two MOUSE_MODE fields are flags16. Read as u32s they produce values
  /// like 0x10003/0x20003 and a `current` that never matches CLIENT, which
  /// made the client send relative motion to an absolute-mode server.
  #[test]
  fn mouse_mode_fields_are_two_u16s() {
    // The pair observed on a real server: supported 3, current 1 then 2.
    assert_eq!(parse_mouse_mode(&[0x03, 0x00, 0x01, 0x00]), (3, 1));
    assert_eq!(parse_mouse_mode(&[0x03, 0x00, 0x02, 0x00]), (3, 2));
  }

  /// The server drops absolute positions unless the negotiated mode is
  /// CLIENT — a VM without a tablet stays in SERVER mode, so the client
  /// steers the guest pointer toward the host target with corrective steps,
  /// using the guest cursor position the cursor channel reports as feedback.
  #[tokio::test]
  async fn server_mode_steers_the_guest_cursor_toward_the_target() {
    let (mut server, client) = tokio::io::duplex(4096);
    let mut writer = writer(client, MOUSE_MODE_SERVER);
    // Guest pointer starts at the origin.
    writer.send_mouse_position(100, 50).await.unwrap();
    let (t, p) = client_msg(&mut server).await;
    assert_eq!(t, MSGC_INPUTS_MOUSE_MOTION);
    assert_eq!(i32::from_le_bytes(p[0..4].try_into().unwrap()), 40); // 100 × 2/5
    assert_eq!(i32::from_le_bytes(p[4..8].try_into().unwrap()), 20); // 50 × 2/5

    // The guest cursor reports where the step landed; the next step closes
    // part of the remaining error (60, 30) → (24, 12).
    set_guest(&writer, 40, 20);
    writer.send_mouse_position(100, 50).await.unwrap();
    let (t, p) = client_msg(&mut server).await;
    assert_eq!(t, MSGC_INPUTS_MOUSE_MOTION);
    assert_eq!(i32::from_le_bytes(p[0..4].try_into().unwrap()), 24);
    assert_eq!(i32::from_le_bytes(p[4..8].try_into().unwrap()), 12);

    // Inside the dead zone nothing more is sent.
    set_guest(&writer, 99, 49);
    let sent = tokio::time::timeout(std::time::Duration::from_millis(60), async {
      writer.step_toward_target().await.unwrap();
      let _ = server.read(&mut [0u8; 1]).await;
    })
    .await;
    assert!(sent.is_err(), "dead zone must not produce a motion message");

    // A far target is clamped to one MAX_STEP (80) per event, not flung.
    set_guest(&writer, 0, 0);
    writer.send_mouse_position(1000, 0).await.unwrap();
    let (t, p) = client_msg(&mut server).await;
    assert_eq!(t, MSGC_INPUTS_MOUSE_MOTION);
    assert_eq!(i32::from_le_bytes(p[0..4].try_into().unwrap()), 80);
    assert_eq!(i32::from_le_bytes(p[4..8].try_into().unwrap()), 0);
  }

  #[tokio::test]
  async fn unknown_guest_position_sends_nothing() {
    let (mut server, client) = tokio::io::duplex(4096);
    let mut writer = writer(client, MOUSE_MODE_SERVER);
    writer.cursor.lock().unwrap().pos_known = false;
    writer.send_mouse_position(100, 50).await.unwrap();
    let sent = tokio::time::timeout(std::time::Duration::from_millis(60), async {
      let _ = server.read(&mut [0u8; 1]).await;
    })
    .await;
    assert!(
      sent.is_err(),
      "no motion may be sent before the guest position is known"
    );
  }

  #[tokio::test]
  async fn client_mode_sends_absolute_positions() {
    let (mut server, client) = tokio::io::duplex(4096);
    let mut writer = writer(client, MOUSE_MODE_CLIENT);
    writer.send_mouse_position(640, 480).await.unwrap();

    let (t, p) = client_msg(&mut server).await;
    assert_eq!(t, MSGC_INPUTS_MOUSE_POSITION);
    assert_eq!(u32::from_le_bytes(p[0..4].try_into().unwrap()), 640);
    assert_eq!(u32::from_le_bytes(p[4..8].try_into().unwrap()), 480);
    assert_eq!(u16::from_le_bytes(p[8..10].try_into().unwrap()), 1);
    assert_eq!(p[10], 0); // display id
  }

  #[tokio::test]
  async fn clicks_carry_spice_button_ids_and_display_id() {
    let (mut server, client) = tokio::io::duplex(4096);
    let mut writer = writer(client, MOUSE_MODE_CLIENT);
    writer.send_mouse_button(0, true).await.unwrap(); // left press
    writer.send_mouse_button(2, true).await.unwrap(); // right press

    let (t, p) = client_msg(&mut server).await;
    assert_eq!(t, MSGC_INPUTS_MOUSE_PRESS);
    assert_eq!(p.len(), 4);
    assert_eq!(p[0], 1); // LEFT id — the frontend's 0 is INVALID on the wire
    assert_eq!(u16::from_le_bytes(p[1..3].try_into().unwrap()), 0b001); // left mask
    assert_eq!(p[3], 0); // display id

    let (t, p) = client_msg(&mut server).await;
    assert_eq!(t, MSGC_INPUTS_MOUSE_PRESS);
    assert_eq!(p[0], 3); // RIGHT id
    assert_eq!(u16::from_le_bytes(p[1..3].try_into().unwrap()), 0b101); // left+right masks
  }
}

// ---------------------------------------------------------------------------
// Message helpers
// ---------------------------------------------------------------------------

struct Base {
  surface_id: u32,
  box_: Rect,
  /// Clip rectangles from a `SPICE_CLIP_TYPE_RECTS` clip; empty when the
  /// message carries no clip, in which case the draw covers the whole box.
  clip: Vec<Rect>,
}

/// One MJPEG video stream: a rectangle of the primary surface that the server
/// sends as encoded frames instead of draw commands.
#[derive(Clone)]
struct VideoStream {
  codec: u8,
  /// Destination rectangle on the primary surface.
  dest: Rect,
  /// `SPICE_STREAM_FLAGS_TOP_DOWN` — otherwise rows arrive bottom-up.
  top_down: bool,
  /// Expected encoded frame size (the decoder can report its own dimensions).
  width: u32,
  height: u32,
  /// Visible rectangles; empty = the whole destination.
  clip: Vec<Rect>,
}

/// An active stream: its paint geometry plus a stateful decoder (H.264 and
/// VP8/VP9 carry references between frames).
struct ActiveStream {
  meta: VideoStream,
  decoder: StreamDecoder,
}

enum StreamDecoder {
  Mjpeg,
  H264(openh264::decoder::Decoder),
  Vp8(vp8_decoder::Decoder),
  Vp9(vp9_mt::Vp9Decoder),
  Unsupported,
}

fn make_stream_decoder(codec: u8) -> StreamDecoder {
  match codec {
    VIDEO_CODEC_MJPEG => StreamDecoder::Mjpeg,
    VIDEO_CODEC_VP8 => StreamDecoder::Vp8(vp8_decoder::Decoder::new()),
    VIDEO_CODEC_H264 => match openh264::decoder::Decoder::new() {
      Ok(decoder) => StreamDecoder::H264(decoder),
      Err(e) => {
        eprintln!("[spice] H.264 decoder unavailable: {e}");
        StreamDecoder::Unsupported
      }
    },
    VIDEO_CODEC_VP9 => StreamDecoder::Vp9(vp9_mt::Vp9Decoder::new()),
    _ => StreamDecoder::Unsupported,
  }
}

/// Decode one frame into RGBA. `Ok(None)` means the decoder needs more frames
/// (H.264/VP8/VP9 inter frames before the first keyframe, or reference-only
/// frames).
fn decode_stream_frame(
  decoder: &mut StreamDecoder,
  data: &[u8],
) -> Result<Option<(u32, u32, Vec<u8>)>, String> {
  match decoder {
    StreamDecoder::Mjpeg => crate::vnc_rfb::jpeg_decode_rgba(data)
      .map(Some)
      .map_err(|e| format!("MJPEG decode failed: {e}")),
    StreamDecoder::H264(decoder) => {
      use openh264::formats::YUVSource;
      let mut last = None;
      for packet in openh264::nal_units(data) {
        let yuv = match decoder.decode(packet) {
          Ok(Some(yuv)) => yuv,
          Ok(None) => continue,
          Err(e) => return Err(format!("H.264 decode failed: {e}")),
        };
        let (width, height) = yuv.dimensions();
        if width == 0 || height == 0 || width * height * 4 > 64 * 1024 * 1024 {
          return Err("H.264 frame with an invalid size".to_string());
        }
        let mut rgba = vec![0u8; width * height * 4];
        yuv.write_rgba8(&mut rgba);
        last = Some((width as u32, height as u32, rgba));
      }
      Ok(last)
    }
    StreamDecoder::Vp8(decoder) => match decoder.decode(data) {
      Ok(Some(picture)) => {
        let rgba = i420_to_rgba(
          picture.y,
          picture.u,
          picture.v,
          picture.width as usize,
          picture.height as usize,
          picture.y_stride,
          picture.uv_stride,
        )?;
        Ok(Some((picture.width, picture.height, rgba)))
      }
      Ok(None) => Ok(None),
      Err(vp8_decoder::DecodeError::NeedKeyframe) => Ok(None),
      Err(e) => Err(format!("VP8 decode failed: {e:?}")),
    },
    StreamDecoder::Vp9(decoder) => {
      decoder
        .push(data, None)
        .map_err(|e| format!("VP9 decode failed: {e}"))?;
      let mut last = None;
      loop {
        match decoder.next_picture() {
          Ok(picture) => {
            if picture.bit_depth() != 8 || picture.subsampling() != (1, 1) {
              return Err(format!(
                "VP9 picture is {}-bit {:?} — only 8-bit 4:2:0 is supported",
                picture.bit_depth(),
                picture.subsampling()
              ));
            }
            let decoded = picture.to_decoded_frame();
            let rgba = i420_to_rgba(
              &decoded.planes[0],
              &decoded.planes[1],
              &decoded.planes[2],
              decoded.width as usize,
              decoded.height as usize,
              decoded.strides[0],
              decoded.strides[1],
            )?;
            last = Some((decoded.width, decoded.height, rgba));
          }
          Err(vp9_mt::Error::Again) | Err(vp9_mt::Error::Eof) => break,
          Err(e) => return Err(format!("VP9 decode failed: {e}")),
        }
      }
      Ok(last)
    }
    StreamDecoder::Unsupported => Ok(None),
  }
}

/// BT.601 limited-range I420 → RGBA8.
fn i420_to_rgba(
  y_plane: &[u8],
  u_plane: &[u8],
  v_plane: &[u8],
  width: usize,
  height: usize,
  y_stride: usize,
  uv_stride: usize,
) -> Result<Vec<u8>, String> {
  if width == 0 || height == 0 || width.saturating_mul(height) > 64 * 1024 * 1024 {
    return Err("I420 frame with an invalid size".to_string());
  }
  let chroma_w = width.div_ceil(2);
  let chroma_h = height.div_ceil(2);
  if y_plane.len() < (height - 1) * y_stride + width
    || u_plane.len() < (chroma_h - 1) * uv_stride + chroma_w
    || v_plane.len() < (chroma_h - 1) * uv_stride + chroma_w
  {
    return Err("I420 frame has an invalid layout".to_string());
  }
  let mut out = vec![0u8; width * height * 4];
  for row in 0..height {
    let y_row = row * y_stride;
    let uv_row = (row / 2) * uv_stride;
    for col in 0..width {
      let c = y_plane[y_row + col] as i32 - 16;
      let d = u_plane[uv_row + col / 2] as i32 - 128;
      let e = v_plane[uv_row + col / 2] as i32 - 128;
      let o = (row * width + col) * 4;
      out[o] = clamp_rgb((298 * c + 409 * e + 128) >> 8);
      out[o + 1] = clamp_rgb((298 * c - 100 * d - 208 * e + 128) >> 8);
      out[o + 2] = clamp_rgb((298 * c + 516 * d + 128) >> 8);
      out[o + 3] = 255;
    }
  }
  Ok(out)
}

fn clamp_rgb(value: i32) -> u8 {
  value.clamp(0, 255) as u8
}

impl Base {
  /// Destination rectangles this draw may touch: the box itself, or the box
  /// intersected with each clip rect. Exact duplicates are dropped; a pixel
  /// covered by two overlapping clip rects is still painted twice, which only
  /// shows on INVERS (a console rarely emits it).
  fn targets(&self) -> Vec<Rect> {
    if self.clip.is_empty() {
      return vec![self.box_];
    }
    let mut out: Vec<Rect> = Vec::with_capacity(self.clip.len());
    for c in &self.clip {
      let Some(r) = self.box_.intersect(c) else {
        continue;
      };
      let dup = out
        .iter()
        .any(|o| o.left == r.left && o.top == r.top && o.right == r.right && o.bottom == r.bottom);
      if !dup {
        out.push(r);
      }
    }
    out
  }
}

fn parse_clip(c: &mut Cur) -> Vec<Rect> {
  let clip_type = c.u8();
  let mut clip = Vec::new();
  match clip_type {
    // SPICE_CLIP_TYPE_RECTS: count and rects are both inline.
    1 => {
      let n = (c.u32() as usize).min(c.buf.len() / 16 + 1);
      for _ in 0..n {
        clip.push(c.rect());
      }
    }
    // SPICE_CLIP_TYPE_PATH: one offset to a path we don't rasterise.
    2 => c.pos += 4,
    _ => {}
  }
  clip
}

/// Paint a decoded MJPEG frame into the stream's destination rectangle,
/// honouring its clip and row order. The frame is scaled on the fly when the
/// encoder downscaled it.
fn paint_stream(
  frame: &mut FullFrame,
  stream: &VideoStream,
  width: u32,
  height: u32,
  rgba: &[u8],
) -> Option<Rect> {
  if width == 0
    || height == 0
    || rgba.len() < width as usize * height as usize * 4
    || stream.dest.w() <= 0
    || stream.dest.h() <= 0
  {
    return None;
  }
  let dest = stream.dest;
  let fw = frame.width as i32;
  let fh = frame.height as i32;
  let identity = dest.w() as u32 == width && dest.h() as u32 == height;
  let targets: Vec<Rect> = if stream.clip.is_empty() {
    vec![dest]
  } else {
    stream.clip.clone()
  };
  let mut touched: Option<Rect> = None;
  for target in targets {
    let Some(clipped) = target.intersect(&dest) else {
      continue;
    };
    let rect = Rect {
      left: clipped.left.max(0),
      top: clipped.top.max(0),
      right: clipped.right.min(fw),
      bottom: clipped.bottom.min(fh),
    };
    if rect.w() <= 0 || rect.h() <= 0 {
      continue;
    }
    for y in rect.top..rect.bottom {
      let ty = (y - dest.top) as u32;
      let sy = if identity {
        ty
      } else {
        ((ty as u64 * height as u64) / dest.h() as u64) as u32
      }
      .min(height - 1);
      let src_row =
        (if stream.top_down { sy } else { height - 1 - sy }) as usize * width as usize * 4;
      let dst_row = y as usize * fw as usize;
      if identity {
        let run = (rect.right - rect.left) as usize;
        let src_x = (rect.left - dest.left) as usize;
        if src_x + run <= width as usize {
          let s = src_row + src_x * 4;
          let d = (dst_row + rect.left as usize) * 4;
          frame.rgba[d..d + run * 4].copy_from_slice(&rgba[s..s + run * 4]);
        }
      } else {
        for x in rect.left..rect.right {
          let tx = (x - dest.left) as u32;
          let sx = ((tx as u64 * width as u64) / dest.w() as u64) as u32;
          if sx >= width {
            continue;
          }
          let s = src_row + sx as usize * 4;
          let d = (dst_row + x as usize) * 4;
          frame.rgba[d..d + 4].copy_from_slice(&rgba[s..s + 4]);
        }
      }
    }
    touch_rect(&mut touched, rect);
  }
  touched
}

/// Parse `SPICE_MSG_DISPLAY_STREAM_CREATE`. Streams only target the primary
/// surface; zero-sized or foreign-surface streams are ignored.
fn parse_stream_create(payload: &[u8]) -> Option<(u32, VideoStream)> {
  let mut c = Cur::new(payload, 0);
  let surface_id = c.u32();
  let id = c.u32();
  let flags = c.u8();
  let codec = c.u8();
  let _stamp = c.u64();
  let width = c.u32();
  let height = c.u32();
  let _src_width = c.u32();
  let _src_height = c.u32();
  let dest = c.rect();
  let clip = parse_clip(&mut c);
  if surface_id != 0 || width == 0 || height == 0 {
    return None;
  }
  Some((
    id,
    VideoStream {
      codec,
      dest,
      top_down: flags & 1 != 0,
      width,
      height,
      clip,
    },
  ))
}

fn parse_base(c: &mut Cur) -> Base {
  let surface_id = c.u32();
  let box_ = c.rect();
  let clip_type = c.u8();
  let mut clip = Vec::new();
  match clip_type {
    1 => {
      // `SPICE_CLIP_TYPE_RECTS`: the count and the array are both inline.
      //
      // This used to guess between "inline" and "an offset to an array appended
      // later", accepting the offset reading whenever the first rect's left edge
      // looked like a plausible offset. A clip rect starting at a large x (a
      // text cell at x=136) satisfied that, so only the count was consumed and
      // every field after the base was read from the middle of the rect array.
      // For a DRAW_COPY that is the image offset — it landed in the black
      // pixels and produced "image type 0 (bitmap format 0)", i.e. a console
      // whose text updates were silently dropped while input kept working.
      let n = (c.u32() as usize).min(c.buf.len() / 16 + 1);
      for _ in 0..n {
        clip.push(c.rect());
      }
    }
    // SPICE_CLIP_TYPE_PATH: one offset to a path we don't rasterise — it
    // still has to be consumed, or every field after the base is garbage.
    2 => c.pos += 4,
    _ => {}
  }
  Base {
    surface_id,
    box_,
    clip,
  }
}

fn parse_mask(c: &mut Cur) -> Option<usize> {
  let _flags = c.u8();
  let _pos_x = c.i32();
  let _pos_y = c.i32();
  let offset = c.u32() as usize;
  if offset == 0 {
    None
  } else {
    Some(offset)
  }
}

enum ParsedImage {
  Bitmap(Bitmap),
  Surface(u32),
  /// `SPICE_IMAGE_TYPE_FROM_CACHE`: the pixels live in our pixmap cache under
  /// this descriptor id.
  FromCache(u64),
  Other,
}

/// Descriptor fields a draw needs beyond the pixels.
struct ImageMeta {
  id: u64,
  flags: u8,
  img_type: u8,
  /// Bitmap pixel format, for the "not decoded" log line — the image type alone
  /// does not say *why* it was skipped (type 0 with an unsupported format is
  /// the usual cause of a frozen picture).
  fmt: Option<u8>,
}

struct Bitmap {
  width: u32,
  height: u32,
  format: u8,
  top_down: bool,
  /// RGBA8 pixels for 32bpp/RGBA sources; empty for paletted formats (the
  /// palette is expanded while blitting).
  rgba: Vec<u8>,
  /// Raw indexed data for 8bpp formats.
  indexed: Vec<u8>,
  palette: Vec<u32>,
}

/// Decode a `SPICE_IMAGE_TYPE_LZ_RGB` blob into a 32-bit bitmap.
///
/// Layout (spice-common `lz.c`, cross-checked against ryll's decompressor):
/// a 28-byte **big-endian** header — magic `"  ZL"`, version 1.x, 3 pad bytes,
/// image type (0 = RGB), width, height, stride, top-down flag — then a
/// literal/back-reference stream of 24-bit BGR pixels:
/// - `ctrl < 32`: `ctrl + 1` literal BGR triplets.
/// - `ctrl >= 32`: a back-reference of `ctrl >> 5` pixels (7 = extended:
///   bytes follow, added until one is not 255) copied from `offset` pixels
///   back, where the offset's low bits are `(ctrl & 0x1f) << 8 | next byte`
///   (+1), and a `0x1f/0xff` pair switches to a 16-bit big-endian offset.
///
/// Rows stay in wire order; `top_down` keeps `blit_bitmap` flipping them.
fn decompress_lz(data: &[u8]) -> Option<Bitmap> {
  const HEADER: usize = 28;
  if data.len() < HEADER || &data[0..4] != b"  ZL" {
    return None;
  }
  let major = u16::from_be_bytes([data[4], data[5]]);
  if major != 1 {
    return None;
  }
  let img_type = data[11];
  // 0 = RGB (24-bit BGR). Palette and RGBA variants are not produced for the
  // 32-bit surfaces this client requests; refuse rather than mis-decode.
  if img_type != 0 {
    return None;
  }
  let width = u32::from_be_bytes(data[12..16].try_into().unwrap());
  let height = u32::from_be_bytes(data[16..20].try_into().unwrap());
  let _stride = u32::from_be_bytes(data[20..24].try_into().unwrap());
  let top_down = u32::from_be_bytes(data[24..28].try_into().unwrap()) != 0;
  let px = (width as usize)
    .checked_mul(height as usize)?
    .checked_mul(4)?;
  // 16M pixels is far beyond any desktop; refuse before allocating.
  if px == 0 || px > 64 * 1024 * 1024 {
    return None;
  }

  let mut rgba = vec![0u8; px];
  let mut out = 0usize;
  let mut pos = HEADER;
  while out < px {
    if pos >= data.len() {
      break;
    }
    let ctrl = data[pos];
    pos += 1;
    if ctrl < 32 {
      // Literal run.
      let mut count = ctrl as usize + 1;
      let mut progress = false;
      while count > 0 {
        if pos + 3 > data.len() || out + 4 > px {
          break;
        }
        rgba[out] = data[pos + 2];
        rgba[out + 1] = data[pos + 1];
        rgba[out + 2] = data[pos];
        rgba[out + 3] = 255;
        pos += 3;
        out += 4;
        count -= 1;
        progress = true;
      }
      if !progress {
        break; // truncated literal: nothing left to consume
      }
    } else {
      // Back-reference within this image.
      let mut length = (ctrl >> 5) as usize;
      let mut offset = ((ctrl & 0x1f) as usize) << 8;
      if length == 7 {
        loop {
          if pos >= data.len() {
            return None;
          }
          let b = data[pos];
          pos += 1;
          length += b as usize;
          if b != 255 {
            break;
          }
        }
      }
      if pos >= data.len() {
        return None;
      }
      let code = data[pos];
      pos += 1;
      offset += code as usize;
      if code == 255 && (ctrl & 0x1f) == 0x1f {
        if pos + 2 > data.len() {
          return None;
        }
        offset = (((data[pos] as usize) << 8) | data[pos + 1] as usize) + 8191;
        pos += 2;
      }
      offset += 1;
      // A reference before the image start is malformed; wrapping would read
      // pixels that were never written.
      let mut src = out.checked_sub(offset * 4)?;
      for _ in 0..length {
        if out + 4 > px {
          break;
        }
        rgba[out] = rgba[src];
        rgba[out + 1] = rgba[src + 1];
        rgba[out + 2] = rgba[src + 2];
        rgba[out + 3] = rgba[src + 3];
        out += 4;
        src += 4;
      }
    }
  }

  Some(Bitmap {
    width,
    height,
    format: BITMAP_FMT_32BIT,
    top_down,
    rgba,
    indexed: Vec::new(),
    palette: Vec::new(),
  })
}

fn parse_image(payload: &[u8], offset: usize) -> Option<(ParsedImage, ImageMeta)> {
  if offset >= payload.len() {
    return None;
  }
  let mut c = Cur::new(payload, offset);
  let id = c.u64();
  let img_type = c.u8();
  let flags = c.u8();
  let desc_w = c.u32();
  let desc_h = c.u32();
  let mut meta = ImageMeta {
    id,
    flags,
    img_type,
    fmt: None,
  };

  match img_type {
    IMAGE_TYPE_BITMAP => {}
    IMAGE_TYPE_SURFACE => return Some((ParsedImage::Surface(c.u32()), meta)),
    IMAGE_TYPE_FROM_CACHE => return Some((ParsedImage::FromCache(id), meta)),
    IMAGE_TYPE_QUIC => {
      // `binary data`: a u32 size followed by the QUIC stream. The codec
      // header repeats the dimensions; the decoder refuses a mismatch.
      let data_size = c.u32() as usize;
      let start = c.pos;
      let end = (start + data_size).min(payload.len());
      if start >= end {
        return Some((ParsedImage::Other, meta));
      }
      return match crate::spice_quic::quic_decode(&payload[start..end], desc_w, desc_h) {
        Some(rgba) => Some((
          ParsedImage::Bitmap(Bitmap {
            width: desc_w,
            height: desc_h,
            format: BITMAP_FMT_32BIT,
            // QUIC rows are encoded top-down.
            top_down: true,
            rgba,
            indexed: Vec::new(),
            palette: Vec::new(),
          }),
          meta,
        )),
        None => Some((ParsedImage::Other, meta)),
      };
    }
    IMAGE_TYPE_LZ_RGB => {
      // `binary data`: a u32 size followed by the LZ blob (header + stream).
      let data_size = c.u32() as usize;
      let start = c.pos;
      let end = (start + data_size).min(payload.len());
      if start >= end {
        return Some((ParsedImage::Other, meta));
      }
      return match decompress_lz(&payload[start..end]) {
        Some(bmp) => Some((ParsedImage::Bitmap(bmp), meta)),
        None => Some((ParsedImage::Other, meta)),
      };
    }
    IMAGE_TYPE_JPEG => {
      // `binary data`: a u32 size followed by the JPEG stream. The scan's own
      // dimensions are authoritative (the descriptor duplicates them).
      let data_size = c.u32() as usize;
      let start = c.pos;
      let end = (start + data_size).min(payload.len());
      if start >= end {
        return Some((ParsedImage::Other, meta));
      }
      return match crate::vnc_rfb::jpeg_decode_rgba(&payload[start..end]) {
        Ok((width, height, rgba)) => Some((
          ParsedImage::Bitmap(Bitmap {
            width,
            height,
            format: BITMAP_FMT_32BIT,
            top_down: true,
            rgba,
            indexed: Vec::new(),
            palette: Vec::new(),
          }),
          meta,
        )),
        Err(_) => Some((ParsedImage::Other, meta)),
      };
    }
    _ => return Some((ParsedImage::Other, meta)),
  }

  let format = c.u8();
  let bmp_flags = c.u8();
  meta.fmt = Some(format);
  let width = c.u32();
  let height = c.u32();
  let stride = c.u32();
  let mut palette: Vec<u32> = Vec::new();
  if bmp_flags & BITMAP_FLAGS_PAL_FROM_CACHE != 0 {
    let _palette_id = c.u64();
  } else {
    let pal_off = c.u32() as usize;
    if pal_off != 0 {
      let mut p = Cur::new(payload, pal_off);
      let _unique = p.u64();
      let n = p.u16() as usize;
      palette.reserve(n);
      for _ in 0..n {
        palette.push(p.u32());
      }
    }
  }

  // The pixel data was appended directly after the bitmap fields.
  let data = c.remaining();
  let top_down = bmp_flags & BITMAP_FLAGS_TOP_DOWN != 0;

  let mut bmp = Bitmap {
    width,
    height,
    format,
    top_down,
    rgba: Vec::new(),
    indexed: Vec::new(),
    palette,
  };

  match format {
    BITMAP_FMT_32BIT | BITMAP_FMT_RGBA => {
      let row_bytes = (width as usize) * 4;
      bmp.rgba.reserve(row_bytes * height as usize);
      for row in 0..height as usize {
        let start = row * stride as usize;
        let end = start + row_bytes;
        if end > data.len() {
          break;
        }
        bmp.rgba.extend_from_slice(&data[start..end]);
      }
    }
    BITMAP_FMT_8BIT => {
      let row_bytes = width as usize;
      bmp.indexed.reserve(row_bytes * height as usize);
      for row in 0..height as usize {
        let start = row * stride as usize;
        let end = start + row_bytes;
        if end > data.len() {
          break;
        }
        bmp.indexed.extend_from_slice(&data[start..end]);
      }
    }
    BITMAP_FMT_1BIT_LE | BITMAP_FMT_1BIT_BE | BITMAP_FMT_4BIT_LE | BITMAP_FMT_4BIT_BE => {
      // Expand to one palette index per pixel; `blit_bitmap` then reads it as an
      // 8-bit paletted bitmap.
      let one_bit = matches!(format, BITMAP_FMT_1BIT_LE | BITMAP_FMT_1BIT_BE);
      let big_endian = matches!(format, BITMAP_FMT_1BIT_BE | BITMAP_FMT_4BIT_BE);
      let row_bytes = (width as usize * if one_bit { 1 } else { 4 }).div_ceil(8);
      bmp.indexed.reserve(width as usize * height as usize);
      for row in 0..height as usize {
        let start = row * stride as usize;
        if start + row_bytes > data.len() {
          break;
        }
        let bits = &data[start..start + row_bytes];
        for x in 0..width as usize {
          let idx = if one_bit {
            let byte = bits[x / 8];
            let bit = if big_endian { 7 - (x % 8) } else { x % 8 };
            (byte >> bit) & 1
          } else {
            let byte = bits[x / 2];
            let high = if big_endian { x % 2 == 0 } else { x % 2 == 1 };
            if high {
              byte >> 4
            } else {
              byte & 0x0f
            }
          };
          bmp.indexed.push(idx);
        }
      }
      bmp.format = BITMAP_FMT_8BIT;
    }
    BITMAP_FMT_16BIT => {
      // RGB565, little-endian. Unpacked into the same B,G,R,A byte order the
      // 32-bit path produces, so `blit_bitmap` needs no new branch.
      let row_bytes = width as usize * 2;
      bmp.rgba.reserve(width as usize * height as usize * 4);
      for row in 0..height as usize {
        let start = row * stride as usize;
        if start + row_bytes > data.len() {
          break;
        }
        for px in data[start..start + row_bytes].chunks_exact(2) {
          let v = u16::from_le_bytes([px[0], px[1]]);
          let r5 = ((v >> 11) & 0x1f) as u8;
          let g6 = ((v >> 5) & 0x3f) as u8;
          let b5 = (v & 0x1f) as u8;
          bmp.rgba.push((b5 << 3) | (b5 >> 2));
          bmp.rgba.push((g6 << 2) | (g6 >> 4));
          bmp.rgba.push((r5 << 3) | (r5 >> 2));
          bmp.rgba.push(0xff);
        }
      }
      bmp.format = BITMAP_FMT_32BIT;
    }
    BITMAP_FMT_24BIT => {
      // Three bytes per pixel, B/G/R on the wire.
      let row_bytes = width as usize * 3;
      bmp.rgba.reserve(width as usize * height as usize * 4);
      for row in 0..height as usize {
        let start = row * stride as usize;
        if start + row_bytes > data.len() {
          break;
        }
        for px in data[start..start + row_bytes].chunks_exact(3) {
          bmp.rgba.extend_from_slice(&[px[0], px[1], px[2], 0xff]);
        }
      }
      bmp.format = BITMAP_FMT_32BIT;
    }
    _ => return Some((ParsedImage::Other, meta)),
  }
  Some((ParsedImage::Bitmap(bmp), meta))
}

// ---------------------------------------------------------------------------
// Cursor
// ---------------------------------------------------------------------------

/// One decoded pointer shape (RGBA8), as the server sent it on the cursor
/// channel.
#[derive(Clone)]
pub(crate) struct CursorImage {
  pub(crate) width: usize,
  pub(crate) height: usize,
  pub(crate) hot_x: i32,
  pub(crate) hot_y: i32,
  pub(crate) rgba: Vec<u8>,
}

#[derive(Default)]
pub(crate) struct CursorState {
  pub(crate) image: Option<CursorImage>,
  pub(crate) x: i32,
  pub(crate) y: i32,
  /// False until the server reports a position (INIT / SET / MOVE): before
  /// that the relative fallback has no reference point and must not steer.
  pub(crate) pos_known: bool,
  /// Bumped when the shape changes; the UI re-uploads pixels only then.
  pub(crate) shape_seq: u64,
  /// Bumped when the position changes; the UI repositions every tick.
  pub(crate) pos_seq: u64,
  /// Shapes the server asked us to keep (`SPICE_CURSOR_FLAGS_CACHE_ME`).
  pub(crate) cache: HashMap<u64, CursorImage>,
}

/// Decode one cursor shape. Only the two formats a current server sends are
/// supported; anything else keeps the previous shape and says so once.
fn decode_cursor(
  cursor_type: u8,
  width: usize,
  height: usize,
  hot_x: i32,
  hot_y: i32,
  data: &[u8],
) -> Option<CursorImage> {
  if width == 0 || height == 0 || width > 1024 || height > 1024 {
    return None;
  }
  let px = width * height;
  let mut rgba = vec![0u8; px * 4];
  let bpp = match cursor_type {
    CURSOR_TYPE_ALPHA => 4,
    CURSOR_TYPE_COLOR24 => 3,
    other => {
      eprintln!("[spice] cursor type {other} is not decoded — pointer shape skipped");
      return None;
    }
  };
  if data.len() < px * bpp {
    return None;
  }
  for (dst, src) in rgba.chunks_exact_mut(4).zip(data.chunks_exact(bpp)) {
    // BGR(A) on the wire, like every other SPICE image.
    dst[0] = src[2];
    dst[1] = src[1];
    dst[2] = src[0];
    dst[3] = if bpp == 4 { src[3] } else { 255 };
  }
  Some(CursorImage {
    width,
    height,
    hot_x,
    hot_y,
    rgba,
  })
}

/// Read the `SpiceCursor` that ends `INIT` / `SET` and install it.
fn parse_cursor(c: &mut Cur, st: &mut CursorState) {
  let flags = c.u16();
  if flags & CURSOR_FLAG_NONE != 0 {
    return;
  }
  let id = c.u64();
  let cursor_type = c.u8();
  let width = c.u16() as usize;
  let height = c.u16() as usize;
  let hot_x = c.u16() as i32;
  let hot_y = c.u16() as i32;

  if flags & CURSOR_FLAG_FROM_CACHE != 0 {
    match st.cache.get(&id) {
      Some(img) => {
        st.image = Some(img.clone());
        st.shape_seq += 1;
      }
      // A miss keeps the previous shape: the server's cache may have been
      // reset out from under us, and a missing cursor is worse than a stale
      // one.
      None => eprintln!("[spice] cursor from-cache miss id={id} (keeping previous shape)"),
    }
    return;
  }
  let Some(img) = decode_cursor(cursor_type, width, height, hot_x, hot_y, c.remaining()) else {
    return;
  };
  if flags & CURSOR_FLAG_CACHE_ME != 0 {
    st.cache.insert(id, img.clone());
  }
  st.image = Some(img);
  st.shape_seq += 1;
}

// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------

/// One parsed SpiceBrush: solid colour or "pattern" (approximated as white
/// for text, where patterns are vanishingly rare).
fn parse_brush(c: &mut Cur) -> (u8, u32) {
  let brush_type = c.u8();
  match brush_type {
    BRUSH_TYPE_SOLID => (brush_type, c.u32()),
    // Pattern: image offset + position; we only need the type.
    2 => {
      let _pat_offset = c.u32();
      let _pos_x = c.i32();
      let _pos_y = c.i32();
      (brush_type, 0xffff_ffff)
    }
    _ => (brush_type, 0),
  }
}

/// True when the pixel falls inside at least one clip target.
fn covered(targets: &[Rect], x: i32, y: i32) -> bool {
  targets
    .iter()
    .any(|t| x >= t.left && x < t.right && y >= t.top && y < t.bottom)
}

/// SPICE_MSG_DISPLAY_DRAW_TEXT. The QXL driver's accelerated console renders
/// characters here (raster glyph masks) rather than as bitmap copies — leaving
/// this unimplemented means typed characters never appear and erased cells
/// never clear (the "overlapping text" symptom).
fn draw_text(frame: &mut FullFrame, payload: &[u8], c: &mut Cur, targets: &[Rect]) {
  let str_off = c.u32() as usize;
  let back_area = c.rect();
  let (_fore_type, fore_color) = parse_brush(c);
  let (back_type, back_color) = parse_brush(c);
  let _fore_mode = c.u16();
  let back_mode = c.u16();

  let opaque_back =
    back_type == BRUSH_TYPE_SOLID && back_mode & ROPD_OP_PUT != 0 && back_color != 0xffff_ffff;
  if opaque_back {
    let rgba = xrgb_to_rgba(back_color);
    for t in targets {
      if let Some(r) = back_area.intersect(t) {
        fill_rect(frame, &r, rgba);
      }
    }
  }

  if str_off == 0 || str_off >= payload.len() {
    return;
  }
  let mut s = Cur::new(payload, str_off);
  let count = s.u16() as usize;
  let flags = s.u8();
  let (bpp, top_down) = if flags & STRING_RASTER_A8 != 0 {
    (8, flags & STRING_RASTER_TOP_DOWN != 0)
  } else if flags & STRING_RASTER_A4 != 0 {
    (4, flags & STRING_RASTER_TOP_DOWN != 0)
  } else if flags & STRING_RASTER_A1 != 0 {
    (1, flags & STRING_RASTER_TOP_DOWN != 0)
  } else {
    return; // vector glyphs: never produced by QXL raster text
  };
  let fore = if fore_color == 0xffff_ffff {
    [255, 255, 255, 255]
  } else {
    xrgb_to_rgba(fore_color)
  };

  for _ in 0..count {
    let render_x = s.i32();
    let render_y = s.i32();
    let origin_x = s.i32();
    let origin_y = s.i32();
    let w = s.u16() as usize;
    let h = s.u16() as usize;
    let row_bytes = match bpp {
      1 => (w + 7) / 8,
      4 => (w * 4).div_ceil(8),
      _ => w,
    };
    let data_start = s.pos;
    let data_len = row_bytes * h;
    s.pos += data_len;
    if data_start + data_len > payload.len() || w == 0 || h == 0 {
      continue;
    }
    let data = &payload[data_start..data_start + data_len];
    let left = render_x + origin_x;
    let top = render_y + origin_y;
    // Rows are stored bottom-up unless RASTER_TOP_DOWN is set.
    for row in 0..h {
      let src_row = if top_down { row } else { h - 1 - row };
      let y = top as usize + row;
      if y >= frame.height as usize {
        continue;
      }
      let row_off = src_row * row_bytes;
      for col in 0..w {
        let x = left as usize + col;
        if x >= frame.width as usize {
          continue;
        }
        if !covered(targets, x as i32, y as i32) {
          continue;
        }
        let on = match bpp {
          1 => (data[row_off + col / 8] >> (col % 8)) & 1 != 0,
          4 => {
            let byte = data[row_off + col / 2];
            let nibble = if col % 2 == 0 { byte >> 4 } else { byte & 0x0f };
            nibble != 0
          }
          _ => data[row_off + col] != 0,
        };
        if !on {
          continue;
        }
        let d = (y * frame.width as usize + x) * 4;
        frame.rgba[d..d + 4].copy_from_slice(&fore);
      }
    }
  }
}

/// Union `r` into the accumulator (both in signed framebuffer coordinates).
fn touch_rect(acc: &mut Option<Rect>, r: Rect) {
  *acc = Some(match *acc {
    None => r,
    Some(a) => Rect {
      left: a.left.min(r.left),
      top: a.top.min(r.top),
      right: a.right.max(r.right),
      bottom: a.bottom.max(r.bottom),
    },
  });
}

/// The whole framebuffer as an update rectangle.
fn whole_update(frame: &FullFrame) -> UpdateRect {
  UpdateRect {
    x: 0,
    y: 0,
    w: frame.width,
    h: frame.height,
  }
}

/// Clip a touched region to the framebuffer, or `None` when nothing is left.
fn clipped_update(touched: Option<Rect>, frame: &FullFrame) -> Option<UpdateRect> {
  let r = touched?;
  let left = r.left.max(0).min(frame.width as i32);
  let top = r.top.max(0).min(frame.height as i32);
  let right = r.right.max(0).min(frame.width as i32);
  let bottom = r.bottom.max(0).min(frame.height as i32);
  if right <= left || bottom <= top {
    return None;
  }
  Some(UpdateRect {
    x: left as u32,
    y: top as u32,
    w: (right - left) as u32,
    h: (bottom - top) as u32,
  })
}

fn xrgb_to_rgba(color: u32) -> [u8; 4] {
  [
    ((color >> 16) & 0xff) as u8,
    ((color >> 8) & 0xff) as u8,
    (color & 0xff) as u8,
    255,
  ]
}

fn fill_rect(frame: &mut FullFrame, rect: &Rect, rgba: [u8; 4]) {
  let fw = frame.width as i32;
  let fh = frame.height as i32;
  let r = Rect {
    left: rect.left.max(0),
    top: rect.top.max(0),
    right: rect.right.min(fw),
    bottom: rect.bottom.min(fh),
  };
  if r.w() <= 0 || r.h() <= 0 {
    return;
  }
  let px = u32::from_le_bytes(rgba);
  for y in r.top..r.bottom {
    let row = (y as usize) * (fw as usize) * 4;
    for x in r.left..r.right {
      let off = row + (x as usize) * 4;
      frame.rgba[off..off + 4].copy_from_slice(&px.to_le_bytes());
    }
  }
}

fn invert_rect(frame: &mut FullFrame, rect: &Rect) {
  let fw = frame.width as i32;
  let fh = frame.height as i32;
  let r = Rect {
    left: rect.left.max(0),
    top: rect.top.max(0),
    right: rect.right.min(fw),
    bottom: rect.bottom.min(fh),
  };
  if r.w() <= 0 || r.h() <= 0 {
    return;
  }
  for y in r.top..r.bottom {
    let row = (y as usize) * (fw as usize) * 4;
    for x in r.left..r.right {
      let off = row + (x as usize) * 4;
      frame.rgba[off] = 255 - frame.rgba[off];
      frame.rgba[off + 1] = 255 - frame.rgba[off + 1];
      frame.rgba[off + 2] = 255 - frame.rgba[off + 2];
    }
  }
}

/// Copy a rectangle inside the primary surface — a scroll, or a window being
/// moved. Source and destination usually overlap, so the rows are snapshotted
/// before anything is written.
fn copy_surface_rect(frame: &mut FullFrame, dst: &Rect, src_left: i32, src_top: i32) {
  let fw = frame.width as i32;
  let fh = frame.height as i32;
  let d = Rect {
    left: dst.left.max(0),
    top: dst.top.max(0),
    right: dst.right.min(fw),
    bottom: dst.bottom.min(fh),
  };
  if d.w() <= 0 || d.h() <= 0 {
    return;
  }
  // Keep the source inside the surface; a scroll always is, and a
  // non-conforming server should not make us read past the buffer.
  let sx = src_left + (d.left - dst.left);
  let sy = src_top + (d.top - dst.top);
  if sx < 0 || sy < 0 || sx + d.w() > fw || sy + d.h() > fh {
    return;
  }
  let (sx, sy) = (sx as usize, sy as usize);
  let w = d.w() as usize;
  let h = d.h() as usize;
  let stride = frame.width as usize * 4;
  let mut scratch = Vec::with_capacity(w * h * 4);
  for row in 0..h {
    let s = (sy + row) * stride + sx * 4;
    scratch.extend_from_slice(&frame.rgba[s..s + w * 4]);
  }
  for row in 0..h {
    let d = (d.top as usize + row) * stride + d.left as usize * 4;
    frame.rgba[d..d + w * 4].copy_from_slice(&scratch[row * w * 4..(row + 1) * w * 4]);
  }
}

fn blit_bitmap(frame: &mut FullFrame, dst: &Rect, src_area: &Rect, bmp: &Bitmap) {
  let fw = frame.width as i32;
  let fh = frame.height as i32;
  let dst = Rect {
    left: dst.left.max(0),
    top: dst.top.max(0),
    right: dst.right.min(fw),
    bottom: dst.bottom.min(fh),
  };
  if dst.w() <= 0 || dst.h() <= 0 {
    return;
  }
  // Use the destination size; source is cropped by src_area (no scaling).
  let w = dst.w().min(src_area.w());
  let h = dst.h().min(src_area.h());
  for row in 0..h {
    let image_y = src_area.top + row;
    // Bitmaps are stored bottom-up unless SPICE_BITMAP_FLAGS_TOP_DOWN is set:
    // image row y then lives in data row `height - 1 - y`.
    let src_y = if bmp.top_down {
      image_y
    } else {
      bmp.height as i32 - 1 - image_y
    };
    if src_y < 0 || src_y >= bmp.height as i32 {
      continue;
    }
    let src_y = src_y as usize;
    let dst_y = dst.top as usize + row as usize;
    // `rgba`/`indexed` were unpacked row by row at `width` pixels each, so
    // indexing by the wire stride would skip padding that is not there.
    let src_row = src_y * bmp.width as usize * 4;
    let dst_row = dst_y * fw as usize;
    for col in 0..w {
      let src_x = (src_area.left + col) as usize;
      if src_x >= bmp.width as usize {
        break;
      }
      let d = (dst_row + dst.left as usize + col as usize) * 4;
      match bmp.format {
        BITMAP_FMT_32BIT | BITMAP_FMT_RGBA => {
          let s = src_row + src_x * 4;
          if s + 4 > bmp.rgba.len() {
            continue;
          }
          frame.rgba[d] = bmp.rgba[s + 2];
          frame.rgba[d + 1] = bmp.rgba[s + 1];
          frame.rgba[d + 2] = bmp.rgba[s];
          frame.rgba[d + 3] = 0xff;
        }
        BITMAP_FMT_8BIT => {
          let s = src_y * bmp.width as usize + src_x;
          if s >= bmp.indexed.len() {
            continue;
          }
          let idx = bmp.indexed[s] as usize;
          let color = bmp.palette.get(idx).copied().unwrap_or(0);
          frame.rgba[d] = ((color >> 16) & 0xff) as u8;
          frame.rgba[d + 1] = ((color >> 8) & 0xff) as u8;
          frame.rgba[d + 2] = (color & 0xff) as u8;
          frame.rgba[d + 3] = 0xff;
        }
        _ => {}
      }
    }
  }
}

/// One-shot helper used by the connection command: connect, read display
/// messages until the first complete primary frame is available or `budget`
/// messages were consumed, and hand back the latest frame.
pub async fn first_frame(
  client: &mut SpiceClient,
  frame: &mut FullFrame,
  budget: usize,
) -> Result<bool, String> {
  for _ in 0..budget {
    if client.poll_display(frame).await?.is_some() && client.width() > 0 {
      return Ok(true);
    }
  }
  Ok(client.width() > 0)
}

pub type SurfaceMap = HashMap<u32, ()>;

#[cfg(test)]
mod playback_parse_tests {
  use super::{parse_playback_mute, parse_playback_start, parse_playback_volume};

  #[test]
  fn start_carries_channels_format_and_rate() {
    let mut p = Vec::new();
    p.extend_from_slice(&2u32.to_le_bytes());
    p.extend_from_slice(&1u32.to_le_bytes());
    p.extend_from_slice(&48_000u32.to_le_bytes());
    assert_eq!(parse_playback_start(&p), Some((2, 1, 48_000)));
    assert_eq!(parse_playback_start(&p[..8]), None);
  }

  #[test]
  fn volume_is_averaged_across_channels() {
    let mut p = vec![2u8];
    p.extend_from_slice(&1_000u16.to_le_bytes());
    p.extend_from_slice(&3_000u16.to_le_bytes());
    assert_eq!(parse_playback_volume(&p), Some(2_000));
    assert_eq!(parse_playback_volume(&[0u8]), None);
    assert_eq!(parse_playback_volume(&[1u8, 0]), None);
  }

  #[test]
  fn mute_reads_the_flag_byte() {
    assert!(parse_playback_mute(&[1]));
    assert!(!parse_playback_mute(&[0]));
    assert!(!parse_playback_mute(&[]));
  }
}
