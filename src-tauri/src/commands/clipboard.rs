//! Host clipboard access for the remote-display consoles.
//!
//! Two things live here:
//!
//! - a text reader, because the WebView's `navigator.clipboard.readText()` is
//!   permission-gated and WebView2 can deny it without any prompt or error
//!   reaching the page — which turned "paste into the VM" into a silent no-op
//!   (the Ctrl+V scancode still reached the guest, so it looked like the remote
//!   shortcut ran and simply found nothing);
//! - a cheap change counter, so the SPICE session can announce the host
//!   clipboard to the guest *before* the keystroke instead of racing it;
//! - a writer, for the other direction: text the guest copies lands here.

use std::sync::atomic::{AtomicU32, Ordering};

/// Settings → Security: turn clipboard sync for the remote consoles (VNC and
/// SPICE) on or off.
///
/// Sessions hold a clone of the `AtomicBool` and read it live on every push /
/// incoming clipboard message, so the switch applies to already-open consoles
/// without reconnecting. Explicit paste actions (`spice_paste_text`, the
/// canvas paste button) are user intent and stay available either way.
#[tauri::command]
pub fn set_console_clipboard_sync(
  state: tauri::State<'_, crate::ssh_session::AppState>,
  enabled: bool,
) -> Result<(), String> {
  state
    .console_clipboard_sync
    .store(enabled, Ordering::Relaxed);
  Ok(())
}

/// Settings → Security: one direction of the console clipboard switch.
/// `in` gates remote → host writes, `out` gates host → remote pushes. Both are
/// still subordinate to [`set_console_clipboard_sync`].
#[tauri::command]
pub fn set_console_clipboard_direction(
  state: tauri::State<'_, crate::ssh_session::AppState>,
  direction: String,
  enabled: bool,
) -> Result<(), String> {
  match direction.as_str() {
    "in" => state.console_clipboard_in.store(enabled, Ordering::Relaxed),
    "out" => state
      .console_clipboard_out
      .store(enabled, Ordering::Relaxed),
    other => return Err(format!("Unknown clipboard direction '{other}'")),
  }
  Ok(())
}

/// Sequence number of a clipboard this crate wrote itself (guest → host).
///
/// The host → guest watcher must not announce it back: the text would bounce
/// between the two sides forever.
static SUPPRESS_SYNC: AtomicU32 = AtomicU32::new(0);

/// True when `seq` is the clipboard this crate just wrote from the guest, i.e.
/// the host → guest watcher should skip this change.
pub(crate) fn is_suppressed(seq: u32) -> bool {
  SUPPRESS_SYNC.load(Ordering::Relaxed) == seq
}

/// Read the host clipboard as text.
///
/// Returns an empty string when the clipboard holds no text at all — that is a
/// normal state, not an error. Errors only when the clipboard itself cannot be
/// opened (another process holding it past the retry window).
#[tauri::command]
pub fn read_clipboard_text() -> Result<String, String> {
  read_text_blocking()
}

/// The same read, callable from backend tasks (`#[tauri::command]` wrappers are
/// not usable as plain functions from an async task without the macro's glue).
pub(crate) fn read_text_blocking() -> Result<String, String> {
  #[cfg(target_os = "windows")]
  {
    windows_clipboard::read_text()
  }
  #[cfg(not(target_os = "windows"))]
  {
    // Callers fall back to `navigator.clipboard` when this errors.
    Err("host clipboard reads are only implemented on Windows".to_string())
  }
}

/// Identifier of the current clipboard contents, changing on every write by any
/// process. `0` when the platform has no such counter.
///
/// Polling this is how a SPICE session notices a new host clipboard without
/// reading the text on every tick (and without the guest ever seeing a grab
/// that arrives after its paste request).
pub(crate) fn sequence_number() -> u32 {
  #[cfg(target_os = "windows")]
  {
    // SAFETY: no arguments, no handles retained.
    unsafe { windows::Win32::System::DataExchange::GetClipboardSequenceNumber() }
  }
  #[cfg(not(target_os = "windows"))]
  {
    0
  }
}

/// Replace the host clipboard with `text` (guest → host).
///
/// Blocking: callers run it on a blocking thread. The new sequence number is
/// remembered so [`is_suppressed`] keeps the host → guest watcher quiet.
pub(crate) fn write_text_blocking(text: &str) -> Result<(), String> {
  #[cfg(target_os = "windows")]
  {
    windows_clipboard::write_text(text)?;
    SUPPRESS_SYNC.store(sequence_number(), Ordering::Relaxed);
    Ok(())
  }
  #[cfg(not(target_os = "windows"))]
  {
    Err("host clipboard writes are only implemented on Windows".to_string())
  }
}

#[cfg(target_os = "windows")]
mod windows_clipboard {
  use windows::Win32::Foundation::{HANDLE, HGLOBAL};
  use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard,
    SetClipboardData,
  };
  use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
  use windows::Win32::System::Ole::CF_UNICODETEXT;

  /// Open the clipboard with a few retries before giving up.
  ///
  /// The clipboard is a single process-wide resource; another application
  /// briefly holding it (a clipboard manager, a browser copy) makes
  /// `OpenClipboard` fail, and a paste that silently does nothing is exactly
  /// the symptom this module exists to remove.
  fn open_with_retry() -> Result<(), String> {
    let mut last = String::new();
    for attempt in 0..5 {
      // SAFETY: no handle is retained; the window argument is optional.
      match unsafe { OpenClipboard(None) } {
        Ok(()) => return Ok(()),
        Err(e) => {
          last = format!("{e}");
          std::thread::sleep(std::time::Duration::from_millis(20 * (attempt + 1)));
        }
      }
    }
    Err(format!("open clipboard failed: {last}"))
  }

  pub fn read_text() -> Result<String, String> {
    open_with_retry()?;
    // SAFETY: the clipboard is open here and is always closed again, including
    // on the error paths; the locked handle never escapes this function.
    let text = unsafe { read_open_clipboard() };
    // SAFETY: paired with the successful `OpenClipboard` above.
    unsafe {
      let _ = CloseClipboard();
    }
    text
  }

  /// Replace the clipboard contents with `text` as CF_UNICODETEXT.
  pub fn write_text(text: &str) -> Result<(), String> {
    let wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
    let bytes = wide.len() * std::mem::size_of::<u16>();
    open_with_retry()?;
    // SAFETY: the clipboard is open; every path below ends at `CloseClipboard`.
    // On success the system takes ownership of the HGLOBAL, so it must not be
    // freed here.
    let result = unsafe {
      EmptyClipboard()
        .map_err(|e| format!("empty clipboard failed: {e}"))
        .and_then(|()| {
          let block = GlobalAlloc(GMEM_MOVEABLE, bytes)
            .map_err(|e| format!("clipboard allocation failed: {e}"))?;
          let dst = GlobalLock(block) as *mut u16;
          if dst.is_null() {
            return Err("clipboard lock failed".to_string());
          }
          std::ptr::copy_nonoverlapping(wide.as_ptr(), dst, wide.len());
          let _ = GlobalUnlock(block);
          SetClipboardData(CF_UNICODETEXT.0 as u32, Some(HANDLE(block.0)))
            .map(|_| ())
            .map_err(|e| format!("set clipboard data failed: {e}"))
        })
    };
    // SAFETY: paired with the successful `OpenClipboard` above.
    unsafe {
      let _ = CloseClipboard();
    }
    result
  }

  unsafe fn read_open_clipboard() -> Result<String, String> {
    let format = CF_UNICODETEXT.0 as u32;
    // No text on the clipboard (only files / an image) — not an error.
    if IsClipboardFormatAvailable(format).is_err() {
      return Ok(String::new());
    }
    let handle = GetClipboardData(format).map_err(|e| format!("clipboard has no text: {e}"))?;
    if handle.0.is_null() {
      return Ok(String::new());
    }
    let block = HGLOBAL(handle.0);
    let ptr = GlobalLock(block) as *const u16;
    if ptr.is_null() {
      return Ok(String::new());
    }
    // CF_UNICODETEXT is NUL-terminated UTF-16; the allocation may be larger.
    let mut len = 0usize;
    while *ptr.add(len) != 0 {
      len += 1;
    }
    let text = String::from_utf16_lossy(std::slice::from_raw_parts(ptr, len));
    let _ = GlobalUnlock(block);
    Ok(text)
  }
}
