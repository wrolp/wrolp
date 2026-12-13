import { test, expect, type Page } from './helpers/fixtures'
import { selectRailMode } from './helpers/sections'
import { installTauriMock, emitTauriEvent, invokedCalls } from './helpers/tauriMock'

// The backend ticks `transfer-progress` while a file moves; the row is only
// informative if those ticks reach it as bytes + speed. Uploads had no ticks at
// all on the non-session targets (Docker / WSL / K8s / local), so the row sat on
// an indeterminate bar with no speed — this pins the event → row wiring.

const DEMO_CONN = { id: 'c1', name: 'Demo', host: 'demo.local', port: 22, username: 'root' }

const list = (page: Page) => page.locator('.file-panel .file-transfers')
const row = (page: Page) => list(page).locator('.file-transfer-row').first()

async function boot(page: Page) {
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await installTauriMock(page, {
    connections: [DEMO_CONN],
    pollOutputChunks: [['root@demo:~$ ']],
    // The upload button reads its source path from the native picker.
    dialogPath: 'C:/uploads/app.log',
    holdUpload: true,
    fileEntries: [],
  })
  await page.goto('/')
  await page.locator('.connection-item').click()
  await expect(page.locator('.titlebar')).toBeVisible()
  await selectRailMode(page, 'files')
  await expect(page.locator('.file-panel')).toBeVisible()
}

test('an upload tick fills in transferred / total, the speed, elapsed and ETA', async ({
  page,
}) => {
  await boot(page)
  await page.locator('.file-panel .icon-btn[aria-label="Upload"]').click()
  await expect(row(page)).toHaveCount(1)
  // Before any tick there is nothing honest to show but the clock: no bar, no
  // speed, no ETA.
  await expect(row(page).locator('.file-transfer-meta')).toHaveText(/^\d+:\d{2}$/)

  await emitTauriEvent(page, 'transfer-progress', {
    tabId: 1,
    op: 'upload',
    filename: 'app.log',
    transferred: 5 * 1024 * 1024,
    total: 10 * 1024 * 1024,
    elapsed: 500,
  })

  await expect(row(page)).toHaveClass(/active/)
  const meta = row(page).locator('.file-transfer-meta')
  await expect(meta).toContainText('5.0 MB / 10.0 MB')
  await expect(meta).toContainText('MB/s')
  // Elapsed · ETA as bare clock values — the inline row stays one truncated
  // line, so labels only live in the drawer.
  // First tick: no delta sample yet, so the cumulative average (5 MB in 0.5 s)
  // gives the ETA of the remaining 5 MB.
  await expect(meta).toContainText(/· \d+:\d{2} · ~0:01$/)

  // A line that fits carries no tooltip; squeezed under its natural width it
  // ellipsizes and the native title reveals the full meta line.
  await expect(meta).not.toHaveAttribute('title')
  await page.addStyleTag({ content: '.file-transfer-meta { max-width: 64px; }' })
  await expect(meta).toHaveAttribute('title', /5\.0 MB \/ 10\.0 MB/)

  // A tick that carries the backend transfer id (a control-backed transfer)
  // gives the row its own pause button; the invoke targets that one control —
  // not the whole tab.
  await emitTauriEvent(page, 'transfer-progress', {
    tabId: 1,
    id: 'tr-1',
    op: 'upload',
    filename: 'app.log',
    transferred: 6 * 1024 * 1024,
    total: 10 * 1024 * 1024,
    elapsed: 600,
  })
  const pause = row(page).locator('.file-transfer-pause')
  await expect(pause).toHaveAttribute('aria-label', 'Pause')
  await pause.click()
  await expect(pause).toHaveAttribute('aria-label', 'Resume')
  await expect(meta).toContainText('Paused')
  expect(await invokedCalls(page)).toContainEqual({
    cmd: 'pause_transfer',
    args: { tabId: 1, transferId: 'tr-1' },
  })

  await pause.click()
  await expect(pause).toHaveAttribute('aria-label', 'Pause')
  expect(await invokedCalls(page)).toContainEqual({
    cmd: 'resume_transfer',
    args: { tabId: 1, transferId: 'tr-1' },
  })
})
