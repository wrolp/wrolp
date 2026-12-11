//! Host audio playback for the SPICE playback channel.
//!
//! Windows only: waveOut with 16-bit PCM at whatever rate/channel count the
//! server announces; the system mixer resamples to the device, so nothing in
//! this module resamples or converts formats. On other platforms `start`
//! reports an error and the channel is skipped — the console keeps working.
//!
//! The pipeline is deliberately small: the session task parses playback
//! messages and pushes interleaved S16 frames here (non-blocking); a dedicated
//! thread owns the waveOut device, applies the guest's volume/mute as a sample
//! gain, and keeps four short buffers in flight.

use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;

/// Live playback sink. Dropping it stops the device.
pub struct AudioSink {
  #[cfg(target_os = "windows")]
  tx: std::sync::mpsc::Sender<windows_out::Cmd>,
  #[cfg(target_os = "windows")]
  join: Option<std::thread::JoinHandle<()>>,
  /// Sample gain, 0..=65535 (the guest's 16-bit volume; mute means 0).
  gain: Arc<AtomicU32>,
}

impl AudioSink {
  /// Open the default output device for `channels` × `rate` Hz S16 PCM.
  pub fn start(channels: u16, rate: u32) -> Result<Self, String> {
    if channels == 0 || rate < 4_000 {
      return Err(format!(
        "server announced an unusable audio format ({channels} ch, {rate} Hz)"
      ));
    }
    let gain = Arc::new(AtomicU32::new(65_535));
    #[cfg(target_os = "windows")]
    {
      let (tx, rx) = std::sync::mpsc::channel();
      let (ready_tx, ready_rx) = std::sync::mpsc::channel();
      let join = windows_out::spawn(rx, gain.clone(), channels, rate, ready_tx);
      match ready_rx.recv_timeout(std::time::Duration::from_secs(3)) {
        Ok(Ok(())) => Ok(Self {
          tx,
          join: Some(join),
          gain,
        }),
        Ok(Err(e)) => Err(e),
        Err(_) => Err("opening the audio device timed out".to_string()),
      }
    }
    #[cfg(not(target_os = "windows"))]
    {
      let _ = (channels, rate);
      Err("audio playback is only implemented on Windows".to_string())
    }
  }

  /// Queue one chunk of interleaved S16 samples (the DATA message's payload).
  pub fn push(&self, pcm: Vec<u8>) {
    #[cfg(target_os = "windows")]
    let _ = self.tx.send(windows_out::Cmd::Pcm(pcm));
    #[cfg(not(target_os = "windows"))]
    let _ = pcm;
  }

  /// Apply the guest's volume (0..=65535). Mute is just gain 0.
  pub fn set_gain(&self, gain: u16) {
    self.gain.store(gain as u32, Ordering::Relaxed);
  }
}

impl Drop for AudioSink {
  fn drop(&mut self) {
    #[cfg(target_os = "windows")]
    {
      let _ = self.tx.send(windows_out::Cmd::Stop);
      if let Some(join) = self.join.take() {
        let _ = join.join();
      }
    }
  }
}

#[cfg(target_os = "windows")]
mod windows_out {
  //! Minimal winmm binding: waveOut with CALLBACK_NULL and a polling writer.
  //! Declared by hand so the device path does not depend on the windows-crate
  //! feature surface — the structs are small and their Win32 layout is fixed.

  use super::*;
  use std::os::raw::{c_char, c_void};
  use std::sync::mpsc::{Receiver, Sender, TryRecvError};
  use std::time::Duration;

  #[repr(C)]
  #[derive(Clone, Copy, Default)]
  struct WaveFormatEx {
    format_tag: u16,
    channels: u16,
    samples_per_sec: u32,
    avg_bytes_per_sec: u32,
    block_align: u16,
    bits_per_sample: u16,
    cb_size: u16,
  }

  #[repr(C)]
  #[derive(Clone, Copy, Default)]
  struct WaveHdr {
    data: *mut c_char,
    buffer_length: u32,
    bytes_recorded: u32,
    user: usize,
    flags: u32,
    loops: u32,
    next: *mut WaveHdr,
    reserved: usize,
  }

  #[link(name = "winmm")]
  extern "system" {
    fn waveOutOpen(
      handle: *mut *mut c_void,
      device: u32,
      format: *const WaveFormatEx,
      callback: usize,
      instance: usize,
      flags: u32,
    ) -> u32;
    fn waveOutPrepareHeader(handle: *mut c_void, hdr: *mut WaveHdr, size: u32) -> u32;
    fn waveOutWrite(handle: *mut c_void, hdr: *mut WaveHdr, size: u32) -> u32;
    fn waveOutReset(handle: *mut c_void) -> u32;
    fn waveOutUnprepareHeader(handle: *mut c_void, hdr: *mut WaveHdr, size: u32) -> u32;
    fn waveOutClose(handle: *mut c_void) -> u32;
  }

  const WAVE_MAPPER: u32 = u32::MAX;
  const WAVE_FORMAT_PCM: u16 = 1;
  const CALLBACK_NULL: u32 = 0;
  const WHDR_DONE: u32 = 1;

  pub enum Cmd {
    Pcm(Vec<u8>),
    Stop,
  }

  struct Buffer {
    data: Vec<u8>,
    hdr: WaveHdr,
    busy: bool,
  }

  pub fn spawn(
    rx: Receiver<Cmd>,
    gain: Arc<AtomicU32>,
    channels: u16,
    rate: u32,
    ready: Sender<Result<(), String>>,
  ) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
      let block_align = channels.saturating_mul(2);
      let format = WaveFormatEx {
        format_tag: WAVE_FORMAT_PCM,
        channels,
        samples_per_sec: rate,
        avg_bytes_per_sec: rate.saturating_mul(block_align as u32),
        block_align,
        bits_per_sample: 16,
        cb_size: 0,
      };
      let mut handle: *mut c_void = std::ptr::null_mut();
      // SAFETY: the callback parameters ask for no callback (CALLBACK_NULL);
      // the format outlives the call and every access below.
      let rc = unsafe { waveOutOpen(&mut handle, WAVE_MAPPER, &format, 0, 0, CALLBACK_NULL) };
      if rc != 0 || handle.is_null() {
        let _ = ready.send(Err(format!(
          "opening the audio device failed (waveOutOpen {rc})"
        )));
        return;
      }
      // Four buffers of ~40 ms keep latency low without starving the mixer.
      let chunk = ((rate as usize / 25).max(1) * block_align as usize).max(16);
      let hdr_size = std::mem::size_of::<WaveHdr>() as u32;
      let mut buffers: Vec<Buffer> = (0..4)
        .map(|_| {
          let data = vec![0u8; chunk];
          Buffer {
            hdr: WaveHdr {
              data: data.as_ptr() as *mut c_char,
              buffer_length: 0,
              ..Default::default()
            },
            data,
            busy: false,
          }
        })
        .collect();
      let _ = ready.send(Ok(()));

      let mut stash: Vec<u8> = Vec::new();
      loop {
        let mut stop = false;
        loop {
          match rx.try_recv() {
            Ok(Cmd::Pcm(mut pcm)) => {
              let g = gain.load(Ordering::Relaxed);
              if g < 65_535 {
                apply_gain(&mut pcm, g);
              }
              stash.extend_from_slice(&pcm);
              // Real time matters more than completeness: drop the oldest
              // audio instead of growing an ever-later backlog.
              let cap = chunk * 8;
              if stash.len() > cap {
                let drop = stash.len() - cap;
                stash.drain(..drop);
              }
            }
            Ok(Cmd::Stop) => {
              stop = true;
              break;
            }
            Err(TryRecvError::Disconnected) => {
              stop = true;
              break;
            }
            Err(TryRecvError::Empty) => break,
          }
        }

        for buffer in buffers.iter_mut() {
          if buffer.busy && buffer.hdr.flags & WHDR_DONE != 0 {
            // SAFETY: the header was prepared and the device is done with it.
            unsafe {
              waveOutUnprepareHeader(handle, &mut buffer.hdr, hdr_size);
            }
            buffer.busy = false;
          }
          if !buffer.busy && stash.len() >= block_align as usize {
            let mut n = stash.len().min(chunk);
            n -= n % block_align as usize;
            buffer.data[..n].copy_from_slice(&stash[..n]);
            buffer.hdr.data = buffer.data.as_ptr() as *mut c_char;
            buffer.hdr.buffer_length = n as u32;
            buffer.hdr.flags = 0;
            // SAFETY: `buffer.data` is a stable allocation that lives until
            // this thread closes the device below.
            let wrote = unsafe {
              waveOutPrepareHeader(handle, &mut buffer.hdr, hdr_size) == 0
                && waveOutWrite(handle, &mut buffer.hdr, hdr_size) == 0
            };
            if wrote {
              buffer.busy = true;
              stash.drain(..n);
            }
          }
        }

        if stop {
          break;
        }
        std::thread::sleep(Duration::from_millis(4));
      }

      // SAFETY: teardown on the owning thread; every prepared header is
      // released after the device stopped reading it.
      unsafe {
        waveOutReset(handle);
        for buffer in buffers.iter_mut() {
          if buffer.busy {
            waveOutUnprepareHeader(handle, &mut buffer.hdr, hdr_size);
          }
        }
        waveOutClose(handle);
      }
    })
  }

  /// Scale interleaved S16 samples by `gain / 65535`.
  fn apply_gain(pcm: &mut [u8], gain: u32) {
    for sample in pcm.as_chunks_mut::<2>().0 {
      let value = i16::from_le_bytes(*sample) as i32;
      let scaled = (value * gain as i32 / 65_535).clamp(i16::MIN as i32, i16::MAX as i32);
      *sample = (scaled as i16).to_le_bytes();
    }
  }
}
