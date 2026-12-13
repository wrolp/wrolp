import { test, expect, type Page } from './helpers/fixtures'
import { selectRailMode } from './helpers/sections'
import { installTauriMock } from './helpers/tauriMock'

// Selection semantics for file rows: plain click replaces, Ctrl/Cmd toggles,
// Shift extends a range from the last plain/Ctrl-clicked row. The regression
// these pin down: the double-click guard (`detail > 1`) must not swallow a
// rapid second click carrying Ctrl or Shift — real OS input can report
// detail 2 even when the click lands on another row, which made Shift look
// like Ctrl and blocked multi-select.

const DEMO_CONN = { id: 'c1', name: 'Demo', host: 'demo.local', port: 22, username: 'root' }

const FILES = ['a.txt', 'b.txt', 'c.txt', 'd.txt'].map((name) => ({
  name,
  path: `/home/root/${name}`,
  isDir: false,
  size: 3,
  mode: '-rw-r--r--',
  modified: '',
}))

// A folder between `b.txt` and `c.txt` so ranges cover both kinds.
const OTHERS = [
  {
    name: 'sub',
    path: '/home/root/sub',
    isDir: true,
    size: 0,
    mode: 'drwxr-xr-x',
    modified: '',
  },
]

const row = (page: Page, name: string) => page.locator('.tree-row.file', { hasText: name })
const selected = (page: Page) => page.locator('.tree-row.file.selected')
const selCount = (page: Page) => page.locator('.file-count-bar .file-sel-count')

async function openPanel(page: Page) {
  await installTauriMock(page, {
    connections: [DEMO_CONN],
    pollOutputChunks: [['root@demo:~$ ']],
    fileEntries: [...FILES.slice(0, 2), ...OTHERS, ...FILES.slice(2)],
  })
  await page.goto('/')
  await page.locator('.connection-item').click()
  await selectRailMode(page, 'files')
  await expect(row(page, 'a.txt')).toBeVisible()
}

test('Shift+click selects the whole range and keeps its anchor', async ({ page }) => {
  await openPanel(page)
  await row(page, 'a.txt').click()
  await row(page, 'd.txt').click({ modifiers: ['Shift'] })
  await expect(selected(page)).toHaveCount(4)
  await expect(page.locator('.tree-row.dir.selected')).toHaveCount(1)
  await expect(selCount(page)).toHaveText('Selected: 4 file(s) · 1 folder(s)')
  // A second Shift+click shrinks the range back towards the same anchor.
  await row(page, 'b.txt').click({ modifiers: ['Shift'] })
  await expect(selected(page)).toHaveCount(2)
  await expect(row(page, 'a.txt')).toHaveClass(/selected/)
  await expect(row(page, 'c.txt')).not.toHaveClass(/selected/)
  await expect(selCount(page)).toHaveText('Selected: 2 file(s) · 0 folder(s)')
})

test('Ctrl+click toggles one row without disturbing the others', async ({ page }) => {
  await openPanel(page)
  await row(page, 'a.txt').click()
  await row(page, 'c.txt').click({ modifiers: ['Control'] })
  await expect(selected(page)).toHaveCount(2)
  await expect(selCount(page)).toHaveText('Selected: 2 file(s) · 0 folder(s)')
  await row(page, 'c.txt').click({ modifiers: ['Control'] })
  await expect(selected(page)).toHaveCount(1)
  await expect(row(page, 'a.txt')).toHaveClass(/selected/)
  await expect(selCount(page)).toHaveText('Selected: 1 file(s) · 0 folder(s)')
})

test('a detail=2 modified click still extends the range', async ({ page }) => {
  await openPanel(page)
  await row(page, 'a.txt').click()
  await page.evaluate(() => {
    const target = Array.from(document.querySelectorAll('.tree-row.file')).find((r) =>
      r.textContent?.includes('d.txt'),
    )
    target?.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true, detail: 2, shiftKey: true }),
    )
  })
  await expect(selected(page)).toHaveCount(4)
})
