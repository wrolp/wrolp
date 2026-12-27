//! Per-tab ZMODEM session orchestration and registry.
//!
//! Sits between the raw byte taps (UTF-8 decode boundary) and the pure
//! `ZmodemMachine`. When idle, a small sliding tail sniffs for a valid
//! `ZRQINIT` header; once active, every inbound byte is consumed by the
//! protocol (never reaching `output_buffers` / recordings / AI captures) and
//! outbound bytes are queued for the session's raw sender.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};

use super::frame::{FrameDecoder, FrameEvent, ZPAD, ZRINIT, ZRQINIT};
use super::zmodem::{ModemAction, ZmodemMachine};

const SNIFF_TAIL_CAP: usize = 512;
const PART_SUFFIX: &str = ".wrolp-part";

/** What the byte tap should do with an inbound chunk. */
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InboundOutcome {
  /** Not in a transfer: hand these bytes to the normal UTF-8 terminal path. */
  Passthrough(Vec<u8>),
  /** In a transfer (or auto-started): bytes were consumed by the protocol. */
  Consumed,
}

fn default_download_dir() -> PathBuf {
  dirs::download_dir().unwrap_or_else(|| dirs::home_dir().unwrap_or_else(|| PathBuf::from(".")))
}

/** Find the byte offset of a valid header frame of `wanted` type in `tail`. */
pub fn sniff_header(tail: &[u8], wanted: u8) -> Option<usize> {
  for i in 0..tail.len().saturating_sub(3) {
    if tail[i] != ZPAD && tail[i] != 0xAA {
      continue;
    }
    let mut decoder = FrameDecoder::new();
    for event in decoder.feed(&tail[i..]) {
      if matches!(event, FrameEvent::Header { frame_type, .. } if frame_type == wanted) {
        return Some(i);
      }
    }
  }
  None
}

/** Find the byte offset of a valid ZRQINIT header inside a tail buffer. */
pub fn sniff_zrqinit(tail: &[u8]) -> Option<usize> {
  sniff_header(tail, ZRQINIT)
}

pub struct ModemSession {
  machine: ZmodemMachine,
  outbound: Vec<u8>,
  sniff_tail: Vec<u8>,
  auto_receive: bool,
  download_dir: PathBuf,
  /// Final destination of the file currently being downloaded.
  target_path: Option<PathBuf>,
  part_file: Option<File>,
  /// Local files being uploaded, indexed by `machine.upload_index()`.
  upload_paths: Vec<PathBuf>,
  pub active: bool,
  pub last_error: Option<String>,
  pub last_completed: Vec<PathBuf>,
  /// Latest progress for `transfer-progress` events.
  pub last_filename: Option<String>,
  pub last_transferred: u64,
  pub last_total: u64,
  pub direction: Option<&'static str>,
}

impl ModemSession {
  pub fn new(auto_receive: bool, download_dir: Option<PathBuf>) -> Self {
    Self {
      machine: ZmodemMachine::new_receiver(),
      outbound: Vec::new(),
      sniff_tail: Vec::new(),
      auto_receive,
      download_dir: download_dir.unwrap_or_else(default_download_dir),
      target_path: None,
      part_file: None,
      upload_paths: Vec::new(),
      active: false,
      last_error: None,
      last_completed: Vec::new(),
      last_filename: None,
      last_transferred: 0,
      last_total: 0,
      direction: None,
    }
  }

  /** Arm the session to receive files (menu-triggered or auto-detected). */
  pub fn arm_receive(&mut self) {
    self.machine = ZmodemMachine::new_receiver();
    self.outbound.clear();
    self.sniff_tail.clear();
    self.upload_paths.clear();
    self.active = true;
    self.last_error = None;
    self.last_completed.clear();
    self.last_filename = None;
    self.last_transferred = 0;
    self.last_total = 0;
    self.direction = Some("zmodem-download");
    // Handshake frames (ZRINIT / ZACK) are emitted by the machine on inbound events.
  }

  /** Start uploading the given local files to the remote `rz`. */
  pub fn arm_send(&mut self, paths: Vec<PathBuf>) -> Result<(), String> {
    let mut infos = Vec::new();
    for path in &paths {
      let meta = fs::metadata(path).map_err(|e| format!("{}: {}", path.display(), e))?;
      if !meta.is_file() {
        return Err(format!("{} is not a file", path.display()));
      }
      let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| format!("{} has no valid name", path.display()))?
        .to_string();
      let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as u32)
        .unwrap_or(0);
      infos.push(super::zmodem::FileInfo {
        name: super::zmodem::sanitize_filename(name.as_bytes()),
        size: meta.len(),
        mtime,
        mode: 0o100644,
      });
    }
    if infos.is_empty() {
      return Err("no files selected".into());
    }
    self.last_total = infos.iter().map(|i| i.size).sum();
    self.last_filename = infos.first().map(|i| i.name.clone());
    self.machine = ZmodemMachine::new_sender(infos);
    self.outbound.clear();
    self.sniff_tail.clear();
    self.upload_paths = paths;
    self.active = true;
    self.last_error = None;
    self.last_completed.clear();
    self.last_transferred = 0;
    self.direction = Some("zmodem-upload");
    // Wait for the remote `rz` to send ZRINIT; never send unsolicited bytes.
    Ok(())
  }

  pub fn set_auto_receive(&mut self, on: bool, download_dir: Option<PathBuf>) {
    self.auto_receive = on;
    if let Some(dir) = download_dir {
      self.download_dir = dir;
    }
  }

  /** Whether ordinary keystrokes must be kept off the wire (handshake or data). */
  pub fn blocks_input(&self) -> bool {
    self.active && self.machine.handshake_started()
  }

  /** Feed inbound raw bytes. Returns whether the terminal should see them. */
  pub fn feed_inbound(&mut self, bytes: &[u8]) -> InboundOutcome {
    if bytes.is_empty() {
      return InboundOutcome::Passthrough(Vec::new());
    }
    // Handshake / data exchange under way: the protocol owns every byte.
    if self.blocks_input() {
      let actions = self.machine.feed(bytes);
      self.apply_actions(actions);
      if self.machine.is_done() {
        self.active = false;
      }
      return InboundOutcome::Consumed;
    }
    // Waiting for the remote to open the handshake. An armed session (manual
    // receive / send) and auto-receive both keep sniffing while the terminal
    // stays live, so the user can still type the remote `sz`/`rz` command.
    let wanted = if self.active {
      if self.machine.is_receiving() {
        ZRQINIT
      } else {
        ZRINIT
      }
    } else if self.auto_receive {
      ZRQINIT
    } else {
      return InboundOutcome::Passthrough(bytes.to_vec());
    };
    self.sniff_tail.extend_from_slice(bytes);
    if self.sniff_tail.len() > SNIFF_TAIL_CAP {
      let drop = self.sniff_tail.len() - SNIFF_TAIL_CAP;
      self.sniff_tail.drain(..drop);
    }
    if let Some(offset) = sniff_header(&self.sniff_tail, wanted) {
      let tail = self.sniff_tail.split_off(offset);
      self.sniff_tail.clear();
      if !self.active {
        // Auto-detected remote `sz`: arm a fresh receiver.
        self.arm_receive();
      }
      let actions = self.machine.feed(&tail);
      self.apply_actions(actions);
      if self.machine.is_done() {
        self.active = false;
      }
      return InboundOutcome::Consumed;
    }
    InboundOutcome::Passthrough(bytes.to_vec())
  }

  /** Take queued outbound protocol bytes to write to the session's sender. */
  pub fn drain_outbound(&mut self) -> Vec<u8> {
    std::mem::take(&mut self.outbound)
  }

  /** Local cancel: emit CAN sequence and drop any `.part` file. */
  pub fn cancel(&mut self) {
    if !self.active {
      return;
    }
    let actions = self.machine.cancel();
    self.apply_actions(actions);
    self.active = false;
  }

  /** Session closed / reconnected: abort without sending bytes to a dead link. */
  pub fn on_disconnect(&mut self) {
    self.abort_part();
    self.outbound.clear();
    self.sniff_tail.clear();
    self.active = false;
  }

  fn apply_actions(&mut self, actions: Vec<ModemAction>) {
    for action in actions {
      match action {
        ModemAction::SendBytes(bytes) => self.outbound.extend_from_slice(&bytes),
        ModemAction::FileStart { name, .. } => {
          self.abort_part();
          self.last_filename = Some(name.clone());
          let final_path = self.unique_path(&name);
          let part_path = PathBuf::from(format!("{}{}", final_path.display(), PART_SUFFIX));
          match OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&part_path)
          {
            Ok(file) => {
              self.target_path = Some(final_path);
              self.part_file = Some(file);
            }
            Err(e) => {
              self.last_error = Some(format!("cannot create {}: {}", part_path.display(), e));
              let cancel = self.machine.cancel();
              for a in cancel {
                if let ModemAction::SendBytes(b) = a {
                  self.outbound.extend_from_slice(&b);
                }
              }
              self.active = false;
              return;
            }
          }
        }
        ModemAction::FileData(data) => {
          if let Some(file) = self.part_file.as_mut() {
            if let Err(e) = file.write_all(&data) {
              self.last_error = Some(format!("write failed: {e}"));
              self.abort_part();
              self.active = false;
              return;
            }
          }
        }
        ModemAction::FileEnd => self.flush_and_rename(),
        ModemAction::AbortFile => self.abort_part(),
        ModemAction::Progress { transferred, total } => {
          self.last_transferred = transferred;
          self.last_total = total;
        }
        ModemAction::Done => {
          self.flush_and_rename();
          self.active = false;
        }
        ModemAction::Cancelled => {
          self.abort_part();
          self.active = false;
        }
        ModemAction::Error(msg) => {
          self.last_error = Some(msg);
          self.abort_part();
          self.active = false;
        }
        ModemAction::RequestChunk { offset, len } => {
          let idx = self.machine.upload_index();
          let Some(path) = self.upload_paths.get(idx).cloned() else {
            let actions = self.machine.cancel();
            self.apply_actions(actions);
            return;
          };
          let mut data = vec![0u8; len];
          match File::open(&path).and_then(|mut f| {
            f.seek(SeekFrom::Start(offset))?;
            f.read_exact(&mut data)?;
            Ok(())
          }) {
            Ok(()) => {
              let actions = self.machine.supply_chunk(data);
              self.apply_actions(actions);
            }
            Err(e) => {
              self.last_error = Some(format!("cannot read {}: {}", path.display(), e));
              let actions = self.machine.cancel();
              self.apply_actions(actions);
              return;
            }
          }
        }
      }
    }
  }

  fn flush_and_rename(&mut self) {
    if let Some(mut file) = self.part_file.take() {
      let _ = file.flush();
    }
    if let Some(final_path) = self.target_path.take() {
      let part = PathBuf::from(format!("{}{}", final_path.display(), PART_SUFFIX));
      match fs::rename(&part, &final_path) {
        Ok(()) => self.last_completed.push(final_path),
        Err(e) => {
          let _ = fs::remove_file(&part);
          self.last_error = Some(format!("cannot finalize {}: {}", final_path.display(), e));
        }
      }
    }
  }

  fn abort_part(&mut self) {
    self.part_file = None;
    if let Some(final_path) = self.target_path.take() {
      let part = PathBuf::from(format!("{}{}", final_path.display(), PART_SUFFIX));
      let _ = fs::remove_file(part);
    }
  }

  fn unique_path(&self, name: &str) -> PathBuf {
    let candidate = self.download_dir.join(name);
    if !candidate.exists() {
      return candidate;
    }
    let stem = Path::new(name)
      .file_stem()
      .and_then(|s| s.to_str())
      .unwrap_or("download");
    let ext = Path::new(name)
      .extension()
      .and_then(|s| s.to_str())
      .unwrap_or("");
    for n in 1..1000u32 {
      let trial = if ext.is_empty() {
        self.download_dir.join(format!("{stem}_{n}"))
      } else {
        self.download_dir.join(format!("{stem}_{n}.{ext}"))
      };
      if !trial.exists() {
        return trial;
      }
    }
    self.download_dir.join(format!("{stem}_zmodem_{}", std::process::id()))
  }
}

/** Thread-safe, per-tab registry stored on `AppState`. */
#[derive(Clone, Default)]
pub struct ModemRegistry {
  sessions: Arc<StdMutex<HashMap<u32, Arc<StdMutex<ModemSession>>>>>,
}

impl ModemRegistry {
  pub fn new() -> Self {
    Self::default()
  }

  pub fn get(&self, tab_id: u32) -> Option<Arc<StdMutex<ModemSession>>> {
    self.sessions.lock().ok().and_then(|m| m.get(&tab_id).cloned())
  }

  pub fn ensure(
    &self,
    tab_id: u32,
    auto_receive: bool,
    download_dir: Option<PathBuf>,
  ) -> Arc<StdMutex<ModemSession>> {
    if let Some(existing) = self.get(tab_id) {
      return existing;
    }
    let session = Arc::new(StdMutex::new(ModemSession::new(auto_receive, download_dir)));
    if let Ok(mut map) = self.sessions.lock() {
      map.entry(tab_id).or_insert_with(|| session.clone());
    }
    session
  }

  pub fn is_active(&self, tab_id: u32) -> bool {
    self
      .get(tab_id)
      .map(|s| s.lock().map(|s| s.active).unwrap_or(false))
      .unwrap_or(false)
  }

  /** True only while the protocol is actually exchanging (armed waiting is
   *  still keyboard-open so the user can launch the remote command). */
  pub fn blocks_input(&self, tab_id: u32) -> bool {
    self
      .get(tab_id)
      .map(|s| s.lock().map(|s| s.blocks_input()).unwrap_or(false))
      .unwrap_or(false)
  }

  pub fn disconnect(&self, tab_id: u32) {
    if let Some(session) = self.get(tab_id) {
      if let Ok(mut s) = session.lock() {
        s.on_disconnect();
      }
    }
  }

  pub fn remove(&self, tab_id: u32) {
    if let Ok(mut map) = self.sessions.lock() {
      map.remove(&tab_id);
    }
  }

  pub fn feed_inbound(&self, tab_id: u32, bytes: &[u8], auto_receive: bool) -> InboundOutcome {
    let session = self.ensure(tab_id, auto_receive, None);
    let outcome = match session.lock() {
      Ok(mut s) => s.feed_inbound(bytes),
      Err(_) => InboundOutcome::Passthrough(bytes.to_vec()),
    };
    outcome
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::modem::frame::{encode_hex_header, ZDLE};

  #[test]
  fn sniff_detects_zrqinit_among_text() {
    let mut wire = b"user@host:~$ sz file.txt\r\n".to_vec();
    let frame = encode_hex_header(ZRQINIT, 0);
    let pos = wire.len();
    wire.extend_from_slice(&frame);
    assert_eq!(sniff_zrqinit(&wire), Some(pos));
  }

  #[test]
  fn sniff_ignores_plain_asterisks() {
    let text = b"**bold** and **\x18Bnot a valid frame**";
    assert_eq!(sniff_zrqinit(text), None);
  }

  #[test]
  fn idle_session_passes_text_through() {
    let registry = ModemRegistry::new();
    let outcome = registry.feed_inbound(7, b"hello world", true);
    assert_eq!(outcome, InboundOutcome::Passthrough(b"hello world".to_vec()));
    assert!(!registry.is_active(7));
  }

  #[test]
  fn auto_receive_activates_on_zrqinit() {
    let registry = ModemRegistry::new();
    let outcome = registry.feed_inbound(7, &encode_hex_header(ZRQINIT, 0), true);
    assert_eq!(outcome, InboundOutcome::Consumed);
    assert!(registry.is_active(7));
    let session = registry.get(7).unwrap();
    let reply = session.lock().unwrap().drain_outbound();
    assert!(!reply.is_empty());
    assert!(reply.windows(3).any(|w| w == [ZPAD, ZDLE, b'B']));
    registry.disconnect(7);
    assert!(!registry.is_active(7));
  }

  #[test]
  fn auto_receive_off_passes_zrqinit_through() {
    let registry = ModemRegistry::new();
    let frame = encode_hex_header(ZRQINIT, 0);
    let outcome = registry.feed_inbound(7, &frame, false);
    assert_eq!(outcome, InboundOutcome::Passthrough(frame));
    assert!(!registry.is_active(7));
  }

  #[test]
  fn manual_receive_keeps_keyboard_and_output_live_until_zrqinit() {
    let mut session = ModemSession::new(false, None);
    session.arm_receive();
    assert!(session.active);
    assert!(!session.blocks_input());
    // The user can still type `sz file` and see the shell's echo.
    assert_eq!(
      session.feed_inbound(b"sz file\r\n"),
      InboundOutcome::Passthrough(b"sz file\r\n".to_vec())
    );
    assert!(!session.blocks_input());
    // Once the remote starts the handshake, input is blocked and bytes consumed.
    let frame = encode_hex_header(ZRQINIT, 0);
    assert_eq!(session.feed_inbound(&frame), InboundOutcome::Consumed);
    assert!(session.active);
    assert!(session.blocks_input());
  }

  #[test]
  fn manual_send_waits_for_zrinit_and_stays_interactive() {
    let path = std::env::temp_dir().join(format!("wrolp-zmodem-test-{}.bin", std::process::id()));
    std::fs::write(&path, b"hello").unwrap();
    let mut session = ModemSession::new(false, None);
    session.arm_send(vec![path.clone()]).unwrap();
    assert!(session.active);
    assert!(!session.blocks_input());
    // Remote echo of the injected `rz` command stays visible.
    assert_eq!(
      session.feed_inbound(b"rz -be\r\n"),
      InboundOutcome::Passthrough(b"rz -be\r\n".to_vec())
    );
    assert!(!session.blocks_input());
    // Remote `rz` answers ZRINIT → handshake starts, machine emits ZFILE.
    let frame = encode_hex_header(ZRINIT, 0);
    assert_eq!(session.feed_inbound(&frame), InboundOutcome::Consumed);
    assert!(session.blocks_input());
    assert!(!session.drain_outbound().is_empty());
    let _ = std::fs::remove_file(path);
  }
}
