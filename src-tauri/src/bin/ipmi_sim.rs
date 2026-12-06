//! Developer-only IPMI 2.0 / RMCP+ SOL simulator ("fake BMC").
//!
//! Listens on UDP and implements just enough of the IPMI 2.0 session protocol
//! for `crate::bmc_ipmi` (our lanplus client) to open a session, activate the
//! SOL payload and get a bidirectional console. It is not a real BMC: there is
//! one configured user, no TLS, no IPv6-only mode and a single SOL instance.
//!
//! Run with:
//!
//! ```text
//! cargo run --bin ipmi_sim -- --addr 127.0.0.1:1624 --user ADMIN --password ADMIN
//! ```
//!
//! The wire format is reused from `wrolp_terminal::bmc_ipmi` so the simulator
//! cannot drift away from the client: same key derivation, same integrity MAC,
//! same AES-CBC layout and the same 4-byte SOL framing.

use std::collections::{HashMap, VecDeque};
use std::net::SocketAddr;
use std::time::{Duration, Instant};

use rand::RngCore;
use tokio::net::UdpSocket;

use wrolp_terminal::bmc_ipmi::{
  self, AuthAlg, IpmiSession, SolFramer, NETFN_APP, PRIV_ADMIN, PT_IPMI, PT_OEM_KEEPALIVE, PT_SOL,
  SOL_MAX_CHARS,
};

/// Banner pushed into the SOL payload as soon as it is activated.
const BANNER: &str = "\r\n=== IPMI SOL Simulator (host console) ===\r\n\
Type 'help' for commands.\r\nhost> ";

/// Emitted every 20 s so a tester sees unsolicited console output.
const HEARTBEAT: Duration = Duration::from_secs(20);

/// Fixed BMC GUID (16 bytes). Only its stability matters — it is part of the
/// RAKP 2/4 HMACs on both sides.
const BMC_GUID: [u8; 16] = [
  0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff,
];

// --- Server-side session state ---------------------------------------------------

struct SessionState {
  console_sid: u32,
  alg: AuthAlg,
  peer: SocketAddr,
  console_rand: [u8; 16],
  bmc_rand: [u8; 16],
  role: u8,
  username: Vec<u8>,
  /// Session integrity key; needed to sign RAKP 4.
  sik: Option<Vec<u8>>,
  /// Active-session crypto (set after RAKP 3 verifies). The same type the
  /// client uses, so encryption/integrity layout is identical by construction.
  crypto: Option<IpmiSession>,
  priv_level: u8,
}

struct SolState {
  framer: SolFramer,
  pending: VecDeque<u8>,
  /// Sequence number of the last BMC→console packet the client acknowledged.
  acked: u8,
}

struct Sim {
  user: Vec<u8>,
  password: Vec<u8>,
  sessions: HashMap<u32, SessionState>,
  next_sid: u32,
  sol_owner: Option<u32>,
  sol: Option<SolState>,
  powered: bool,
  /// The line being typed on the virtual host console.
  line: Vec<u8>,
  started: Instant,
}

impl Sim {
  fn new(user: Vec<u8>, password: Vec<u8>) -> Self {
    Self {
      user,
      password,
      sessions: HashMap::new(),
      next_sid: 0x2000_0000,
      sol_owner: None,
      sol: None,
      powered: true,
      line: Vec::new(),
      started: Instant::now(),
    }
  }

  // --- Datagram dispatch ---------------------------------------------------------

  fn handle_datagram(&mut self, dg: &[u8], peer: SocketAddr) -> Vec<(SocketAddr, Vec<u8>)> {
    let mut out = Vec::new();
    if dg.len() < 6 || dg[0] != 0x06 || dg[3] != 0x07 {
      eprintln!(
        "[ipmi-sim] ignored non-RMCP-IPMI datagram ({} bytes)",
        dg.len()
      );
      return out;
    }
    if dg[5] & 0x80 != 0 {
      self.handle_active(dg, &mut out);
    } else if dg[4] == 0x06 {
      match parse_sessionless(dg) {
        Some((ptype, payload)) => self.handle_sessionless(ptype, payload, peer, &mut out),
        None => eprintln!("[ipmi-sim] malformed session-less datagram"),
      }
    } else {
      eprintln!("[ipmi-sim] unsupported RMCP+ auth type {:#04x}", dg[4]);
    }
    self.pump_sol(&mut out);
    out
  }

  fn handle_sessionless(
    &mut self,
    ptype: u8,
    payload: &[u8],
    peer: SocketAddr,
    out: &mut Vec<(SocketAddr, Vec<u8>)>,
  ) {
    match ptype {
      0x10 => self.open_session(payload, peer, out),
      0x12 => self.rakp1(payload, peer, out),
      0x14 => self.rakp3(payload, peer, out),
      other => eprintln!("[ipmi-sim] unexpected session-less payload type {other:#04x}"),
    }
  }

  // --- Session establishment -----------------------------------------------------

  fn open_session(
    &mut self,
    payload: &[u8],
    peer: SocketAddr,
    out: &mut Vec<(SocketAddr, Vec<u8>)>,
  ) {
    if payload.len() < 32 {
      eprintln!(
        "[ipmi-sim] open session request too short ({} bytes)",
        payload.len()
      );
      return;
    }
    let tag = payload[0];
    let requested_priv = payload[1];
    let console_sid = u32::from_le_bytes(payload[4..8].try_into().unwrap());
    let auth = payload[12];
    let integrity = payload[20];
    let confidentiality = payload[28];

    // Accept suite 3 (SHA-1) and suite 17 (SHA-256); anything else is declined
    // with the status the client uses to fall through to the next proposal.
    let alg = AuthAlg::from_id(auth);
    let status = match alg {
      None => 0x04u8, // invalid authentication algorithm
      Some(AuthAlg::RakpHmacSha1) if integrity != 0x01 => 0x05,
      Some(AuthAlg::RakpHmacSha256) if integrity != 0x04 => 0x05,
      Some(_) if confidentiality != 0x01 => 0x10,
      Some(_) => 0x00,
    };

    let mut bmc_sid = 0u32;
    if let Some(alg) = alg {
      if status == 0 {
        self.next_sid = self.next_sid.wrapping_add(1);
        if self.next_sid == 0 {
          self.next_sid = 1;
        }
        bmc_sid = self.next_sid;
        self.sessions.insert(
          bmc_sid,
          SessionState {
            console_sid,
            alg,
            peer,
            console_rand: [0u8; 16],
            bmc_rand: [0u8; 16],
            role: 0,
            username: Vec::new(),
            sik: None,
            crypto: None,
            priv_level: 0,
          },
        );
      }
    }

    let mut resp = Vec::with_capacity(36);
    resp.push(tag);
    resp.push(status);
    resp.push(if status == 0 {
      PRIV_ADMIN
    } else {
      requested_priv
    });
    resp.push(0);
    resp.extend_from_slice(&console_sid.to_le_bytes());
    resp.extend_from_slice(&bmc_sid.to_le_bytes());
    let algo = |p: &mut Vec<u8>, ptype: u8, id: u8| {
      p.push(ptype);
      p.extend_from_slice(&[0, 0]);
      p.push(0x08);
      p.push(id);
      p.extend_from_slice(&[0, 0, 0]);
    };
    if status == 0 {
      algo(&mut resp, 0x00, auth);
      algo(&mut resp, 0x01, integrity);
      algo(&mut resp, 0x02, confidentiality);
    } else {
      algo(&mut resp, 0x00, 0);
      algo(&mut resp, 0x01, 0);
      algo(&mut resp, 0x02, 0);
    }
    out.push((peer, sessionless(0x11, 0, &resp)));
    eprintln!(
      "[ipmi-sim] open session from {peer}: auth={auth:#04x} integrity={integrity:#04x} \
       confidentiality={confidentiality:#04x} -> status={status:#04x} bmc_sid={bmc_sid:#010x}"
    );
  }

  fn rakp1(&mut self, payload: &[u8], peer: SocketAddr, out: &mut Vec<(SocketAddr, Vec<u8>)>) {
    if payload.len() < 28 {
      eprintln!("[ipmi-sim] RAKP 1 too short");
      return;
    }
    let tag = payload[0];
    let bmc_sid = u32::from_le_bytes(payload[4..8].try_into().unwrap());
    let console_rand: [u8; 16] = payload[8..24].try_into().unwrap();
    let role = payload[24];
    let ulen = payload[27] as usize;
    if payload.len() < 28 + ulen {
      eprintln!("[ipmi-sim] RAKP 1 username truncated");
      return;
    }
    let username = payload[28..28 + ulen].to_vec();

    let Some(sess) = self.sessions.get_mut(&bmc_sid) else {
      eprintln!("[ipmi-sim] RAKP 1 for unknown session {bmc_sid:#010x}");
      return;
    };
    sess.console_rand = console_rand;
    sess.role = role;
    sess.username = username.clone();
    let mut bmc_rand = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut bmc_rand);
    sess.bmc_rand = bmc_rand;

    let user_ok = username == self.user;
    let status = if user_ok { 0u8 } else { 0x01 };
    let auth = if user_ok {
      rakp2_auth(
        &self.password,
        sess.console_sid,
        bmc_sid,
        &console_rand,
        &bmc_rand,
        &BMC_GUID,
        role,
        &username,
        sess.alg,
      )
    } else {
      vec![0u8; sess.alg.digest_len()]
    };

    let mut resp = Vec::with_capacity(8 + 32 + auth.len());
    resp.push(tag);
    resp.push(status);
    resp.extend_from_slice(&[0, 0]);
    resp.extend_from_slice(&sess.console_sid.to_le_bytes());
    resp.extend_from_slice(&bmc_rand);
    resp.extend_from_slice(&BMC_GUID);
    resp.extend_from_slice(&auth);
    out.push((peer, sessionless(0x13, 0, &resp)));
    eprintln!(
      "[ipmi-sim] RAKP2 user='{}' status={status:#04x} (session {bmc_sid:#010x})",
      String::from_utf8_lossy(&username)
    );
  }

  fn rakp3(&mut self, payload: &[u8], peer: SocketAddr, out: &mut Vec<(SocketAddr, Vec<u8>)>) {
    if payload.len() < 8 {
      eprintln!("[ipmi-sim] RAKP 3 too short");
      return;
    }
    let tag = payload[0];
    let bmc_sid = u32::from_le_bytes(payload[4..8].try_into().unwrap());
    let Some(sess) = self.sessions.get_mut(&bmc_sid) else {
      eprintln!("[ipmi-sim] RAKP 3 for unknown session {bmc_sid:#010x}");
      return;
    };
    let alg = sess.alg;
    let digest = alg.digest_len();
    if payload.len() < 8 + digest {
      eprintln!("[ipmi-sim] RAKP 3 auth code truncated");
      return;
    }
    let received = &payload[8..8 + digest];
    let expected = bmc_ipmi::rakp3_authcode(
      &self.password,
      &sess.bmc_rand,
      sess.console_sid,
      sess.role,
      &sess.username,
      alg,
    );
    let ok = ct_eq(&expected, received);

    let console_sid = sess.console_sid;
    let mut status = 0u8;
    let mut mac = vec![0u8; alg.integrity_len()];
    if ok {
      let (sik, k1, k2) = bmc_ipmi::derive_session_keys(
        &self.password,
        &sess.console_rand,
        &sess.bmc_rand,
        sess.role,
        &sess.username,
        alg,
      );
      let mut buf = Vec::with_capacity(36);
      buf.extend_from_slice(&sess.console_rand);
      buf.extend_from_slice(&bmc_sid.to_le_bytes());
      buf.extend_from_slice(&BMC_GUID);
      mac = alg.integrity_mac(&sik, &buf);
      sess.sik = Some(sik);
      sess.crypto = Some(IpmiSession::new(bmc_sid, alg, k1, k2));
    } else {
      status = 0x01;
      eprintln!("[ipmi-sim] RAKP3 auth code mismatch — rejecting (wrong password?)");
    }

    let mut resp = Vec::with_capacity(8 + mac.len());
    resp.push(tag);
    resp.push(status);
    resp.extend_from_slice(&[0, 0]);
    resp.extend_from_slice(&console_sid.to_le_bytes());
    resp.extend_from_slice(&mac);
    out.push((peer, sessionless(0x15, 0, &resp)));
    if ok {
      eprintln!("[ipmi-sim] RAKP4 sent — session {bmc_sid:#010x} established");
    }
  }

  // --- Active session ------------------------------------------------------------

  fn handle_active(&mut self, dg: &[u8], out: &mut Vec<(SocketAddr, Vec<u8>)>) {
    if dg.len() < 16 {
      return;
    }
    let sid = u32::from_le_bytes(dg[6..10].try_into().unwrap());
    let parsed = match self.sessions.get(&sid) {
      Some(sess) => match sess.crypto.as_ref() {
        Some(crypto) => crypto.parse_packet(dg),
        None => {
          eprintln!("[ipmi-sim] encrypted packet before RAKP 4 (sid {sid:#010x})");
          return;
        }
      },
      None => {
        eprintln!("[ipmi-sim] packet for unknown session {sid:#010x}");
        return;
      }
    };
    match parsed {
      Ok((ptype, payload)) => match ptype {
        PT_IPMI => self.handle_ipmi(sid, &payload, out),
        PT_SOL => self.handle_sol(sid, &payload, out),
        PT_OEM_KEEPALIVE => {
          // Our client sends an empty OEM payload as a keep-alive. Answer it
          // with an empty OEM payload and never treat it as an error.
          if let Some(dg) = self.session_packet(sid, PT_OEM_KEEPALIVE, &[]) {
            out.push(dg);
          }
        }
        other => eprintln!("[ipmi-sim] payload type {other:#04x} ignored"),
      },
      Err(e) => eprintln!("[ipmi-sim] crypto error (sid {sid:#010x}): {e}"),
    }
  }

  fn handle_ipmi(&mut self, sid: u32, body: &[u8], out: &mut Vec<(SocketAddr, Vec<u8>)>) {
    if body.len() < 7 {
      eprintln!("[ipmi-sim] short IPMI message");
      return;
    }
    let netfn = body[1] >> 2;
    let rq_seq = body[4] >> 2;
    let cmd = body[5];
    let data = &body[6..body.len() - 1];
    eprintln!("[ipmi-sim] ipmi netfn={netfn:#04x} cmd={cmd:#04x} rq_seq={rq_seq} data={data:02x?}");

    let (cc, rdata) = self.dispatch(sid, netfn, cmd, data);
    match (netfn, cmd) {
      (NETFN_APP, 0x3b) => eprintln!(
        "[ipmi-sim] set priv -> 0x{:02x} cc={cc:#04x}",
        rdata.first().copied().unwrap_or(0)
      ),
      (NETFN_APP, 0x48) => eprintln!("[ipmi-sim] activate SOL cc={cc:#04x}"),
      (NETFN_APP, 0x49) => eprintln!("[ipmi-sim] deactivate SOL cc={cc:#04x}"),
      (NETFN_APP, 0x3c) => eprintln!("[ipmi-sim] close session {sid:#010x} cc={cc:#04x}"),
      _ => {}
    }

    let resp = build_ipmi_response(rq_seq, netfn, cmd, cc, &rdata);
    if let Some(dg) = self.session_packet(sid, PT_IPMI, &resp) {
      out.push(dg);
    }

    if netfn == NETFN_APP && cmd == 0x3c && cc == 0 {
      self.sessions.remove(&sid);
      if self.sol_owner == Some(sid) {
        self.release_sol(sid);
      }
      eprintln!(
        "[ipmi-sim] session {sid:#010x} freed ({} session(s) left)",
        self.sessions.len()
      );
    }
  }

  fn dispatch(&mut self, sid: u32, netfn: u8, cmd: u8, data: &[u8]) -> (u8, Vec<u8>) {
    match (netfn, cmd) {
      (NETFN_APP, 0x01) => (0x00, device_id()),
      (NETFN_APP, 0x3b) => {
        let level = data.first().copied().unwrap_or(PRIV_ADMIN);
        if let Some(sess) = self.sessions.get_mut(&sid) {
          sess.priv_level = level & 0x0f;
        }
        (0x00, vec![level])
      }
      (NETFN_APP, 0x48) => self.activate_payload(sid, data),
      (NETFN_APP, 0x49) => self.deactivate_payload(sid),
      (NETFN_APP, 0x4a) => (0x00, self.payload_status(data)),
      (NETFN_APP, 0x3c) => (0x00, Vec::new()),
      (0x00, 0x01) => (0x00, self.chassis_status()),
      (0x00, 0x02) => self.chassis_control(data),
      (0x0c, 0x21) => (0x00, sol_get_param(data)),
      (0x0c, 0x22) => (0x00, Vec::new()),
      _ => (0xc1, Vec::new()),
    }
  }

  fn activate_payload(&mut self, sid: u32, data: &[u8]) -> (u8, Vec<u8>) {
    let ptype = data.first().copied().unwrap_or(0) & 0x3f;
    let instance = data.get(1).copied().unwrap_or(0) & 0x0f;
    if ptype != PT_SOL || instance != 1 {
      return (0x82, Vec::new()); // payload type not available on this channel
    }
    if self.sol_owner.is_some() {
      // IPMI 2.0 §24.2: 0x80 = payload already active on another session
      // (what a held payload looks like); 0x81 = payload type disabled, a
      // configuration refusal — the two are not interchangeable.
      return (0x80, Vec::new());
    }
    self.sol_owner = Some(sid);
    let mut sol = SolState {
      framer: SolFramer::new(),
      pending: VecDeque::new(),
      acked: 0,
    };
    sol.pending.extend(BANNER.as_bytes());
    self.sol = Some(sol);
    self.line.clear();
    (0x00, Vec::new())
  }

  fn deactivate_payload(&mut self, sid: u32) -> (u8, Vec<u8>) {
    if self.sol_owner == Some(sid) {
      self.release_sol(sid);
      (0x00, Vec::new())
    } else {
      (0x81, Vec::new())
    }
  }

  fn payload_status(&self, data: &[u8]) -> Vec<u8> {
    // IPMI 2.0 table 24-2: byte 0 low nibble = instance capacity; bytes 1-2
    // are activity bits for instances 1-8 and 9-16.
    let ptype = data.first().copied().unwrap_or(PT_SOL) & 0x3f;
    let held = self.sol_owner.is_some() && ptype == PT_SOL;
    vec![0x02, if held { 0x01 } else { 0x00 }, 0x00]
  }

  fn chassis_status(&self) -> Vec<u8> {
    // byte 0 bit 0 = main power is on; the next four bytes are chassis policy
    // state (last power event / misc state / front-panel buttons), all zero.
    vec![if self.powered { 0x01 } else { 0x00 }, 0, 0, 0, 0]
  }

  fn chassis_control(&mut self, data: &[u8]) -> (u8, Vec<u8>) {
    let action = data.first().copied().unwrap_or(0xff);
    let (state, message): (&str, &str) = match action {
      0 => {
        self.powered = false;
        ("off", "[sim] chassis control: power down\r\n")
      }
      1 => {
        self.powered = true;
        ("on", "[sim] chassis control: power up\r\n")
      }
      2 => {
        self.powered = true;
        ("on", "[sim] chassis control: power cycle\r\n")
      }
      3 => {
        self.powered = true;
        ("on", "[sim] chassis control: hard reset\r\n")
      }
      5 => {
        self.powered = false;
        ("off", "[sim] chassis control: soft shutdown\r\n")
      }
      _ => return (0xcc, Vec::new()),
    };
    self.console(message);
    eprintln!("[ipmi-sim] chassis power -> {state}");
    (0x00, Vec::new())
  }

  // --- SOL data plane ------------------------------------------------------------

  fn handle_sol(&mut self, sid: u32, payload: &[u8], out: &mut Vec<(SocketAddr, Vec<u8>)>) {
    if self.sol_owner != Some(sid) {
      eprintln!("[ipmi-sim] SOL data from session {sid:#010x} that does not own the payload");
      return;
    }
    let (seq, acked, _accepted, data) = SolFramer::recv(payload);
    if let Some(sol) = self.sol.as_mut() {
      sol.acked = acked;
    }
    if seq == 0 {
      return; // ACK-only packet from the client
    }
    eprintln!("[ipmi-sim] SOL rx: {:?}", String::from_utf8_lossy(&data));
    if !data.is_empty() {
      let ack = SolFramer::ack(seq, data.len() as u8);
      if let Some(dg) = self.session_packet(sid, PT_SOL, &ack) {
        out.push(dg);
      }
    }
    self.type_bytes(&data);
  }

  fn type_bytes(&mut self, data: &[u8]) {
    for &b in data {
      match b {
        b'\r' => {
          self.console("\r\n");
          let line = std::mem::take(&mut self.line);
          self.run_command(&line);
          self.console("host> ");
        }
        b'\n' => {} // Enter is CR on a serial console; ignore the trailing LF
        0x08 | 0x7f => {
          if self.line.pop().is_some() {
            self.console("\x08 \x08");
          }
        }
        0x20..=0x7e => {
          self.line.push(b);
          self.console_bytes(&[b]);
        }
        _ => {}
      }
    }
  }

  fn run_command(&mut self, raw: &[u8]) {
    let cmd = String::from_utf8_lossy(raw).trim().to_string();
    if cmd.is_empty() {
      return;
    }
    let output: String = match cmd.as_str() {
      "help" => "Available commands:\r\n  help      show this help\r\n  version   simulator version\r\n  \
                 uname     host kernel information\r\n  hostname  host name\r\n  poweroff  power the host off\r\n  \
                 reboot    reboot the host\r\n  exit      close the console session\r\n"
        .to_string(),
      "version" => "IPMI SOL Simulator 0.1.0 (wrolp-terminal fake BMC)\r\n".to_string(),
      "uname" => "Linux ipmi-sim 6.6.0-sim #1 SMP PREEMPT x86_64 GNU/Linux\r\n".to_string(),
      "hostname" => "ipmi-sim\r\n".to_string(),
      "poweroff" => {
        self.powered = false;
        "Powering off the host...\r\n[sim] chassis power state: off\r\n".to_string()
      }
      "reboot" => {
        self.powered = true;
        "Rebooting the host...\r\n[sim] host is back up after reboot\r\n".to_string()
      }
      "exit" => "logout\r\n".to_string(),
      other => format!("sh: {other}: command not found\r\n"),
    };
    self.console(&output);
  }

  /// Append bytes to the pending SOL output queue (dropped when no payload is
  /// active — a disconnected console should not buffer forever).
  fn console_bytes(&mut self, bytes: &[u8]) {
    if let Some(sol) = self.sol.as_mut() {
      sol.pending.extend(bytes.iter().copied());
    }
  }

  fn console(&mut self, text: &str) {
    self.console_bytes(text.as_bytes());
  }

  /// Drain queued console bytes into SOL packets (max `SOL_MAX_CHARS` each).
  fn pump_sol(&mut self, out: &mut Vec<(SocketAddr, Vec<u8>)>) {
    let Some(owner) = self.sol_owner else {
      return;
    };
    let Some(mut sol) = self.sol.take() else {
      return;
    };
    while !sol.pending.is_empty() {
      let take = sol.pending.len().min(SOL_MAX_CHARS);
      let chunk: Vec<u8> = sol.pending.drain(..take).collect();
      let packet = sol.framer.send(&chunk, sol.acked);
      match self.session_packet(owner, PT_SOL, &packet) {
        Some(dg) => out.push(dg),
        None => break,
      }
    }
    self.sol = Some(sol);
  }

  /// 20-second heartbeat so a tester sees output without typing.
  fn heartbeat(&mut self) -> Vec<(SocketAddr, Vec<u8>)> {
    let mut out = Vec::new();
    if self.sol_owner.is_some() {
      let secs = self.started.elapsed().as_secs();
      self.console(&format!(
        "[sim] uptime {secs}s (host powered {})\r\n",
        if self.powered { "on" } else { "off" }
      ));
    }
    self.pump_sol(&mut out);
    out
  }

  fn release_sol(&mut self, sid: u32) {
    if self.sol_owner == Some(sid) {
      self.sol_owner = None;
      self.sol = None;
      self.line.clear();
      eprintln!("[ipmi-sim] SOL payload released by session {sid:#010x}");
    }
  }

  // --- Outgoing packet helpers ---------------------------------------------------

  /// Encrypt + sign one payload for the given session.
  fn session_packet(
    &mut self,
    sid: u32,
    ptype: u8,
    payload: &[u8],
  ) -> Option<(SocketAddr, Vec<u8>)> {
    let sess = self.sessions.get_mut(&sid)?;
    let peer = sess.peer;
    let crypto = sess.crypto.as_mut()?;
    Some((peer, crypto.build_packet(ptype, payload)))
  }
}

// --- Wire helpers ------------------------------------------------------------------

/// Build a session-less RMCP+ datagram: RMCP header (4) · session header (12,
/// session id 0, sequence 0) · payload.
fn sessionless(ptype: u8, header_sid: u32, payload: &[u8]) -> Vec<u8> {
  let mut out = Vec::with_capacity(16 + payload.len());
  out.push(0x06); // RMCP version
  out.push(0x00); // reserved
  out.push(0xff); // RMCP sequence: "no ACK"
  out.push(0x07); // RMCP class: IPMI
  out.push(0x06); // auth type: RMCP+
  out.push(ptype);
  out.extend_from_slice(&header_sid.to_le_bytes());
  out.extend_from_slice(&0u32.to_le_bytes());
  out.extend_from_slice(&(payload.len() as u16).to_le_bytes());
  out.extend_from_slice(payload);
  out
}

fn parse_sessionless(datagram: &[u8]) -> Option<(u8, &[u8])> {
  if datagram.len() < 16 || datagram[0] != 0x06 || datagram[3] != 0x07 || datagram[4] != 0x06 {
    return None;
  }
  let ptype = datagram[5];
  let len = u16::from_le_bytes([datagram[14], datagram[15]]) as usize;
  if datagram.len() < 16 + len {
    return None;
  }
  Some((ptype, &datagram[16..16 + len]))
}

/// Build an IPMI response body: `rqSA · netfn/lun · cksum1 · rsSA · rqSeq/lun ·
/// cmd · completion code · data… · cksum2`. The client reads the completion code
/// at index 6, so the layout has to match `build_ipmi_request` exactly.
fn build_ipmi_response(rq_seq: u8, netfn: u8, cmd: u8, cc: u8, data: &[u8]) -> Vec<u8> {
  let netfn_lun = netfn.wrapping_add(1) << 2; // response netfn = request netfn + 1
  let mut msg = Vec::with_capacity(8 + data.len());
  msg.push(0x81); // requester (remote console) address
  msg.push(netfn_lun);
  msg.push(0x81u8.wrapping_add(netfn_lun).wrapping_neg());
  msg.push(0x20); // BMC address
  msg.push(rq_seq << 2);
  msg.push(cmd);
  msg.push(cc);
  let mut cksum = 0x20u8
    .wrapping_add(rq_seq << 2)
    .wrapping_add(cmd)
    .wrapping_add(cc);
  for &b in data {
    cksum = cksum.wrapping_add(b);
    msg.push(b);
  }
  msg.push(cksum.wrapping_neg());
  msg
}

/// Get Device ID (App netfn, cmd 0x01): 15 raw bytes.
fn device_id() -> Vec<u8> {
  vec![
    0x20, // device id
    0x02, // device revision
    0x01, // firmware revision 1
    0x02, // firmware revision 2
    0x02, // IPMI version 2.0
    0xa2, 0x02, 0x00, // manufacturer id (LSB first)
    0x01, 0x00, // product id
    0x00, 0x00, 0x00, 0x00, // auxiliary firmware revision
    0x00,
  ]
}

/// Get SOL Configuration Parameters (Transport netfn, cmd 0x21). Returns the
/// param number followed by one value byte; diagnostics only need well-formed
/// non-empty data.
fn sol_get_param(data: &[u8]) -> Vec<u8> {
  let param = data.get(1).copied().unwrap_or(0);
  let value: u8 = match param {
    1 => 0x81, // SOL enabled (bit 7) + password authentication
    2 => 0x01, // payload instance 1
    3 => 0x81, // SOL authentication enabled
    4 => 0x06, // character accumulate interval
    5 => 0x01, // character send threshold
    6 => 0x03, // retry count
    7 => 0x0a, // retry interval
    8 => 0x08, // non-volatile bit rate
    _ => 0x00,
  };
  vec![param, value]
}

/// RAKP 2 auth code: full HMAC over `SIDm || SIDc || Rm || Rc || GUID || role ||
/// ulen || uname`, keyed by the password (matches `verify_rakp2` on the client).
fn rakp2_auth(
  password: &[u8],
  console_sid: u32,
  bmc_sid: u32,
  console_rand: &[u8; 16],
  bmc_rand: &[u8; 16],
  guid: &[u8; 16],
  role: u8,
  username: &[u8],
  alg: AuthAlg,
) -> Vec<u8> {
  let mut buf = Vec::with_capacity(4 + 4 + 16 + 16 + 16 + 2 + username.len());
  buf.extend_from_slice(&console_sid.to_le_bytes());
  buf.extend_from_slice(&bmc_sid.to_le_bytes());
  buf.extend_from_slice(console_rand);
  buf.extend_from_slice(bmc_rand);
  buf.extend_from_slice(guid);
  buf.push(role);
  buf.push(username.len() as u8);
  buf.extend_from_slice(username);
  alg.hmac(password, &buf)
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
  if a.len() != b.len() {
    return false;
  }
  a.iter()
    .zip(b.iter())
    .fold(0u8, |acc, (x, y)| acc | (x ^ y))
    == 0
}

// --- CLI ---------------------------------------------------------------------------

struct Config {
  addr: String,
  user: String,
  password: String,
}

fn parse_args() -> Config {
  let mut cfg = Config {
    addr: "127.0.0.1:1624".to_string(),
    user: "ADMIN".to_string(),
    password: "ADMIN".to_string(),
  };
  let mut args = std::env::args().skip(1);
  while let Some(arg) = args.next() {
    match arg.as_str() {
      "--addr" => {
        if let Some(v) = args.next() {
          cfg.addr = v;
        }
      }
      "--user" => {
        if let Some(v) = args.next() {
          cfg.user = v;
        }
      }
      "--password" | "--pass" => {
        if let Some(v) = args.next() {
          cfg.password = v;
        }
      }
      "-h" | "--help" => {
        eprintln!("usage: ipmi_sim [--addr 127.0.0.1:1624] [--user ADMIN] [--password ADMIN]");
        std::process::exit(0);
      }
      other => eprintln!("[ipmi-sim] unknown argument {other:?} (ignored)"),
    }
  }
  cfg
}

#[tokio::main]
async fn main() {
  let cfg = parse_args();
  let socket = match UdpSocket::bind(&cfg.addr).await {
    Ok(s) => s,
    Err(e) => {
      eprintln!("[ipmi-sim] failed to bind {}: {e}", cfg.addr);
      eprintln!("[ipmi-sim] pick another port with --addr 127.0.0.1:<port>");
      std::process::exit(1);
    }
  };

  eprintln!("[ipmi-sim] IPMI 2.0 / RMCP+ SOL simulator (fake BMC)");
  eprintln!("[ipmi-sim] listening on {} (UDP)", cfg.addr);
  eprintln!(
    "[ipmi-sim] credentials: user={} password={}",
    cfg.user, cfg.password
  );
  eprintln!("[ipmi-sim] cipher suites: 3 (RAKP-HMAC-SHA1) and 17 (RAKP-HMAC-SHA256)");

  let mut sim = Sim::new(cfg.user.into_bytes(), cfg.password.into_bytes());
  let mut ticker = tokio::time::interval(HEARTBEAT);
  ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
  let mut buf = vec![0u8; 65536];

  loop {
    tokio::select! {
      res = socket.recv_from(&mut buf) => match res {
        Ok((n, peer)) => {
          let replies = sim.handle_datagram(&buf[..n], peer);
          for (to, datagram) in replies {
            if let Err(e) = socket.send_to(&datagram, to).await {
              eprintln!("[ipmi-sim] send to {to} failed: {e}");
            }
          }
        }
        Err(e) => eprintln!("[ipmi-sim] recv failed: {e}"),
      },
      _ = ticker.tick() => {
        for (to, datagram) in sim.heartbeat() {
          if let Err(e) = socket.send_to(&datagram, to).await {
            eprintln!("[ipmi-sim] heartbeat send to {to} failed: {e}");
          }
        }
      }
    }
  }
}
