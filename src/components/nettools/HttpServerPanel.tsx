import { useCallback, useEffect, useState } from 'react'
import { open } from '@tauri-apps/plugin-dialog'
import { open as openUrl } from '@tauri-apps/plugin-shell'
import { useI18n } from '../../i18n'
import {
  httpGenerateCert,
  httpServerStatus,
  localIpAddresses,
  startHttpServer,
  stopHttpServer,
} from '../../commands'
import type { AppServerStatus } from '../../types'
import PathField from './PathField'
import { usePathHistory, type PathHistory } from './pathHistory'
import { useServerSettings, useShowVirtualIps } from './serverSettings'
import { parsePort } from './util'

/** Tools panel: start/stop the built-in HTTP(S) file server. */
export default function HttpServerPanel() {
  const { t } = useI18n()
  const root = usePathHistory('http.root')
  const cert = usePathHistory('http.cert')
  const key = usePathHistory('http.key')
  const [cfg, updateCfg] = useServerSettings('http')
  const { port, readOnly, requireAuth, token, enableTls, maxUpload } = cfg
  const [status, setStatus] = useState<AppServerStatus | null>(null)
  const [showVirtual, setShowVirtual] = useShowVirtualIps()
  const [ips, setIps] = useState<string[]>([])
  const [virtualIps, setVirtualIps] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [certNote, setCertNote] = useState('')

  const refresh = useCallback(async () => {
    try {
      setStatus(await httpServerStatus())
    } catch {
      // best-effort
    }
  }, [])

  useEffect(() => {
    void refresh()
    const id = window.setInterval(() => void refresh(), 2000)
    return () => window.clearInterval(id)
  }, [refresh])

  useEffect(() => {
    let active = true
    void Promise.all([
      localIpAddresses(false),
      showVirtual ? localIpAddresses(true) : Promise.resolve([]),
    ])
      .then(([real, all]) => {
        if (!active) return
        const physical = Array.isArray(real) ? real : []
        const virtual = showVirtual
          ? (Array.isArray(all) ? all : []).filter((ip) => !physical.includes(ip))
          : []
        setIps(showVirtual ? [...physical, ...virtual] : physical)
        setVirtualIps(virtual)
      })
      .catch(() => {
        // best-effort
      })
    return () => {
      active = false
    }
  }, [showVirtual])

  const pickDir = async () => {
    try {
      const picked = await open({ directory: true, multiple: false, title: t('ntRootDir') })
      if (typeof picked === 'string') {
        root.setValue(picked)
        root.remember(picked)
      }
    } catch {
      // dialog dismissed
    }
  }

  const pickFile = (field: PathHistory) => async () => {
    try {
      const picked = await open({ multiple: false })
      if (typeof picked === 'string') {
        field.setValue(picked)
        field.remember(picked)
      }
    } catch {
      // dialog dismissed
    }
  }

  const start = async () => {
    if (!root.value.trim()) {
      setError(t('ntFillAll'))
      return
    }
    setBusy(true)
    setError('')
    try {
      const st = await startHttpServer({
        rootDir: root.value.trim(),
        port: parsePort(port, 8080),
        readOnly,
        requireAuth,
        token: requireAuth ? token || undefined : undefined,
        enableTls,
        certPath: enableTls ? cert.value.trim() || undefined : undefined,
        keyPath: enableTls ? key.value.trim() || undefined : undefined,
        maxUploadSize: Math.max(1, Math.round(Number(maxUpload) || 256)) * 1024 * 1024,
      })
      setStatus(st)
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  const stop = async () => {
    setBusy(true)
    setError('')
    try {
      await stopHttpServer()
      setStatus(null)
      await refresh()
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  const genCert = async () => {
    setBusy(true)
    setError('')
    setCertNote('')
    try {
      const r = await httpGenerateCert()
      cert.setValue(r.certPath)
      cert.remember(r.certPath)
      key.setValue(r.keyPath)
      key.remember(r.keyPath)
      setCertNote(t('ntGenCertOk'))
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  const launch = (url: string) => {
    void openUrl(url).catch(() => {
      window.open(url, '_blank', 'noopener,noreferrer')
    })
  }

  const running = !!status?.running
  const scheme = status?.kind === 'https' ? 'https' : 'http'
  const tokenQuery = running && requireAuth && token ? `?token=${encodeURIComponent(token)}` : ''
  const accessEntries = running
    ? [
        { url: `${scheme}://localhost:${status!.port}${tokenQuery}`, virtual: false },
        ...ips.map((ip) => ({
          url: `${scheme}://${ip}:${status!.port}${tokenQuery}`,
          virtual: virtualIps.includes(ip),
        })),
      ]
    : []

  return (
    <div className="nt-card">
      <div className="nt-card-title">{t('netToolHttpServer')}</div>
      {running ? (
        <div className="nt-status">
          <span className="nt-dot on" />
          {t('ntRunning', { port: status!.port })}
        </div>
      ) : (
        <div className="nt-status">
          <span className="nt-dot off" />
          {t('ntStopped')}
        </div>
      )}
      <div className="nt-field check">
        <label>
          <input
            type="checkbox"
            className="nt-check"
            checked={showVirtual}
            onChange={(e) => setShowVirtual(e.target.checked)}
          />
          {t('ntShowVirtualIps')}
        </label>
      </div>
      {running ? (
        <div className="nt-access">
          <div className="nt-access-title">{t('ntAccessUrls')}</div>
          {accessEntries.map(({ url, virtual }) => (
            <div className="nt-access-row" key={url}>
              <span className="nt-access-url nt-mono" title={url}>
                {url}
              </span>
              {virtual && <span className="nt-virtual-tag">{t('ntVirtual')}</span>}
              <button className="nt-btn nt-btn-sm" onClick={() => launch(url)}>
                {t('ntOpen')}
              </button>
            </div>
          ))}
          <div className="nt-note">{t('ntAccessNote')}</div>
        </div>
      ) : (
        <div className="nt-note">
          {t('ntLocalIps')}:{' '}
          {ips.length
            ? ips
                .map((ip) => (virtualIps.includes(ip) ? `${ip} (${t('ntVirtual')})` : ip))
                .join(', ')
            : t('ntNoLocalIp')}
        </div>
      )}
      <PathField
        id="http-root"
        label={t('ntRootDir')}
        state={root}
        placeholder="C:\\share"
        disabled={running}
        onBrowse={pickDir}
      />
      <div className="nt-field">
        <label htmlFor="http-port">{t('ntPort')}</label>
        <input
          id="http-port"
          className="nt-input"
          type="number"
          value={port}
          onChange={(e) => updateCfg({ port: e.target.value })}
          disabled={running}
        />
      </div>
      <div className="nt-field check">
        <label>
          <input
            type="checkbox"
            className="nt-check"
            checked={readOnly}
            disabled={running}
            onChange={(e) => updateCfg({ readOnly: e.target.checked })}
          />
          {t('ntReadOnly')}
        </label>
      </div>
      <div className="nt-field check">
        <label>
          <input
            type="checkbox"
            className="nt-check"
            checked={requireAuth}
            disabled={running}
            onChange={(e) => updateCfg({ requireAuth: e.target.checked })}
          />
          {t('ntRequireAuth')}
        </label>
      </div>
      {requireAuth && (
        <div className="nt-field">
          <label htmlFor="http-token">{t('ntToken')}</label>
          <input
            id="http-token"
            className="nt-input"
            value={token}
            onChange={(e) => updateCfg({ token: e.target.value })}
            disabled={running}
          />
        </div>
      )}
      <div className="nt-field">
        <label htmlFor="http-max">{t('ntMaxUpload')}</label>
        <input
          id="http-max"
          className="nt-input"
          type="number"
          min={1}
          value={maxUpload}
          onChange={(e) => updateCfg({ maxUpload: e.target.value })}
          disabled={running || readOnly}
        />
      </div>
      <div className="nt-field check">
        <label>
          <input
            type="checkbox"
            className="nt-check"
            checked={enableTls}
            disabled={running}
            onChange={(e) => updateCfg({ enableTls: e.target.checked })}
          />
          {t('ntEnableTls')}
        </label>
      </div>
      {enableTls && (
        <>
          <PathField
            id="http-cert"
            label={t('ntCertPath')}
            state={cert}
            placeholder="cert.pem"
            disabled={running}
            onBrowse={pickFile(cert)}
          />
          <PathField
            id="http-key"
            label={t('ntKeyPath')}
            state={key}
            placeholder="key.pem"
            disabled={running}
            onBrowse={pickFile(key)}
          />
          <div className="nt-actions">
            <button className="nt-btn" onClick={genCert} disabled={busy || running}>
              {t('ntGenCert')}
            </button>
            {certNote && <span className="nt-note">{certNote}</span>}
          </div>
        </>
      )}
      <div className="nt-note">{t('ntTlsNote')}</div>
      <div className="nt-actions">
        {!running && (
          <button className="nt-btn nt-btn-primary" onClick={start} disabled={busy}>
            {t('ntStart')}
          </button>
        )}
        {running && (
          <button className="nt-btn nt-btn-danger" onClick={stop} disabled={busy}>
            {t('ntStop')}
          </button>
        )}
        {busy && <span className="nt-note">{t('loading')}</span>}
      </div>
      {error && <div className="nt-error">{error}</div>}
    </div>
  )
}
