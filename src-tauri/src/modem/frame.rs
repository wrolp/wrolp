//! ZMODEM wire framing: ZDLE escaping, header frames, data subpackets, and an
//! incremental decoder that tolerates arbitrary chunk boundaries.
//!
//! Mirrors lrzsz (`zm.c`): `zsendline`, `zsbhdr`, `zsbh32`, `zsdata`, `zsda32`,
//! `zgethdr`, `zrdata` / `zrdat32`.

// The complete ZMODEM frame/capability constant vocabulary is kept here for
// protocol completeness even when a given type is not yet exercised.
#![allow(dead_code)]

use super::crc::{crc16_xmodem, crc16_zmodem, crc32_ieee, crc32_zmodem_valid};

pub const ZPAD: u8 = b'*';
pub const ZDLE: u8 = 0x18;
pub const ZBIN: u8 = b'A';
pub const ZHEX: u8 = b'B';
pub const ZBIN32: u8 = b'C';

pub const XON: u8 = 0x11;
pub const XOFF: u8 = 0x13;

pub const ZRQINIT: u8 = 0;
pub const ZRINIT: u8 = 1;
pub const ZSINIT: u8 = 2;
pub const ZACK: u8 = 3;
pub const ZFILE: u8 = 4;
pub const ZSKIP: u8 = 5;
pub const ZNAK: u8 = 6;
pub const ZABORT: u8 = 7;
pub const ZFIN: u8 = 8;
pub const ZRPOS: u8 = 9;
pub const ZDATA: u8 = 10;
pub const ZEOF: u8 = 11;
pub const ZFERR: u8 = 12;
pub const ZCRC: u8 = 13;
pub const ZCHALLENGE: u8 = 14;
pub const ZCOMPL: u8 = 15;
pub const ZCAN: u8 = 16;
pub const ZFREECNT: u8 = 17;
pub const ZCOMMAND: u8 = 18;
pub const ZSTDERR: u8 = 19;

pub const ZCRCE: u8 = b'h';
pub const ZCRCG: u8 = b'i';
pub const ZCRCQ: u8 = b'j';
pub const ZCRCW: u8 = b'k';
pub const ZRUB0: u8 = b'l';
pub const ZRUB1: u8 = b'm';

// ZRINIT capability flags (lrzsz zm.h).
pub const CANFDX: u32 = 0x01;
pub const CANOVIO: u32 = 0x02;
pub const CANBRK: u32 = 0x04;
pub const CANLZW: u32 = 0x10;
pub const CANFC32: u32 = 0x20;
pub const ESCCTL: u32 = 0x40;
pub const ESC8: u32 = 0x80;

/** Encode one byte the way lrzsz `zsendline` does with `Zctlesc` enabled. */
pub fn escape_byte(out: &mut Vec<u8>, byte: u8) {
  // Bytes with either bit 5 or 6 set ((c & 0x60) != 0) pass through untouched.
  if byte & 0x60 != 0 {
    out.push(byte);
  } else if byte == 0x7F {
    out.extend_from_slice(&[ZDLE, ZRUB0]);
  } else if byte == 0xFF {
    out.extend_from_slice(&[ZDLE, ZRUB1]);
  } else {
    out.extend_from_slice(&[ZDLE, byte ^ 0x40]);
  }
}

pub fn escape_bytes(data: &[u8]) -> Vec<u8> {
  let mut out = Vec::with_capacity(data.len() + data.len() / 8);
  for &b in data {
    escape_byte(&mut out, b);
  }
  out
}

/** Decode the byte following ZDLE. `None` = flow-control byte to drop. */
pub fn unescape_zdle(byte: u8) -> Result<Option<u8>, String> {
  match byte {
    ZDLE | ZRUB0 | ZRUB1 | ZCRCE | ZCRCG | ZCRCQ | ZCRCW => Ok(Some(byte)),
    // In a Rust pattern `|` is an or-pattern, so the high-bit variants are
    // spelled out as literals rather than `XON | 0x80`.
    0x11 | 0x91 | 0x13 | 0x93 | 0x10 | 0x90 => Ok(None),
    _ if byte & 0x60 == 0x40 => Ok(Some(byte ^ 0x40)),
    _ => Err(format!("invalid ZDLE escape 0x{byte:02x}")),
  }
}

fn decode_hex_pairs(text: &str) -> Result<Vec<u8>, ()> {
  let bytes = text.as_bytes();
  if bytes.len() % 2 != 0 {
    return Err(());
  }
  let nibble = |c: u8| -> Result<u8, ()> {
    match c {
      b'0'..=b'9' => Ok(c - b'0'),
      b'a'..=b'f' => Ok(c - b'a' + 10),
      b'A'..=b'F' => Ok(c - b'A' + 10),
      _ => Err(()),
    }
  };
  bytes
    .chunks_exact(2)
    .map(|pair| Ok((nibble(pair[0])? << 4) | nibble(pair[1])?))
    .collect()
}

fn flags_bytes(flags: u32) -> [u8; 4] {
  flags.to_le_bytes()
}

pub fn header_flags(flags: &[u8]) -> u32 {
  if flags.len() < 4 {
    return 0;
  }
  u32::from_le_bytes([flags[0], flags[1], flags[2], flags[3]])
}

/** lrzsz puts the ZRINIT capability byte in ZF0 — the last argument byte on
 *  the wire, i.e. the high byte of the little-endian argument. Accept a low
 *  byte too so foreign clients that treat it as a plain number still work. */
pub fn zrinit_arg(flags: u32) -> u32 {
  (flags & 0xFF) << 24
}

/** Capability flags carried by a ZRINIT header argument. */
pub fn zrinit_flags(arg: u32) -> u32 {
  ((arg >> 24) | arg) & 0xFF
}

/** Build a ZBIN32 header frame (`ZPAD ZDLE 'C' ...`). */
pub fn encode_header(frame_type: u8, flags: u32, crc32: bool) -> Vec<u8> {
  let mut body = Vec::with_capacity(5);
  body.push(frame_type);
  body.extend_from_slice(&flags_bytes(flags));
  let mut out = vec![ZPAD, ZDLE];
  if crc32 {
    out.push(ZBIN32);
    out.extend_from_slice(&escape_bytes(&body));
    let fcs = crc32_ieee(&body);
    out.extend_from_slice(&escape_bytes(&fcs.to_le_bytes()));
  } else {
    out.push(ZBIN);
    out.extend_from_slice(&escape_bytes(&body));
    let fcs = crc16_zmodem(&body);
    out.extend_from_slice(&escape_bytes(&fcs.to_be_bytes()));
  }
  out
}

/** Build the hex header lrzsz emits for `ZRQINIT` (`**\x18B00...`).
 *  The 4-byte argument is written as the raw little-endian wire bytes of the
 *  numeric value (same layout as binary headers). */
pub fn encode_hex_header(frame_type: u8, flags: u32) -> Vec<u8> {
  let mut body = Vec::with_capacity(5);
  body.push(frame_type & 0x7F);
  body.extend_from_slice(&flags.to_le_bytes());
  let fcs = crc16_zmodem(&body);
  let mut text = String::with_capacity(14);
  for b in body.iter().chain(fcs.to_be_bytes().iter()) {
    text.push_str(&format!("{b:02x}"));
  }
  let mut out = vec![ZPAD, ZPAD, ZDLE, ZHEX];
  out.extend_from_slice(text.as_bytes());
  out.extend_from_slice(&[0x0D, 0x8A, XON]);
  out
}

/** Build a data subpacket terminated by `end` (ZCRCE/G/Q/W). */
pub fn encode_subpacket(data: &[u8], end: u8, crc32: bool) -> Vec<u8> {
  let mut out = Vec::with_capacity(data.len() + 16);
  out.extend_from_slice(&escape_bytes(data));
  out.push(ZDLE);
  out.push(end);
  let mut covered = data.to_vec();
  covered.push(end);
  if crc32 {
    let fcs = crc32_ieee(&covered);
    for shift in [0, 8, 16, 24] {
      let byte = (fcs >> shift) as u8;
      // lrzsz: bytes with (c & 0140) go raw, otherwise zsendline escapes.
      if byte & 0x60 != 0 {
        out.push(byte);
      } else {
        escape_byte(&mut out, byte);
      }
    }
  } else {
    // lrzsz zsdata(): CRC-16/XMODEM of payload+end, sent big-endian.
    let fcs = crc16_zmodem(&covered);
    out.extend_from_slice(&escape_bytes(&fcs.to_be_bytes()));
  }
  if end == ZCRCW {
    out.push(XON);
  }
  out
}

/** One decoded protocol event from the byte stream. */
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FrameEvent {
  Header {
    frame_type: u8,
    flags: u32,
    crc32: bool,
  },
  /// Data subpacket belonging to the preceding ZFILE / ZSINIT / ZDATA header.
  Data {
    data: Vec<u8>,
    end: u8,
  },
  /// 5 or more consecutive CAN bytes.
  Cancel,
  /// A malformed frame header or subpacket was discarded.
  Error(String),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum State {
  Hunt,
  AfterPad,
  AfterZdle,
  BinHeader,
  HexHeader,
  /// After a hex header that expects a data subpacket: skip the `\r\x8a\x11`
  /// terminator before the subpacket's first ZDLE byte.
  HexTrailer,
  Data,
  DataCrc,
}

/** Incremental ZMODEM frame decoder; chunk boundaries are arbitrary. */
pub struct FrameDecoder {
  state: State,
  cancels: u8,
  escape: bool,
  crc32: bool,
  use_crc32_next: bool,
  raw: Vec<u8>,
  need: usize,
  hex: Vec<u8>,
  payload: Vec<u8>,
  crc_bytes: Vec<u8>,
  end: u8,
  expect_data: bool,
  /// ZFILE / ZSINIT carry one subpacket; ZDATA carries a stream of them.
  data_role_data: bool,
}

impl Default for FrameDecoder {
  fn default() -> Self {
    Self::new()
  }
}

impl FrameDecoder {
  pub fn new() -> Self {
    Self {
      state: State::Hunt,
      cancels: 0,
      escape: false,
      crc32: false,
      use_crc32_next: false,
      raw: Vec::new(),
      need: 0,
      hex: Vec::new(),
      payload: Vec::new(),
      crc_bytes: Vec::new(),
      end: 0,
      expect_data: false,
      data_role_data: false,
    }
  }

  pub fn reset(&mut self) {
    *self = Self::new();
  }

  pub fn in_transfer(&self) -> bool {
    matches!(
      self.state,
      State::Data | State::DataCrc | State::BinHeader | State::HexHeader
    )
  }

  pub fn feed(&mut self, bytes: &[u8]) -> Vec<FrameEvent> {
    let mut events = Vec::new();
    for &byte in bytes {
      self.feed_byte(byte, &mut events);
    }
    events
  }

  fn count_cancel(&mut self, byte: u8, events: &mut Vec<FrameEvent>) -> bool {
    if byte == ZDLE {
      self.cancels += 1;
      if self.cancels >= 5 {
        self.cancels = 0;
        events.push(FrameEvent::Cancel);
        self.reset();
        return true;
      }
    } else {
      self.cancels = 0;
    }
    false
  }

  fn feed_byte(&mut self, byte: u8, events: &mut Vec<FrameEvent>) {
    match self.state {
      State::Hunt => {
        if self.count_cancel(byte, events) {
          return;
        }
        if byte == ZPAD || byte == 0xAA {
          self.state = State::AfterPad;
        }
      }
      State::AfterPad => {
        if byte == ZPAD || byte == 0xAA {
          return;
        }
        if byte == ZDLE {
          self.state = State::AfterZdle;
        } else {
          self.state = State::Hunt;
          self.feed_byte(byte, events);
        }
      }
      State::AfterZdle => match byte {
        ZBIN => self.start_bin(false),
        ZBIN32 => self.start_bin(true),
        ZHEX | 0xC2 => {
          self.hex.clear();
          self.state = State::HexHeader;
        }
        ZDLE => {
          if self.count_cancel(byte, events) {
            return;
          }
          self.state = State::AfterZdle;
        }
        _ => {
          self.state = State::Hunt;
          self.feed_byte(byte, events);
        }
      },
      State::BinHeader => {
        self.push_bin_byte(byte, events);
      }
      State::HexHeader => {
        if byte == 0x0D || byte == 0x0A || byte == XON || byte == XOFF {
          return;
        }
        if !byte.is_ascii_hexdigit() {
          self.state = State::Hunt;
          return;
        }
        self.hex.push(byte);
        if self.hex.len() == 14 {
          let text = String::from_utf8_lossy(&self.hex);
          if let Ok(raw) = decode_hex_pairs(&text) {
            let body = &raw[..5];
            let crc = &raw[5..];
            let valid = crc16_xmodem(&[body, crc].concat()) == 0;
            if valid {
              self.use_crc32_next = false;
              self.emit_header(body[0], &body[1..5], false, true, events);
            } else {
              events.push(FrameEvent::Error("bad hex header CRC".into()));
              self.state = State::Hunt;
            }
          } else {
            self.state = State::Hunt;
          }
        }
      }
      State::HexTrailer => {
        if matches!(byte, 0x0D | 0x0A | 0x8A | XON | XOFF) {
          return;
        }
        self.state = State::Data;
        self.feed_byte(byte, events);
      }
      State::Data => {
        if self.escape {
          self.escape = false;
          if matches!(byte, ZCRCE | ZCRCG | ZCRCQ | ZCRCW) {
            self.end = byte;
            self.crc_bytes.clear();
            self.state = State::DataCrc;
            return;
          }
          match unescape_zdle(byte) {
            Ok(Some(v)) => self.payload.push(v),
            Ok(None) => {}
            Err(msg) => {
              events.push(FrameEvent::Error(msg));
              self.state = State::Hunt;
            }
          }
        } else if byte == ZDLE {
          self.escape = true;
        } else if byte == XON || byte == XOFF {
          // Flow control in the clear.
        } else {
          self.payload.push(byte);
        }
      }
      State::DataCrc => {
        let mut value = None;
        if self.escape {
          self.escape = false;
          match unescape_zdle(byte) {
            Ok(Some(v)) => value = Some(v),
            Ok(None) => {}
            Err(msg) => {
              events.push(FrameEvent::Error(msg));
              self.state = State::Hunt;
              return;
            }
          }
        } else if byte == ZDLE && self.crc32 {
          // In CRC32 mode FCS bytes are escaped via zsendline.
          self.escape = true;
          return;
        } else if byte == ZDLE && !self.crc32 {
          self.escape = true;
          return;
        } else {
          value = Some(byte);
        }
        if let Some(v) = value {
          self.crc_bytes.push(v);
          let need = if self.crc32 { 4 } else { 2 };
          if self.crc_bytes.len() >= need {
            self.finish_subpacket(events);
          }
        }
      }
    }
  }

  fn start_bin(&mut self, crc32: bool) {
    self.crc32 = crc32;
    self.raw.clear();
    self.need = if crc32 { 9 } else { 7 };
    self.escape = false;
    self.state = State::BinHeader;
  }

  fn push_bin_byte(&mut self, byte: u8, events: &mut Vec<FrameEvent>) {
    if self.escape {
      self.escape = false;
      match unescape_zdle(byte) {
        Ok(Some(v)) => self.raw.push(v),
        Ok(None) => {}
        Err(msg) => {
          events.push(FrameEvent::Error(msg));
          self.state = State::Hunt;
        }
      }
    } else if byte == ZDLE {
      self.escape = true;
    } else if byte == XON || byte == XOFF {
      // Flow control in the clear.
    } else {
      self.raw.push(byte);
    }
    if self.raw.len() >= self.need {
      let body = self.raw[..5].to_vec();
      let crc = self.raw[5..].to_vec();
      let valid = if self.crc32 {
        crc32_zmodem_valid(&[body.as_slice(), crc.as_slice()].concat())
      } else {
        crc16_xmodem(&[body.as_slice(), crc.as_slice()].concat()) == 0
      };
      if valid {
        self.use_crc32_next = self.crc32;
        self.emit_header(body[0], &body[1..5], self.crc32, false, events);
      } else {
        events.push(FrameEvent::Error(format!(
          "bad binary header CRC (type {})",
          body[0]
        )));
        self.state = State::Hunt;
      }
    }
  }

  fn emit_header(
    &mut self,
    frame_type: u8,
    flags: &[u8],
    crc32: bool,
    hex: bool,
    events: &mut Vec<FrameEvent>,
  ) {
    let flags = header_flags(flags);
    events.push(FrameEvent::Header {
      frame_type,
      flags,
      crc32,
    });
    if matches!(frame_type, ZFILE | ZSINIT | ZDATA) {
      self.crc32 = crc32;
      self.payload.clear();
      self.crc_bytes.clear();
      self.escape = false;
      self.expect_data = true;
      self.data_role_data = frame_type == ZDATA;
      // Hex headers are followed by `\r\x8a\x11` before the subpacket; a binary
      // header has no trailer.
      self.state = if hex { State::HexTrailer } else { State::Data };
    } else {
      self.expect_data = false;
      self.state = State::Hunt;
    }
  }

  fn finish_subpacket(&mut self, events: &mut Vec<FrameEvent>) {
    let payload = std::mem::take(&mut self.payload);
    let crc = std::mem::take(&mut self.crc_bytes);
    let end = self.end;
    let valid = if self.crc32 {
      let mut frame = payload.clone();
      frame.push(end);
      frame.extend_from_slice(&crc);
      crc32_zmodem_valid(&frame)
    } else {
      let mut frame = payload.clone();
      frame.push(end);
      frame.extend_from_slice(&crc);
      crc16_xmodem(&frame) == 0
    };
    if !valid {
      events.push(FrameEvent::Error("bad subpacket CRC".into()));
      self.state = State::Hunt;
      return;
    }
    events.push(FrameEvent::Data { data: payload, end });
    if end == ZCRCE || !self.data_role_data || !self.expect_data {
      self.expect_data = false;
      self.state = State::Hunt;
    } else {
      // ZCRCG / ZCRCQ / ZCRCW keep a ZDATA subpacket stream open.
      self.state = State::Data;
    }
  }
}

/** Build the 8x CAN + erase + ETX cancel sequence lrzsz terminals send. */
pub fn cancel_sequence() -> Vec<u8> {
  let mut out = vec![ZDLE; 8];
  out.extend_from_slice(&[0x08; 8]);
  out.push(0x03);
  out
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn escape_and_unescape_roundtrip() {
    let raw: Vec<u8> = (0..=255).collect();
    let enc = escape_bytes(&raw);
    // Feed the escaped stream one byte at a time through the decoder's unescape.
    let mut dec = Vec::new();
    let mut i = 0;
    while i < enc.len() {
      if enc[i] == ZDLE {
        i += 1;
        if let Some(v) = unescape_zdle(enc[i]).unwrap() {
          dec.push(v);
        }
      } else {
        dec.push(enc[i]);
      }
      i += 1;
    }
    assert_eq!(dec, raw);
  }

  #[test]
  fn hex_header_for_zrqinit() {
    let frame = encode_hex_header(ZRQINIT, 0);
    assert!(frame.starts_with(&[ZPAD, ZPAD, ZDLE, ZHEX]));
    let mut dec = FrameDecoder::new();
    let events = dec.feed(&frame);
    assert_eq!(
      events,
      vec![FrameEvent::Header {
        frame_type: ZRQINIT,
        flags: 0,
        crc32: false
      }]
    );
  }

  #[test]
  fn bin_header_crc16_and_crc32_split_across_chunks() {
    for crc32 in [false, true] {
      let frame = encode_header(ZRINIT, CANFDX | CANOVIO | CANFC32, crc32);
      let mut dec = FrameDecoder::new();
      let mut events = Vec::new();
      for chunk in frame.chunks(1) {
        events.extend(dec.feed(chunk));
      }
      assert_eq!(
        events,
        vec![FrameEvent::Header {
          frame_type: ZRINIT,
          flags: CANFDX | CANOVIO | CANFC32,
          crc32
        }]
      );
    }
  }

  #[test]
  fn data_subpacket_roundtrip_and_bad_crc() {
    for crc32 in [false, true] {
      let data: Vec<u8> = (0..=255).cycle().take(700).collect();
      let mut frame = encode_header(ZDATA, 0, crc32);
      frame.extend_from_slice(&encode_subpacket(&data, ZCRCE, crc32));
      let mut dec = FrameDecoder::new();
      let mut events = Vec::new();
      for chunk in frame.chunks(7) {
        events.extend(dec.feed(chunk));
      }
      assert!(matches!(events[0], FrameEvent::Header { frame_type: ZDATA, .. }));
      assert_eq!(events[1], FrameEvent::Data { data, end: ZCRCE });
    }

    let mut bad = encode_header(ZDATA, 0, false);
    bad.extend_from_slice(&encode_subpacket(b"hello", ZCRCE, false));
    let len = bad.len();
    bad[len - 1] ^= 1;
    let events = FrameDecoder::new().feed(&bad);
    assert!(events.iter().any(|e| matches!(e, FrameEvent::Error(_))));
  }

  #[test]
  fn real_lrzsz_header_vectors() {
    // Captured from lrzsz `sz` / client ZRINIT / ZRPOS exchanges:
    // hex headers with CRC-16/XMODEM over binary [type, hdr0..3].
    let zrinit = b"**\x18B0100000027fed4\r\x8a";
    let events = FrameDecoder::new().feed(zrinit);
    assert!(events.iter().any(|e| matches!(
      e,
      FrameEvent::Header { frame_type: ZRINIT, flags, .. } if zrinit_flags(*flags) == 0x27
    )));
    let zrpos = b"**\x18B0900000000a87c\r\x8a";
    let events = FrameDecoder::new().feed(zrpos);
    assert!(events.iter().any(|e| matches!(
      e,
      FrameEvent::Header { frame_type: ZRPOS, .. }
    )));
    // Binary CRC32 header for ZFILE with flags 0, CRC32 = 0x33a251dd (LSB first).
    let zfile = [0x2A, 0x18, 0x43, 0x04, 0, 0, 0, 0, 0xDD, 0x51, 0xA2, 0x33];
    let events = FrameDecoder::new().feed(&zfile);
    assert!(events.contains(&FrameEvent::Header {
      frame_type: ZFILE,
      flags: 0,
      crc32: true,
    }));
  }

  #[test]
  fn cancel_after_five_can() {
    let events = FrameDecoder::new().feed(&[ZDLE; 6]);
    assert_eq!(events, vec![FrameEvent::Cancel]);
  }
}
