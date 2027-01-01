// Persist the built-in servers' non-secret settings across app restarts.
// Paths already live in usePathHistory under the same prefix. The user can
// turn persistence off; the toggle itself is always remembered. HTTP tokens
// and FTP passwords stay in memory only and are stripped before any write.
import { useCallback, useEffect, useState } from 'react'

const STORAGE_KEY = 'wrolp-nettools-server-settings'
const SAVE_FLAG_KEY = 'wrolp-nettools-save-config'
const VIRTUAL_FLAG_KEY = 'wrolp-nettools-show-virtual-ips'
const CLEARED_EVENT = 'wrolp-nettools-config-cleared'

export interface HttpServerSettings {
  port: string
  readOnly: boolean
  requireAuth: boolean
  token: string
  enableTls: boolean
  maxUpload: string
}

export interface FtpServerSettings {
  port: string
  readOnly: boolean
  anonymous: boolean
  username: string
  password: string
}

export interface TftpServerSettings {
  port: string
  bindIp: string
}

interface ServerSettings {
  http: HttpServerSettings
  ftp: FtpServerSettings
  tftp: TftpServerSettings
}

const DEFAULTS: ServerSettings = {
  http: {
    port: '8080',
    readOnly: true,
    requireAuth: true,
    token: '',
    enableTls: false,
    maxUpload: '256',
  },
  ftp: {
    port: '2121',
    readOnly: true,
    anonymous: true,
    username: '',
    password: '',
  },
  tftp: {
    port: '69',
    bindIp: '',
  },
}

function newServerToken(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID().replace(/-/g, '')
    }
  } catch {
    // Fall through to the non-crypto fallback below.
  }
  return Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('')
}

function withSessionDefaults(settings: ServerSettings): ServerSettings {
  return {
    ...settings,
    http: { ...settings.http, token: settings.http.token || newServerToken() },
  }
}

function withoutSecrets(settings: ServerSettings): ServerSettings {
  return {
    ...settings,
    http: { ...settings.http, token: '' },
    ftp: { ...settings.ftp, password: '' },
  }
}

/** Whether server settings should be persisted (default: yes). */
export function getSaveServerConfig(): boolean {
  try {
    return localStorage.getItem(SAVE_FLAG_KEY) !== '0'
  } catch {
    return true
  }
}

/** Toggle persistence. Turning it off also clears previously saved settings. */
export function setSaveServerConfig(enabled: boolean): void {
  try {
    if (enabled) {
      localStorage.setItem(SAVE_FLAG_KEY, '1')
    } else {
      localStorage.setItem(SAVE_FLAG_KEY, '0')
      localStorage.removeItem(STORAGE_KEY)
      localStorage.removeItem(VIRTUAL_FLAG_KEY)
    }
  } catch {
    // storage disabled / full
  }
}

/** React state for the "remember server settings" toggle. */
export function useSaveServerConfig() {
  const [enabled, setEnabled] = useState(getSaveServerConfig)
  const update = useCallback((value: boolean) => {
    setSaveServerConfig(value)
    setEnabled(value)
    if (!value) window.dispatchEvent(new Event(CLEARED_EVENT))
  }, [])
  return [enabled, update] as const
}

/** React state for the "show virtual adapter IPs" toggle. */
export function useShowVirtualIps() {
  const [show, setShow] = useState(() => {
    try {
      return getSaveServerConfig() && localStorage.getItem(VIRTUAL_FLAG_KEY) === '1'
    } catch {
      return false
    }
  })
  useEffect(() => {
    const reset = () => setShow(false)
    window.addEventListener(CLEARED_EVENT, reset)
    return () => window.removeEventListener(CLEARED_EVENT, reset)
  }, [])
  const update = useCallback((value: boolean) => {
    setShow(value)
    try {
      if (value) localStorage.setItem(VIRTUAL_FLAG_KEY, '1')
      else localStorage.removeItem(VIRTUAL_FLAG_KEY)
    } catch {
      // storage disabled / full
    }
  }, [])
  return [show, update] as const
}

function load(): ServerSettings {
  if (!getSaveServerConfig()) return DEFAULTS
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return DEFAULTS
    const saved = JSON.parse(raw) as Partial<Record<keyof ServerSettings, Record<string, unknown>>>
    const merge = <K extends keyof ServerSettings>(key: K): ServerSettings[K] => {
      const section = saved[key]
      const base = DEFAULTS[key] as unknown as Record<string, unknown>
      const out: Record<string, unknown> = { ...base }
      if (section && typeof section === 'object') {
        for (const field of Object.keys(base)) {
          const v = section[field]
          if (typeof v === typeof base[field]) out[field] = v
        }
      }
      return out as unknown as ServerSettings[K]
    }
    const cleaned: ServerSettings = {
      http: { ...merge('http'), token: '' },
      ftp: { ...merge('ftp'), password: '' },
      tftp: merge('tftp'),
    }
    const hadSavedSecrets =
      (!!saved.http && Object.prototype.hasOwnProperty.call(saved.http, 'token')) ||
      (!!saved.ftp && Object.prototype.hasOwnProperty.call(saved.ftp, 'password'))
    if (hadSavedSecrets) {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(cleaned))
      } catch {
        // storage disabled / full — the in-memory state is still clean
      }
    }
    return cleaned
  } catch {
    return DEFAULTS
  }
}

/** Read one server's settings; persist non-secret patches when saving is enabled. */
export function useServerSettings<K extends keyof ServerSettings>(section: K) {
  const [all, setAll] = useState<ServerSettings>(() => withSessionDefaults(load()))
  useEffect(() => {
    const reset = () => setAll(withSessionDefaults(load()))
    window.addEventListener(CLEARED_EVENT, reset)
    return () => window.removeEventListener(CLEARED_EVENT, reset)
  }, [])
  const update = useCallback(
    (patch: Partial<ServerSettings[K]>) => {
      setAll((prev) => {
        const next = { ...prev, [section]: { ...prev[section], ...patch } }
        if (getSaveServerConfig()) {
          try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(withoutSecrets(next)))
          } catch {
            // storage disabled / full — keep the in-memory value for this session
          }
        }
        return next
      })
    },
    [section],
  )
  return [all[section], update] as const
}
