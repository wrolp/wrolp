// ZMODEM transfer preferences (localStorage, like editorPrefs / pasteGuard).
// Not part of the AI appearance registry: the download directory is a local
// filesystem path and must never be exposed to the AI settings tool.

export interface ModemPrefs {
  autoReceive: boolean
  downloadDir: string | null
  /** Remote command injected before an upload (e.g. `rz -be`). */
  sendCommand: string | null
}

const KEY = 'wrolp-modem-prefs'
const DEFAULT: ModemPrefs = { autoReceive: true, downloadDir: null, sendCommand: null }

let prefs: ModemPrefs = load()
const listeners = new Set<() => void>()

function load(): ModemPrefs {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return { ...DEFAULT }
    const parsed = JSON.parse(raw) as Partial<ModemPrefs>
    return {
      autoReceive:
        typeof parsed.autoReceive === 'boolean' ? parsed.autoReceive : DEFAULT.autoReceive,
      downloadDir:
        typeof parsed.downloadDir === 'string' && parsed.downloadDir ? parsed.downloadDir : null,
      sendCommand:
        typeof parsed.sendCommand === 'string' && parsed.sendCommand ? parsed.sendCommand : null,
    }
  } catch {
    return { ...DEFAULT }
  }
}

function emit() {
  for (const listener of listeners) listener()
}

export function getModemPrefs(): ModemPrefs {
  return prefs
}

export function saveModemPrefs(next: Partial<ModemPrefs>) {
  prefs = { ...prefs, ...next }
  try {
    localStorage.setItem(KEY, JSON.stringify(prefs))
  } catch {
    // storage unavailable — keep in-memory value
  }
  emit()
}

export function subscribeModemPrefs(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
