//! Enumerate the machine's IPv4 addresses for LAN sharing URLs.
//!
//! Virtual adapters (Hyper-V / WSL / VMware / VirtualBox / VPN / TAP / loopback)
//! are filtered out by default so the user only sees addresses other devices can
//! reach; `include_virtual` opts them back in.

use std::net::Ipv4Addr;

const IF_TYPE_ETHERNET_CSMACD: u32 = 6;
const IF_TYPE_IEEE80211: u32 = 71;
const TUNNEL_TYPE_NONE: i32 = 0;
const ERROR_BUFFER_OVERFLOW: u32 = 111;

/// Unique usable IPv4 addresses, in adapter order. Virtual adapters are
/// excluded unless `include_virtual` is true.
#[tauri::command]
pub fn local_ip_addresses(include_virtual: Option<bool>) -> Vec<String> {
  let include_virtual = include_virtual.unwrap_or(false);
  #[cfg(windows)]
  {
    windows_local_ips(include_virtual)
  }
  #[cfg(not(windows))]
  {
    fallback_local_ip(include_virtual)
  }
}

fn usable_ipv4(ip: Ipv4Addr) -> bool {
  let o = ip.octets();
  !ip.is_unspecified()
    && !ip.is_loopback()
    && !ip.is_link_local()
    && !ip.is_multicast()
    && !ip.is_broadcast()
    && o[0] != 0
}

/// Whether an adapter should be excluded from the LAN address list.
fn is_virtual_adapter(desc: &str, friendly: &str, if_type: u32, tunnel_type: i32) -> bool {
  if if_type != IF_TYPE_ETHERNET_CSMACD && if_type != IF_TYPE_IEEE80211 {
    return true;
  }
  if tunnel_type != TUNNEL_TYPE_NONE {
    return true;
  }
  let text = format!("{desc} {friendly}").to_ascii_lowercase();
  const VIRTUAL_MARKERS: &[&str] = &[
    "virtual",
    "vmware",
    "virtualbox",
    "vbox",
    "hyper-v",
    "vethernet",
    "wsl",
    "teredo",
    "6to4",
    "isatap",
    "vpn",
    "tap-",
    "tun2",
    "wireguard",
    "openvpn",
    "anyconnect",
    "loopback",
    "km-test",
    "kernel debug",
    "wi-fi direct",
    "docker",
    "zerotier",
    "tailscale",
    "clash",
    "sing-box",
    "host-only",
    "parsec",
    "radmin",
    "ndis capture",
  ];
  VIRTUAL_MARKERS.iter().any(|m| text.contains(m))
}

#[cfg(windows)]
fn windows_local_ips(include_virtual: bool) -> Vec<String> {
  use windows::Win32::NetworkManagement::IpHelper::{
    GetAdaptersAddresses, IP_ADAPTER_ADDRESSES_LH, GAA_FLAG_SKIP_ANYCAST,
    GAA_FLAG_SKIP_DNS_SERVER, GAA_FLAG_SKIP_MULTICAST,
  };
  use windows::Win32::NetworkManagement::Ndis::IfOperStatusUp;
  use windows::Win32::Networking::WinSock::AF_INET;

  let flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER;
  let mut size: u32 = 15 * 1024;
  // `Vec<u64>` keeps the buffer 8-byte aligned for IP_ADAPTER_ADDRESSES_LH.
  let mut buf: Vec<u64> = vec![0u64; (size as usize + 7) / 8];
  let call = |buf: &mut Vec<u64>, size: &mut u32| unsafe {
    GetAdaptersAddresses(
      AF_INET.0.into(),
      flags,
      None,
      Some(buf.as_mut_ptr() as *mut IP_ADAPTER_ADDRESSES_LH),
      size,
    )
  };
  let mut result = call(&mut buf, &mut size);
  if result == ERROR_BUFFER_OVERFLOW {
    buf.resize((size as usize + 7) / 8, 0);
    result = call(&mut buf, &mut size);
  }
  if result != 0 {
    return Vec::new();
  }

  let mut out: Vec<String> = Vec::new();
  let mut adapter = buf.as_ptr() as *const IP_ADAPTER_ADDRESSES_LH;
  while !adapter.is_null() {
    let a = unsafe { &*adapter };
    if a.OperStatus == IfOperStatusUp {
      let desc = if a.Description.is_null() {
        String::new()
      } else {
        unsafe { String::from_utf16_lossy(a.Description.as_wide()) }
      };
      let friendly = if a.FriendlyName.is_null() {
        String::new()
      } else {
        unsafe { String::from_utf16_lossy(a.FriendlyName.as_wide()) }
      };
      if include_virtual || !is_virtual_adapter(&desc, &friendly, a.IfType, a.TunnelType.0) {
        let mut u = a.FirstUnicastAddress;
        while !u.is_null() {
          let ua = unsafe { &*u };
          let addr = ua.Address;
          if !addr.lpSockaddr.is_null() && addr.iSockaddrLength >= 8 {
            let bytes = unsafe {
              std::slice::from_raw_parts(
                addr.lpSockaddr as *const u8,
                addr.iSockaddrLength as usize,
              )
            };
            if u16::from_ne_bytes([bytes[0], bytes[1]]) == 2 {
              let ip = Ipv4Addr::new(bytes[4], bytes[5], bytes[6], bytes[7]);
              if usable_ipv4(ip) {
                let s = ip.to_string();
                if !out.contains(&s) {
                  out.push(s);
                }
              }
            }
          }
          u = ua.Next;
        }
      }
    }
    adapter = a.Next;
  }
  out
}

#[cfg(not(windows))]
fn fallback_local_ip(_include_virtual: bool) -> Vec<String> {
  use std::net::UdpSocket;
  if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
    if sock.connect(("8.8.8.8", 80)).is_ok() {
      if let Ok(std::net::IpAddr::V4(ip)) = sock.local_addr().map(|a| a.ip()) {
        if usable_ipv4(ip) {
          return vec![ip.to_string()];
        }
      }
    }
  }
  Vec::new()
}

#[cfg(test)]
mod tests {
  use super::*;

  const IF_TYPE_TUNNEL: u32 = 131;

  #[test]
  fn usable_ipv4_rejects_special_ranges() {
    for s in [
      "127.0.0.1",
      "169.254.1.2",
      "0.0.0.0",
      "224.0.0.1",
      "255.255.255.255",
    ] {
      assert!(!usable_ipv4(s.parse().unwrap()), "{s} should be rejected");
    }
    assert!(usable_ipv4("192.168.1.10".parse().unwrap()));
    assert!(usable_ipv4("10.0.0.5".parse().unwrap()));
  }

  #[test]
  fn virtual_adapters_are_excluded() {
    let virtual_cases = [
      ("Hyper-V Virtual Ethernet Adapter", "vEthernet (WSL)", IF_TYPE_ETHERNET_CSMACD, 0),
      ("VMware Virtual Ethernet Adapter for VMnet1", "VMware Network Adapter VMnet1", IF_TYPE_ETHERNET_CSMACD, 0),
      ("VirtualBox Host-Only Ethernet Adapter", "VirtualBox Host-Only Ethernet Adapter", IF_TYPE_ETHERNET_CSMACD, 0),
      ("TAP-Windows Adapter V9", "TAP-Windows Adapter V9", IF_TYPE_ETHERNET_CSMACD, 0),
      ("Microsoft Wi-Fi Direct Virtual Adapter", "Local Area Connection* 2", IF_TYPE_IEEE80211, 0),
      ("Microsoft KM-TEST Loopback Adapter", "Loopback", IF_TYPE_ETHERNET_CSMACD, 0),
      ("Cisco AnyConnect Secure Mobility Client Virtual Miniport Adapter", "Cisco AnyConnect", IF_TYPE_ETHERNET_CSMACD, 0),
      ("Teredo Tunneling Pseudo-Interface", "Teredo", IF_TYPE_ETHERNET_CSMACD, 0),
      ("Realtek PCIe GbE Family Controller", "Ethernet", IF_TYPE_ETHERNET_CSMACD, 1),
      ("Intel(R) Wi-Fi 6 AX200 160MHz", "Wi-Fi", IF_TYPE_TUNNEL, 0),
    ];
    for (desc, friendly, if_type, tunnel) in virtual_cases {
      assert!(
        is_virtual_adapter(desc, friendly, if_type, tunnel),
        "{desc} should be excluded"
      );
    }
  }

  #[test]
  fn local_ip_addresses_returns_only_usable_v4() {
    for include_virtual in [false, true] {
      for s in local_ip_addresses(Some(include_virtual)) {
        let ip: Ipv4Addr = s.parse().expect("IPv4 string");
        assert!(usable_ipv4(ip), "{s} should be excluded");
      }
    }
    let physical = local_ip_addresses(Some(false));
    let all = local_ip_addresses(Some(true));
    for ip in &physical {
      assert!(all.contains(ip), "physical IP {ip} missing when including virtual");
    }
  }

  #[test]
  fn physical_adapters_are_kept() {
    assert!(!is_virtual_adapter(
      "Intel(R) Ethernet Connection (7) I219-V",
      "Ethernet",
      IF_TYPE_ETHERNET_CSMACD,
      0
    ));
    assert!(!is_virtual_adapter(
      "Intel(R) Wi-Fi 6 AX200 160MHz",
      "Wi-Fi",
      IF_TYPE_IEEE80211,
      0
    ));
    assert!(!is_virtual_adapter(
      "Realtek PCIe GbE Family Controller",
      "以太网",
      IF_TYPE_ETHERNET_CSMACD,
      0
    ));
  }
}
