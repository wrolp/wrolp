//! SPICE USB redirection (client/host side of the usb-redir protocol).
//!
//! The SPICE `usbredir` channel (type 8) carries raw usb-redir packets inside
//! `SPICEVMC_DATA` frames. The client owns the physical device (libusb) and
//! answers the guest's `usb-redir` driver: descriptors on connect, then
//! control/bulk/interrupt transfers. The wire format and the host state machine
//! mirror `usbredir/usbredirhost.c`:
//!
//! - 12-byte packet header (type, length, 32-bit id) — we never advertise the
//!   64-bit-id capability, so both sides stay on the 32-bit header;
//! - HELLO first, then (once both capability words are known) interface info,
//!   endpoint info and device-connect (in that order);
//! - the guest submits control/bulk/interrupt transfers and we complete them
//!   with the same packet type carrying a status and, for IN, data.
//!
//! Isochronous streams are declined; interrupt IN endpoints are streamed by
//! polling libusb with a short timeout, which covers keyboards, mice and
//! serial adapters. All libusb calls run on one dedicated thread so the async
//! runtime is never blocked.

use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use rusb::UsbContext;
use tokio::sync::mpsc::UnboundedSender;

// --- usb-redir protocol -----------------------------------------------------

const MSG_HELLO: u8 = 0;
const MSG_DEVICE_CONNECT: u8 = 1;
const MSG_DEVICE_DISCONNECT: u8 = 2;
const MSG_RESET: u8 = 3;
const MSG_INTERFACE_INFO: u8 = 4;
const MSG_EP_INFO: u8 = 5;
const MSG_SET_CONFIGURATION: u8 = 6;
const MSG_GET_CONFIGURATION: u8 = 7;
const MSG_CONFIGURATION_STATUS: u8 = 8;
const MSG_SET_ALT_SETTING: u8 = 9;
const MSG_GET_ALT_SETTING: u8 = 10;
const MSG_ALT_SETTING_STATUS: u8 = 11;
const MSG_START_ISO_STREAM: u8 = 12;
const MSG_STOP_ISO_STREAM: u8 = 13;
const MSG_ISO_STREAM_STATUS: u8 = 14;
const MSG_START_INTERRUPT_RECEIVING: u8 = 15;
const MSG_STOP_INTERRUPT_RECEIVING: u8 = 16;
const MSG_INTERRUPT_RECEIVING_STATUS: u8 = 17;
const MSG_ALLOC_BULK_STREAMS: u8 = 18;
const MSG_FREE_BULK_STREAMS: u8 = 19;
const MSG_BULK_STREAMS_STATUS: u8 = 20;
const MSG_CANCEL_DATA_PACKET: u8 = 21;
const MSG_FILTER_REJECT: u8 = 22;
const MSG_FILTER_FILTER: u8 = 23;
const MSG_DEVICE_DISCONNECT_ACK: u8 = 24;
const MSG_START_BULK_RECEIVING: u8 = 25;
const MSG_STOP_BULK_RECEIVING: u8 = 26;
const MSG_BULK_RECEIVING_STATUS: u8 = 27;
const MSG_CONTROL_PACKET: u8 = 100;
const MSG_BULK_PACKET: u8 = 101;
const MSG_ISO_PACKET: u8 = 102;
const MSG_INTERRUPT_PACKET: u8 = 103;

const ST_SUCCESS: u8 = 0;
const ST_CANCELLED: u8 = 1;
const ST_INVAL: u8 = 2;
const ST_IOERROR: u8 = 3;
const ST_STALL: u8 = 4;
const ST_TIMEOUT: u8 = 5;
const ST_BABBLE: u8 = 6;

// Endpoint types (same values as the USB spec / usb-redir).
const EP_TYPE_CONTROL: u8 = 0;
const EP_TYPE_ISO: u8 = 1;
const EP_TYPE_BULK: u8 = 2;
const EP_TYPE_INTERRUPT: u8 = 3;
const EP_TYPE_INVALID: u8 = 255;

const CAP_CONNECT_DEVICE_VERSION: u32 = 1 << 1;
const CAP_DEVICE_DISCONNECT_ACK: u32 = 1 << 3;
const CAP_EP_INFO_MAX_PACKET_SIZE: u32 = 1 << 4;
const CAP_32BITS_BULK_LENGTH: u32 = 1 << 6;
const OUR_CAPS: u32 = CAP_CONNECT_DEVICE_VERSION
  | CAP_DEVICE_DISCONNECT_ACK
  | CAP_EP_INFO_MAX_PACKET_SIZE
  | CAP_32BITS_BULK_LENGTH;

const HEADER_LEN: usize = 12; // type u32, length u32, id u32 (no 64-bit ids)
const MAX_PACKET_LEN: usize = 8 * 1024 * 1024;
const MAX_BULK_LEN: usize = 4 * 1024 * 1024;
const CONTROL_TIMEOUT: Duration = Duration::from_secs(5);
const BULK_TIMEOUT: Duration = Duration::from_secs(5);
const INTERRUPT_TIMEOUT: Duration = Duration::from_millis(120);
const MAX_INTERFACES: usize = 32;
const MAX_ENDPOINTS: usize = 32;

// --- public types -----------------------------------------------------------

/// A host USB device offered to the guest's picker.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsbDeviceInfo {
  pub bus: u8,
  pub address: u8,
  pub vendor_id: u16,
  pub product_id: u16,
  pub product: Option<String>,
  pub manufacturer: Option<String>,
  pub serial: Option<String>,
  /// Windows' own device name, used when libusb cannot open the device to read
  /// its string descriptors (a device bound to its native driver, e.g. a
  /// Bluetooth adapter or a USBSTOR flash disk).
  pub friendly_name: Option<String>,
  pub class_code: u8,
  pub subclass: u8,
  pub protocol: u8,
  /// Distinct interface class codes (mass storage, HID, video …). Device-level
  /// `class_code` is 0 on most composite devices, so the picker labels from
  /// these instead.
  pub interface_classes: Vec<u8>,
  pub speed: String,
}

/// What the canvas dialog shows for a SPICE tab.
#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsbRedirectState {
  pub device: Option<UsbDeviceInfo>,
  pub error: Option<String>,
}

/// Canvas → session task commands for the usb-redir channel.
#[derive(Debug)]
pub enum UsbCommand {
  /// The guest's HELLO arrived; capability word for the connect packets.
  PeerCaps(u32),
  /// Redirect the host device at this bus/address (closing any previous one).
  Attach {
    bus: u8,
    address: u8,
  },
  /// Stop redirecting and hand the device back.
  Detach,
  /// One parsed packet from the guest that needs device access.
  Guest(UsbIn),
  Shutdown,
}

/// Guest → host usb-redir packets. Status/ignored packet types are dropped by
/// the parser.
#[derive(Debug, Clone)]
pub enum UsbIn {
  Reset,
  DeviceDisconnect,
  DeviceDisconnectAck,
  SetConfiguration {
    id: u32,
    configuration: u8,
  },
  GetConfiguration {
    id: u32,
  },
  SetAltSetting {
    id: u32,
    interface: u8,
    alt: u8,
  },
  GetAltSetting {
    id: u32,
    interface: u8,
  },
  StartIsoStream {
    id: u32,
    endpoint: u8,
  },
  StopIsoStream {
    id: u32,
    endpoint: u8,
  },
  StartInterruptReceiving {
    id: u32,
    endpoint: u8,
  },
  StopInterruptReceiving {
    id: u32,
    endpoint: u8,
  },
  AllocBulkStreams {
    id: u32,
  },
  FreeBulkStreams {
    id: u32,
  },
  StartBulkReceiving {
    id: u32,
    endpoint: u8,
  },
  StopBulkReceiving {
    id: u32,
    endpoint: u8,
  },
  CancelDataPacket {
    id: u32,
  },
  FilterReject,
  Control {
    id: u32,
    endpoint: u8,
    request: u8,
    requesttype: u8,
    value: u16,
    index: u16,
    length: usize,
    data: Vec<u8>,
  },
  Bulk {
    id: u32,
    endpoint: u8,
    length: usize,
    data: Vec<u8>,
  },
  Interrupt {
    id: u32,
    endpoint: u8,
    data: Vec<u8>,
  },
}

/// One parsed usb-redir packet. HELLO feeds the capability word into the worker;
/// everything else needs the device and is forwarded as a [`UsbCommand`].
pub enum ParserEvent {
  Hello { caps: u32 },
  Message(UsbIn),
}

// --- parser (guest → host) --------------------------------------------------

pub struct Parser {
  buf: Vec<u8>,
  peer_caps: Option<u32>,
}

impl Default for Parser {
  fn default() -> Self {
    Self::new()
  }
}

impl Parser {
  pub fn new() -> Self {
    Self {
      buf: Vec::new(),
      peer_caps: None,
    }
  }

  /// Append channel bytes and return every complete packet.
  pub fn feed(&mut self, data: &[u8]) -> Vec<ParserEvent> {
    self.buf.extend_from_slice(data);
    let mut out = Vec::new();
    loop {
      if self.buf.len() < HEADER_LEN {
        break;
      }
      let type_ = u32::from_le_bytes(self.buf[0..4].try_into().unwrap());
      let length = u32::from_le_bytes(self.buf[4..8].try_into().unwrap()) as usize;
      let id = u32::from_le_bytes(self.buf[8..12].try_into().unwrap());
      if length > MAX_PACKET_LEN {
        // Unrecoverable framing: drop what we have rather than misread it.
        self.buf.clear();
        break;
      }
      let Some(type_header) = self.type_header_len(type_ as u8) else {
        if self.buf.len() < HEADER_LEN + length {
          break;
        }
        self.buf.drain(..HEADER_LEN + length);
        continue;
      };
      if length < type_header {
        if self.buf.len() < HEADER_LEN + length {
          break;
        }
        self.buf.drain(..HEADER_LEN + length);
        continue;
      }
      if self.buf.len() < HEADER_LEN + length {
        break;
      }
      let packet = self.buf[HEADER_LEN..HEADER_LEN + length].to_vec();
      self.buf.drain(..HEADER_LEN + length);
      if let Some(event) = self.parse_one(type_ as u8, id, &packet, type_header) {
        if let ParserEvent::Hello { caps } = &event {
          self.peer_caps = Some(*caps);
        }
        out.push(event);
      }
    }
    out
  }

  fn peer_32bit_bulk(&self) -> bool {
    self
      .peer_caps
      .is_some_and(|caps| caps & CAP_32BITS_BULK_LENGTH != 0)
  }

  fn type_header_len(&self, type_: u8) -> Option<usize> {
    Some(match type_ {
      MSG_HELLO => 64,
      MSG_DEVICE_DISCONNECT
      | MSG_RESET
      | MSG_GET_CONFIGURATION
      | MSG_CANCEL_DATA_PACKET
      | MSG_FILTER_REJECT
      | MSG_FILTER_FILTER
      | MSG_DEVICE_DISCONNECT_ACK => 0,
      MSG_SET_CONFIGURATION => 1,
      MSG_CONFIGURATION_STATUS => 2,
      MSG_SET_ALT_SETTING => 2,
      MSG_GET_ALT_SETTING => 1,
      MSG_ALT_SETTING_STATUS => 3,
      MSG_START_ISO_STREAM => 3,
      MSG_STOP_ISO_STREAM => 1,
      MSG_ISO_STREAM_STATUS => 2,
      MSG_START_INTERRUPT_RECEIVING | MSG_STOP_INTERRUPT_RECEIVING => 1,
      MSG_INTERRUPT_RECEIVING_STATUS => 2,
      MSG_ALLOC_BULK_STREAMS => 8,
      MSG_FREE_BULK_STREAMS => 4,
      MSG_BULK_STREAMS_STATUS => 9,
      MSG_START_BULK_RECEIVING => 10,
      MSG_STOP_BULK_RECEIVING => 5,
      MSG_BULK_RECEIVING_STATUS => 6,
      MSG_CONTROL_PACKET => 10,
      MSG_BULK_PACKET => {
        if self.peer_32bit_bulk() {
          10
        } else {
          8
        }
      }
      MSG_ISO_PACKET | MSG_INTERRUPT_PACKET => 4,
      _ => return None,
    })
  }

  fn parse_one(
    &self,
    type_: u8,
    id: u32,
    packet: &[u8],
    type_header: usize,
  ) -> Option<ParserEvent> {
    let th = &packet[..type_header];
    let data = &packet[type_header..];
    let msg = |m| Some(ParserEvent::Message(m));
    match type_ {
      MSG_HELLO => {
        let caps = if data.len() >= 4 {
          u32::from_le_bytes(data[0..4].try_into().unwrap())
        } else {
          0
        };
        Some(ParserEvent::Hello { caps })
      }
      MSG_RESET => msg(UsbIn::Reset),
      MSG_DEVICE_DISCONNECT => msg(UsbIn::DeviceDisconnect),
      MSG_DEVICE_DISCONNECT_ACK => msg(UsbIn::DeviceDisconnectAck),
      MSG_SET_CONFIGURATION => msg(UsbIn::SetConfiguration {
        id,
        configuration: th[0],
      }),
      MSG_GET_CONFIGURATION => msg(UsbIn::GetConfiguration { id }),
      MSG_SET_ALT_SETTING => msg(UsbIn::SetAltSetting {
        id,
        interface: th[0],
        alt: th[1],
      }),
      MSG_GET_ALT_SETTING => msg(UsbIn::GetAltSetting {
        id,
        interface: th[0],
      }),
      MSG_START_ISO_STREAM => msg(UsbIn::StartIsoStream {
        id,
        endpoint: th[0],
      }),
      MSG_STOP_ISO_STREAM => msg(UsbIn::StopIsoStream {
        id,
        endpoint: th[0],
      }),
      MSG_START_INTERRUPT_RECEIVING => msg(UsbIn::StartInterruptReceiving {
        id,
        endpoint: th[0],
      }),
      MSG_STOP_INTERRUPT_RECEIVING => msg(UsbIn::StopInterruptReceiving {
        id,
        endpoint: th[0],
      }),
      MSG_ALLOC_BULK_STREAMS => msg(UsbIn::AllocBulkStreams { id }),
      MSG_FREE_BULK_STREAMS => msg(UsbIn::FreeBulkStreams { id }),
      MSG_START_BULK_RECEIVING => msg(UsbIn::StartBulkReceiving {
        id,
        endpoint: th[8],
      }),
      MSG_STOP_BULK_RECEIVING => msg(UsbIn::StopBulkReceiving {
        id,
        endpoint: th[4],
      }),
      MSG_CANCEL_DATA_PACKET => msg(UsbIn::CancelDataPacket { id }),
      MSG_FILTER_REJECT => msg(UsbIn::FilterReject),
      MSG_CONTROL_PACKET => {
        let endpoint = th[0];
        let request = th[1];
        let requesttype = th[2];
        let value = u16::from_le_bytes([th[4], th[5]]);
        let index = u16::from_le_bytes([th[6], th[7]]);
        let length = u16::from_le_bytes([th[8], th[9]]) as usize;
        let is_out = endpoint & 0x80 == 0;
        if (is_out && data.len() != length) || (!is_out && !data.is_empty()) {
          return None;
        }
        msg(UsbIn::Control {
          id,
          endpoint,
          request,
          requesttype,
          value,
          index,
          length,
          data: data.to_vec(),
        })
      }
      MSG_BULK_PACKET => {
        let endpoint = th[0];
        let lo = u16::from_le_bytes([th[2], th[3]]) as usize;
        let length = if self.peer_32bit_bulk() {
          ((u16::from_le_bytes([th[8], th[9]]) as usize) << 16) | lo
        } else {
          lo
        };
        let is_out = endpoint & 0x80 == 0;
        if (is_out && data.len() != length) || (!is_out && !data.is_empty()) {
          return None;
        }
        msg(UsbIn::Bulk {
          id,
          endpoint,
          length,
          data: data.to_vec(),
        })
      }
      MSG_INTERRUPT_PACKET => {
        let endpoint = th[0];
        if endpoint & 0x80 != 0 {
          return None; // IN interrupts arrive through start_interrupt_receiving
        }
        msg(UsbIn::Interrupt {
          id,
          endpoint,
          data: data.to_vec(),
        })
      }
      // Isochronous transfers are declined; their packets are consumed above.
      _ => None,
    }
  }
}

/// Our HELLO: version string plus the capability word.
pub fn hello_packet() -> Vec<u8> {
  let mut th = [0u8; 64];
  th[..5].copy_from_slice(b"0.7.0");
  make_packet(MSG_HELLO, 0, &th, &OUR_CAPS.to_le_bytes())
}

fn make_packet(type_: u8, id: u32, type_header: &[u8], data: &[u8]) -> Vec<u8> {
  let mut p = Vec::with_capacity(HEADER_LEN + type_header.len() + data.len());
  p.extend_from_slice(&(type_ as u32).to_le_bytes());
  p.extend_from_slice(&((type_header.len() + data.len()) as u32).to_le_bytes());
  p.extend_from_slice(&id.to_le_bytes());
  p.extend_from_slice(type_header);
  p.extend_from_slice(data);
  p
}

fn send_packet(out: &UnboundedSender<Vec<u8>>, type_: u8, id: u32, th: &[u8], data: &[u8]) {
  let _ = out.send(make_packet(type_, id, th, data));
}

fn ep_index(address: u8) -> usize {
  (((address & 0x80) >> 3) | (address & 0x0f)) as usize
}

fn status_from_err(err: rusb::Error) -> u8 {
  match err {
    rusb::Error::Timeout => ST_TIMEOUT,
    rusb::Error::Pipe => ST_STALL,
    rusb::Error::Overflow => ST_BABBLE,
    rusb::Error::Interrupted => ST_CANCELLED,
    rusb::Error::InvalidParam | rusb::Error::NotFound => ST_INVAL,
    _ => ST_IOERROR,
  }
}

fn is_lost(err: rusb::Error) -> bool {
  matches!(err, rusb::Error::NoDevice)
}

// --- device worker ----------------------------------------------------------

struct EndpointInfo {
  kind: u8,
  interval: u8,
  interface: u8,
  max_packet: u16,
}

struct Device {
  handle: rusb::DeviceHandle<rusb::Context>,
  info: UsbDeviceInfo,
  device_version: u16,
  interface_numbers: Vec<u8>,
  interface_class: Vec<u8>,
  interface_subclass: Vec<u8>,
  interface_protocol: Vec<u8>,
  endpoints: [EndpointInfo; MAX_ENDPOINTS],
  alt_settings: [u8; MAX_INTERFACES],
  config_value: u8,
  /// Endpoints currently streamed with interrupt IN polls.
  interrupt_in: Vec<u8>,
}

pub struct UsbWorker {
  pub cmd: Sender<UsbCommand>,
}

pub fn spawn_worker(
  out: UnboundedSender<Vec<u8>>,
  state: Arc<StdMutex<UsbRedirectState>>,
) -> UsbWorker {
  let (cmd, cmd_rx) = std::sync::mpsc::channel();
  let _ = std::thread::Builder::new()
    .name("spice-usb".into())
    .spawn(move || {
      let mut worker = Worker {
        cmd_rx,
        out,
        state,
        ctx: None,
        device: None,
        peer_caps: None,
        connected: false,
      };
      worker.run();
    });
  UsbWorker { cmd }
}

struct Worker {
  cmd_rx: Receiver<UsbCommand>,
  out: UnboundedSender<Vec<u8>>,
  state: Arc<StdMutex<UsbRedirectState>>,
  ctx: Option<rusb::Context>,
  device: Option<Device>,
  peer_caps: Option<u32>,
  connected: bool,
}

impl Worker {
  fn run(&mut self) {
    loop {
      let has_streams = self
        .device
        .as_ref()
        .is_some_and(|d| !d.interrupt_in.is_empty());
      let cmd = if has_streams {
        match self.cmd_rx.recv_timeout(Duration::from_millis(100)) {
          Ok(cmd) => Some(cmd),
          Err(RecvTimeoutError::Timeout) => None,
          Err(RecvTimeoutError::Disconnected) => break,
        }
      } else {
        match self.cmd_rx.recv() {
          Ok(cmd) => Some(cmd),
          Err(_) => break,
        }
      };
      if let Some(cmd) = cmd {
        if !self.handle(cmd) {
          break;
        }
      }
      if self
        .device
        .as_ref()
        .is_some_and(|d| !d.interrupt_in.is_empty())
      {
        self.poll_interrupts();
      }
    }
    self.close_device(true);
  }

  fn handle(&mut self, cmd: UsbCommand) -> bool {
    match cmd {
      UsbCommand::Shutdown => return false,
      UsbCommand::PeerCaps(caps) => {
        self.peer_caps = Some(caps);
        if self.device.is_some() && !self.connected {
          self.send_connect();
        }
      }
      UsbCommand::Attach { bus, address } => {
        if let Some(dev) = &self.device {
          if dev.info.bus == bus && dev.info.address == address {
            return true;
          }
        }
        self.close_device(true);
        if let Err(e) = self.open_device(bus, address) {
          let mut st = self.state.lock().unwrap();
          st.device = None;
          st.error = Some(e);
        } else if self.peer_caps.is_some() {
          self.send_connect();
        }
      }
      UsbCommand::Detach => {
        self.close_device(true);
        let mut st = self.state.lock().unwrap();
        st.device = None;
        st.error = None;
      }
      UsbCommand::Guest(msg) => self.handle_guest(msg),
    }
    true
  }

  fn close_device(&mut self, notify: bool) {
    if self.device.take().is_some() && notify && self.connected {
      send_packet(&self.out, MSG_DEVICE_DISCONNECT, 0, &[], &[]);
    }
    self.connected = false;
    if let Ok(mut st) = self.state.lock() {
      st.device = None;
    }
  }

  fn device_lost(&mut self) {
    let was_connected = self.connected;
    self.close_device(false);
    if was_connected {
      send_packet(&self.out, MSG_DEVICE_DISCONNECT, 0, &[], &[]);
    }
    if let Ok(mut st) = self.state.lock() {
      st.error = Some("The USB device was disconnected".to_string());
    }
  }

  fn context(&mut self) -> Result<&rusb::Context, String> {
    if self.ctx.is_none() {
      self.ctx = Some(rusb::Context::new().map_err(|e| format!("libusb: {e}"))?);
    }
    Ok(self.ctx.as_ref().unwrap())
  }

  fn open_device(&mut self, bus: u8, address: u8) -> Result<(), String> {
    let ctx = self.context()?;
    let devices = ctx
      .devices()
      .map_err(|e| format!("could not enumerate USB devices: {e}"))?;
    let device = devices
      .iter()
      .find(|d| d.bus_number() == bus && d.address() == address)
      .ok_or_else(|| "The USB device is no longer connected".to_string())?;
    let descriptor = device
      .device_descriptor()
      .map_err(|e| format!("could not read the device descriptor: {e}"))?;
    let handle = device.open().map_err(|e| {
      format!("could not open the USB device ({e}); on Windows it needs a WinUSB/libusbK driver")
    })?;
    let _ = handle.set_auto_detach_kernel_driver(true);

    let config = match device.active_config_descriptor() {
      Ok(config) => config,
      Err(_) => {
        // Unconfigured device: pick configuration 1 (what usbredirhost does).
        handle
          .set_active_configuration(1)
          .map_err(|e| format!("could not configure the USB device: {e}"))?;
        device
          .active_config_descriptor()
          .map_err(|e| format!("could not read the configuration descriptor: {e}"))?
      }
    };
    if config.num_interfaces() as usize > MAX_INTERFACES {
      return Err("The USB device has too many interfaces".to_string());
    }
    for interface in config.interfaces() {
      let Some(desc) = interface.descriptors().next() else {
        continue;
      };
      handle.claim_interface(desc.interface_number()).map_err(|e| {
        format!(
          "could not claim USB interface {} ({e}); close the program using the device or install a WinUSB/libusbK driver",
          desc.interface_number()
        )
      })?;
    }
    // Some guests reset the device immediately; do it before connecting.
    let _ = handle.reset();

    let product = handle.read_product_string_ascii(&descriptor).ok();
    let manufacturer = handle.read_manufacturer_string_ascii(&descriptor).ok();
    let serial = handle.read_serial_number_string_ascii(&descriptor).ok();
    let vendor_id = descriptor.vendor_id();
    let product_id = descriptor.product_id();
    let info = UsbDeviceInfo {
      bus: device.bus_number(),
      address: device.address(),
      vendor_id,
      product_id,
      product,
      manufacturer,
      serial,
      friendly_name: windows_device_names()
        .get(&(vendor_id, product_id))
        .cloned(),
      class_code: descriptor.class_code(),
      subclass: descriptor.sub_class_code(),
      protocol: descriptor.protocol_code(),
      interface_classes: config_interface_classes(&config),
      speed: speed_name(device.speed()).to_string(),
    };

    let mut dev = Device {
      handle,
      device_version: bcd(descriptor.device_version()),
      info,
      interface_numbers: Vec::new(),
      interface_class: Vec::new(),
      interface_subclass: Vec::new(),
      interface_protocol: Vec::new(),
      endpoints: std::array::from_fn(|i| EndpointInfo {
        kind: if i & 0x0f == 0 {
          EP_TYPE_CONTROL
        } else {
          EP_TYPE_INVALID
        },
        interval: 0,
        interface: 0,
        max_packet: 0,
      }),
      alt_settings: [0; MAX_INTERFACES],
      config_value: config.number(),
      interrupt_in: Vec::new(),
    };
    fill_from_config(&mut dev, &config);
    let ok = self.state.lock().map(|mut st| {
      st.device = Some(dev.info.clone());
      st.error = None;
    });
    let _ = ok;
    self.device = Some(dev);
    Ok(())
  }

  /// Interface + endpoint descriptors. Sent before device_connect, and again
  /// after a configuration/alt-setting change (as usbredirhost does).
  fn send_descriptors(&self) {
    let Some(dev) = &self.device else {
      return;
    };
    let caps = self.peer_caps.unwrap_or(0);
    let mut th = vec![0u8; 132];
    th[0..4].copy_from_slice(&(dev.interface_numbers.len() as u32).to_le_bytes());
    for (i, n) in dev.interface_numbers.iter().enumerate() {
      th[4 + i] = *n;
      th[36 + i] = dev.interface_class[i];
      th[68 + i] = dev.interface_subclass[i];
      th[100 + i] = dev.interface_protocol[i];
    }
    send_packet(&self.out, MSG_INTERFACE_INFO, 0, &th, &[]);

    let mut eh = Vec::with_capacity(160);
    for ep in &dev.endpoints {
      eh.push(ep.kind);
    }
    for ep in &dev.endpoints {
      eh.push(ep.interval);
    }
    for ep in &dev.endpoints {
      eh.push(ep.interface);
    }
    if caps & CAP_EP_INFO_MAX_PACKET_SIZE != 0 {
      for ep in &dev.endpoints {
        eh.extend_from_slice(&ep.max_packet.to_le_bytes());
      }
    }
    send_packet(&self.out, MSG_EP_INFO, 0, &eh, &[]);
  }

  fn send_connect(&mut self) {
    self.send_descriptors();
    let Some(dev) = &self.device else {
      return;
    };
    let caps = self.peer_caps.unwrap_or(0);
    let mut ch = vec![
      speed_code(&dev.info.speed),
      dev.info.class_code,
      dev.info.subclass,
      dev.info.protocol,
    ];
    ch.extend_from_slice(&dev.info.vendor_id.to_le_bytes());
    ch.extend_from_slice(&dev.info.product_id.to_le_bytes());
    if caps & CAP_CONNECT_DEVICE_VERSION != 0 {
      ch.extend_from_slice(&dev.device_version.to_le_bytes());
    }
    send_packet(&self.out, MSG_DEVICE_CONNECT, 0, &ch, &[]);
    self.connected = true;
  }

  fn handle_guest(&mut self, msg: UsbIn) {
    match msg {
      UsbIn::Reset => {
        if let Some(dev) = &mut self.device {
          let _ = dev.handle.reset();
          dev.interrupt_in.clear();
        }
      }
      UsbIn::DeviceDisconnect | UsbIn::DeviceDisconnectAck => {
        self.close_device(false);
      }
      UsbIn::SetConfiguration { id, configuration } => {
        let mut lost = false;
        let status = match self.device.as_mut() {
          Some(dev) => match dev.handle.set_active_configuration(configuration) {
            Ok(()) => match refresh_device(dev) {
              Ok(()) => ST_SUCCESS,
              Err(_) => {
                lost = true;
                ST_IOERROR
              }
            },
            Err(e) => {
              lost = is_lost(e);
              status_from_err(e)
            }
          },
          None => ST_IOERROR,
        };
        // Endpoints can change with the configuration; re-announce them before
        // the status (usbredirhost does the same).
        if status == ST_SUCCESS {
          self.send_descriptors();
        }
        send_packet(
          &self.out,
          MSG_CONFIGURATION_STATUS,
          id,
          &[status, configuration],
          &[],
        );
        if lost {
          self.device_lost();
        }
      }
      UsbIn::GetConfiguration { id } => {
        let configuration = self.device.as_ref().map_or(0, |d| d.config_value);
        send_packet(
          &self.out,
          MSG_CONFIGURATION_STATUS,
          id,
          &[ST_SUCCESS, configuration],
          &[],
        );
      }
      UsbIn::SetAltSetting { id, interface, alt } => {
        let mut lost = false;
        let status = match self.device.as_mut() {
          Some(dev) => match dev.handle.set_alternate_setting(interface, alt) {
            Ok(()) => {
              if let Some(idx) = dev.interface_numbers.iter().position(|n| *n == interface) {
                if idx < MAX_INTERFACES {
                  dev.alt_settings[idx] = alt;
                }
                let _ = refresh_endpoints(dev);
              }
              ST_SUCCESS
            }
            Err(e) => {
              lost = is_lost(e);
              status_from_err(e)
            }
          },
          None => ST_IOERROR,
        };
        // Alternate settings can change the endpoint list.
        if status == ST_SUCCESS {
          self.send_descriptors();
        }
        let mut th = vec![status, interface, alt];
        if status != ST_SUCCESS {
          th[2] = 0;
        }
        send_packet(&self.out, MSG_ALT_SETTING_STATUS, id, &th, &[]);
        if lost {
          self.device_lost();
        }
      }
      UsbIn::GetAltSetting { id, interface } => {
        let alt = self.device.as_ref().map_or(0, |d| {
          d.interface_numbers
            .iter()
            .position(|n| *n == interface)
            .and_then(|idx| d.alt_settings.get(idx).copied())
            .unwrap_or(0)
        });
        send_packet(
          &self.out,
          MSG_ALT_SETTING_STATUS,
          id,
          &[ST_SUCCESS, interface, alt],
          &[],
        );
      }
      UsbIn::StartIsoStream { id, endpoint } | UsbIn::StopIsoStream { id, endpoint } => {
        // Isochronous streaming is not implemented.
        send_packet(
          &self.out,
          MSG_ISO_STREAM_STATUS,
          id,
          &[ST_STALL, endpoint],
          &[],
        );
      }
      UsbIn::StartInterruptReceiving { id, endpoint } => {
        let status = match self.device.as_mut() {
          Some(dev)
            if endpoint & 0x80 != 0
              && dev.endpoints[ep_index(endpoint)].kind == EP_TYPE_INTERRUPT =>
          {
            if !dev.interrupt_in.contains(&endpoint) {
              dev.interrupt_in.push(endpoint);
            }
            ST_SUCCESS
          }
          Some(_) => ST_INVAL,
          None => ST_IOERROR,
        };
        send_packet(
          &self.out,
          MSG_INTERRUPT_RECEIVING_STATUS,
          id,
          &[status, endpoint],
          &[],
        );
      }
      UsbIn::StopInterruptReceiving { id, endpoint } => {
        if let Some(dev) = self.device.as_mut() {
          dev.interrupt_in.retain(|ep| *ep != endpoint);
        }
        send_packet(
          &self.out,
          MSG_INTERRUPT_RECEIVING_STATUS,
          id,
          &[ST_SUCCESS, endpoint],
          &[],
        );
      }
      UsbIn::AllocBulkStreams { id } | UsbIn::FreeBulkStreams { id } => {
        let mut th = Vec::with_capacity(9);
        th.extend_from_slice(&0u32.to_le_bytes());
        th.extend_from_slice(&0u32.to_le_bytes());
        th.push(ST_INVAL);
        send_packet(&self.out, MSG_BULK_STREAMS_STATUS, id, &th, &[]);
      }
      UsbIn::StartBulkReceiving { id, endpoint } | UsbIn::StopBulkReceiving { id, endpoint } => {
        let mut th = Vec::with_capacity(6);
        th.extend_from_slice(&0u32.to_le_bytes());
        th.push(endpoint);
        th.push(ST_STALL);
        send_packet(&self.out, MSG_BULK_RECEIVING_STATUS, id, &th, &[]);
      }
      UsbIn::CancelDataPacket { .. } | UsbIn::FilterReject => {}
      UsbIn::Control {
        id,
        endpoint,
        request,
        requesttype,
        value,
        index,
        length,
        data,
      } => self.transfer_control(
        id,
        endpoint,
        request,
        requesttype,
        value,
        index,
        length,
        data,
      ),
      UsbIn::Bulk {
        id,
        endpoint,
        length,
        data,
      } => self.transfer_bulk(id, endpoint, length, data),
      UsbIn::Interrupt { id, endpoint, data } => self.transfer_interrupt_out(id, endpoint, data),
    }
  }

  fn transfer_control(
    &mut self,
    id: u32,
    endpoint: u8,
    request: u8,
    requesttype: u8,
    value: u16,
    index: u16,
    length: usize,
    data: Vec<u8>,
  ) {
    // Clearing an endpoint stall must clear the host-side halt, not forward a
    // bogus control request to the device.
    let mut lost = false;
    let (status, out_data) = match self.device.as_mut() {
      Some(dev) if requesttype == 0x02 && request == 1 && value == 0 && data.is_empty() => {
        match dev.handle.clear_halt(index as u8) {
          Ok(()) => (ST_SUCCESS, Vec::new()),
          Err(e) => {
            lost = is_lost(e);
            (status_from_err(e), Vec::new())
          }
        }
      }
      Some(dev) if endpoint & 0x80 != 0 => {
        let mut buf = vec![0u8; length.min(1024 * 1024)];
        match dev.handle.read_control(
          requesttype,
          request,
          value,
          index,
          &mut buf,
          CONTROL_TIMEOUT,
        ) {
          Ok(n) => (ST_SUCCESS, buf[..n].to_vec()),
          Err(e) => {
            lost = is_lost(e);
            (status_from_err(e), Vec::new())
          }
        }
      }
      Some(dev) => {
        match dev
          .handle
          .write_control(requesttype, request, value, index, &data, CONTROL_TIMEOUT)
        {
          Ok(_) => (ST_SUCCESS, Vec::new()),
          Err(e) => {
            lost = is_lost(e);
            (status_from_err(e), Vec::new())
          }
        }
      }
      None => (ST_IOERROR, Vec::new()),
    };
    let mut th = [0u8; 10];
    th[0] = endpoint;
    th[1] = request;
    th[2] = requesttype;
    th[3] = status;
    th[4..6].copy_from_slice(&value.to_le_bytes());
    th[6..8].copy_from_slice(&index.to_le_bytes());
    th[8..10].copy_from_slice(&(out_data.len() as u16).to_le_bytes());
    send_packet(&self.out, MSG_CONTROL_PACKET, id, &th, &out_data);
    if lost {
      self.device_lost();
    }
  }

  fn transfer_bulk(&mut self, id: u32, endpoint: u8, length: usize, data: Vec<u8>) {
    if endpoint & 0x80 != 0 && length > MAX_BULK_LEN {
      self.bulk_reply(id, endpoint, ST_INVAL, &[]);
      return;
    }
    let mut lost = false;
    let (status, payload) = match self.device.as_mut() {
      Some(dev) if endpoint & 0x80 != 0 => {
        let mut buf = vec![0u8; length];
        match dev.handle.read_bulk(endpoint, &mut buf, BULK_TIMEOUT) {
          Ok(n) => (ST_SUCCESS, buf[..n].to_vec()),
          Err(e) => {
            lost = is_lost(e);
            (status_from_err(e), Vec::new())
          }
        }
      }
      Some(dev) => match dev.handle.write_bulk(endpoint, &data, BULK_TIMEOUT) {
        Ok(_) => (ST_SUCCESS, Vec::new()),
        Err(e) => {
          lost = is_lost(e);
          (status_from_err(e), Vec::new())
        }
      },
      None => (ST_IOERROR, Vec::new()),
    };
    self.bulk_reply(id, endpoint, status, &payload);
    if lost {
      self.device_lost();
    }
  }

  fn bulk_reply(&self, id: u32, endpoint: u8, status: u8, data: &[u8]) {
    let len = data.len() as u32;
    let caps32 = self
      .peer_caps
      .is_some_and(|caps| caps & CAP_32BITS_BULK_LENGTH != 0);
    if caps32 {
      let mut th = [0u8; 10];
      th[0] = endpoint;
      th[1] = status;
      th[2..4].copy_from_slice(&(len as u16).to_le_bytes());
      // stream_id stays zero
      th[8..10].copy_from_slice(&((len >> 16) as u16).to_le_bytes());
      send_packet(&self.out, MSG_BULK_PACKET, id, &th, data);
    } else {
      let mut th = [0u8; 8];
      th[0] = endpoint;
      th[1] = status;
      th[2..4].copy_from_slice(&(len.min(u16::MAX as u32) as u16).to_le_bytes());
      send_packet(&self.out, MSG_BULK_PACKET, id, &th, data);
    }
  }

  fn transfer_interrupt_out(&mut self, id: u32, endpoint: u8, data: Vec<u8>) {
    let mut lost = false;
    let status = match self.device.as_mut() {
      Some(dev) => match dev.handle.write_interrupt(endpoint, &data, BULK_TIMEOUT) {
        Ok(_) => ST_SUCCESS,
        Err(e) => {
          lost = is_lost(e);
          status_from_err(e)
        }
      },
      None => ST_IOERROR,
    };
    send_packet(
      &self.out,
      MSG_INTERRUPT_PACKET,
      id,
      &[endpoint, status, 0, 0],
      &[],
    );
    if lost {
      self.device_lost();
    }
  }

  fn poll_interrupts(&mut self) {
    let mut lost = false;
    if let Some(dev) = self.device.as_mut() {
      for ep in dev.interrupt_in.clone() {
        let size = (dev.endpoints[ep_index(ep)].max_packet as usize).max(64);
        let mut buf = vec![0u8; size];
        match dev.handle.read_interrupt(ep, &mut buf, INTERRUPT_TIMEOUT) {
          Ok(0) => {}
          Ok(n) => send_packet(
            &self.out,
            MSG_INTERRUPT_PACKET,
            0,
            &[ep, ST_SUCCESS, n as u8, (n >> 8) as u8],
            &buf[..n],
          ),
          Err(rusb::Error::Timeout) => {}
          Err(rusb::Error::NoDevice) => {
            lost = true;
            break;
          }
          Err(e) => send_packet(
            &self.out,
            MSG_INTERRUPT_PACKET,
            0,
            &[ep, status_from_err(e), 0, 0],
            &[],
          ),
        }
      }
    }
    if lost {
      self.device_lost();
    }
  }
}

fn fill_from_config(dev: &mut Device, config: &rusb::ConfigDescriptor) {
  for (idx, interface) in config.interfaces().enumerate() {
    if dev.interface_numbers.len() >= MAX_INTERFACES {
      break;
    }
    let descriptors: Vec<_> = interface.descriptors().collect();
    let alt = dev.alt_settings.get(idx).copied().unwrap_or(0) as usize;
    let Some(desc) = descriptors.get(alt).or_else(|| descriptors.first()) else {
      continue;
    };
    dev.interface_numbers.push(desc.interface_number());
    dev.interface_class.push(desc.class_code());
    dev.interface_subclass.push(desc.sub_class_code());
    dev.interface_protocol.push(desc.protocol_code());
    for ep in desc.endpoint_descriptors() {
      let idx = ep_index(ep.address());
      dev.endpoints[idx] = EndpointInfo {
        kind: match ep.transfer_type() {
          rusb::TransferType::Control => EP_TYPE_CONTROL,
          rusb::TransferType::Isochronous => EP_TYPE_ISO,
          rusb::TransferType::Bulk => EP_TYPE_BULK,
          rusb::TransferType::Interrupt => EP_TYPE_INTERRUPT,
        },
        interval: ep.interval(),
        interface: desc.interface_number(),
        max_packet: ep.max_packet_size(),
      };
    }
  }
}

fn reset_endpoint_tables(dev: &mut Device) {
  dev.interface_numbers.clear();
  dev.interface_class.clear();
  dev.interface_subclass.clear();
  dev.interface_protocol.clear();
  dev.interrupt_in.clear();
  for (i, endpoint) in dev.endpoints.iter_mut().enumerate() {
    endpoint.kind = if i & 0x0f == 0 {
      EP_TYPE_CONTROL
    } else {
      EP_TYPE_INVALID
    };
    endpoint.interval = 0;
    endpoint.interface = 0;
    endpoint.max_packet = 0;
  }
}

/// Rebuild the endpoint tables from the active configuration, honouring the
/// alternate settings the guest selected.
fn refresh_endpoints(dev: &mut Device) -> Result<(), String> {
  let config = dev
    .handle
    .device()
    .active_config_descriptor()
    .map_err(|e| format!("could not read the configuration descriptor: {e}"))?;
  dev.config_value = config.number();
  reset_endpoint_tables(dev);
  fill_from_config(dev, &config);
  Ok(())
}

fn refresh_device(dev: &mut Device) -> Result<(), String> {
  let config = dev
    .handle
    .device()
    .active_config_descriptor()
    .map_err(|e| format!("could not read the configuration descriptor: {e}"))?;
  for interface in config.interfaces() {
    let Some(desc) = interface.descriptors().next() else {
      continue;
    };
    dev
      .handle
      .claim_interface(desc.interface_number())
      .map_err(|e| {
        format!(
          "could not claim USB interface {} ({e})",
          desc.interface_number()
        )
      })?;
  }
  dev.config_value = config.number();
  reset_endpoint_tables(dev);
  fill_from_config(dev, &config);
  Ok(())
}

/// Distinct interface class codes of the active configuration, in wire order.
/// Composite devices report `class_code == 0` at the device level, so the
/// picker needs these to say what the device actually is.
fn config_interface_classes(config: &rusb::ConfigDescriptor) -> Vec<u8> {
  let mut out: Vec<u8> = Vec::new();
  for interface in config.interfaces() {
    if let Some(desc) = interface.descriptors().next() {
      let code = desc.class_code();
      if !out.contains(&code) {
        out.push(code);
      }
    }
  }
  out.truncate(8);
  out
}

/// VID/PID from a PnP instance id such as `USB\VID_058F&PID_6387\…`.
fn parse_pnp_vid_pid(instance_id: &str) -> Option<(u16, u16)> {
  let upper = instance_id.to_ascii_uppercase();
  let vid = upper.find("VID_")? + 4;
  let pid = upper.find("PID_")? + 4;
  let vid = u16::from_str_radix(upper.get(vid..vid + 4)?, 16).ok()?;
  let pid = u16::from_str_radix(upper.get(pid..pid + 4)?, 16).ok()?;
  Some((vid, pid))
}

/// Present USB devices' system names keyed by VID:PID, from the Windows device
/// tree. libusb can only read string descriptors from devices it can open; for
/// anything still bound to its native driver (Bluetooth, HID, USBSTOR) this is
/// the only human-readable name available.
#[cfg(windows)]
fn windows_device_names() -> std::collections::HashMap<(u16, u16), String> {
  use std::collections::HashMap;
  use windows::core::PCWSTR;
  use windows::Win32::Devices::DeviceAndDriverInstallation::{
    SetupDiDestroyDeviceInfoList, SetupDiEnumDeviceInfo, SetupDiGetClassDevsW,
    SetupDiGetDeviceInstanceIdW, SetupDiGetDeviceRegistryPropertyW, DIGCF_ALLCLASSES,
    DIGCF_PRESENT, SPDRP_DEVICEDESC, SPDRP_FRIENDLYNAME, SP_DEVINFO_DATA,
  };

  let mut names = HashMap::new();
  unsafe {
    let Ok(set) =
      SetupDiGetClassDevsW(None, PCWSTR::null(), None, DIGCF_PRESENT | DIGCF_ALLCLASSES)
    else {
      return names;
    };
    let mut index = 0u32;
    loop {
      let mut info = SP_DEVINFO_DATA {
        cbSize: std::mem::size_of::<SP_DEVINFO_DATA>() as u32,
        ..Default::default()
      };
      if SetupDiEnumDeviceInfo(set, index, &mut info).is_err() {
        break;
      }
      index += 1;
      let mut id = [0u16; 256];
      if SetupDiGetDeviceInstanceIdW(set, &info, Some(&mut id), None).is_err() {
        continue;
      }
      let Some(len) = id.iter().position(|&c| c == 0) else {
        continue;
      };
      let instance = String::from_utf16_lossy(&id[..len]);
      if !instance.to_ascii_uppercase().starts_with("USB\\") {
        continue;
      }
      let Some((vid, pid)) = parse_pnp_vid_pid(&instance) else {
        continue;
      };
      let mut name = String::new();
      for property in [SPDRP_FRIENDLYNAME, SPDRP_DEVICEDESC] {
        let mut buf = [0u8; 2048];
        let mut kind = 0u32;
        if SetupDiGetDeviceRegistryPropertyW(
          set,
          &info,
          property,
          Some(&mut kind),
          Some(&mut buf),
          None,
        )
        .is_ok()
        {
          let words: Vec<u16> = buf
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .take_while(|&c| c != 0)
            .collect();
          let text = String::from_utf16_lossy(&words);
          if !text.trim().is_empty() {
            name = text;
            break;
          }
        }
      }
      if !name.is_empty() {
        names.entry((vid, pid)).or_insert(name);
      }
    }
    let _ = SetupDiDestroyDeviceInfoList(set);
  }
  names
}

#[cfg(not(windows))]
fn windows_device_names() -> std::collections::HashMap<(u16, u16), String> {
  std::collections::HashMap::new()
}

fn speed_name(speed: rusb::Speed) -> &'static str {
  match speed {
    rusb::Speed::Low => "low",
    rusb::Speed::Full => "full",
    rusb::Speed::High => "high",
    rusb::Speed::Super => "super",
    rusb::Speed::SuperPlus => "super+",
    rusb::Speed::Unknown => "unknown",
    _ => "unknown",
  }
}

fn speed_code(speed: &str) -> u8 {
  match speed {
    "low" => 0,
    "full" => 1,
    "high" => 2,
    "super" | "super+" => 3,
    _ => 255,
  }
}

/// Reassemble the wire BCD device version from rusb's decoded `Version`.
fn bcd(version: rusb::Version) -> u16 {
  ((version.major() as u16) << 8) | ((version.minor() as u16) << 4) | version.sub_minor() as u16
}

/// Enumerate host USB devices for the picker. Root hubs are hidden.
pub fn list_devices() -> Result<Vec<UsbDeviceInfo>, String> {
  let ctx = rusb::Context::new().map_err(|e| format!("libusb: {e}"))?;
  let devices = ctx
    .devices()
    .map_err(|e| format!("could not enumerate USB devices: {e}"))?;
  let friendly = windows_device_names();
  let mut out = Vec::new();
  for device in devices.iter() {
    let Ok(descriptor) = device.device_descriptor() else {
      continue;
    };
    if descriptor.class_code() == 9 {
      continue; // hub
    }
    let (product, manufacturer, serial) = match device.open() {
      Ok(handle) => (
        handle.read_product_string_ascii(&descriptor).ok(),
        handle.read_manufacturer_string_ascii(&descriptor).ok(),
        handle.read_serial_number_string_ascii(&descriptor).ok(),
      ),
      Err(_) => (None, None, None),
    };
    let interface_classes = device
      .active_config_descriptor()
      .map(|config| config_interface_classes(&config))
      .unwrap_or_default();
    let vendor_id = descriptor.vendor_id();
    let product_id = descriptor.product_id();
    out.push(UsbDeviceInfo {
      bus: device.bus_number(),
      address: device.address(),
      vendor_id,
      product_id,
      product,
      manufacturer,
      serial,
      friendly_name: friendly.get(&(vendor_id, product_id)).cloned(),
      class_code: descriptor.class_code(),
      subclass: descriptor.sub_class_code(),
      protocol: descriptor.protocol_code(),
      interface_classes,
      speed: speed_name(device.speed()).to_string(),
    });
  }
  out.sort_by_key(|d| (d.bus, d.address));
  Ok(out)
}

// --- tests ------------------------------------------------------------------

#[cfg(test)]
mod tests {
  use super::*;

  fn hello(caps: u32) -> Vec<u8> {
    let mut th = [0u8; 64];
    th[..5].copy_from_slice(b"0.7.0");
    make_packet(MSG_HELLO, 0, &th, &caps.to_le_bytes())
  }

  fn control_out(id: u32, ep: u8, data: &[u8]) -> Vec<u8> {
    let mut th = [0u8; 10];
    th[0] = ep;
    th[1] = 9; // SET_CONFIGURATION-ish request
    th[2] = 0x21;
    th[4..6].copy_from_slice(&1u16.to_le_bytes());
    th[6..8].copy_from_slice(&2u16.to_le_bytes());
    th[8..10].copy_from_slice(&(data.len() as u16).to_le_bytes());
    make_packet(MSG_CONTROL_PACKET, id, &th, data)
  }

  fn bulk_packet(id: u32, ep: u8, data: &[u8]) -> Vec<u8> {
    let mut th = [0u8; 10];
    th[0] = ep;
    th[2..4].copy_from_slice(&(data.len() as u16).to_le_bytes());
    th[8..10].copy_from_slice(&((data.len() as u32 >> 16) as u16).to_le_bytes());
    make_packet(MSG_BULK_PACKET, id, &th, data)
  }

  #[test]
  fn pnp_instance_ids_yield_vid_pid() {
    assert_eq!(
      parse_pnp_vid_pid("USB\\VID_058F&PID_6387\\058F63870000"),
      Some((0x058f, 0x6387))
    );
    assert_eq!(
      parse_pnp_vid_pid("usb\\vid_8087&pid_0036\\5&2b6a1c3&0&1"),
      Some((0x8087, 0x0036))
    );
    assert_eq!(parse_pnp_vid_pid("USB\\ROOT_HUB30\\4&1"), None);
  }

  #[test]
  fn hello_reports_capabilities() {
    let mut parser = Parser::new();
    let events = parser.feed(&hello(OUR_CAPS));
    assert_eq!(events.len(), 1);
    match &events[0] {
      ParserEvent::Hello { caps } => assert_eq!(*caps, OUR_CAPS),
      _ => panic!("expected hello"),
    }
  }

  #[test]
  fn control_and_bulk_packets_carry_their_data() {
    let mut parser = Parser::new();
    parser.feed(&hello(CAP_32BITS_BULK_LENGTH));
    let events = parser.feed(&control_out(7, 0x01, &[1, 2, 3]));
    match &events[0] {
      ParserEvent::Message(UsbIn::Control {
        id,
        endpoint,
        request,
        requesttype,
        value,
        index,
        length,
        data,
      }) => {
        assert_eq!(*id, 7);
        assert_eq!(*endpoint, 0x01);
        assert_eq!(*request, 9);
        assert_eq!(*requesttype, 0x21);
        assert_eq!(*value, 1);
        assert_eq!(*index, 2);
        assert_eq!(*length, 3);
        assert_eq!(data, &[1, 2, 3]);
      }
      _ => panic!("expected a control packet"),
    }

    let events = parser.feed(&bulk_packet(8, 0x02, &[9, 8]));
    match &events[0] {
      ParserEvent::Message(UsbIn::Bulk {
        id,
        endpoint,
        length,
        data,
      }) => {
        assert_eq!((*id, *endpoint, *length), (8, 0x02, 2));
        assert_eq!(data, &[9, 8]);
      }
      _ => panic!("expected a bulk packet"),
    }
  }

  #[test]
  fn packets_split_across_feeds_are_reassembled() {
    let mut parser = Parser::new();
    let packet = control_out(3, 0x01, &[0xaa, 0xbb]);
    for byte in &packet[..packet.len() - 1] {
      assert!(parser.feed(&[*byte]).is_empty());
    }
    let events = parser.feed(&packet[packet.len() - 1..]);
    assert_eq!(events.len(), 1);
  }

  #[test]
  fn unknown_types_are_skipped_without_desyncing() {
    let mut parser = Parser::new();
    parser.feed(&hello(OUR_CAPS));
    let mut unknown = make_packet(200, 0, &[1, 2, 3, 4], &[5, 6]);
    // Two packets in one feed: the unknown one then a valid control packet.
    unknown.extend_from_slice(&control_out(4, 0x01, &[7]));
    let events = parser.feed(&unknown);
    assert_eq!(events.len(), 1);
    assert!(matches!(
      events[0],
      ParserEvent::Message(UsbIn::Control { id: 4, .. })
    ));
  }

  #[test]
  fn interrupt_receiving_requests_parse() {
    let mut parser = Parser::new();
    parser.feed(&hello(OUR_CAPS));
    let mut th = [0u8; 1];
    th[0] = 0x81;
    let events = parser.feed(&make_packet(MSG_START_INTERRUPT_RECEIVING, 5, &th, &[]));
    assert!(matches!(
      events[0],
      ParserEvent::Message(UsbIn::StartInterruptReceiving {
        id: 5,
        endpoint: 0x81
      })
    ));
  }

  #[test]
  fn our_hello_is_framed_like_the_reference_parser() {
    let hello = hello_packet();
    assert_eq!(hello.len(), 12 + 64 + 4);
    assert_eq!(&hello[0..4], &0u32.to_le_bytes()); // type hello
    assert_eq!(&hello[4..8], &68u32.to_le_bytes()); // header + caps
    assert_eq!(&hello[8..12], &0u32.to_le_bytes());
  }

  #[test]
  fn zero_length_control_out_parses() {
    let mut parser = Parser::new();
    parser.feed(&hello(CAP_32BITS_BULK_LENGTH));
    let events = parser.feed(&control_out(1, 0x00, &[]));
    match &events[0] {
      ParserEvent::Message(UsbIn::Control { length, data, .. }) => {
        assert_eq!(*length, 0);
        assert!(data.is_empty());
      }
      _ => panic!("expected a zero-length control packet"),
    }
  }

  #[test]
  fn bulk_packet_uses_the_16bit_header_without_the_cap() {
    let mut parser = Parser::new();
    parser.feed(&hello(0));
    let mut th = [0u8; 8];
    th[0] = 0x02;
    th[2..4].copy_from_slice(&2u16.to_le_bytes());
    let packet = make_packet(MSG_BULK_PACKET, 9, &th, &[0xaa, 0xbb]);
    match &parser.feed(&packet)[0] {
      ParserEvent::Message(UsbIn::Bulk {
        id, length, data, ..
      }) => {
        assert_eq!((*id, *length), (9, 2));
        assert_eq!(data, &[0xaa, 0xbb]);
      }
      _ => panic!("expected a bulk packet"),
    }
  }

  #[test]
  fn endpoint_index_matches_usbredirhost() {
    // ep 0x01 -> 1, ep 0x81 -> 17, ep 0x82 -> 18, ep 0x0f -> 15
    assert_eq!(ep_index(0x01), 1);
    assert_eq!(ep_index(0x81), 17);
    assert_eq!(ep_index(0x82), 18);
    assert_eq!(ep_index(0x0f), 15);
  }
}
