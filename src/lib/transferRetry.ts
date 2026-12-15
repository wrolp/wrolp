import { fsDownloadDirectory, fsDownloadFile, fsUploadFile, fsUploadLocalDir } from '../commands'
import { getTransferRows, updateTransferRows, type TransferRow } from './transferQueue'

/**
 * Re-run an interrupted transfer from its stored recipe. Progress events keep
 * updating the same row (same key), so the breakpoint bytes stay visible while
 * the new attempt is active; terminal failures preserve the completed offset.
 */
export async function retryTransferRow(row: TransferRow): Promise<void> {
  const retry = row.retry
  if (!retry) return
  const current = getTransferRows().find((r) => r.key === row.key)
  if (!current || current.status === 'active' || current.status === 'queued') return

  updateTransferRows((prev) =>
    prev.map((r) =>
      r.key === row.key
        ? {
            ...r,
            status: 'active',
            paused: false,
            speed: '',
            speedBps: 0,
            transferId: undefined,
            error: undefined,
            dismissed: false,
          }
        : r,
    ),
  )

  let summary: { transferred: number; total: number } | null = null
  let failure = ''
  try {
    switch (retry.kind) {
      case 'upload-file':
        await fsUploadFile(retry.target, retry.localPath, retry.remotePath)
        break
      case 'upload-dir': {
        const s = await fsUploadLocalDir(retry.target, retry.localPath, retry.remoteDir)
        summary = { transferred: s.doneBytes, total: s.totalBytes }
        break
      }
      case 'download-file':
        await fsDownloadFile(retry.target, retry.remotePath, retry.localPath)
        break
      case 'download-dir': {
        const s = await fsDownloadDirectory(retry.target, retry.remoteDir, retry.localDir)
        summary = { transferred: s.doneBytes, total: s.totalBytes }
        break
      }
    }
  } catch (e) {
    failure = String(e)
  }

  updateTransferRows((prev) =>
    prev.map((r) => {
      if (r.key !== row.key) return r
      // A cancel issued while the retry was in flight wins over the error.
      if (r.status === 'cancelled') return r
      if (!failure) {
        return {
          ...r,
          status: 'done',
          transferred: summary?.transferred ?? r.total,
          total: summary?.total ?? r.total,
          speed: '',
          speedBps: 0,
          error: undefined,
        }
      }
      return {
        ...r,
        status: 'error',
        speed: '',
        speedBps: 0,
        error: failure,
      }
    }),
  )
  window.dispatchEvent(
    new CustomEvent('wrolp-transfer-finished', {
      detail: { ownerTabId: row.ownerTabId, key: row.key, target: retry.target, ok: !failure },
    }),
  )
}
