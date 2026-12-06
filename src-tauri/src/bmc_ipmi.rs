//! IPMI 2.0 RMCP+ (lanplus) client: session establishment and SOL payload.
//!
//! Supports the two cipher suites that `ipmitool -I lanplus` actually uses:
//!
//! | suite | authentication | integrity | confidentiality |
//! |-------|----------------|-----------|-----------------|
//! | 3     | RAKP-HMAC-SHA1 | HMAC-SHA1-96 | AES-CBC-128 |
//! | 17    | RAKP-HMAC-SHA256 | HMAC-SHA256-128 | AES-CBC-128 |
//!
//! Suite 3 is mandatory for IPMI 2.0 and is what `ipmi_sim` accepts; suite 17
//! is what current OpenBMC ships (its `Get Channel Cipher Suites` lists 17 only,
//! with SHA-1 suites deliberately disabled). We propose suite 3 first and fall
//! back to 17 when the BMC rejects the proposal — see `commands::bmc`.
//!
//! The byte layouts and key derivations follow the IPMI 2.0 spec and are
//! cross-checked against `ipmitool`'s `lanplus_crypt.c` (see
//! `task/plans/BMC-SOL-PLAN.md` §6). RAKP 2/3 carry a full HMAC over the
//! negotiated digest (20 bytes for SHA-1, 32 for SHA-256); RAKP 4 and every
//! active-session packet carry the truncated form (12 bytes for SHA-1, 16 for
//! SHA-256).

use aes::cipher::generic_array::GenericArray;
use aes::cipher::{BlockDecrypt, BlockEncrypt, KeyInit};
use aes::Aes128;
use hmac::{Hmac, Mac};
use sha1::Sha1;
use sha2::Sha256;

type HmacSha1 = Hmac<Sha1>;
type HmacSha256 = Hmac<Sha256>;

// --- RMCP / IPMI session header -------------------------------------------------

const RMCP_VERSION: u8 = 0x06;
const RMCP_CLASS_IPMI: u8 = 0x07;
const AUTH_TYPE_RMCP_PLUS: u8 = 0x06;

// Payload types carried in the session header.
pub const PT_IPMI: u8 = 0x00;
pub const PT_SOL: u8 = 0x01;
/// OEM payload (type 0x20): used as an IPMI session keep-alive. `ipmitool`
/// sends an empty encrypted+authenticated OEM payload every 30s to keep the
/// session alive and to detect dead links on UDP (which has no per-socket
/// timeout like TCP does).
pub const PT_OEM_KEEPALIVE: u8 = 0x20;

/// Application netfn (0x06), which carries Activate/Deactivate Payload
/// (cmd 0x48/0x49) and Set Session Privilege Level (cmd 0x3b).
///
/// Verified against `ipmitool`'s own sources: `lib/ipmi_sol.c` sets
/// `req.msg.netfn = IPMI_NETFN_APP` for `IPMI_ACTIVATE_PAYLOAD`, and
/// `include/ipmitool/ipmi.h` defines `IPMI_NETFN_APP 0x6`,
/// `IPMI_NETFN_TRANSPORT 0xc`. The Transport netfn (0x0c) only serves the SOL
/// *configuration parameters* (cmd 0x21/0x22) — sending activation there is
/// answered with silence by the BMCs seen so far.
pub const NETFN_APP: u8 = 0x06;

/// Chassis netfn: Chassis Status (cmd 0x01) reports the host power state.
pub const NETFN_CHASSIS: u8 = 0x00;

/// Transport netfn: Get/Set SOL Configuration Parameters (cmd 0x21/0x22).
pub const NETFN_TRANSPORT: u8 = 0x0c;

// Requested privilege level (0x04 = administrator).
pub const PRIV_ADMIN: u8 = 0x04;

/// RAKP "requested privilege level" byte: admin (0x04) plus the "user name
/// privilege lookup" bit (0x10) that `ipmitool` sets by default. This byte is
/// part of the RAKP 2/3 HMACs, so it must match exactly.
pub const RAKP_ROLE: u8 = 0x14;

// IPMI address bytes.
const BMC_SLAVE_ADDR: u8 = 0x20;
const REMOTE_CONSOLE_ADDR: u8 = 0x81;

const AES_BLOCK: usize = 16;
const AES_KEY: usize = 16;

// --- Cipher suites --------------------------------------------------------------

/// Authentication algorithm negotiation value (IPMI 2.0 table 13-20).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuthAlg {
  /// 0x01 — RAKP-HMAC-SHA1 (cipher suite 3).
  RakpHmacSha1,
  /// 0x03 — RAKP-HMAC-SHA256 (cipher suite 17).
  RakpHmacSha256,
}

impl AuthAlg {
  pub fn from_id(id: u8) -> Option<Self> {
    match id {
      0x01 => Some(Self::RakpHmacSha1),
      0x03 => Some(Self::RakpHmacSha256),
      _ => None,
    }
  }

  pub fn id(self) -> u8 {
    match self {
      Self::RakpHmacSha1 => 0x01,
      Self::RakpHmacSha256 => 0x03,
    }
  }

  /// Full HMAC digest length — the RAKP 2/3 auth code length and the length of
  /// every derived session key.
  pub fn digest_len(self) -> usize {
    match self {
      Self::RakpHmacSha1 => 20,
      Self::RakpHmacSha256 => 32,
    }
  }

  /// Length of the truncated integrity MAC on the wire ("-96" / "-128").
  pub fn integrity_len(self) -> usize {
    match self {
      Self::RakpHmacSha1 => 12,
      Self::RakpHmacSha256 => 16,
    }
  }

  pub fn hmac(self, key: &[u8], data: &[u8]) -> Vec<u8> {
    match self {
      Self::RakpHmacSha1 => {
        let mut mac = <HmacSha1 as Mac>::new_from_slice(key).expect("HMAC accepts any key length");
        mac.update(data);
        mac.finalize().into_bytes().to_vec()
      }
      Self::RakpHmacSha256 => {
        let mut mac =
          <HmacSha256 as Mac>::new_from_slice(key).expect("HMAC accepts any key length");
        mac.update(data);
        mac.finalize().into_bytes().to_vec()
      }
    }
  }

  /// The integrity MAC carried on an active session (truncated HMAC).
  pub fn integrity_mac(self, key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = self.hmac(key, data);
    mac.truncate(self.integrity_len());
    mac
  }
}

/// A cipher suite as proposed in the Open Session Request. The three algorithm
/// numbers are written verbatim into the three 8-byte algorithm payloads.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CipherSuite {
  pub auth: u8,
  pub integrity: u8,
  pub confidentiality: u8,
}

impl CipherSuite {
  /// RAKP-HMAC-SHA1 + HMAC-SHA1-96 + AES-CBC-128. Mandatory for IPMI 2.0 and
  /// what `ipmi_sim` accepts.
  pub const SUITE_3: Self = Self {
    auth: 0x01,
    integrity: 0x01,
    confidentiality: 0x01,
  };

  /// RAKP-HMAC-SHA256 + HMAC-SHA256-128 + AES-CBC-128. What current OpenBMC
  /// offers — its SHA-1 suites are disabled.
  pub const SUITE_17: Self = Self {
    auth: 0x03,
    integrity: 0x04,
    confidentiality: 0x01,
  };

  /// Proposal order: suite 3 first because every IPMI 2.0 BMC must support it,
  /// suite 17 second for firmware that has dropped SHA-1.
  pub const PREFERENCE: [Self; 2] = [Self::SUITE_3, Self::SUITE_17];

  pub fn auth_alg(self) -> Option<AuthAlg> {
    AuthAlg::from_id(self.auth)
  }
}

/// AES-128-CBC encrypt `plain` (already block-aligned) with a 16-byte key and
/// 16-byte IV. Implemented on the raw block cipher to avoid a second `cipher`
/// version in the graph (russh pulls `aes 0.9` transitively).
fn aes_cbc_encrypt(key: &[u8], iv: &[u8], plain: &[u8]) -> Vec<u8> {
  debug_assert!(
    plain.len() % AES_BLOCK == 0,
    "plaintext must be block aligned"
  );
  let cipher = Aes128::new_from_slice(&key[..AES_KEY]).expect("16-byte AES key");
  let mut prev = GenericArray::clone_from_slice(iv);
  let mut out = Vec::with_capacity(plain.len());
  for block in plain.chunks(AES_BLOCK) {
    let mut x = GenericArray::clone_from_slice(block);
    for (a, b) in x.iter_mut().zip(prev.iter()) {
      *a ^= b;
    }
    cipher.encrypt_block(&mut x);
    out.extend_from_slice(&x);
    prev = x;
  }
  out
}

fn aes_cbc_decrypt(key: &[u8], iv: &[u8], cipher_text: &[u8]) -> Vec<u8> {
  debug_assert!(
    cipher_text.len() % AES_BLOCK == 0,
    "ciphertext must be block aligned"
  );
  let cipher = Aes128::new_from_slice(&key[..AES_KEY]).expect("16-byte AES key");
  let mut prev = GenericArray::clone_from_slice(iv);
  let mut out = Vec::with_capacity(cipher_text.len());
  for block in cipher_text.chunks(AES_BLOCK) {
    let enc = GenericArray::clone_from_slice(block);
    let mut dec = enc.clone();
    cipher.decrypt_block(&mut dec);
    for (a, b) in dec.iter_mut().zip(prev.iter()) {
      *a ^= b;
    }
    out.extend_from_slice(&dec);
    prev = enc;
  }
  out
}

fn random_bytes<const N: usize>() -> [u8; N] {
  let mut buf = [0u8; N];
  use rand::RngCore;
  rand::thread_rng().fill_bytes(&mut buf);
  buf
}

// --- Key derivation (RAKP-HMAC-SHA1 / RAKP-HMAC-SHA256) --------------------------

/// Derive the session keys after the RAKP handshake.
///
/// - `console_rand`: the 16-byte random we generated (sent in RAKP 1).
/// - `bmc_rand`: the 16-byte random the BMC returned (RAKP 2).
/// - `role`: requested privilege level byte (0x14 with the lookup bit).
/// - `alg`: the authentication algorithm negotiated in Open Session.
///
/// Returns `(sik, k1, k2)`; all three are the full HMAC digest length, and
/// `k2[..16]` is the AES key. `k1` keys the integrity HMAC.
pub fn derive_session_keys(
  password: &[u8],
  console_rand: &[u8; 16],
  bmc_rand: &[u8; 16],
  role: u8,
  username: &[u8],
  alg: AuthAlg,
) -> (Vec<u8>, Vec<u8>, Vec<u8>) {
  // SIK = HMAC(Kuid, Rc || Rm || role || ulen || uname). Single-key login: the
  // intermediate `Kg` derivation only applies when the BMC is configured with
  // an IPMI 2.0 BMC key (two-key login), which is off by default and unused by
  // `ipmi_sim` and OpenBMC.
  let mut sik_input = Vec::with_capacity(16 + 16 + 2 + username.len());
  sik_input.extend_from_slice(console_rand);
  sik_input.extend_from_slice(bmc_rand);
  sik_input.push(role);
  sik_input.push(username.len() as u8);
  sik_input.extend_from_slice(username);
  let sik = alg.hmac(password, &sik_input);

  // The KDF constants stay 20 bytes regardless of the hash (`ipmitool`'s
  // `lanplus_generate_k1/k2` hard-code 20).
  let k1 = alg.hmac(&sik, &[0x01u8; 20]);
  let k2 = alg.hmac(&sik, &[0x02u8; 20]);
  (sik, k1, k2)
}

/// Verify the key-exchange auth code in RAKP 2.
///
/// Input is `SIDm(4) || SIDc(4) || Rm(16) || Rc(16) || GUID(16) || role(1) ||
/// ulen(1) || uname`, keyed by the password — where (per ipmitool's naming)
/// `SIDm` = console session id, `SIDc` = BMC session id, `Rm` = console random,
/// `Rc` = BMC random. The auth code is the full digest (20 or 32 bytes).
pub fn verify_rakp2(
  password: &[u8],
  console_session_id: u32,
  bmc_session_id: u32,
  console_rand: &[u8; 16],
  bmc_rand: &[u8; 16],
  bmc_guid: &[u8; 16],
  role: u8,
  username: &[u8],
  alg: AuthAlg,
  mac: &[u8],
) -> bool {
  let mut buf = Vec::with_capacity(4 + 4 + 16 + 16 + 16 + 2 + username.len());
  buf.extend_from_slice(&console_session_id.to_le_bytes()); // SIDm
  buf.extend_from_slice(&bmc_session_id.to_le_bytes()); // SIDc
  buf.extend_from_slice(console_rand); // Rm
  buf.extend_from_slice(bmc_rand); // Rc
  buf.extend_from_slice(bmc_guid);
  buf.push(role);
  buf.push(username.len() as u8);
  buf.extend_from_slice(username);
  let expected = alg.hmac(password, &buf);
  mac.len() >= expected.len() && subtle_eq(&expected, &mac[..expected.len()])
}

/// Build the RAKP 3 auth code: `HMAC(Kuid, Rm(16) || SIDm(4) || role || ulen ||
/// uname)` where `Rm` = BMC random and `SIDm` = console session id.
pub fn rakp3_authcode(
  password: &[u8],
  bmc_rand: &[u8; 16],
  console_session_id: u32,
  role: u8,
  username: &[u8],
  alg: AuthAlg,
) -> Vec<u8> {
  let mut buf = Vec::with_capacity(16 + 4 + 2 + username.len());
  buf.extend_from_slice(bmc_rand);
  buf.extend_from_slice(&console_session_id.to_le_bytes()); // SIDm
  buf.push(role);
  buf.push(username.len() as u8);
  buf.extend_from_slice(username);
  alg.hmac(password, &buf)
}

/// Verify the RAKP 4 integrity check value: `HMAC(SIK, Rm(16) || SIDc(4) ||
/// GUID(16))`, compared over the truncated integrity length (12 for SHA-1, 16
/// for SHA-256) — the same asymmetry `ipmitool` has.
pub fn verify_rakp4(
  sik: &[u8],
  bmc_session_id: u32,
  console_rand: &[u8; 16],
  bmc_guid: &[u8; 16],
  alg: AuthAlg,
  mac: &[u8],
) -> bool {
  let mut buf = Vec::with_capacity(16 + 4 + 16);
  buf.extend_from_slice(console_rand);
  buf.extend_from_slice(&bmc_session_id.to_le_bytes());
  buf.extend_from_slice(bmc_guid);
  let expected = alg.integrity_mac(sik, &buf);
  mac.len() >= expected.len() && subtle_eq(&expected, mac)
}

fn subtle_eq(a: &[u8], b: &[u8]) -> bool {
  if a.len() != b.len() {
    return false;
  }
  a.iter()
    .zip(b.iter())
    .fold(0u8, |acc, (x, y)| acc | (x ^ y))
    == 0
}

// --- Session establishment messages ---------------------------------------------

/// Build an RMCP+ Open Session Request payload (32 bytes).
///
/// Besides the tag/privilege/session-id, the request proposes the cipher-suite
/// components as three 8-byte "algorithm payloads" (authentication, integrity,
/// confidentiality).
pub fn build_open_session_request(
  message_tag: u8,
  console_session_id: u32,
  suite: CipherSuite,
) -> Vec<u8> {
  let mut p = Vec::with_capacity(32);
  p.push(message_tag);
  p.push(PRIV_ADMIN); // requested maximum privilege
  p.extend_from_slice(&[0u8; 2]); // reserved
  p.extend_from_slice(&console_session_id.to_le_bytes()); // remote console session id

  // Algorithm payload: payload_type(1) reserved(2) length(1) algorithm(1) reserved(3).
  let algo = |p: &mut Vec<u8>, ptype: u8, alg: u8| {
    p.push(ptype);
    p.extend_from_slice(&[0u8; 2]);
    p.push(0x08); // payload length (8 bytes, header included)
    p.push(alg);
    p.extend_from_slice(&[0u8; 3]);
  };
  algo(&mut p, 0x00, suite.auth);
  algo(&mut p, 0x01, suite.integrity);
  algo(&mut p, 0x02, suite.confidentiality);
  p
}

/// What a successful Open Session Response negotiated.
#[derive(Clone, Copy, Debug)]
pub struct OpenSessionInfo {
  pub bmc_session_id: u32,
  pub max_privilege: u8,
  pub auth_alg: u8,
  pub integrity_alg: u8,
  pub confidentiality_alg: u8,
}

/// The RAKP status byte of an Open Session Response (the second payload byte).
///
/// Returned separately from the parse result so the caller can tell "this BMC
/// will not take the proposed cipher suite" (0x04 invalid authentication
/// algorithm, 0x05 invalid integrity algorithm, 0x10 invalid confidentiality
/// algorithm, 0x11 no cipher suite match) from a genuine failure.
pub fn open_session_status(payload: &[u8]) -> Option<u8> {
  payload.get(1).copied()
}

/// Parse an Open Session Response. Fails when the BMC rejected the session.
pub fn parse_open_session_response(payload: &[u8]) -> Result<OpenSessionInfo, String> {
  if payload.len() < 12 {
    return Err("Open Session Response too short".into());
  }
  let status = payload[1];
  if status != 0 {
    return Err(format!("Open Session failed (status {status})"));
  }
  let bmc_session_id = u32::from_le_bytes(payload[8..12].try_into().unwrap());
  // A 36-byte response carries the negotiated algorithms; a shorter (but
  // successful) one leaves us on the proposed suite.
  let (max_privilege, auth_alg, integrity_alg, confidentiality_alg) = if payload.len() >= 36 {
    (payload[2], payload[16], payload[24], payload[32])
  } else {
    (payload[2], 0, 0, 0)
  };
  Ok(OpenSessionInfo {
    bmc_session_id,
    max_privilege,
    auth_alg,
    integrity_alg,
    confidentiality_alg,
  })
}

/// Build RAKP Message 1 payload (padded to a 4-byte multiple).
pub fn build_rakp1(
  message_tag: u8,
  bmc_session_id: u32,
  console_rand: &[u8; 16],
  username: &[u8],
) -> Vec<u8> {
  let mut p = Vec::with_capacity(28 + username.len());
  p.push(message_tag);
  p.extend_from_slice(&[0u8; 3]); // reserved
  p.extend_from_slice(&bmc_session_id.to_le_bytes()); // managed system session id
  p.extend_from_slice(console_rand);
  p.push(RAKP_ROLE); // requested privilege level + lookup bit
  p.extend_from_slice(&[0u8; 2]); // reserved
  p.push(username.len() as u8);
  p.extend_from_slice(username);
  p
}

/// Parse RAKP Message 2. Returns `(status, bmc_rand, bmc_guid, auth_code)`.
///
/// The auth code is the full HMAC digest, so its length depends on the
/// negotiated authentication algorithm (20 bytes for SHA-1, 32 for SHA-256).
pub fn parse_rakp2(
  payload: &[u8],
  alg: AuthAlg,
) -> Result<(u8, [u8; 16], [u8; 16], Vec<u8>), String> {
  // tag(1) status(1) reserved(2) console_sid(4) rand(16) guid(16) auth(digest)
  let digest = alg.digest_len();
  if payload.len() < 4 + 4 + 16 + 16 + digest {
    return Err("RAKP 2 too short".into());
  }
  let status = payload[1];
  let bmc_rand: [u8; 16] = payload[8..24].try_into().unwrap();
  let bmc_guid: [u8; 16] = payload[24..40].try_into().unwrap();
  let auth = payload[40..40 + digest].to_vec();
  Ok((status, bmc_rand, bmc_guid, auth))
}

/// Build RAKP Message 3 payload. The session-id field carries the BMC (managed
/// system) session id, mirroring `ipmitool`'s `ipmi_lanplus_rakp3`.
pub fn build_rakp3(message_tag: u8, bmc_session_id: u32, auth_code: &[u8]) -> Vec<u8> {
  let mut p = Vec::with_capacity(8 + auth_code.len());
  p.push(message_tag);
  p.push(0); // status
  p.extend_from_slice(&[0u8; 2]); // reserved
  p.extend_from_slice(&bmc_session_id.to_le_bytes()); // BMC session id
  p.extend_from_slice(auth_code);
  p
}

/// Parse RAKP Message 4. Returns `(status, integrity_check_value)`.
///
/// Unlike RAKP 2, whose auth code is the full digest, RAKP 4 carries only the
/// truncated integrity MAC (12 bytes for SHA-1, 16 for SHA-256) — the same
/// asymmetry `ipmitool` has.
pub fn parse_rakp4(payload: &[u8], alg: AuthAlg) -> Result<(u8, Vec<u8>), String> {
  let mac_len = alg.integrity_len();
  if payload.len() < 4 + 4 + mac_len {
    return Err("RAKP 4 too short".into());
  }
  let status = payload[1];
  let auth = payload[8..8 + mac_len].to_vec();
  Ok((status, auth))
}

// --- Active-session framing ------------------------------------------------------

/// A fully established RMCP+ session.
pub struct IpmiSession {
  pub session_id: u32,
  /// Negotiated authentication algorithm — drives the integrity MAC length.
  pub alg: AuthAlg,
  pub k1: Vec<u8>,
  pub k2: Vec<u8>,
  /// Session sequence number for the next message we send. `ipmitool` starts at
  /// 1 and never emits 0.
  outbound_seq: u32,
}

impl IpmiSession {
  pub fn new(session_id: u32, alg: AuthAlg, k1: Vec<u8>, k2: Vec<u8>) -> Self {
    Self {
      session_id,
      alg,
      k1,
      k2,
      outbound_seq: 1,
    }
  }

  /// Encrypt + MAC a payload into a full outgoing RMCP+ datagram.
  ///
  /// Layout: RMCP(4) · session header(12) · confidential payload(IV+cipher) ·
  /// integrity pad · pad length · next header · truncated HMAC (12 bytes for
  /// SHA-1, 16 for SHA-256). The high bits of the payload-type byte mark the
  /// message as encrypted + authenticated.
  pub fn build_packet(&mut self, payload_type: u8, payload: &[u8]) -> Vec<u8> {
    // Confidentiality: pad payload, then AES-CBC with a random IV prepended.
    let mut padded = payload.to_vec();
    let pad = (AES_BLOCK - ((padded.len() + 1) % AES_BLOCK)) % AES_BLOCK;
    for i in 1..=pad {
      padded.push(i as u8);
    }
    padded.push(pad as u8);
    let iv: [u8; 16] = random_bytes();
    let cipher = aes_cbc_encrypt(&self.k2, &iv, &padded);
    let mut confidential = iv.to_vec();
    confidential.extend_from_slice(&cipher);

    // Session header (12 bytes).
    let seq = self.outbound_seq;
    self.outbound_seq = self.outbound_seq.wrapping_add(1);
    let mut hdr = Vec::with_capacity(12);
    hdr.push(AUTH_TYPE_RMCP_PLUS);
    hdr.push(0xc0 | (payload_type & 0x3f)); // encrypted + authenticated
    hdr.extend_from_slice(&self.session_id.to_le_bytes());
    hdr.extend_from_slice(&seq.to_le_bytes());
    hdr.extend_from_slice(&(confidential.len() as u16).to_le_bytes());

    // Integrity trailer: pad so header+payload+pad+2 is 4-byte aligned.
    let pad_size = (4 - ((12 + confidential.len() + 2) % 4)) % 4;
    let mut trailer = vec![0xffu8; pad_size];
    trailer.push(pad_size as u8); // pad length
    trailer.push(0x07); // next header: IPMI

    // Integrity HMAC covers the header, the confidential payload and the
    // trailer (pad length + next header included).
    let mut mac_input = hdr.clone();
    mac_input.extend_from_slice(&confidential);
    mac_input.extend_from_slice(&trailer);
    let mac = self.alg.integrity_mac(&self.k1, &mac_input);

    // RMCP header (4 bytes).
    let mut out =
      Vec::with_capacity(4 + 12 + confidential.len() + trailer.len() + self.alg.integrity_len());
    out.push(RMCP_VERSION);
    out.push(0); // reserved
    out.push(0xff); // RMCP sequence: "no ACK"
    out.push(RMCP_CLASS_IPMI);
    out.extend_from_slice(&hdr);
    out.extend_from_slice(&confidential);
    out.extend_from_slice(&trailer);
    out.extend_from_slice(&mac);
    out
  }

  /// Decrypt + verify an incoming RMCP+ datagram. Returns the payload type and
  /// the decrypted plaintext payload.
  pub fn parse_packet(&self, datagram: &[u8]) -> Result<(u8, Vec<u8>), String> {
    // RMCP header (4) + session header (12) + IV (16) + MAC (12 or 16).
    let mac_len = self.alg.integrity_len();
    if datagram.len() < 4 + 12 + AES_BLOCK + mac_len {
      return Err("RMCP+ datagram too short".into());
    }
    if datagram[0] != RMCP_VERSION || datagram[3] != RMCP_CLASS_IPMI {
      return Err("Not an RMCP IPMI datagram".into());
    }
    if datagram[4] != AUTH_TYPE_RMCP_PLUS {
      return Err("Not an RMCP+ (IPMI 2.0) message".into());
    }
    let payload_type = datagram[5] & 0x3f;
    // Session header is 12 bytes: auth(1) type(1) sid(4) seq(4) len(2). The
    // payload length lives at bytes 10..12 of the header (datagram[14..16]).
    let payload_len = u16::from_le_bytes([datagram[14], datagram[15]]) as usize;
    if datagram.len() < 16 + payload_len + mac_len {
      return Err("RMCP+ payload length mismatch".into());
    }

    // The authcode is always the last 12 (SHA-1) or 16 (SHA-256) bytes;
    // everything from the auth-type byte up to it (including the integrity pad /
    // pad length / next header) is covered by the MAC.
    let mac_start = datagram.len() - mac_len;
    let mac_input = &datagram[4..mac_start];
    let mac = &datagram[mac_start..];
    let expected = self.alg.integrity_mac(&self.k1, mac_input);
    if !subtle_eq(&expected, mac) {
      return Err("RMCP+ integrity check failed".into());
    }

    // Decrypt: IV (16) + ciphertext. Both bounds are checked before slicing —
    // an unexpected payload length must be an error, never a panic that kills
    // the session task and leaves the pane silent.
    if payload_len <= AES_BLOCK || (payload_len - AES_BLOCK) % AES_BLOCK != 0 {
      return Err("RMCP+ payload length is not a whole AES block".into());
    }
    let confidential = &datagram[16..16 + payload_len];
    let iv = &confidential[..AES_BLOCK];
    let cipher = &confidential[AES_BLOCK..];
    let plain = aes_cbc_decrypt(&self.k2, iv, cipher);
    if plain.is_empty() {
      return Err("Empty decrypted payload".into());
    }
    let pad_len = *plain.last().unwrap() as usize;
    if pad_len + 1 > plain.len() {
      return Err("Bad confidentiality padding".into());
    }
    let data = plain[..plain.len() - pad_len - 1].to_vec();
    Ok((payload_type, data))
  }
}

// --- IPMI request/response -------------------------------------------------------

/// Build the raw IPMI message body (the thing encrypted as a `PT_IPMI` payload).
pub fn build_ipmi_request(seq: u8, netfn: u8, cmd: u8, data: &[u8]) -> Vec<u8> {
  let netfn_lun = netfn << 2;
  let mut msg = Vec::with_capacity(6 + data.len());
  msg.push(BMC_SLAVE_ADDR);
  msg.push(netfn_lun);
  // Two's-complement checksum. `wrapping_neg` avoids the `!x.wrapping_add(1)`
  // precedence trap (that parses as `!(x + 1)`, which is off by one).
  msg.push(BMC_SLAVE_ADDR.wrapping_add(netfn_lun).wrapping_neg()); // cksum 1
  msg.push(REMOTE_CONSOLE_ADDR);
  msg.push(seq << 2); // rq_seq/lun
  msg.push(cmd);
  let mut cksum2: u8 = REMOTE_CONSOLE_ADDR.wrapping_add(seq << 2).wrapping_add(cmd);
  for &b in data {
    cksum2 = cksum2.wrapping_add(b);
    msg.push(b);
  }
  msg.push(cksum2.wrapping_neg()); // cksum 2
  msg
}

/// Parse an IPMI response body. Returns `(completion_code, data)`.
///
/// A response body is `addr · netfn · cksum1 · requester addr · rqSeq/lun ·
/// cmd · completion code · data… · cksum2`, so the completion code is byte 6 —
/// byte 5 is the command being answered — and the trailing cksum2 byte is
/// stripped: leaving it in shifted every length check and printed a bogus hex
/// byte in diagnostics (the 0x4A probe showed `02 00 00 94` for the spec's
/// three data bytes).
pub fn parse_ipmi_response(body: &[u8]) -> Result<(u8, Vec<u8>), String> {
  if body.len() < 8 {
    return Err("IPMI response too short".into());
  }
  let completion_code = body[6];
  let data = body[7..body.len() - 1].to_vec();
  Ok((completion_code, data))
}

// --- Get Device ID ---------------------------------------------------------------

/// Parsed Get Device ID response data (NetFn App, cmd 0x01; IPMI 2.0 table 20-2).
///
/// The response data begins: device id(1), device revision(1), firmware
/// revision 1(1), firmware revision 2(1), IPMI version(1), additional device
/// support(1), manufacturer id(3, LSB first), product id(2, LSB first). The
/// firmware minor byte is BCD encoded (0x09 = ".09"); the major byte is binary.
#[derive(Clone, Debug)]
pub struct DeviceId {
  pub firmware_major: u8,
  /// BCD encoded minor revision (IPMI 2.0 table 20-2, byte 4).
  pub firmware_minor: u8,
  pub ipmi_version: u8,
  /// 24-bit IANA-based manufacturer id, e.g. 674 (0x2A2) is Dell.
  pub manufacturer_id: u32,
  pub product_id: u16,
}

impl DeviceId {
  pub fn parse(data: &[u8]) -> Option<Self> {
    if data.len() < 11 {
      return None;
    }
    Some(Self {
      firmware_major: data[2],
      firmware_minor: data[3],
      ipmi_version: data[4],
      manufacturer_id: u32::from_le_bytes([data[6], data[7], data[8], 0]),
      product_id: u16::from_le_bytes([data[9], data[10]]),
    })
  }

  /// Render the firmware revision, decoding the minor byte as BCD. Vendors that
  /// store a non-decimal nibble fall back to hex so nothing is silently mangled.
  pub fn firmware(&self) -> String {
    let hi = self.firmware_minor >> 4;
    let lo = self.firmware_minor & 0x0f;
    if hi <= 9 && lo <= 9 {
      format!("{}.{}{}", self.firmware_major, hi, lo)
    } else {
      format!("{}.0x{:02x}", self.firmware_major, self.firmware_minor)
    }
  }

  pub fn ipmi_version_name(&self) -> Option<&'static str> {
    match self.ipmi_version {
      // 0x51 is the IPMI 1.5 device-ID encoding; 2.0 reports the plain digit.
      0x51 => Some("IPMI 1.5"),
      0x02 => Some("IPMI 2.0"),
      _ => None,
    }
  }

  /// Vendor name for the manufacturer ids seen on the BMCs this app targets.
  /// The values are IANA Private Enterprise Numbers, which IPMI vendors reuse.
  pub fn manufacturer_name(&self) -> Option<&'static str> {
    match self.manufacturer_id {
      2 => Some("IBM"),
      11 => Some("Hewlett-Packard"),
      42 => Some("Sun"),
      343 => Some("Intel"),
      674 => Some("Dell"),
      10876 => Some("Supermicro"),
      _ => None,
    }
  }

  /// One-line summary for the connection banner.
  pub fn summary(&self) -> String {
    let vendor = match self.manufacturer_name() {
      Some(name) => format!("{name} (0x{:06x})", self.manufacturer_id),
      None => format!("manufacturer 0x{:06x}", self.manufacturer_id),
    };
    let mut parts = vec![
      vendor,
      format!("product 0x{:04x}", self.product_id),
      format!("fw {}", self.firmware()),
    ];
    if let Some(version) = self.ipmi_version_name() {
      parts.push(version.to_string());
    }
    parts.join(" · ")
  }
}

/// Build the Activate Payload (SOL) request data with the given access flags.
///
/// Payload type SOL, instance 1, the flag byte, then three reserved bytes.
/// IPMI 2.0 §24.2 defines only two flag bits: 0x80 "encrypt" and 0x40
/// "authenticate" — `ipmitool` sends 0xc0. The low six bits are reserved and
/// should be zero; some firmware validates them and answers 0x81 "already
/// active" rather than 0xcc "invalid data", which is indistinguishable from a
/// payload held by another session, so callers walk flag variants.
pub fn activate_sol_payload_data(flags: u8) -> [u8; 6] {
  [0x01, 0x01, flags, 0x00, 0x00, 0x00]
}

/// Build the Deactivate Payload (SOL) request data.
///
/// Six bytes, mirroring the Activate layout (payload type, instance, then the
/// four auxiliary-data bytes). Verified against this project's BMCs and
/// `ipmi_sim`: a bare two-byte request is answered 0xC7 "request data length
/// invalid" by both, so the aux bytes must be present even though deactivation
/// ignores them.
pub fn deactivate_sol_payload_data() -> [u8; 6] {
  [0x01, 0x01, 0x00, 0x00, 0x00, 0x00]
}

// --- SOL data-plane framing ------------------------------------------------------

/// SOL packet framing, matching `ipmitool`'s `getSolPayloadWireRep` /
/// `read_sol_packet`. Every SOL payload starts with a 4-byte header:
///
/// - byte 0: packet sequence number (low nibble, 0-15, wraps)
/// - byte 1: sequence number of the peer packet being acknowledged
/// - byte 2: accepted character count (how many of the peer's chars we took)
/// - byte 3: flags (0x40 NACK, 0x20 assert ring, 0x10 break, 0x08 deassert CTS,
///   0x04 deassert DCD/DSR, 0x02 flush inbound, 0x01 flush outbound)
/// - byte 4..: the character data
pub struct SolFramer {
  /// Our next outgoing SOL sequence number (0-15, wraps).
  tx_seq: u8,
}

/// Most characters one SOL payload carries. Kept well below the RMCP+ payload
/// ceiling so encryption padding never overflows it.
pub const SOL_MAX_CHARS: usize = 15;

impl SolFramer {
  pub fn new() -> Self {
    // Sequence 0 is reserved for ACK-only packets; data starts at 1.
    Self { tx_seq: 1 }
  }

  /// Frame console input into one SOL packet. `acked` is the sequence number of
  /// the last packet we received from the BMC.
  pub fn send(&mut self, data: &[u8], acked: u8) -> Vec<u8> {
    let chunk = &data[..data.len().min(SOL_MAX_CHARS)];
    let mut p = Vec::with_capacity(4 + chunk.len());
    p.push(self.tx_seq & 0x0f);
    p.push(acked & 0x0f);
    p.push(0); // accepted character count: this packet carries no ACK
    p.push(0x00); // no NACK, no break, no CTS/DCD change
    p.extend_from_slice(chunk);
    // 0 is reserved for ACKs, so wrap 15 → 1 instead of 15 → 0.
    self.tx_seq = if self.tx_seq >= 0x0f {
      1
    } else {
      self.tx_seq + 1
    };
    p
  }

  /// Build the empty ACK packet for a received SOL payload: sequence 0, echoing
  /// the peer's sequence number and the number of characters we accepted.
  pub fn ack(acked_seq: u8, accepted_chars: u8) -> Vec<u8> {
    vec![0, acked_seq & 0x0f, accepted_chars, 0x00]
  }

  /// Parse one incoming SOL packet. Returns
  /// `(seq, acked, accepted_chars, data)`.
  pub fn recv(packet: &[u8]) -> (u8, u8, u8, Vec<u8>) {
    if packet.len() < 4 {
      return (0, 0, 0, Vec::new());
    }
    let seq = packet[0] & 0x0f;
    let acked = packet[1] & 0x0f;
    let accepted = packet[2];
    (seq, acked, accepted, packet[4..].to_vec())
  }
}

// --- Crypto unit tests (RFC 2202 / NIST SP 800-38A) -----------------------------

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn hmac_sha1_rfc2202_case1() {
    // key = 20 x 0x0b, data = "Hi There".
    let key = [0x0bu8; 20];
    let data = b"Hi There";
    let mac = AuthAlg::RakpHmacSha1.hmac(&key, data);
    assert_eq!(hex_str(&mac), "b617318655057264e28bc0b6fb378c8ef146be00");
  }

  #[test]
  fn hmac_sha1_rfc2202_case2() {
    // key = "Jefe", data = "what do ya want for nothing?".
    let mac = AuthAlg::RakpHmacSha1.hmac(b"Jefe", b"what do ya want for nothing?");
    assert_eq!(hex_str(&mac), "effcdf6ae5eb2fa2d27416d5f184df9c259a7c79");
  }

  #[test]
  fn hmac_sha256_rfc4231_case2() {
    // RFC 4231 test case 2: key = "Jefe", data = "what do ya want for nothing?".
    let mac = AuthAlg::RakpHmacSha256.hmac(b"Jefe", b"what do ya want for nothing?");
    assert_eq!(
      hex_str(&mac),
      "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
    );
  }

  #[test]
  fn aes_128_cbc_nist_vector() {
    // NIST SP 800-38A F.2.1 CBC-AES128.Encrypt.
    let key = hex("2b7e151628aed2a6abf7158809cf4f3c");
    let iv = hex("000102030405060708090a0b0c0d0e0f");
    let plain = hex("6bc1bee22e409f96e93d7e117393172a");
    let ct = aes_cbc_encrypt(&key, &iv, &plain);
    assert_eq!(
      ct.iter().map(|b| format!("{b:02x}")).collect::<String>(),
      "7649abac8119b246cee98e9b12e9197d"
    );
    let back = aes_cbc_decrypt(&key, &iv, &ct);
    assert_eq!(back, plain);
  }

  #[test]
  fn session_keys_derive_stably() {
    // Fixed inputs so the derivation is deterministic and can be reproduced
    // against `ipmitool` / `openssl` for cross-checking.
    let password = b"admin";
    let console_rand = [0x11u8; 16];
    let bmc_rand = [0x22u8; 16];
    for alg in [AuthAlg::RakpHmacSha1, AuthAlg::RakpHmacSha256] {
      let (sik, k1, k2) =
        derive_session_keys(password, &console_rand, &bmc_rand, PRIV_ADMIN, b"root", alg);
      // Every key is the negotiated digest length.
      assert_eq!(sik.len(), alg.digest_len());
      assert_eq!(k1.len(), alg.digest_len());
      assert_eq!(k2.len(), alg.digest_len());
      // And they are all distinct.
      assert_ne!(sik, k1);
      assert_ne!(sik, k2);
      assert_ne!(k1, k2);
    }
  }

  #[test]
  fn rakp3_authcode_is_deterministic() {
    let a = rakp3_authcode(
      b"admin",
      &[0x22u8; 16],
      0xa0a1a2a3,
      PRIV_ADMIN,
      b"root",
      AuthAlg::RakpHmacSha1,
    );
    let b = rakp3_authcode(
      b"admin",
      &[0x22u8; 16],
      0xa0a1a2a3,
      PRIV_ADMIN,
      b"root",
      AuthAlg::RakpHmacSha1,
    );
    assert_eq!(a, b);
    assert_eq!(a.len(), 20);
    assert_eq!(
      rakp3_authcode(
        b"admin",
        &[0x22u8; 16],
        0xa0a1a2a3,
        PRIV_ADMIN,
        b"root",
        AuthAlg::RakpHmacSha256
      )
      .len(),
      32
    );
  }

  #[test]
  fn session_keys_match_an_ipmitool_capture() {
    // Values captured from `ipmitool -vvvvv` against ipmi_sim (user ADMIN,
    // cipher suite 3).
    let console_rand: [u8; 16] = hex("228e57e1335d66433209dea5138a20de").try_into().unwrap();
    let bmc_rand: [u8; 16] = hex("0725754b50a48b7b8b6eb3586c157041").try_into().unwrap();
    let (sik, k1, k2) = derive_session_keys(
      b"ADMIN",
      &console_rand,
      &bmc_rand,
      RAKP_ROLE,
      b"ADMIN",
      AuthAlg::RakpHmacSha1,
    );
    assert_eq!(hex_str(&sik), "889f702ed44795e41d8e4e885f40bf376bdcda2a");
    assert_eq!(hex_str(&k1), "f92ccd732de9ff9866c54e4cd9b07c24861bd213");
    assert_eq!(hex_str(&k2), "5438b55e15d268944bda821eed45bcffb490d9c6");
  }

  #[test]
  fn session_keys_match_an_openbmc_suite17_capture() {
    // Same capture, cipher suite 17 (RAKP-HMAC-SHA256) against OpenBMC QEMU,
    // user root / 0penBmc. All three keys are 32 bytes.
    let console_rand: [u8; 16] = hex("f954c11c5dfc998a2fbea2c516cae057").try_into().unwrap();
    let bmc_rand: [u8; 16] = hex("00f4760ea100d254a86823cb77eca5c1").try_into().unwrap();
    let (sik, k1, k2) = derive_session_keys(
      b"0penBmc",
      &console_rand,
      &bmc_rand,
      RAKP_ROLE,
      b"root",
      AuthAlg::RakpHmacSha256,
    );
    assert_eq!(
      hex_str(&sik),
      "29a240168f1972d2a527e47488c59c2c66c0011c07309eaa286476ab0b21e1db"
    );
    assert_eq!(
      hex_str(&k1),
      "95f305382b206175f723c5a25e8df92f47f709644bc58942a9f685ef9354e74b"
    );
    assert_eq!(
      hex_str(&k2),
      "624fefda2901be95e0ae0786ee0b54ea2eda9ae7407a09424bf55e80cc5483f8"
    );
  }

  #[test]
  fn ipmi_request_checksums_are_valid() {
    for (netfn, cmd, data) in [
      (0x06u8, 0x01u8, &[][..]),
      (0x0cu8, 0x48u8, &[0x01u8, 0x01, 0xc0, 0x00][..]),
    ] {
      let msg = build_ipmi_request(0, netfn, cmd, data);
      let sum1 = msg[0].wrapping_add(msg[1]).wrapping_add(msg[2]);
      let sum2 = msg[3..].iter().fold(0u8, |a, b| a.wrapping_add(*b));
      assert_eq!(sum1, 0, "cksum1 invalid for netfn {netfn:#x}: {msg:02x?}");
      assert_eq!(sum2, 0, "cksum2 invalid for netfn {netfn:#x}: {msg:02x?}");
    }
  }

  #[test]
  fn device_id_parses_spec_layout() {
    // IPMI 2.0 table 20-2 layout; vendor bytes spell Dell (674 = 0x0002a2)
    // and product 0x1234, firmware 2.09, IPMI 2.0.
    let data = [
      0x20, 0x81, 0x02, 0x09, 0x02, 0xbf, 0xa2, 0x02, 0x00, 0x34, 0x12, 0x00, 0x00, 0x00, 0x00,
    ];
    let dev = DeviceId::parse(&data).unwrap();
    assert_eq!(dev.firmware_major, 2);
    assert_eq!(dev.firmware(), "2.09");
    assert_eq!(dev.ipmi_version_name(), Some("IPMI 2.0"));
    assert_eq!(dev.manufacturer_id, 0x0002a2);
    assert_eq!(dev.manufacturer_name(), Some("Dell"));
    assert_eq!(dev.product_id, 0x1234);
    assert_eq!(
      dev.summary(),
      "Dell (0x0002a2) · product 0x1234 · fw 2.09 · IPMI 2.0"
    );
  }

  #[test]
  fn device_id_rejects_short_response() {
    assert!(DeviceId::parse(&[0x20, 0x81, 0x02, 0x09, 0x02]).is_none());
  }

  #[test]
  fn device_id_firmware_minor_falls_back_for_non_bcd() {
    // A vendor that stores 0x9a in the minor byte cannot be decimal digits.
    let data = [
      0x20, 0x00, 0x01, 0x9a, 0x51, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    ];
    let dev = DeviceId::parse(&data).unwrap();
    assert_eq!(dev.firmware(), "1.0x9a");
    assert_eq!(dev.ipmi_version_name(), Some("IPMI 1.5"));
    assert_eq!(dev.manufacturer_name(), None);
    assert_eq!(
      dev.summary(),
      "manufacturer 0x000000 · product 0x0000 · fw 1.0x9a · IPMI 1.5"
    );
  }

  #[test]
  fn integrity_mac_matches_an_ipmitool_capture() {
    // Same capture as `session_keys_match_an_ipmitool_capture`: K1, the 48-byte
    // authcode input and the resulting 12-byte authcode printed by ipmitool.
    let k1 = hex("f92ccd732de9ff9866c54e4cd9b07c24861bd213");
    let input = hex(concat!(
      "06c082030000070000002000d635891339a1d7f57024afaa4acd5359c3ac68e4605728c4d2c1d0ad72f2ad28",
      "ffff0207"
    ));
    let mac = AuthAlg::RakpHmacSha1.integrity_mac(&k1, &input);
    assert_eq!(mac.len(), 12);
    assert_eq!(hex_str(&mac), "c698d14c489ff151bfa85dc0");
  }

  #[test]
  fn integrity_mac_matches_an_openbmc_suite17_capture() {
    // Truncated HMAC-SHA256-128 (16 bytes) for the first active packet of the
    // same suite-17 session captured above.
    let k1 = hex("95f305382b206175f723c5a25e8df92f47f709644bc58942a9f685ef9354e74b");
    let input = hex(concat!(
      "06c072f244070400000020003b110d8b27f90b487adde96d1129171f564fe52c",
      "242122529a6d818add92c267ffff0207"
    ));
    let mac = AuthAlg::RakpHmacSha256.integrity_mac(&k1, &input);
    assert_eq!(mac.len(), 16);
    assert_eq!(hex_str(&mac), "f06aeb2e92f40abd8ca0dd767d33f4a3");
  }

  #[test]
  fn packet_round_trips_through_decrypt() {
    for alg in [AuthAlg::RakpHmacSha1, AuthAlg::RakpHmacSha256] {
      let mut sess = IpmiSession::new(
        0x01020304,
        alg,
        vec![0x33u8; alg.digest_len()],
        vec![0x44u8; alg.digest_len()],
      );
      let plain = b"hello SOL";
      let pkt = sess.build_packet(PT_SOL, plain);
      // The MAC length follows the negotiated algorithm.
      assert_eq!(pkt.len() % 4, 0);
      let (ptype, out) = sess.parse_packet(&pkt).unwrap();
      assert_eq!(ptype, PT_SOL);
      assert_eq!(out, plain);
    }
  }

  #[test]
  fn packet_tamper_is_rejected() {
    for alg in [AuthAlg::RakpHmacSha1, AuthAlg::RakpHmacSha256] {
      let mut sess = IpmiSession::new(
        1,
        alg,
        vec![0x33u8; alg.digest_len()],
        vec![0x44u8; alg.digest_len()],
      );
      let mut pkt = sess.build_packet(PT_IPMI, b"abc");
      let last = pkt.len() - 1;
      pkt[last] ^= 0xff;
      assert!(sess.parse_packet(&pkt).is_err());
    }
  }

  #[test]
  fn cipher_suite_ids_and_lengths() {
    assert_eq!(
      CipherSuite::SUITE_3.auth_alg().unwrap(),
      AuthAlg::RakpHmacSha1
    );
    assert_eq!(
      CipherSuite::SUITE_17.auth_alg().unwrap(),
      AuthAlg::RakpHmacSha256
    );
    assert_eq!(AuthAlg::RakpHmacSha1.digest_len(), 20);
    assert_eq!(AuthAlg::RakpHmacSha1.integrity_len(), 12);
    assert_eq!(AuthAlg::RakpHmacSha256.digest_len(), 32);
    assert_eq!(AuthAlg::RakpHmacSha256.integrity_len(), 16);
    // The proposed algorithm numbers must match the suite definitions.
    assert_eq!(CipherSuite::SUITE_3.auth, 0x01);
    assert_eq!(CipherSuite::SUITE_3.integrity, 0x01);
    assert_eq!(CipherSuite::SUITE_17.auth, 0x03);
    assert_eq!(CipherSuite::SUITE_17.integrity, 0x04);
    assert_eq!(CipherSuite::SUITE_17.confidentiality, 0x01);
  }

  #[test]
  fn sol_framer_uses_four_byte_header() {
    let mut f = SolFramer::new();
    let pkt = f.send(b"0123456789abcdef", 3);
    assert_eq!(pkt[0], 1); // our sequence number (0 is reserved for ACKs)
    assert_eq!(pkt[1], 3); // peer sequence we acknowledge
    assert_eq!(pkt[2], 0); // no accepted-character count on a data packet
    assert_eq!(pkt[3], 0x00); // no flags
    assert_eq!(&pkt[4..], b"0123456789abcde");
    assert_eq!(pkt.len(), 4 + SOL_MAX_CHARS);

    let (seq, acked, accepted, data) = SolFramer::recv(&pkt);
    assert_eq!(seq, 1);
    assert_eq!(acked, 3);
    assert_eq!(accepted, 0);
    assert_eq!(data, b"0123456789abcde".to_vec());
  }

  #[test]
  fn sol_ack_echoes_the_peer_sequence() {
    assert_eq!(SolFramer::ack(7, 12), vec![0, 7, 12, 0x00]);
  }

  #[test]
  fn sol_framer_sequence_wraps_at_fifteen() {
    let mut f = SolFramer::new();
    // 1..=15 then back to 1 — 0 never carries data, it means "ACK only".
    for expected in 1..=15u8 {
      assert_eq!(f.send(b"x", 0)[0], expected);
    }
    assert_eq!(f.send(b"x", 0)[0], 1);
  }

  fn hex(s: &str) -> Vec<u8> {
    (0..s.len())
      .step_by(2)
      .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
      .collect()
  }

  fn hex_str(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
  }
}
