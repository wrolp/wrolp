import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { v4 as uuidv4 } from 'uuid'
import type { ConnectionConfig, IcmpScanResult, ScanResult } from '../types'
import { icmpScan, scanNetwork, saveConnection, udpScan } from '../commands'
import { useI18n } from '../i18n'
import { Icon } from './Icon'
import { groupDisplayPath, joinGroupPath } from '../lib/connectionTree'

interface NetworkScanPanelProps {
  /** Groups offered by the group dropdown. */
  existingGroups?: string[]
  /** Called after at least one connection was saved (refreshes the nav list). */
  onSaved: () => void
}

type ScanMethod = 'tcp' | 'udp' | 'icmp'
/** Protocol saved with an added connection (`ConnectionConfig.kind`). */
type ScanProtocol = 'ssh' | 'telnet' | 'vnc' | 'spice'

const resultKey = (r: ScanResult) => `${r.ip}:${r.port}`

/** Merge `incoming` into `prev`, replacing rows with the same `ip:port`. */
function upsertResults(prev: ScanResult[], incoming: ScanResult[]): ScanResult[] {
  if (incoming.length === 0) return prev
  const map = new Map(prev.map((r) => [resultKey(r), r]))
  for (const r of incoming) map.set(resultKey(r), r)
  return Array.from(map.values())
}

/** Merge ICMP rows, replacing rows with the same `ip`. */
function upsertIcmpResults(prev: IcmpScanResult[], incoming: IcmpScanResult[]): IcmpScanResult[] {
  if (incoming.length === 0) return prev
  const map = new Map(prev.map((r) => [r.ip, r]))
  for (const r of incoming) map.set(r.ip, r)
  return Array.from(map.values())
}

function parsePorts(text: string): number[] {
  const ports = text
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0 && n <= 65535)
  return Array.from(new Set(ports)).sort((a, b) => a - b)
}

/** Subnet scan, living in the inspector's Network tab.
 *
 * It used to be a modal, which is why the whole point of this one is that the
 * terminal keeps working underneath it: the scan runs for as long as the CIDR
 * does, and its progress arrives as `scan-start` / `scan-progress` events the
 * panel listens for while the user carries on with the shell.
 *
 * Three methods share the panel: a TCP port scan (finds services, offers
 * adding them as connections), a UDP port scan (finds services that answer a
 * protocol-shaped probe; UDP offers no port to connect on, so those rows are
 * read-only) and an ICMP ping sweep (finds live hosts, also read-only). */
export const NetworkScanPanel: React.FC<NetworkScanPanelProps> = ({
  existingGroups = [],
  onSaved,
}) => {
  const { t } = useI18n()
  const [target, setTarget] = useState('')
  const [method, setMethod] = useState<ScanMethod>('tcp')
  // Defaults cover the protocols a result can be saved as: SSH / Telnet /
  // VNC / SPICE.
  const [portsText, setPortsText] = useState('22,23,5900,5930')
  // Kept apart from the TCP ports so switching methods does not overwrite the
  // user's list; the defaults target the probeable UDP services.
  const [udpPortsText, setUdpPortsText] = useState('53,123,161,69')
  const [group, setGroup] = useState('')
  const [groupMode, setGroupMode] = useState<'select' | 'new'>('select')
  const [timeoutMs, setTimeoutMs] = useState('600')
  const [concurrency, setConcurrency] = useState('200')
  const [showAdvanced, setShowAdvanced] = useState(false)

  const [scanning, setScanning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [results, setResults] = useState<ScanResult[]>([])
  const [udpResults, setUdpResults] = useState<ScanResult[]>([])
  const [icmpResults, setIcmpResults] = useState<IcmpScanResult[]>([])
  const [total, setTotal] = useState(0)
  const [done, setDone] = useState(0)
  const [added, setAdded] = useState<Set<string>>(new Set())
  // Per-row protocol overrides for the add action, keyed by `ip:port`. A row
  // starts on the protocol its banner implied — SSH for unknown services, as
  // before — and the value picked here is what gets saved as `kind`.
  const [protocols, setProtocols] = useState<Record<string, ScanProtocol>>({})

  // Lets the event listeners know whether a scan is active (events arriving
  // after a scan was closed/reset are ignored).
  const activeRef = useRef(false)

  useEffect(() => {
    const unlisteners: UnlistenFn[] = []
    let mounted = true
    const setup = async () => {
      unlisteners.push(
        await listen<{ total: number }>('scan-start', (e) => {
          if (mounted && activeRef.current) setTotal(e.payload.total)
        }),
      )
      unlisteners.push(
        // Batched (one event per ~100 ms of probes) so a big scan cannot flood
        // the WebView's Windows message queue.
        await listen<ScanResult[]>('scan-progress', (e) => {
          if (!mounted || !activeRef.current) return
          const batch = e.payload
          if (batch.length === 0) return
          setResults((prev) => upsertResults(prev, batch))
          setDone((d) => d + batch.length)
        }),
      )
      unlisteners.push(
        await listen<{ total: number }>('icmp-scan-start', (e) => {
          if (mounted && activeRef.current) setTotal(e.payload.total)
        }),
      )
      unlisteners.push(
        await listen<IcmpScanResult[]>('icmp-scan-progress', (e) => {
          if (!mounted || !activeRef.current) return
          const batch = e.payload
          if (batch.length === 0) return
          setIcmpResults((prev) => upsertIcmpResults(prev, batch))
          setDone((d) => d + batch.length)
        }),
      )
      unlisteners.push(
        await listen<{ total: number }>('udp-scan-start', (e) => {
          if (mounted && activeRef.current) setTotal(e.payload.total)
        }),
      )
      unlisteners.push(
        await listen<ScanResult[]>('udp-scan-progress', (e) => {
          if (!mounted || !activeRef.current) return
          const batch = e.payload
          if (batch.length === 0) return
          setUdpResults((prev) => upsertResults(prev, batch))
          setDone((d) => d + batch.length)
        }),
      )
    }
    void setup()
    return () => {
      mounted = false
      unlisteners.forEach((u) => u())
    }
  }, [])

  const openResults = useMemo(() => results.filter((r) => r.open), [results])
  const udpOpen = useMemo(() => udpResults.filter((r) => r.open), [udpResults])
  const aliveHosts = useMemo(() => icmpResults.filter((r) => r.alive), [icmpResults])

  /** Badge text for a result row's identified service. */
  const serviceLabel = (service: ScanResult['service']) => {
    switch (service) {
      case 'ssh':
        return t('serviceSsh')
      case 'telnet':
        return t('serviceTelnet')
      case 'vnc':
        return t('serviceVnc')
      case 'dns':
        return t('serviceDns')
      case 'ntp':
        return t('serviceNtp')
      case 'snmp':
        return t('serviceSnmp')
      case 'tftp':
        return t('serviceTftp')
      case 'mdns':
        return t('serviceMdns')
      case 'ssdp':
        return t('serviceSsdp')
      default:
        return t('serviceUnknown')
    }
  }

  const handleScan = async () => {
    if (scanning) return
    const trimmed = target.trim()
    if (!trimmed) {
      setError(t('scanTargetRequired'))
      return
    }
    const ports = parsePorts(method === 'udp' ? udpPortsText : portsText)
    if (method !== 'icmp' && ports.length === 0) {
      setError(t('scanPortsInvalid'))
      return
    }
    setError(null)
    setResults([])
    setUdpResults([])
    setIcmpResults([])
    setAdded(new Set())
    setProtocols({})
    setTotal(0)
    setDone(0)
    activeRef.current = true
    setScanning(true)
    try {
      if (method === 'icmp') {
        const all = await icmpScan({
          target: trimmed,
          timeoutMs: Number(timeoutMs) || 600,
          concurrency: Number(concurrency) || 200,
        })
        if (!activeRef.current) return // a newer scan took over
        setIcmpResults((prev) => upsertIcmpResults(prev, all))
        setDone(all.length)
        setTotal((prev) => prev || all.length)
      } else if (method === 'udp') {
        const all = await udpScan({
          target: trimmed,
          ports,
          timeoutMs: Number(timeoutMs) || 1000,
          concurrency: Number(concurrency) || 200,
        })
        if (!activeRef.current) return // a newer scan took over
        setUdpResults((prev) => upsertResults(prev, all))
        setDone(all.length)
        setTotal((prev) => prev || all.length)
      } else {
        const all = await scanNetwork({
          target: trimmed,
          ports,
          timeoutMs: Number(timeoutMs) || 600,
          concurrency: Number(concurrency) || 200,
        })
        if (!activeRef.current) return // a newer scan took over
        setResults((prev) => upsertResults(prev, all))
        setDone(all.length)
        setTotal((prev) => prev || all.length)
      }
    } catch (e) {
      if (activeRef.current) setError(t('scanErrorPrefix', { err: String(e) }))
    } finally {
      activeRef.current = false
      setScanning(false)
    }
  }

  /** Protocol the Add action will save for this row: the user's pick, or the
   * banner-implied default. */
  const protocolOf = (r: ScanResult): ScanProtocol =>
    protocols[resultKey(r)] ??
    (r.service === 'telnet' ? 'telnet' : r.service === 'vnc' ? 'vnc' : 'ssh')

  const buildConfig = useCallback(
    (r: ScanResult, kind: ScanProtocol): ConnectionConfig => ({
      id: uuidv4(),
      name: `${r.ip}:${r.port}`,
      host: r.ip,
      port: r.port,
      // Only SSH has a sensible default login to guess.
      username: kind === 'ssh' ? 'root' : '',
      kind,
      // The "new group" box is a name (a `/` in it belongs to the name); a
      // path picked from the dropdown is already canonical.
      group: groupMode === 'new' ? joinGroupPath(null, group) : group.trim() || undefined,
    }),
    [group, groupMode],
  )

  const handleAdd = async (r: ScanResult) => {
    try {
      await saveConnection(buildConfig(r, protocolOf(r)))
      setAdded((prev) => new Set(prev).add(resultKey(r)))
      onSaved()
    } catch (e) {
      setError(t('scanErrorPrefix', { err: String(e) }))
    }
  }

  const handleAddAll = async () => {
    const targets = openResults.filter((r) => !added.has(resultKey(r)))
    if (targets.length === 0) return
    let failed = false
    for (const r of targets) {
      try {
        await saveConnection(buildConfig(r, protocolOf(r)))
      } catch (e) {
        console.error('Failed to save connection:', e)
        failed = true
      }
    }
    if (!failed) setError(null)
    setAdded((prev) => {
      const next = new Set(prev)
      for (const r of targets) next.add(resultKey(r))
      return next
    })
    onSaved()
  }

  const percent = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0

  return (
    <div className="netscan-panel">
      <div className="netscan-form">
        <div className="netscan-form-row">
          <div className="form-group">
            <label htmlFor="netscan-method">{t('scanMethod')}</label>
            <select
              id="netscan-method"
              value={method}
              disabled={scanning}
              onChange={(e) => setMethod(e.target.value as ScanMethod)}
            >
              <option value="tcp">{t('scanMethodTcp')}</option>
              <option value="udp">{t('scanMethodUdp')}</option>
              <option value="icmp">{t('scanMethodIcmp')}</option>
            </select>
          </div>
          {method !== 'icmp' && (
            <div className="form-group">
              <label htmlFor="netscan-ports">{t('scanPorts')}</label>
              <input
                id="netscan-ports"
                value={method === 'udp' ? udpPortsText : portsText}
                onChange={(e) =>
                  method === 'udp' ? setUdpPortsText(e.target.value) : setPortsText(e.target.value)
                }
                placeholder={t('scanPortsPlaceholder')}
                spellCheck={false}
                autoComplete="off"
              />
            </div>
          )}
        </div>

        <div className="form-group">
          <label htmlFor="netscan-target">{t('scanTarget')}</label>
          {/* A textarea, not an input: one target per line, and the drag
              handle lets a multi-line list grow without pushing the form. */}
          <textarea
            id="netscan-target"
            value={target}
            onChange={(e) => setTarget(e.target.value)}
            placeholder={t('scanTargetPlaceholder')}
            spellCheck={false}
            autoComplete="off"
            rows={2}
          />
        </div>

        {method === 'tcp' && (
          <div className="netscan-form-row">
            <div className="form-group">
              <label htmlFor="netscan-group">{t('scanGroupOptional')}</label>
              <select
                id="netscan-group"
                value={groupMode === 'new' ? '__new__' : group}
                onChange={(e) => {
                  const v = e.target.value
                  if (v === '__new__') {
                    setGroupMode('new')
                    // A new group starts empty: keeping the previously selected
                    // name would silently re-create the group being left.
                    setGroup('')
                  } else {
                    setGroupMode('select')
                    setGroup(v)
                  }
                }}
              >
                <option value="">{t('noGroup')}</option>
                {existingGroups.map((g) => (
                  <option key={g} value={g}>
                    {groupDisplayPath(g)}
                  </option>
                ))}
                <option value="__new__">{t('newGroup')}</option>
              </select>
            </div>
          </div>
        )}

        {method === 'tcp' && groupMode === 'new' && (
          <div className="form-group">
            <label htmlFor="netscan-newgroup">{t('newGroup')}</label>
            <input
              id="netscan-newgroup"
              value={group}
              onChange={(e) => setGroup(e.target.value)}
              placeholder={t('newGroupName')}
              spellCheck={false}
              autoComplete="off"
            />
          </div>
        )}

        {showAdvanced && (
          <div className="netscan-form-row">
            <div className="form-group">
              <label htmlFor="netscan-timeout">{t('scanTimeout')}</label>
              <input
                id="netscan-timeout"
                type="number"
                min={50}
                max={10000}
                value={timeoutMs}
                onChange={(e) => setTimeoutMs(e.target.value)}
              />
            </div>
            <div className="form-group">
              <label htmlFor="netscan-concurrency">{t('scanConcurrency')}</label>
              <input
                id="netscan-concurrency"
                type="number"
                min={1}
                max={1000}
                value={concurrency}
                onChange={(e) => setConcurrency(e.target.value)}
              />
            </div>
          </div>
        )}

        <div className="scan-actions">
          <button className="btn-primary" disabled={scanning} onClick={() => void handleScan()}>
            {scanning ? t('scanning') : t('scanStart')}
          </button>
          {method === 'tcp' && (
            <button
              className="btn-secondary"
              disabled={scanning || openResults.length === 0}
              onClick={() => void handleAddAll()}
            >
              {t('scanAddAll')}
            </button>
          )}
          <button
            type="button"
            className="scan-advanced-toggle"
            aria-expanded={showAdvanced}
            onClick={() => setShowAdvanced((s) => !s)}
          >
            {showAdvanced ? t('hideAdvanced') : t('showAdvanced')}
          </button>
        </div>
        <div className="scan-hint">{t('scanHint')}</div>
        {method === 'icmp' && <div className="scan-hint">{t('scanIcmpHint')}</div>}
        {method === 'udp' && <div className="scan-hint">{t('scanUdpHint')}</div>}
      </div>

      {error && <div className="scan-error">{error}</div>}

      {scanning && (
        <div className="scan-progress">
          <span className="scan-spinner" />
          <span>{t('scanProgress', { done, total })}</span>
          <div className="scan-progress-bar">
            <div className="scan-progress-fill" style={{ width: `${percent}%` }} />
          </div>
        </div>
      )}

      <div className="scan-results">
        <div className="scan-results-title">
          {method === 'icmp' ? t('scanLiveHosts') : t('scanResults')}
          {(method === 'icmp'
            ? aliveHosts.length
            : method === 'udp'
              ? udpOpen.length
              : openResults.length) > 0 && (
            <span className="scan-results-count">
              {method === 'icmp'
                ? aliveHosts.length
                : method === 'udp'
                  ? udpOpen.length
                  : openResults.length}
            </span>
          )}
        </div>
        {method === 'icmp' ? (
          aliveHosts.length === 0 ? (
            <div className="scan-empty">{t('scanEmptyIcmp')}</div>
          ) : (
            <ul className="scan-list">
              {aliveHosts.map((r) => (
                <li key={r.ip} className="scan-item">
                  <div className="scan-item-head">
                    <span className="scan-dot" aria-hidden="true" />
                    <span className="scan-item-addr">{r.ip}</span>
                    <span className="scan-item-rtt">
                      {r.latencyMs != null ? `${r.latencyMs}ms` : '—'}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          )
        ) : method === 'udp' ? (
          udpOpen.length === 0 ? (
            <div className="scan-empty">{t('scanEmptyUdp')}</div>
          ) : (
            // Read-only rows, like the sweep: a UDP service has no port to
            // save as a connection (the app connects over SSH/Telnet only).
            <ul className="scan-list">
              {udpOpen.map((r) => (
                <li key={resultKey(r)} className="scan-item">
                  <div className="scan-item-head">
                    <span className="scan-dot" aria-hidden="true" />
                    <span className="scan-item-addr">
                      {r.ip}:{r.port}
                    </span>
                    <span className={`scan-service service-${r.service}`}>
                      {serviceLabel(r.service)}
                    </span>
                    <span className="scan-item-rtt">
                      {r.latencyMs != null ? `${r.latencyMs}ms` : '—'}
                    </span>
                  </div>
                  {r.banner && (
                    <div className="scan-banner" title={r.banner}>
                      {r.banner}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )
        ) : openResults.length === 0 ? (
          <div className="scan-empty">{t('scanEmpty')}</div>
        ) : (
          // A list, not the modal's seven-column table: at the column's default
          // width every cell would have ellipsised into uselessness. The address
          // gets the first line, the banner — the only field that needs room — a
          // second line of its own.
          <ul className="scan-list">
            {openResults.map((r) => {
              const key = resultKey(r)
              const isAdded = added.has(key)
              return (
                <li key={key} className="scan-item">
                  <div className="scan-item-head">
                    <span className="scan-dot" aria-hidden="true" />
                    <span className="scan-item-addr">
                      {r.ip}:{r.port}
                    </span>
                    <span className={`scan-service service-${r.service}`}>
                      {serviceLabel(r.service)}
                    </span>
                    <span className="scan-item-rtt">
                      {r.latencyMs !== undefined ? `${r.latencyMs}ms` : '—'}
                    </span>
                  </div>
                  {r.banner && (
                    <div className="scan-banner" title={r.banner}>
                      {r.banner}
                    </div>
                  )}
                  <div className="scan-item-foot">
                    <select
                      className="scan-protocol-select"
                      aria-label={t('scanSaveProtocol')}
                      title={t('scanSaveProtocol')}
                      value={protocolOf(r)}
                      disabled={isAdded}
                      onChange={(e) =>
                        setProtocols((prev) => ({
                          ...prev,
                          [key]: e.target.value as ScanProtocol,
                        }))
                      }
                    >
                      <option value="ssh">SSH</option>
                      <option value="telnet">Telnet</option>
                      <option value="vnc">VNC</option>
                      <option value="spice">SPICE</option>
                    </select>
                    {isAdded ? (
                      <span className="scan-added">
                        <Icon name="check" size={11} /> {t('scanAdded')}
                      </span>
                    ) : (
                      <button className="scan-add-btn" onClick={() => void handleAdd(r)}>
                        {t('scanAdd')}
                      </button>
                    )}
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </div>
  )
}

export default NetworkScanPanel
