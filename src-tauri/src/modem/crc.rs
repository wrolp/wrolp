//! CRC-16/XMODEM and CRC-32 for ZMODEM, XMODEM and YMODEM.
//!
//! ZMODEM uses the CRC-16 variant `updcrc()` (poly 0x1021, init 0, no
//! reflection) with two trailing zero bytes, or the reflected IEEE CRC-32
//! (`UPDC32`, poly 0xEDB88320, init 0xFFFFFFFF, final complement) over the
//! decoded payload plus the end byte. XMODEM / YMODEM use CRC-16/XMODEM
//! directly over the block header and data.

/** CRC-16/XMODEM: poly 0x1021, init 0, MSB-first, no final xor. */
pub fn crc16_xmodem(data: &[u8]) -> u16 {
  let mut crc: u16 = 0;
  for &byte in data {
    crc ^= (byte as u16) << 8;
    for _ in 0..8 {
      if crc & 0x8000 != 0 {
        crc = (crc << 1) ^ 0x1021;
      } else {
        crc <<= 1;
      }
    }
  }
  crc
}

/** ZMODEM 16-bit FCS: CRC-16/XMODEM of the frame body, sent big-endian. */
pub fn crc16_zmodem(data: &[u8]) -> u16 {
  crc16_xmodem(data)
}

/** Reflected IEEE CRC-32 (poly 0xEDB88320, init 0xFFFFFFFF, final xor). */
pub fn crc32_ieee(data: &[u8]) -> u32 {
  let mut crc: u32 = 0xFFFF_FFFF;
  for &byte in data {
    crc ^= byte as u32;
    for _ in 0..8 {
      if crc & 1 != 0 {
        crc = (crc >> 1) ^ 0xEDB8_8320;
      } else {
        crc >>= 1;
      }
    }
  }
  !crc
}

/** Verify the ZMODEM CRC-32 residual `0xDEBB20E3` (covers frame + CRC bytes). */
pub fn crc32_zmodem_valid(data: &[u8]) -> bool {
  let mut crc: u32 = 0xFFFF_FFFF;
  for &byte in data {
    crc ^= byte as u32;
    for _ in 0..8 {
      if crc & 1 != 0 {
        crc = (crc >> 1) ^ 0xEDB8_8320;
      } else {
        crc >>= 1;
      }
    }
  }
  crc == 0xDEBB_20E3
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn crc16_xmodem_vectors() {
    assert_eq!(crc16_xmodem(b""), 0x0000);
    assert_eq!(crc16_xmodem(b"123456789"), 0x31C3);
  }

  #[test]
  fn crc32_ieee_vectors() {
    assert_eq!(crc32_ieee(b""), 0x0000_0000);
    assert_eq!(crc32_ieee(b"123456789"), 0xCBF4_3926);
  }

  #[test]
  fn crc32_zmodem_residual() {
    let body = b"\x00\x00\x00\x00\x00";
    let fcs = crc32_ieee(body);
    let mut frame = body.to_vec();
    frame.extend_from_slice(&fcs.to_le_bytes());
    assert!(crc32_zmodem_valid(&frame));
    frame[4] ^= 1;
    assert!(!crc32_zmodem_valid(&frame));
  }
}
