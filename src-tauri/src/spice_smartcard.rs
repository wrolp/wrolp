//! SPICE smartcard redirection (VSC protocol over the smartcard channel).
//!
//! The client is the VSC "Client" — the side that owns the cards. It announces
//! readers, sends ATRs after card insertion and answers the guest's APDUs. The
//! guest (`vsmartcard` driver) is the VSC "Host": it allocates reader ids (the
//! ack is a `VSC_Error` carrying the id) and forwards APDUs from `pcscd`.
//!
//! On Windows the cards are real PC/SC readers, driven through winscard.dll.
//! On other platforms the worker enumerates nothing, so the guest simply never
//! sees a reader.

use std::sync::mpsc::Sender;
use std::time::Duration;

use tokio::sync::oneshot;

// --- VSC protocol (libcacard vscard_common.h) -------------------------------

pub const UNDEFINED_READER_ID: u32 = 0xffff_ffff;

pub const VSC_INIT: u32 = 1;
pub const VSC_ERROR: u32 = 2;
pub const VSC_READER_ADD: u32 = 3;
pub const VSC_READER_REMOVE: u32 = 4;
pub const VSC_ATR: u32 = 5;
pub const VSC_CARD_REMOVE: u32 = 6;
pub const VSC_APDU: u32 = 7;
pub const VSC_FLUSH: u32 = 8;
pub const VSC_FLUSH_COMPLETE: u32 = 9;

/// `VReaderStatus` value used in a `VSC_Error` reply to an APDU.
pub const READER_NO_CARD: u32 = 1;

/// One VSC packet: header (type, reader id, length) + payload, little-endian.
pub fn vsc_packet(type_: u32, reader_id: u32, data: &[u8]) -> Vec<u8> {
  let mut p = Vec::with_capacity(12 + data.len());
  p.extend_from_slice(&type_.to_le_bytes());
  p.extend_from_slice(&reader_id.to_le_bytes());
  p.extend_from_slice(&(data.len() as u32).to_le_bytes());
  p.extend_from_slice(data);
  p
}

/// Parse a SPICE smartcard data payload into `(type, reader_id, data)`.
pub fn parse_vsc(payload: &[u8]) -> Option<(u32, u32, &[u8])> {
  if payload.len() < 12 {
    return None;
  }
  let type_ = u32::from_le_bytes(payload[0..4].try_into().unwrap());
  let reader_id = u32::from_le_bytes(payload[4..8].try_into().unwrap());
  let length = u32::from_le_bytes(payload[8..12].try_into().unwrap()) as usize;
  let end = 12usize.checked_add(length)?;
  if payload.len() < end {
    return None;
  }
  Some((type_, reader_id, &payload[12..end]))
}

// --- worker -----------------------------------------------------------------

/// Reader/card state changes observed by the worker thread.
#[derive(Debug, Clone)]
pub enum ScEvent {
  ReaderAdded { reader: String },
  ReaderGone { reader: String },
  CardPresent { reader: String, atr: Vec<u8> },
  CardRemoved { reader: String },
}

pub enum ScCommand {
  List(oneshot::Sender<Vec<String>>),
  Poll(oneshot::Sender<Vec<ScEvent>>),
  Transmit {
    reader: String,
    apdu: Vec<u8>,
    reply: oneshot::Sender<Result<Vec<u8>, u32>>,
  },
  Shutdown,
}

pub struct ScWorker {
  pub cmd: Sender<ScCommand>,
}

pub fn spawn_worker() -> ScWorker {
  let (cmd, rx) = std::sync::mpsc::channel();
  let _ = std::thread::Builder::new()
    .name("spice-smartcard".into())
    .spawn(move || {
      let mut host = platform::Host::new();
      while let Ok(command) = rx.recv() {
        match command {
          ScCommand::Shutdown => break,
          ScCommand::List(reply) => {
            let _ = reply.send(host.list());
          }
          ScCommand::Poll(reply) => {
            let _ = reply.send(host.poll());
          }
          ScCommand::Transmit {
            reader,
            apdu,
            reply,
          } => {
            let _ = reply.send(host.transmit(&reader, &apdu));
          }
        }
      }
      host.close();
    });
  ScWorker { cmd }
}

// --- Windows PC/SC ----------------------------------------------------------

#[cfg(windows)]
mod platform {
  use super::{ScEvent, READER_NO_CARD};
  use std::collections::{HashMap, HashSet};
  use windows::core::{PCWSTR, PWSTR};
  use windows::Win32::Security::Credentials::{
    SCardConnectW, SCardDisconnect, SCardEstablishContext, SCardListReadersW, SCardReleaseContext,
    SCardStatusW, SCardTransmit, SCARD_IO_REQUEST, SCARD_PRESENT, SCARD_PROTOCOL_T0,
    SCARD_PROTOCOL_T1, SCARD_SCOPE_USER, SCARD_SHARE_SHARED,
  };

  const SCARD_E_NO_SMARTCARD: i32 = 0x8010_000C_u32 as i32;
  const MAX_ATR_LEN: usize = 33; // SCARD_ATR_LENGTH
  const MAX_APDU_RESPONSE: usize = 4096;

  struct Card {
    handle: usize,
    protocol: u32,
  }

  pub struct Host {
    context: usize,
    readers: Vec<String>,
    cards: HashMap<String, Card>,
    present: HashSet<String>,
  }

  impl Host {
    pub fn new() -> Self {
      let mut context = 0usize;
      let rc = unsafe { SCardEstablishContext(SCARD_SCOPE_USER, None, None, &mut context) };
      if rc != 0 {
        eprintln!("[spice] smartcard: could not establish a PC/SC context (0x{rc:08x})");
        context = 0;
      }
      Self {
        context,
        readers: Vec::new(),
        cards: HashMap::new(),
        present: HashSet::new(),
      }
    }

    pub fn list(&mut self) -> Vec<String> {
      if self.context == 0 {
        return Vec::new();
      }
      let mut len: u32 = 0;
      let rc = unsafe { SCardListReadersW(self.context, PCWSTR::null(), None, &mut len) };
      if rc != 0 || len == 0 {
        return Vec::new();
      }
      let mut buf = vec![0u16; len as usize];
      let rc = unsafe {
        SCardListReadersW(
          self.context,
          PCWSTR::null(),
          Some(PWSTR(buf.as_mut_ptr())),
          &mut len,
        )
      };
      if rc != 0 {
        return Vec::new();
      }
      // Multi-string: NUL-terminated names, then an empty name.
      let mut out = Vec::new();
      let mut start = 0usize;
      for i in 0..buf.len() {
        if buf[i] == 0 {
          if i == start {
            break;
          }
          out.push(String::from_utf16_lossy(&buf[start..i]));
          start = i + 1;
        }
      }
      out
    }

    pub fn poll(&mut self) -> Vec<ScEvent> {
      let mut events = Vec::new();
      if self.context == 0 {
        return events;
      }
      let current = self.list();
      // Readers that disappeared (or the service went away).
      for reader in self.readers.clone() {
        if !current.contains(&reader) {
          if let Some(card) = self.cards.remove(&reader) {
            unsafe {
              let _ = SCardDisconnect(card.handle, 0);
            }
          }
          self.present.remove(&reader);
          events.push(ScEvent::ReaderGone { reader });
        }
      }
      // Readers that appeared since the last poll.
      for reader in &current {
        if !self.readers.contains(reader) {
          events.push(ScEvent::ReaderAdded {
            reader: reader.clone(),
          });
        }
      }
      self.readers = current;

      for reader in self.readers.clone() {
        if let Some(card) = self.cards.get(&reader) {
          if status(card.handle).is_none() {
            if let Some(card) = self.cards.remove(&reader) {
              unsafe {
                let _ = SCardDisconnect(card.handle, 0);
              }
            }
            if self.present.remove(&reader) {
              events.push(ScEvent::CardRemoved { reader });
            }
          }
        } else {
          match connect(self.context, &reader) {
            Ok((handle, protocol, atr)) => {
              self.cards.insert(reader.clone(), Card { handle, protocol });
              self.present.insert(reader.clone());
              events.push(ScEvent::CardPresent {
                reader,
                atr: atr.to_vec(),
              });
            }
            Err(_) => {
              if self.present.remove(&reader) {
                events.push(ScEvent::CardRemoved { reader });
              }
            }
          }
        }
      }
      events
    }

    pub fn transmit(&mut self, reader: &str, apdu: &[u8]) -> Result<Vec<u8>, u32> {
      let Some(card) = self.cards.get(reader) else {
        return Err(READER_NO_CARD);
      };
      let pci = SCARD_IO_REQUEST {
        dwProtocol: card.protocol,
        cbPciLength: std::mem::size_of::<SCARD_IO_REQUEST>() as u32,
      };
      let mut response = vec![0u8; MAX_APDU_RESPONSE];
      let mut response_len = response.len() as u32;
      let rc = unsafe {
        SCardTransmit(
          card.handle,
          &pci,
          apdu,
          None,
          response.as_mut_ptr(),
          &mut response_len,
        )
      };
      if rc != 0 {
        eprintln!("[spice] smartcard: transmit failed (0x{rc:08x})");
        return Err(READER_NO_CARD);
      }
      response.truncate(response_len as usize);
      Ok(response)
    }

    pub fn close(&mut self) {
      for (_, card) in self.cards.drain() {
        unsafe {
          let _ = SCardDisconnect(card.handle, 0);
        }
      }
      if self.context != 0 {
        unsafe {
          let _ = SCardReleaseContext(self.context);
        }
        self.context = 0;
      }
    }
  }

  fn connect(context: usize, reader: &str) -> Result<(usize, u32, Vec<u8>), i32> {
    let name: Vec<u16> = reader.encode_utf16().chain(std::iter::once(0)).collect();
    let mut handle = 0usize;
    let mut protocol = 0u32;
    let rc = unsafe {
      SCardConnectW(
        context,
        PCWSTR(name.as_ptr()),
        SCARD_SHARE_SHARED,
        SCARD_PROTOCOL_T0 | SCARD_PROTOCOL_T1,
        &mut handle,
        &mut protocol,
      )
    };
    if rc != 0 {
      return Err(rc);
    }
    match status(handle) {
      Some(atr) => Ok((handle, protocol, atr.to_vec())),
      None => {
        unsafe {
          let _ = SCardDisconnect(handle, 0);
        }
        Err(SCARD_E_NO_SMARTCARD)
      }
    }
  }

  /// Card ATR, or `None` when no card is present / the handle is stale.
  fn status(handle: usize) -> Option<[u8; MAX_ATR_LEN]> {
    let mut name = [0u16; 256];
    let mut name_len = name.len() as u32;
    let mut state = 0u32;
    let mut protocol = 0u32;
    let mut atr = [0u8; MAX_ATR_LEN];
    let mut atr_len = MAX_ATR_LEN as u32;
    let rc = unsafe {
      SCardStatusW(
        handle,
        Some(PWSTR(name.as_mut_ptr())),
        Some(&mut name_len),
        Some(&mut state),
        Some(&mut protocol),
        Some(atr.as_mut_ptr()),
        Some(&mut atr_len),
      )
    };
    if rc != 0 || state & SCARD_PRESENT == 0 {
      return None;
    }
    Some(atr)
  }
}

// --- other platforms --------------------------------------------------------

#[cfg(not(windows))]
mod platform {
  use super::{ScEvent, READER_NO_CARD};

  pub struct Host;

  impl Host {
    pub fn new() -> Self {
      eprintln!("[spice] smartcard redirection requires Windows PC/SC; readers are not shared");
      Host
    }

    pub fn list(&mut self) -> Vec<String> {
      Vec::new()
    }

    pub fn poll(&mut self) -> Vec<ScEvent> {
      Vec::new()
    }

    pub fn transmit(&mut self, _reader: &str, _apdu: &[u8]) -> Result<Vec<u8>, u32> {
      Err(READER_NO_CARD)
    }

    pub fn close(&mut self) {}
  }
}

/// Polling period for reader/card insertions (SPICE has no hotplug events).
pub const POLL_INTERVAL: Duration = Duration::from_secs(1);

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn vsc_packets_roundtrip() {
    let packet = vsc_packet(VSC_READER_ADD, UNDEFINED_READER_ID, b"Reader 0");
    assert_eq!(packet.len(), 12 + 8);
    let (type_, reader, data) = parse_vsc(&packet).expect("parses");
    assert_eq!(type_, VSC_READER_ADD);
    assert_eq!(reader, UNDEFINED_READER_ID);
    assert_eq!(data, b"Reader 0");
  }

  #[test]
  fn truncated_vsc_packet_is_rejected() {
    let packet = vsc_packet(VSC_APDU, 7, &[0x00, 0xa4, 0x04, 0x00]);
    assert!(parse_vsc(&packet[..packet.len() - 1]).is_none());
    assert!(parse_vsc(&packet[..11]).is_none());
    let (_, reader, data) = parse_vsc(&packet).unwrap();
    assert_eq!(reader, 7);
    assert_eq!(data, &[0x00, 0xa4, 0x04, 0x00]);
  }

  #[test]
  fn a_truncated_header_is_rejected() {
    assert!(parse_vsc(&[]).is_none());
    assert!(parse_vsc(&[3, 0, 0, 0, 0xff, 0xff, 0xff, 0xff, 8, 0, 0]).is_none());
  }
}
