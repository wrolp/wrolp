import { test, expect, type Page } from './helpers/fixtures'
import { selectRailMode } from './helpers/sections'
import {
  installTauriMock,
  invokedCalls,
  resolvePendingCall,
  emitTauriEvent,
} from './helpers/tauriMock'

// Resume/retry UI for the transfer queue: failed or cancelled rows stay put
// with a retry button in both the file panel's inline list and the drawer.

const DEMO_CONN = { id: 'c1', name: 'Demo', host: 'demo.local', port: 22, username: 'root' }
const LOCAL_FILE = {
  name: 'deploy.ps1',
  path: 'C:/work/deploy.ps1',
  isDir: false,
  size: 2048,
  mode: '-rw-r--r--',
  modified: '',
}
const REMOTE_FILE = {
  name: 'app.log',
  path: '/home/root/app.log',
  isDir: false,
  size: 10,
  mode: '-rw-r--r--',
  modified: '',
}

async function boot(page: Page, opts: { uploadFailTimes?: number; holdUpload?: boolean } = {}) {
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await installTauriMock(page, {
    connections: [DEMO_CONN],
    pollOutputChunks: [['root@demo:~$ ']],
    fileEntries: [REMOTE_FILE],
    filesByDir: { '': [LOCAL_FILE] },
    dialogPath: 'C:/uploads/app.log',
    layout: JSON.stringify({ bottomPanel: { visible: true, pos: 'bottom', size: 240 } }),
    ...opts,
  })
  await page.goto('/')
  await page.locator('.connection-item').click()
  await expect(page.locator('.titlebar')).toBeVisible()
}

const uploadCalls = async (page: Page) =>
  (await invokedCalls(page)).filter((c) => c.cmd === 'upload_file')

test('a failed upload stays in the panel with a retry button that completes it', async ({
  page,
}) => {
  await boot(page, { uploadFailTimes: 1 })
  await selectRailMode(page, 'files')
  await page.locator('.file-panel .icon-btn[aria-label="Upload"]').click()

  const row = page.locator('.file-panel .file-transfer-row').first()
  await expect(row).toHaveClass(/error/)
  await expect(row).toHaveAttribute('title', /simulated upload failure/)
  const retry = row.locator('.file-transfer-retry')
  await expect(retry).toHaveAttribute('aria-label', 'Retry')

  // Failed rows are actionable, so they do not auto-dismiss after 5 s.
  await page.waitForTimeout(5500)
  await expect(row).toHaveCount(1)

  await retry.click()
  await expect.poll(async () => (await uploadCalls(page)).length).toBe(2)
  await expect(page.locator('.file-panel .file-transfer-row.done')).toHaveCount(1)
  await expect(page.locator('.file-transfer-retry')).toHaveCount(0)
})

test('a cancelled upload exposes Resume and retries from the drawer', async ({ page }) => {
  await boot(page, { holdUpload: true })
  await page.keyboard.press('Control+Shift+F')
  await expect(page.locator('.dual-pane-overlay')).toBeVisible()
  await page.locator('.dual-side').nth(0).locator('.tree-row.file').first().click()
  await page.locator('.dual-arrow.up').click()

  await page.locator('.bottom-panel-tabs .tab-btn', { hasText: 'Transfer Queue' }).click()
  const row = page.locator('.dq-row').first()
  await expect(row).toHaveClass(/active/)
  // Give the row a breakpoint so the retry reads as "Resume", then cancel it.
  await emitTauriEvent(page, 'transfer-progress', {
    tabId: 1,
    id: 'tr-1',
    op: 'upload',
    filename: 'deploy.ps1',
    transferred: 1024,
    total: 2048,
    elapsed: 300,
  })
  await row.locator('.dq-act[aria-label="Cancel transfer"]').click()
  await expect(row).toHaveClass(/cancelled/)
  await expect(row.locator('.dq-meta')).toContainText('1.0 KB / 2.0 KB')

  const retry = row.locator('.dq-retry')
  await expect(retry).toHaveAttribute('aria-label', 'Resume')
  await retry.click()
  await expect.poll(async () => (await uploadCalls(page)).length).toBe(2)
  await expect(row).toHaveClass(/active/)
  await expect(row.locator('.dq-retry')).toHaveCount(0)

  await resolvePendingCall(page)
  await expect(page.locator('.dq-row.done')).toHaveCount(1)
  await expect(page.locator('.dq-note')).toContainText('0 active · 1 done · 0 failed')
})
