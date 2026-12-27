//! ZMODEM file transfer over terminal byte streams.
//!
//! Pure protocol logic (`crc`, `frame`, `zmodem`) is separated from session
//! orchestration (`session`) so the wire format can be unit-tested without
//! xterm, React, Tauri or IPC.

pub mod crc;
pub mod frame;
pub mod session;
pub mod zmodem;
