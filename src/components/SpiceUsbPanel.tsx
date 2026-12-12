import { useCallback, useEffect, useState } from 'react'
import { spiceUsbAttach, spiceUsbDetach, spiceUsbList, spiceUsbState } from '../commands'
import { useI18n } from '../i18n'
import type { TranslationKey } from '../i18n/en'
import type { SpiceUsbDevice, SpiceUsbSnapshot } from '../types'
import { OverlayScroll } from './OverlayScroll'

interface Props {
  tabId: number
  onClose: () => void
  /** Distance from the canvas top. A pane header above the canvas needs only a
   *  few pixels; a float window's overlay toolbar sits inside it, so the panel
   *  clears that toolbar instead. */
  offsetTop?: number
}

const hex = (value: number) => value.toString(16).padStart(4, '0')

// USB interface classes worth naming in the picker (the rest stay unlabelled).
const CLASS_KEYS: Record<number, TranslationKey> = {
  1: 'spiceUsbClassAudio',
  2: 'spiceUsbClassComm',
  3: 'spiceUsbClassHid',
  6: 'spiceUsbClassImage',
  7: 'spiceUsbClassPrinter',
  8: 'spiceUsbClassStorage',
  10: 'spiceUsbClassCdc',
  11: 'spiceUsbClassSmartcard',
  14: 'spiceUsbClassVideo',
  224: 'spiceUsbClassWireless',
  239: 'spiceUsbClassMisc',
  255: 'spiceUsbClassVendor',
}

/** Product name, else Windows' device name, else the manufacturer. */
function deviceTitle(device: SpiceUsbDevice): string {
  return device.product || device.friendlyName || device.manufacturer || 'USB device'
}

function deviceDetails(device: SpiceUsbDevice, t: (key: TranslationKey) => string): string[] {
  const parts = [
    `${hex(device.vendorId)}:${hex(device.productId)}`,
    `bus ${device.bus} addr ${device.address}`,
    device.speed,
  ]
  if (device.manufacturer && device.manufacturer !== deviceTitle(device)) {
    parts.push(device.manufacturer)
  }
  if (device.serial) parts.push(`SN ${device.serial}`)
  const codes = device.interfaceClasses?.length ? device.interfaceClasses : [device.classCode]
  const labels: string[] = []
  for (const code of codes) {
    const key = CLASS_KEYS[code]
    if (!key) continue
    const label = t(key)
    if (!labels.includes(label)) labels.push(label)
  }
  if (labels.length > 0) parts.push(labels.slice(0, 3).join(' / '))
  return parts
}

function deviceName(device: SpiceUsbDevice): string {
  return `${deviceTitle(device)} (${hex(device.vendorId)}:${hex(device.productId)})`
}

const buttonStyle = {
  padding: '2px 8px',
  fontSize: 11,
  color: '#ddd',
  background: 'rgba(255,255,255,0.08)',
  border: '1px solid rgba(255,255,255,0.18)',
  borderRadius: 4,
  cursor: 'pointer',
  whiteSpace: 'nowrap' as const,
}

/**
 * Host USB devices for SPICE redirection. The backend owns the usbredir
 * channel and libusb; this panel only lists, attaches and detaches. It polls
 * the redirect state because attach errors surface asynchronously (the device
 * may refuse to open until a WinUSB driver is bound).
 */
export function SpiceUsbPanel({ tabId, onClose, offsetTop = 44 }: Props) {
  const { t } = useI18n()
  const [snapshot, setSnapshot] = useState<SpiceUsbSnapshot | null>(null)
  const [devices, setDevices] = useState<SpiceUsbDevice[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const refresh = useCallback(async () => {
    try {
      setSnapshot(await spiceUsbState(tabId))
    } catch (e) {
      setError(String(e))
    }
  }, [tabId])

  const loadDevices = useCallback(async () => {
    setBusy(true)
    try {
      setDevices(await spiceUsbList())
      setError(null)
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
    void loadDevices()
  }, [refresh, loadDevices])

  useEffect(() => {
    const id = window.setInterval(() => void refresh(), 2000)
    return () => window.clearInterval(id)
  }, [refresh])

  const attach = async (device: SpiceUsbDevice) => {
    setError(null)
    try {
      await spiceUsbAttach(tabId, device.bus, device.address)
    } catch (e) {
      setError(String(e))
    }
    void refresh()
  }

  const detach = async () => {
    setError(null)
    try {
      await spiceUsbDetach(tabId)
    } catch (e) {
      setError(String(e))
    }
    void refresh()
  }

  const available = snapshot?.available === true
  const attached = snapshot?.device ?? null
  const failure = error ?? snapshot?.error ?? null

  return (
    <div
      className="spice-usb-panel"
      onMouseDown={(e) => e.stopPropagation()}
      style={{
        position: 'absolute',
        top: offsetTop,
        right: 8,
        width: 340,
        maxWidth: '92%',
        zIndex: 4,
        padding: 10,
        color: '#ddd',
        fontSize: 12,
        background: 'rgba(24,24,24,0.97)',
        border: '1px solid rgba(255,255,255,0.18)',
        borderRadius: 6,
        boxShadow: '0 8px 24px rgba(0,0,0,0.5)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span style={{ fontWeight: 600 }}>{t('spiceUsbTitle')}</span>
        <span style={{ flex: 1 }} />
        <button
          type="button"
          style={buttonStyle}
          onClick={() => void loadDevices()}
          disabled={busy}
        >
          {t('spiceUsbRefresh')}
        </button>
        <button type="button" style={buttonStyle} onClick={onClose}>
          {t('spiceUsbClose')}
        </button>
      </div>

      {!available && (
        <div style={{ marginTop: 8, color: '#e6bcbc', lineHeight: 1.5 }}>
          {t('spiceUsbUnavailable')}
        </div>
      )}

      {attached && (
        <div
          style={{
            marginTop: 8,
            padding: '6px 8px',
            borderRadius: 4,
            background: 'rgba(70,120,70,0.25)',
            border: '1px solid rgba(120,200,120,0.35)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ flex: 1 }}>
              {t('spiceUsbAttached')}: {deviceName(attached)}
            </span>
            <button type="button" style={buttonStyle} onClick={() => void detach()}>
              {t('spiceUsbDisconnect')}
            </button>
          </div>
        </div>
      )}

      {failure && <div style={{ marginTop: 8, color: '#e6bcbc', lineHeight: 1.5 }}>{failure}</div>}

      {available && (
        <OverlayScroll className="spice-usb-list">
          {devices.length === 0 && !busy && (
            <div style={{ opacity: 0.7 }}>{t('spiceUsbEmpty')}</div>
          )}
          {devices.map((device) => (
            <div
              key={`${device.bus}:${device.address}`}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                // Right gutter for the overlay thumb.
                padding: '4px 10px 4px 0',
                borderBottom: '1px solid rgba(255,255,255,0.06)',
              }}
            >
              <span style={{ flex: 1, minWidth: 0 }}>
                <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {deviceTitle(device)}
                </div>
                <div style={{ opacity: 0.65, fontSize: 11, lineHeight: 1.35 }}>
                  {deviceDetails(device, t).join(' · ')}
                </div>
              </span>
              <button type="button" style={buttonStyle} onClick={() => void attach(device)}>
                {t('spiceUsbConnect')}
              </button>
            </div>
          ))}
          {devices.length > 0 && (
            <div style={{ marginTop: 6, paddingRight: 10, opacity: 0.6, lineHeight: 1.5 }}>
              {t('spiceUsbNeedsDriver')}
            </div>
          )}
        </OverlayScroll>
      )}
    </div>
  )
}
