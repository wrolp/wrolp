import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { listen } from '@tauri-apps/api/event'
import type { TargetRef } from '../types'

/**
 * The transfer queue.
 *
 * Before v8-P4 this list lived inside `FilePanel` as component state, which meant
 * it died with the panel: closing the file column, switching the rail to another
 * mode, or backing out of a dual-pane view all discarded the in-flight rows — and
 * a "常驻底部抽屉" queue has nowhere to read them from. It is app-level state now
 * (a module store, since nothing else needs to own it), and both the file panel's
 * inline list and the drawer's queue tab read the same rows.
 */

export type TransferOp = 'upload' | 'download' | 'directory' | 'delete'
export type TransferStatus = 'queued' | 'active' | 'done' | 'error' | 'cancelled'

/** Serializable recipe for re-running an interrupted transfer from the queue. */
export type TransferRetry =
  | { kind: 'upload-file'; target: TargetRef; localPath: string; remotePath: string }
  | { kind: 'upload-dir'; target: TargetRef; localPath: string; remoteDir: string }
  | { kind: 'download-file'; target: TargetRef; remotePath: string; localPath: string }
  | { kind: 'download-dir'; target: TargetRef; remoteDir: string; localDir: string }

/** One row in the transfer list. */
export interface TransferRow {
  /** Stable unique key: op + full path (local path for upload, remote path for download). */
  key: string
  filename: string
  op: TransferOp
  status: TransferStatus
  transferred: number
  total: number
  speed: string
  /** Throughput behind `speed`, for the ETA estimate. 0 when not yet known. */
  speedBps?: number
  /**
   * When the row actually went in flight (epoch ms), and when it settled.
   * Stamped centrally by the store: `startedAt` on the first non-queued state,
   * `endedAt` on done/error/cancelled, which freezes the elapsed figure.
   */
  startedAt?: number
  endedAt?: number
  /**
   * The session/jump tab the transfer runs under. Cancel is per-tab in the
   * backend, so the drawer's controls need it; rows created before the queue
   * was hoisted (or from a tab that has since closed) leave it undefined.
   */
  tabId?: number
  /**
   * Backend identity of the in-flight transfer (from the progress tick), so a
   * pause can target this one file instead of every transfer in the tab. Only
   * control-backed transfers (SSH session ones) report it; target-based rows
   * cannot be paused and carry no id.
   */
  transferId?: string
  /** Paused from the UI; cleared centrally when the row settles. */
  paused?: boolean
  /**
   * The UI tab whose file panel started the row — the only panel allowed to
   * list it. `tabId` above cannot serve that purpose: it is the *backend*
   * address of the transfer, so a jump/docker target reports under its jump tab
   * (or none at all) rather than the connection the panel belongs to.
   */
  ownerTabId: number
  /**
   * Hidden from the file panel's inline list because its result has already been
   * shown. Lives on the row so a remounted panel (reconnect, target switch) does
   * not replay finished rows; the drawer's transfer tab ignores it.
   */
  dismissed?: boolean
  /** How to re-run this transfer after an error/cancel (absent for delete rows). */
  retry?: TransferRetry
  /** Last failure text, shown as the row's tooltip. */
  error?: string
}

/** Payload of the backend's `transfer-progress` event. */
interface TransferProgress {
  tabId: number
  /** Per-transfer id (`TransferControl::id`), present on control-backed transfers. */
  id?: string
  op:
    | 'upload'
    | 'download'
    | 'directory'
    | 'delete'
    | 'upload-dir'
    | 'zmodem-download'
    | 'zmodem-upload'
  filename: string
  transferred: number
  total: number
  elapsed: number
  active?: boolean
  error?: string | null
  completed?: string[]
  dirName?: string
  relativePath?: string
  doneFiles?: number
  totalFiles?: number
  doneBytes?: number
  totalBytes?: number
}

export const formatSpeed = (bytesPerSec: number): string => {
  if (bytesPerSec < 1024) return `${bytesPerSec.toFixed(0)} B/s`
  if (bytesPerSec < 1024 * 1024) return `${(bytesPerSec / 1024).toFixed(1)} KB/s`
  return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`
}

/** Clock-style duration for elapsed/ETA figures: 0:42, 3:07, 1:02:33. */
export const formatDuration = (ms: number): string => {
  const total = Math.max(0, Math.round(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = String(total % 60).padStart(2, '0')
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${s}`
  return `${m}:${s}`
}

/** Frozen elapsed time once settled, live time since `startedAt` until then. */
export function transferElapsedMs(row: TransferRow, now: number): number | null {
  if (row.status === 'queued' || row.startedAt == null) return null
  return (row.endedAt ?? now) - row.startedAt
}

/** Remaining bytes at the current rate; null until both are known. */
export function transferEtaMs(row: TransferRow): number | null {
  if (row.paused) return null
  if (row.status !== 'active' || !row.speedBps || row.speedBps <= 0) return null
  const remaining = row.total - row.transferred
  if (remaining <= 0) return null
  return (remaining / row.speedBps) * 1000
}

/**
 * Last progress sample per row, for the throughput figure. A cumulative average
 * (`bytes / elapsed`) lags badly — it keeps reporting the slow start of a
 * transfer long after the link sped up — so the speed shown is the delta since
 * the previous tick. Rows whose first tick arrives in under 200 ms report no
 * speed instead of a divide-by-almost-zero number.
 */
const lastSample = new Map<string, { bytes: number; at: number }>()
const SPEED_WINDOW_MS = 200

function speedFor(
  key: string,
  bytes: number,
  elapsedMs: number,
): Pick<TransferRow, 'speed' | 'speedBps'> {
  const now = performance.now()
  const prev = lastSample.get(key)
  lastSample.set(key, { bytes, at: now })
  if (prev && now - prev.at >= SPEED_WINDOW_MS && bytes > prev.bytes) {
    const bps = (bytes - prev.bytes) / ((now - prev.at) / 1000)
    return { speed: formatSpeed(bps), speedBps: bps }
  }
  if (elapsedMs >= 500 && bytes > 0) {
    const bps = bytes / (elapsedMs / 1000)
    return { speed: formatSpeed(bps), speedBps: bps }
  }
  return { speed: '', speedBps: 0 }
}

/* ---------- store ---------- */

let rows: TransferRow[] = []
const listeners = new Set<() => void>()
let unlisten: (() => void) | null = null
let listening = false

const emit = () => {
  for (const l of listeners) l()
}

export function getTransferRows(): TransferRow[] {
  return rows
}

const isTerminal = (s: TransferStatus) => s === 'done' || s === 'error' || s === 'cancelled'

/**
 * Stamp lifecycle timestamps on a changed queue: `startedAt` the first time a
 * row leaves `queued`, `endedAt` when it settles. Done centrally so every row
 * source (panel, dual pane, progress events) gets elapsed/ETA without
 * threading timestamps through each call site. Previous stamps are kept, so
 * later updates (dismiss, late progress) cannot reset the clock.
 */
function stampLifecycle(next: TransferRow[], prev: TransferRow[], now: number): TransferRow[] {
  const prevByKey = new Map(prev.map((r) => [r.key, r]))
  return next.map((r) => {
    const p = prevByKey.get(r.key)
    let out = r
    if (out.startedAt == null && out.status !== 'queued') {
      out = { ...out, startedAt: p?.startedAt ?? now }
    }
    if (isTerminal(out.status)) {
      if (out.paused) out = { ...out, paused: false }
      if (out.endedAt == null) out = { ...out, endedAt: p?.endedAt ?? now }
    } else if (out.endedAt != null) {
      // Back in flight (e.g. a retried row): a stale end would freeze elapsed.
      out = { ...out, endedAt: undefined }
    }
    return out
  })
}

/** Replace the whole queue. Takes an updater with the same shape as a state setter. */
export function updateTransferRows(updater: (prev: TransferRow[]) => TransferRow[]): void {
  const next = updater(rows)
  if (next === rows) return
  rows = stampLifecycle(next, rows, Date.now())
  emit()
}

/** Append rows, replacing any that share a key (React keys stay unique). */
export function addTransferRows(next: TransferRow[]): void {
  const keys = new Set(next.map((r) => r.key))
  // Replaced rows are new transfers (a re-upload reuses the key), so they get
  // fresh stamps — never the old row's elapsed window.
  const fresh = stampLifecycle(next, [], Date.now())
  rows = [...rows.filter((r) => !keys.has(r.key)), ...fresh]
  emit()
}

export function removeTransferRow(key: string): void {
  rows = rows.filter((r) => r.key !== key)
  lastSample.delete(key)
  emit()
}

/** Drop every row that is no longer in flight — the drawer's "clear finished". */
export function clearFinishedTransfers(): void {
  const keep = new Set(
    rows.filter((r) => r.status === 'active' || r.status === 'queued').map((r) => r.key),
  )
  for (const key of lastSample.keys()) {
    if (!keep.has(key)) lastSample.delete(key)
  }
  rows = rows.filter((r) => keep.has(r.key))
  emit()
}

/**
 * Hide settled rows from the file panel's inline list. They stay in the queue
 * (the drawer still lists them); the flag is on the row, not in panel state, so
 * a panel that remounts after a reconnect cannot bring them back for another
 * delay. A re-created row with the same key starts undismissed.
 */
export function dismissTransferRows(keys: string[]): void {
  const set = new Set(keys)
  if (set.size === 0) return
  let changed = false
  const next = rows.map((r) => {
    if (r.dismissed || !set.has(r.key)) return r
    changed = true
    return { ...r, dismissed: true }
  })
  if (!changed) return
  rows = next
  emit()
}

export function subscribeTransferQueue(listener: () => void): () => void {
  listeners.add(listener)
  void startListening()
  return () => {
    listeners.delete(listener)
  }
}

/* ---------- progress ---------- */

/**
 * Row matching. The backend reports only the *basename*, while rows are keyed by
 * full path, so candidates are matched by basename/suffix — and because uploads
 * run concurrently, several rows can share one. Preference order: an active row
 * whose byte count still trails the event (per-row progress is monotonic), then
 * any active row, then a sole candidate. Finished rows are skipped so a late
 * event cannot resurrect them.
 */
const pickRow = (candidates: TransferRow[], transferred: number): TransferRow | null =>
  candidates.find((r) => r.status === 'active' && r.transferred < transferred) ??
  candidates.find((r) => r.status === 'active') ??
  (candidates.length === 1 ? candidates[0] : null)

// Only a running/waiting row may be matched by a progress event. A
// cancelled/done/errored row is terminal: letting a late event hit a cancelled
// row would flip it back to `active` with no transfer left to settle it, which
// keeps the panel's "is anything in flight" check true forever.
const live = (r: TransferRow) => r.status === 'active' || r.status === 'queued'

/**
 * Rows are matched across the whole queue, so the tab the event names is used as
 * a tie-breaker: two tabs moving a same-named file must not swap progress. Rows
 * without a tab (created before the hoist) stay eligible.
 */
const forTab = (list: TransferRow[], tabId: number) =>
  list.filter((r) => r.tabId == null || r.tabId === tabId)

async function startListening() {
  if (listening) return
  listening = true
  const stop = await listen<TransferProgress>('transfer-progress', (event) => {
    const p = event.payload

    if (p.op === 'zmodem-download' || p.op === 'zmodem-upload') {
      // ZMODEM runs inside the terminal stream; one row per tab, updated by
      // progress ticks and settled when `active` flips to false.
      const op = p.op === 'zmodem-download' ? 'download' : 'upload'
      const key = `zmodem:${p.tabId}:${op}`
      const status: TransferStatus = p.active ? 'active' : p.error ? 'error' : 'done'
      const filename = p.filename || (op === 'download' ? 'ZMODEM receive' : 'ZMODEM send')
      updateTransferRows((prev) => {
        const existing = prev.find((r) => r.key === key)
        const row: TransferRow = {
          key,
          filename,
          op,
          status,
          transferred: p.transferred,
          total: p.total,
          speed: existing?.speed ?? '',
          tabId: p.tabId,
          ownerTabId: existing?.ownerTabId ?? p.tabId,
          error: p.error ?? undefined,
        }
        return existing ? prev.map((r) => (r.key === key ? row : r)) : [row, ...prev]
      })
      return
    }
    if (p.op === 'directory') {
      // A directory download streams many files; the row is keyed by the remote
      // directory path and shows aggregate bytes + the current relative path.
      const dirName = p.dirName ?? ''
      if (dirName.length === 0) return
      updateTransferRows((prev) => {
        const target = pickRow(
          forTab(prev, p.tabId).filter(
            (r) =>
              r.op === 'directory' &&
              live(r) &&
              (r.key === `directory:${dirName}` || r.key.endsWith(`/${dirName}`)),
          ),
          p.doneBytes ?? 0,
        )
        if (!target) return prev
        return prev.map((r) =>
          r.key === target.key
            ? {
                ...r,
                ...(p.id ? { transferId: p.id } : {}),
                filename: p.relativePath || p.filename,
                transferred: p.doneBytes ?? r.transferred,
                total: p.totalBytes ?? r.total,
                ...speedFor(target.key, p.doneBytes ?? 0, p.elapsed),
                status: 'active',
              }
            : r,
        )
      })
      return
    }
    if (p.op === 'delete') {
      // A recursive delete streams one event per removed file; the row's
      // progress is the file count.
      const dirName = p.dirName ?? ''
      if (dirName.length === 0) return
      updateTransferRows((prev) => {
        const target = pickRow(
          forTab(prev, p.tabId).filter(
            (r) =>
              r.op === 'delete' &&
              live(r) &&
              (r.key === `delete:${dirName}` || r.key.endsWith(`/${dirName}`)),
          ),
          p.doneFiles ?? 0,
        )
        if (!target) return prev
        return prev.map((r) =>
          r.key === target.key
            ? {
                ...r,
                transferred: p.doneFiles ?? r.transferred,
                total: p.totalFiles ?? r.total,
                status: 'active',
              }
            : r,
        )
      })
      return
    }
    if (p.op === 'upload-dir') {
      // A local-directory upload streams many files on the Rust side; the row is
      // keyed by the full normalized local path.
      const dirName = p.dirName ?? ''
      if (dirName.length === 0) return
      updateTransferRows((prev) => {
        const target = pickRow(
          forTab(prev, p.tabId).filter(
            (r) => r.op === 'upload' && live(r) && r.key === `upload-dir:${dirName}`,
          ),
          p.doneBytes ?? 0,
        )
        if (!target) return prev
        return prev.map((r) =>
          r.key === target.key
            ? {
                ...r,
                ...(p.id ? { transferId: p.id } : {}),
                filename: p.relativePath || r.filename,
                transferred: p.doneBytes ?? r.transferred,
                total: p.totalBytes ?? r.total,
                ...speedFor(target.key, p.doneBytes ?? 0, p.elapsed),
                status: 'active',
              }
            : r,
        )
      })
      return
    }
    updateTransferRows((prev) => {
      const base = p.filename
      if (base.length === 0) return prev
      const target = pickRow(
        forTab(prev, p.tabId).filter(
          (r) =>
            r.op === (p.op as TransferOp) &&
            live(r) &&
            (r.filename === base || r.filename.endsWith(`/${base}`)),
        ),
        p.transferred,
      )
      if (!target) return prev
      return prev.map((r) =>
        r.key === target.key
          ? {
              ...r,
              ...(p.id ? { transferId: p.id } : {}),
              transferred: p.transferred,
              total: p.total,
              ...speedFor(target.key, p.transferred, p.elapsed),
              status: 'active',
            }
          : r,
      )
    })
  })
  unlisten = stop
}

/** Test seam: drop the listener and empty the queue. */
export function resetTransferQueueForTests(): void {
  unlisten?.()
  unlisten = null
  listening = false
  rows = []
  lastSample.clear()
  emit()
}

/* ---------- hooks ---------- */

/** The current queue. Re-renders on every row change. */
export function useTransferRows(): TransferRow[] {
  const subscribe = useCallback((cb: () => void) => subscribeTransferQueue(cb), [])
  return useSyncExternalStore(subscribe, getTransferRows, getTransferRows)
}

/** A setter with the state-setter signature, so call sites read as before. */
export function useUpdateTransferRows(): (updater: (prev: TransferRow[]) => TransferRow[]) => void {
  return updateTransferRows
}

/**
 * A `Date.now()` that refreshes once a second while any row is in flight, so
 * elapsed/ETA move even between progress ticks (a slow or stalled link sends
 * them seconds apart, and a paused transfer sends none at all).
 */
export function useTransferClock(rows: TransferRow[]): number {
  const live = rows.some((r) => r.status === 'active' || r.status === 'queued')
  const [, setTick] = useState(0)
  useEffect(() => {
    if (!live) return
    const id = setInterval(() => setTick((n) => n + 1), 1000)
    return () => clearInterval(id)
  }, [live])
  return Date.now()
}
