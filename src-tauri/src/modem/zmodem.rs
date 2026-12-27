//! ZMODEM receiver / sender state machine, pure logic (no I/O, no AppState).
//!
//! The caller drives it with inbound bytes (`feed`) and supplies local file
//! chunks for uploads (`supply_chunk`), then executes the returned `ModemAction`
//! list (write bytes to the session, append to the `.part` file, emit progress).
//!
//! Handshake follows lrzsz (`rz` / `sz`) with a stop-and-wait data window for
//! uploads: each 1 KiB subpacket uses `ZCRCW` and waits for `ZACK` / `ZRPOS`.
//! That trades some throughput for straightforward, testable reliability.

use super::frame::{
  cancel_sequence, encode_hex_header, encode_header, encode_subpacket, zrinit_arg, zrinit_flags,
  FrameDecoder, FrameEvent, CANFC32, CANFDX, CANOVIO, ZABORT, ZACK, ZCAN, ZCRCW, ZDATA, ZEOF,
  ZFERR, ZFILE, ZFIN, ZNAK, ZRINIT, ZRQINIT, ZRPOS, ZSINIT, ZSKIP,
};

pub const RX_FLAGS: u32 = CANFDX | CANOVIO | CANFC32;
pub const CHUNK_SIZE: usize = 1024;
pub const MAX_FILE_SIZE: u64 = 2 * 1024 * 1024 * 1024; // 2 GiB

/** Untrusted file metadata parsed from a ZFILE subpacket. */
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileInfo {
  pub name: String,
  pub size: u64,
  pub mtime: u32,
  pub mode: u32,
}

/** Actions the pure state machine asks the host to perform. */
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ModemAction {
  /// Send raw bytes to the remote session (bypassing text transforms).
  SendBytes(Vec<u8>),
  /// Start a new local file; host opens `<name>.part`.
  FileStart { name: String, size: u64 },
  /// Append decoded bytes to the current `.part` file.
  FileData(Vec<u8>),
  /// Finalize the current file (rename `.part` -> `name`).
  FileEnd,
  /// Remove the current `.part` file (cancel / error / disconnect).
  AbortFile,
  /// Progress notification.
  Progress { transferred: u64, total: u64 },
  /// Transfer finished normally.
  Done,
  /// Transfer cancelled (by user or remote CAN).
  Cancelled,
  /// Non-recoverable protocol error.
  Error(String),
  /// Sender needs the next `CHUNK_SIZE` bytes of the current file at `offset`.
  RequestChunk { offset: u64, len: usize },
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum RxPhase {
  WaitRqinit,
  WaitFile,
  InData,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TxPhase {
  WaitRinit,
  WaitFileAck,
  WaitDataAck,
  WaitFinal,
}

/** ZMODEM state machine, either receiving from or sending to the remote side. */
pub struct ZmodemMachine {
  receiving: bool,
  decoder: FrameDecoder,
  rx_phase: RxPhase,
  tx_phase: TxPhase,
  /// Remote capabilities negotiated in the first ZRINIT.
  remote_crc32: bool,
  /// Whether the current header set the CRC32 mode for following subpackets.
  use_crc32: bool,
  /// Files to upload, in order.
  files: Vec<FileInfo>,
  file_index: usize,
  /// Offset the receiver has acknowledged for the current upload.
  send_offset: u64,
  /// Offset written for the current download.
  recv_offset: u64,
  current_size: u64,
  total_file_bytes: u64,
  done: bool,
  /// Set once the remote has sent its opening frame (ZRQINIT for receive,
  /// ZRINIT for send). Before that, an armed machine is only waiting: the
  /// terminal stays usable so the user can launch the remote command.
  started: bool,
  /// The next data subpacket belongs to a ZSINIT header (control-character
  /// negotiation), not to a ZFILE metadata payload.
  pending_sinit: bool,
}

impl ZmodemMachine {
  pub fn new_receiver() -> Self {
    Self {
      receiving: true,
      decoder: FrameDecoder::new(),
      rx_phase: RxPhase::WaitRqinit,
      tx_phase: TxPhase::WaitRinit,
      remote_crc32: false,
      use_crc32: false,
      files: Vec::new(),
      file_index: 0,
      send_offset: 0,
      recv_offset: 0,
      current_size: 0,
      total_file_bytes: 0,
      done: false,
      started: false,
      pending_sinit: false,
    }
  }

  pub fn new_sender(files: Vec<FileInfo>) -> Self {
    let total_file_bytes = files.iter().map(|f| f.size).sum();
    Self {
      receiving: false,
      decoder: FrameDecoder::new(),
      rx_phase: RxPhase::WaitRqinit,
      tx_phase: TxPhase::WaitRinit,
      remote_crc32: false,
      use_crc32: false,
      files,
      file_index: 0,
      send_offset: 0,
      recv_offset: 0,
      current_size: 0,
      total_file_bytes,
      done: false,
      started: false,
      pending_sinit: false,
    }
  }

  pub fn is_done(&self) -> bool {
    self.done
  }

  /** True once the remote's opening frame has been seen (handshake under way). */
  pub fn handshake_started(&self) -> bool {
    self.started
  }

  pub fn is_receiving(&self) -> bool {
    self.receiving
  }

  /** Index of the file currently being uploaded (`RequestChunk` source). */
  pub fn upload_index(&self) -> usize {
    self.file_index
  }

  /** Feed inbound bytes from the session; returns actions to execute. */
  pub fn feed(&mut self, bytes: &[u8]) -> Vec<ModemAction> {
    if self.done {
      return Vec::new();
    }
    let mut actions = Vec::new();
    for event in self.decoder.feed(bytes) {
      self.handle_event(event, &mut actions);
      if self.done {
        break;
      }
    }
    actions
  }

  /** Supply the next chunk requested by `RequestChunk` during an upload. */
  pub fn supply_chunk(&mut self, data: Vec<u8>) -> Vec<ModemAction> {
    if self.done || self.receiving {
      return Vec::new();
    }
    self.send_chunk(data)
  }

  /** Local user cancellation: emit 8x CAN + erase and abort the .part file. */
  pub fn cancel(&mut self) -> Vec<ModemAction> {
    if self.done {
      return Vec::new();
    }
    self.done = true;
    let mut actions = vec![ModemAction::SendBytes(cancel_sequence()), ModemAction::AbortFile];
    actions.push(ModemAction::Cancelled);
    actions
  }

  fn finish(&mut self, actions: &mut Vec<ModemAction>) {
    self.done = true;
    actions.push(ModemAction::Done);
  }

  fn fail(&mut self, msg: impl Into<String>, actions: &mut Vec<ModemAction>) {
    self.done = true;
    actions.push(ModemAction::AbortFile);
    actions.push(ModemAction::Error(msg.into()));
  }

  fn handle_event(&mut self, event: FrameEvent, actions: &mut Vec<ModemAction>) {
    match event {
      FrameEvent::Cancel => {
        self.done = true;
        actions.push(ModemAction::AbortFile);
        actions.push(ModemAction::Cancelled);
      }
      FrameEvent::Error(msg) => self.fail(msg, actions),
      FrameEvent::Header {
        frame_type,
        flags,
        crc32,
      } => {
        self.use_crc32 = crc32;
        if (self.receiving && frame_type == ZRQINIT) || (!self.receiving && frame_type == ZRINIT) {
          self.started = true;
        }
        if self.receiving {
          self.handle_rx_header(frame_type, flags, actions);
        } else {
          self.handle_tx_header(frame_type, flags, actions);
        }
      }
      FrameEvent::Data { data, end } => {
        if self.receiving {
          self.handle_rx_data(data, end, actions);
        }
      }
    }
  }

  // ---- Receiver (remote `sz` -> local file) ----

  fn handle_rx_header(&mut self, frame_type: u8, flags: u32, actions: &mut Vec<ModemAction>) {
    match frame_type {
      ZRQINIT => {
        // Sender asks us to start receiving: advertise capabilities.
        self.rx_phase = RxPhase::WaitFile;
        actions.push(ModemAction::SendBytes(encode_hex_header(
          ZRINIT,
          zrinit_arg(RX_FLAGS),
        )));
      }
      ZFILE => {
        // The following subpacket carries the file metadata.
      }
      ZSINIT => {
        // Sender-init control-character frame: its subpacket follows, and lrzsz
        // waits for a ZACK before sending ZFILE.
        self.pending_sinit = true;
      }
      ZDATA => {
        self.recv_offset = flags as u64;
        self.rx_phase = RxPhase::InData;
      }
      ZEOF => {
        if self.recv_offset != self.current_size {
          self.fail(
            format!(
              "size mismatch: expected {} bytes, got {}",
              self.current_size, self.recv_offset
            ),
            actions,
          );
          return;
        }
        actions.push(ModemAction::FileEnd);
        actions.push(ModemAction::Progress {
          transferred: self.recv_offset,
          total: self.total_file_bytes.max(self.recv_offset),
        });
        self.rx_phase = RxPhase::WaitFile;
        // Ask for the next file (offset 0).
        actions.push(ModemAction::SendBytes(encode_header(
          ZRINIT,
          zrinit_arg(RX_FLAGS),
          self.use_crc32,
        )));
      }
      ZFIN => {
        // Acknowledge with ZFIN and finish — no need to wait for ZCOMPL.
        actions.push(ModemAction::SendBytes(encode_header(
          ZFIN,
          0,
          self.use_crc32,
        )));
        self.finish(actions);
      }
      ZABORT | ZCAN => {
        self.done = true;
        actions.push(ModemAction::AbortFile);
        actions.push(ModemAction::Cancelled);
      }
      ZFERR | ZNAK => self.fail("remote reported a transfer error", actions),
      _ => {}
    }
  }

  fn handle_rx_data(&mut self, data: Vec<u8>, end: u8, actions: &mut Vec<ModemAction>) {
    if self.pending_sinit {
      // ZSINIT subpacket: acknowledge so the sender proceeds to ZFILE.
      self.pending_sinit = false;
      actions.push(ModemAction::SendBytes(encode_hex_header(ZACK, 0)));
      return;
    }
    // Determine whether this subpacket is file metadata or file contents.
    if self.rx_phase == RxPhase::WaitFile && !data.is_empty() {
      // Distinguish ZFILE metadata from a ZSINIT attach string heuristically:
      // metadata always has "name\0size ...".
      if let Some(info) = parse_file_info(&data) {
        if info.size > MAX_FILE_SIZE {
          self.fail("remote file exceeds the 2 GiB size limit", actions);
          return;
        }
        self.current_size = info.size;
        self.recv_offset = 0;
        self.rx_phase = RxPhase::InData;
        actions.push(ModemAction::FileStart {
          name: info.name,
          size: info.size,
        });
        // Accept from offset 0: ZMODEM answers ZFILE with ZRPOS (not ZRINIT).
        actions.push(ModemAction::SendBytes(encode_header(
          ZRPOS,
          0,
          self.use_crc32,
        )));
        return;
      }
    }
    if self.rx_phase == RxPhase::InData {
      if self.recv_offset + data.len() as u64 > self.current_size && self.current_size > 0 {
        self.fail("received more data than declared in ZFILE", actions);
        return;
      }
      self.recv_offset += data.len() as u64;
      if !data.is_empty() {
        actions.push(ModemAction::FileData(data));
        actions.push(ModemAction::Progress {
          transferred: self.recv_offset,
          total: self.current_size.max(self.recv_offset),
        });
      }
      if end == ZCRCW || end == b'j' {
        actions.push(ModemAction::SendBytes(encode_header(
          ZACK,
          self.recv_offset as u32,
          self.use_crc32,
        )));
      }
    }
  }

  // ---- Sender (local file -> remote `rz`) ----

  fn handle_tx_header(&mut self, frame_type: u8, flags: u32, actions: &mut Vec<ModemAction>) {
    match frame_type {
      ZRINIT => {
        self.remote_crc32 = zrinit_flags(flags) & CANFC32 != 0;
        if self.tx_phase == TxPhase::WaitRinit {
          // On first ZRINIT (or after ZEOF), start the next file.
          if self.file_index >= self.files.len() {
            actions.push(ModemAction::SendBytes(encode_header(
              ZFIN,
              0,
              self.remote_crc32,
            )));
            self.tx_phase = TxPhase::WaitFinal;
            return;
          }
          let info = self.files[self.file_index].clone();
          let payload = build_file_info(&info, self.files.len() - self.file_index);
          let mut frame = encode_header(ZFILE, 0, self.remote_crc32);
          frame.extend_from_slice(&encode_subpacket(&payload, ZCRCW, self.remote_crc32));
          actions.push(ModemAction::SendBytes(frame));
          self.tx_phase = TxPhase::WaitFileAck;
        } else if self.tx_phase == TxPhase::WaitFileAck {
          // ZRINIT after ZFILE: receiver accepted from `flags` offset.
          self.send_offset = flags as u64;
          self.start_next_chunk(actions);
        }
      }
      ZACK => {
        if self.tx_phase == TxPhase::WaitDataAck {
          self.send_offset = flags as u64;
          self.start_next_chunk(actions);
        }
      }
      ZRPOS => {
        if self.tx_phase == TxPhase::WaitDataAck || self.tx_phase == TxPhase::WaitFileAck {
          self.send_offset = flags as u64;
          self.start_next_chunk(actions);
        }
      }
      ZSKIP => {
        self.file_index += 1;
        self.send_offset = 0;
        self.tx_phase = TxPhase::WaitRinit;
        actions.push(ModemAction::SendBytes(encode_header(
          ZRINIT,
          RX_FLAGS,
          self.remote_crc32,
        )));
      }
      ZFIN => {
        actions.push(ModemAction::SendBytes(encode_header(
          ZFIN,
          0,
          self.remote_crc32,
        )));
        self.finish(actions);
      }
      ZABORT | ZCAN => {
        self.done = true;
        actions.push(ModemAction::Cancelled);
      }
      ZNAK => self.fail("receiver rejected a frame (NAK)", actions),
      ZFERR => self.fail("receiver reported a transfer error", actions),
      _ => {}
    }
  }

  fn start_next_chunk(&mut self, actions: &mut Vec<ModemAction>) {
    if self.file_index >= self.files.len() {
      actions.push(ModemAction::SendBytes(encode_header(
        ZFIN,
        0,
        self.remote_crc32,
      )));
      self.tx_phase = TxPhase::WaitFinal;
      return;
    }
    let size = self.files[self.file_index].size;
    if self.send_offset >= size {
      // File complete: send ZEOF and wait for the receiver's ZRINIT.
      actions.push(ModemAction::SendBytes(encode_header(
        ZEOF,
        size.min(u32::MAX as u64) as u32,
        self.remote_crc32,
      )));
      self.file_index += 1;
      self.send_offset = 0;
      self.tx_phase = TxPhase::WaitRinit;
      return;
    }
    let len = CHUNK_SIZE.min((size - self.send_offset) as usize);
    self.tx_phase = TxPhase::WaitDataAck;
    actions.push(ModemAction::RequestChunk {
      offset: self.send_offset,
      len,
    });
  }

  fn send_chunk(&mut self, data: Vec<u8>) -> Vec<ModemAction> {
    let mut actions = Vec::new();
    if data.is_empty() {
      self.fail("sender supplied an empty chunk", &mut actions);
      return actions;
    }
    // The ZDATA header carries the offset where this chunk STARTS.
    let chunk_start = self.send_offset as u32;
    self.send_offset += data.len() as u64;
    let mut frame = encode_header(ZDATA, chunk_start, self.remote_crc32);
    frame.extend_from_slice(&encode_subpacket(&data, ZCRCW, self.remote_crc32));
    actions.push(ModemAction::SendBytes(frame));
    actions.push(ModemAction::Progress {
      transferred: self.send_offset,
      total: self.current_file_progress_total(),
    });
    actions
  }

  fn current_file_progress_total(&self) -> u64 {
    self
      .files
      .get(self.file_index)
      .map(|f| f.size)
      .unwrap_or(self.total_file_bytes)
  }
}

/** Parse a ZFILE metadata subpacket (`name\0size mtime mode serial ...`). */
pub fn parse_file_info(payload: &[u8]) -> Option<FileInfo> {
  let nul = payload.iter().position(|&b| b == 0)?;
  let name = sanitize_filename(&payload[..nul]);
  let tail = &payload[nul + 1..];
  let fields: Vec<&[u8]> = tail
    .split(|&b| b == 0 || b == b' ')
    .filter(|s| !s.is_empty())
    .collect();
  let size = fields.first().and_then(|s| std::str::from_utf8(s).ok())?.parse().ok()?;
  let mtime = fields
    .get(1)
    .and_then(|s| std::str::from_utf8(s).ok())
    .and_then(|s| u32::from_str_radix(s, 8).ok())
    .unwrap_or(0);
  let mode = fields
    .get(2)
    .and_then(|s| std::str::from_utf8(s).ok())
    .and_then(|s| u32::from_str_radix(s, 8).ok())
    .unwrap_or(0o100644);
  Some(FileInfo {
    name,
    size,
    mtime,
    mode,
  })
}

/** Build the ZFILE metadata subpacket for an upload. */
pub fn build_file_info(info: &FileInfo, files_left: usize) -> Vec<u8> {
  let mut out = info.name.as_bytes().to_vec();
  out.push(0);
  out.extend_from_slice(
    format!(
      "{} {:o} {:o} 0 {} {}",
      info.size,
      info.mtime,
      info.mode,
      files_left,
      info.size
    )
    .as_bytes(),
  );
  out
}

/** Reduce an untrusted remote filename to a single safe Windows file name. */
pub fn sanitize_filename(raw: &[u8]) -> String {
  let lossy = String::from_utf8_lossy(raw);
  let base = lossy.replace('\\', "/");
  let base = base.rsplit('/').next().unwrap_or("");
  let mut safe: String = base
    .chars()
    .map(|c| {
      if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
        '_'
      } else {
        c
      }
    })
    .collect();
  safe = safe.trim().trim_end_matches('.').to_string();
  if safe.is_empty() || safe == "." || safe == ".." {
    return "zmodem-download.bin".into();
  }
  const RESERVED: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
  ];
  let stem = safe.split('.').next().unwrap_or("").to_ascii_uppercase();
  if RESERVED.contains(&stem.as_str()) {
    safe.insert(0, '_');
  }
  safe.truncate(200);
  safe
}

#[cfg(test)]
mod tests {
  use super::super::frame::{ZCRCE, ZCRCG};
  use super::*;

  #[test]
  fn sanitize_filename_blocks_traversal() {
    assert_eq!(sanitize_filename(b"../../.bashrc"), ".bashrc");
    assert_eq!(sanitize_filename(b"C:\\evil\\a.txt"), "a.txt");
    assert_eq!(sanitize_filename(b"CON"), "_CON");
    assert_eq!(sanitize_filename(b""), "zmodem-download.bin");
    assert_eq!(sanitize_filename("中文.txt".as_bytes()), "中文.txt");
  }

  #[test]
  fn parse_file_info_vectors() {
    let payload = build_file_info(
      &FileInfo {
        name: "test.bin".into(),
        size: 5000,
        mtime: 0,
        mode: 0o100644,
      },
      1,
    );
    let info = parse_file_info(&payload).unwrap();
    assert_eq!(info.name, "test.bin");
    assert_eq!(info.size, 5000);
  }

  #[test]
  fn receiver_acks_sinit_and_answers_zfile_with_zrpos() {
    let mut rx = ZmodemMachine::new_receiver();

    // ZRQINIT (hex) → ZRINIT with RX_FLAGS.
    let actions = rx.feed(&encode_hex_header(ZRQINIT, 0));
    let reply = actions
      .iter()
      .find_map(|a| match a {
        ModemAction::SendBytes(b) => Some(b.clone()),
        _ => None,
      })
      .expect("ZRINIT reply");
    let ev = FrameDecoder::new().feed(&reply);
    assert!(ev.iter().any(|e| matches!(
      e,
      FrameEvent::Header {
        frame_type: ZRINIT,
        flags,
        ..
      } if zrinit_flags(*flags) == RX_FLAGS
    )));

    // Real lrzsz `sz` sends ZSINIT (escape control chars) before ZFILE and
    // waits for ZACK before it sends the file metadata.
    let mut sinit = encode_hex_header(ZSINIT, 0x40);
    sinit.extend_from_slice(&encode_subpacket(&[0u8], ZCRCW, false));
    let actions = rx.feed(&sinit);
    let reply = actions
      .iter()
      .find_map(|a| match a {
        ModemAction::SendBytes(b) => Some(b.clone()),
        _ => None,
      })
      .expect("ZACK reply to ZSINIT");
    let ev = FrameDecoder::new().feed(&reply);
    assert!(ev.iter().any(|e| matches!(
      e,
      FrameEvent::Header {
        frame_type: ZACK,
        ..
      }
    )));

    // ZFILE (binary CRC32) → receiver must answer ZRPOS(0), not ZRINIT.
    let info = FileInfo {
      name: "hello.txt".into(),
      size: 5,
      mtime: 0,
      mode: 0o100644,
    };
    let mut file = encode_header(ZFILE, 0, true);
    file.extend_from_slice(&encode_subpacket(&build_file_info(&info, 1), ZCRCW, true));
    let actions = rx.feed(&file);
    assert!(actions.contains(&ModemAction::FileStart {
      name: "hello.txt".into(),
      size: 5
    }));
    let reply = actions
      .iter()
      .find_map(|a| match a {
        ModemAction::SendBytes(b) => Some(b.clone()),
        _ => None,
      })
      .expect("ZRPOS reply");
    let ev = FrameDecoder::new().feed(&reply);
    assert!(ev.iter().any(|e| matches!(
      e,
      FrameEvent::Header {
        frame_type: ZRPOS,
        flags: 0,
        ..
      }
    )));
  }

  #[test]
  fn receiver_accepts_single_file_without_corruption() {
    let content: Vec<u8> = (0..=255).cycle().take(2500).collect();
    let mut rx = ZmodemMachine::new_receiver();
    // Simulate remote sz: ZRQINIT -> ZFILE + info -> ZDATA chunks -> ZEOF -> ZFIN.
    let mut wire = encode_hex_header(ZRQINIT, 0);
    let info = FileInfo {
      name: "payload.bin".into(),
      size: content.len() as u64,
      mtime: 0,
      mode: 0o100644,
    };
    let mut file_frame = encode_header(ZFILE, 0, true);
    file_frame.extend_from_slice(&encode_subpacket(
      &build_file_info(&info, 1),
      ZCRCW,
      true,
    ));
    let mut data_frame = encode_header(ZDATA, 0, true);
    for chunk in content.chunks(1024) {
      let end = if chunk.len() < 1024 { ZCRCE } else { ZCRCG };
      data_frame.extend_from_slice(&encode_subpacket(chunk, end, true));
    }
    wire.extend_from_slice(&file_frame);
    wire.extend_from_slice(&data_frame);
    wire.extend_from_slice(&encode_header(ZEOF, content.len() as u32, true));
    wire.extend_from_slice(&encode_header(ZFIN, 0, true));

    let actions = rx.feed(&wire);
    let received: Vec<u8> = actions
      .iter()
      .filter_map(|a| match a {
        ModemAction::FileData(d) => Some(d.clone()),
        _ => None,
      })
      .flatten()
      .collect();
    assert_eq!(received, content);
    assert!(actions.contains(&ModemAction::FileStart {
      name: "payload.bin".into(),
      size: content.len() as u64
    }));
    assert!(actions.contains(&ModemAction::FileEnd));
    assert!(actions.contains(&ModemAction::Done));
  }

  #[test]
  fn sender_handshake_uploads_file_and_finishes() {
    let content: Vec<u8> = (0..=255).cycle().take(1500).collect();
    let info = FileInfo {
      name: "upload.bin".into(),
      size: content.len() as u64,
      mtime: 0,
      mode: 0o100644,
    };
    let mut tx = ZmodemMachine::new_sender(vec![info.clone()]);

    // Remote `rz` announces ZRINIT with capabilities.
    let a = tx.feed(&encode_hex_header(ZRINIT, zrinit_arg(RX_FLAGS)));
    assert!(a.iter().any(|x| match x {
      ModemAction::SendBytes(b) => b.windows(3).any(|w| w == [0x2A, 0x18, b'C']),
      _ => false,
    }));

    // Remote accepts from offset 0 → machine asks for the first chunk.
    let a = tx.feed(&encode_header(ZRINIT, 0, true));
    let (offset, len) = a.iter().find_map(|x| match x {
      ModemAction::RequestChunk { offset, len } => Some((*offset, *len)),
      _ => None,
    }).expect("first chunk request");
    assert_eq!(offset, 0);
    assert_eq!(len, 1024);

    // Supply chunk 1, then ACK → next chunk request.
    let a = tx.supply_chunk(content[..len].to_vec());
    assert!(a.iter().any(|x| matches!(x, ModemAction::SendBytes(_))));
    let a = tx.feed(&encode_header(ZACK, len as u32, true));
    let len2 = a.iter().find_map(|x| match x {
      ModemAction::RequestChunk { offset, len } => {
        assert_eq!(*offset, 1024);
        Some(*len)
      }
      _ => None,
    }).expect("second chunk request");
    assert_eq!(len2, 476);

    // Supply final chunk, ACK → ZEOF.
    let a = tx.supply_chunk(content[len..].to_vec());
    assert!(a.iter().any(|x| matches!(x, ModemAction::SendBytes(_))));
    let a = tx.feed(&encode_header(ZACK, content.len() as u32, true));
    assert!(a.iter().any(|x| matches!(x, ModemAction::SendBytes(_))));

    // Remote ready for next file → ZFIN; remote ZFIN → Done.
    let a = tx.feed(&encode_header(ZRINIT, 0, true));
    assert!(a.iter().any(|x| matches!(x, ModemAction::SendBytes(_))));
    let a = tx.feed(&encode_header(ZFIN, 0, true));
    assert!(a.contains(&ModemAction::Done));
    assert!(tx.is_done());
  }

  #[test]
  fn cancel_emits_can_and_aborts_part() {
    let mut rx = ZmodemMachine::new_receiver();
    let actions = rx.cancel();
    assert!(actions.contains(&ModemAction::AbortFile));
    assert!(actions.contains(&ModemAction::Cancelled));
    assert!(actions
      .iter()
      .any(|a| matches!(a, ModemAction::SendBytes(b) if b.starts_with(&[0x18; 8]))));
  }
}
