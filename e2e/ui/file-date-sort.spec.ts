import { test, expect, type Page } from './helpers/fixtures'
import { selectRailMode } from './helpers/sections'
import { installTauriMock, invokedCalls } from './helpers/tauriMock'

// File panel date column, Linux permission column and sorting controls.

const DEMO_CONN = { id: 'c1', name: 'Demo', host: 'demo.local', port: 22, username: 'root' }

const now = new Date()
const recentSec = Math.floor(new Date(now.getFullYear(), 11, 15, 14, 30, 0).getTime() / 1000)
const oldSec = Math.floor(Date.UTC(2024, 0, 15, 12, 0, 0) / 1000)
const oldDate = new Date(oldSec * 1000)
const expectedOldDate =
  oldDate.getFullYear() === now.getFullYear()
    ? `${String(oldDate.getMonth() + 1).padStart(2, '0')}-${String(oldDate.getDate()).padStart(2, '0')} ${String(oldDate.getHours()).padStart(2, '0')}:${String(oldDate.getMinutes()).padStart(2, '0')}`
    : `${oldDate.getFullYear()}-${String(oldDate.getMonth() + 1).padStart(2, '0')}-${String(oldDate.getDate()).padStart(2, '0')}`

const entry = (
  parent: string,
  name: string,
  opts: { isDir?: boolean; size?: number; mode?: string; modified?: string } = {},
) => ({
  name,
  path: `${parent}${name}`,
  isDir: opts.isDir ?? false,
  size: opts.size ?? 0,
  mode: opts.mode ?? (opts.isDir ? '40755' : '100644'),
  modified: opts.modified ?? '',
})

const SUB_CHILDREN = [
  entry('/home/root/sub/', 'z.txt', { size: 1, modified: String(oldSec) }),
  entry('/home/root/sub/', 'a.txt', { size: 3, modified: String(recentSec) }),
]

const ROOT = [
  entry('/home/root/', 'sub', { isDir: true, modified: String(recentSec) }),
  entry('/home/root/', 'alpha.txt', { size: 200, mode: '100644', modified: String(recentSec) }),
  entry('/home/root/', 'beta.txt', { size: 50, mode: '100755', modified: String(oldSec) }),
  entry('/home/root/', 'gamma.txt', { size: 100, mode: '100644', modified: '' }),
]

async function openPanel(
  page: Page,
  opts: { wide?: boolean; width?: number; entries?: unknown[] } = {},
) {
  await installTauriMock(page, {
    connections: [DEMO_CONN],
    pollOutputChunks: [['root@demo:~$ ']],
    fileEntries: opts.entries ?? ROOT,
    filesByDir: { '/home/root/sub': SUB_CHILDREN },
    layout:
      opts.width != null
        ? JSON.stringify({ sidebar: { width: opts.width } })
        : opts.wide
          ? JSON.stringify({ sidebar: { width: 520 } })
          : undefined,
  })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')
  await page.locator('.connection-item').click()
  await selectRailMode(page, 'files')
  await expect(page.locator('.file-panel .tree-row').first()).toBeVisible()
}

const rootRow = (page: Page, name: string) => page.locator('.tree-row', { hasText: name })

const rowNames = async (page: Page) =>
  page.locator('.file-panel .tree-row .tree-name').allTextContents()

test('wide Linux panel shows date/time, octal permissions and missing-date placeholder', async ({
  page,
}) => {
  await openPanel(page, { wide: true })

  const alpha = rootRow(page, 'alpha.txt')
  await expect(alpha.locator('.tree-perm')).toHaveText('-rw-r--r--')
  await expect(alpha.locator('.tree-date')).toHaveText('12-15 14:30')
  await expect(alpha.locator('.tree-date')).toHaveAttribute(
    'title',
    new RegExp(`${now.getFullYear()}-12-15 14:30:00`),
  )
  await expect(rootRow(page, 'beta.txt').locator('.tree-perm')).toHaveText('-rwxr-xr-x')
  await expect(rootRow(page, 'beta.txt').locator('.tree-date')).toHaveText(expectedOldDate)
  await expect(rootRow(page, 'gamma.txt').locator('.tree-date')).toHaveText('—')
  await expect(rootRow(page, 'sub').locator('.tree-perm')).toHaveText('drwxr-xr-x')
  // Column order: filename → size → permissions → date.
  const alphaClasses = await alpha.evaluate((el) => Array.from(el.children).map((c) => c.className))
  expect(alphaClasses).toEqual(['tree-icon', 'tree-name', 'tree-size', 'tree-perm', 'tree-date'])
  // Permission and date columns share the same x/width on every row (dirs and files).
  const sub = rootRow(page, 'sub')
  const alphaPerm = (await alpha.locator('.tree-perm').boundingBox())!
  const subPerm = (await sub.locator('.tree-perm').boundingBox())!
  const betaDate = (await rootRow(page, 'beta.txt').locator('.tree-date').boundingBox())!
  const alphaDate = (await alpha.locator('.tree-date').boundingBox())!
  expect(subPerm.x).toBeCloseTo(alphaPerm.x, 0)
  expect(subPerm.width).toBeCloseTo(alphaPerm.width, 0)
  expect(betaDate.x).toBeCloseTo(alphaDate.x, 0)
  expect(betaDate.width).toBeCloseTo(alphaDate.width, 0)
})

test('view menu toggles date/time and permissions independently', async ({ page }) => {
  await openPanel(page, { wide: true })
  const alpha = rootRow(page, 'alpha.txt')
  await expect(alpha.locator('.tree-date')).toHaveCount(1)
  await expect(alpha.locator('.tree-perm')).toHaveCount(1)

  await page.locator('.file-path-sort').click()
  const menu = page.locator('.file-sort-menu')
  await menu.locator('.context-menu-item', { hasText: 'Show permissions' }).click()
  await expect(alpha.locator('.tree-perm')).toHaveCount(0)
  await expect(alpha.locator('.tree-date')).toHaveCount(1)
  await menu.locator('.context-menu-item', { hasText: 'Show date/time' }).click()
  await expect(alpha.locator('.tree-date')).toHaveCount(0)
  expect(await page.evaluate(() => localStorage.getItem('wrolp-file-view-prefs'))).toBe(
    JSON.stringify({ showDate: false, showPermissions: false }),
  )

  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  await page.locator('.file-path-sort').click()
  await menu.locator('.context-menu-item', { hasText: 'Show permissions' }).click()
  await menu.locator('.context-menu-item', { hasText: 'Show date/time' }).click()
  await expect(alpha.locator('.tree-perm')).toHaveCount(1)
  await expect(alpha.locator('.tree-date')).toHaveCount(1)
})

test('tight space truncates the date first instead of the filename', async ({ page }) => {
  await openPanel(page)
  const alpha = rootRow(page, 'alpha.txt')
  await expect(alpha.locator('.tree-perm')).toHaveText('-rw-r--r--')
  const date = alpha.locator('.tree-date')
  await expect(date).toHaveCount(1)
  await expect(date).toHaveText('12-15 14:30')
  const width = await date.evaluate((el) => parseFloat((el as HTMLElement).style.width))
  expect(width).toBeLessThan(68)
  const truncated = await date.evaluate((el) => el.scrollWidth > el.clientWidth)
  expect(truncated).toBe(true)
})

test('permission and date columns truncate together to equal widths', async ({ page }) => {
  await openPanel(page, { width: 240 })
  const alpha = rootRow(page, 'alpha.txt')
  const perm = alpha.locator('.tree-perm')
  const date = alpha.locator('.tree-date')
  await expect(perm).toHaveCount(1)
  await expect(date).toHaveCount(1)
  const permWidth = await perm.evaluate((el) => parseFloat((el as HTMLElement).style.width))
  const dateWidth = await date.evaluate((el) => parseFloat((el as HTMLElement).style.width))
  expect(permWidth).toBe(dateWidth)
  expect(permWidth).toBeLessThan(68)

  // Aligned with the directory row as well — the empty size slot keeps columns in place.
  const sub = rootRow(page, 'sub')
  const alphaPerm = (await perm.boundingBox())!
  const subPerm = (await sub.locator('.tree-perm').boundingBox())!
  const alphaDate = (await date.boundingBox())!
  const subDate = (await sub.locator('.tree-date').boundingBox())!
  expect(subPerm.x).toBeCloseTo(alphaPerm.x, 0)
  expect(subPerm.width).toBeCloseTo(alphaPerm.width, 0)
  expect(subDate.x).toBeCloseTo(alphaDate.x, 0)
  expect(subDate.width).toBeCloseTo(alphaDate.width, 0)
})

test('when even the shared minimum width is gone both metadata columns hide together', async ({
  page,
}) => {
  await openPanel(page, { width: 200 })
  const alpha = rootRow(page, 'alpha.txt')
  await expect(alpha.locator('.tree-perm')).toHaveCount(0)
  await expect(alpha.locator('.tree-date')).toHaveCount(0)
  await expect(rootRow(page, 'sub').locator('.tree-perm')).toHaveCount(0)
  await expect(rootRow(page, 'sub').locator('.tree-date')).toHaveCount(0)
  await expect(alpha.locator('.tree-size')).toHaveText('200 B')
})

test('insufficient width hides permissions too, keeping filename and size visible', async ({
  page,
}) => {
  await openPanel(page, { width: 170 })
  const alpha = rootRow(page, 'alpha.txt')
  await expect(alpha.locator('.tree-perm')).toHaveCount(0)
  await expect(alpha.locator('.tree-date')).toHaveCount(0)
  await expect(alpha.locator('.tree-name')).toHaveText('alpha.txt')
  await expect(alpha.locator('.tree-size')).toHaveText('200 B')
})

test('metadata yields before a long filename is truncated', async ({ page }) => {
  await openPanel(page, {
    width: 210,
    entries: [
      entry('/home/root/', 'a-long-file-name-here.txt', {
        size: 200,
        mode: '100644',
        modified: String(recentSec),
      }),
    ],
  })
  const row = rootRow(page, 'a-long-file-name-here.txt')
  await expect(row.locator('.tree-perm')).toHaveCount(0)
  await expect(row.locator('.tree-date')).toHaveCount(0)
  await expect(row.locator('.tree-size')).toHaveCount(0)
  const nameTruncated = await row
    .locator('.tree-name')
    .evaluate((el) => el.scrollWidth > el.clientWidth + 1)
  expect(nameTruncated).toBe(false)
})

test('local Windows pane hides permissions while the Linux pane shows them', async ({ page }) => {
  await installTauriMock(page, {
    connections: [DEMO_CONN],
    pollOutputChunks: [['root@demo:~$ ']],
    fileEntries: [entry('/home/root/', 'remote.txt', { mode: '100640' })],
    filesByDir: {
      '': [entry('C:/work/', 'local.txt', { mode: '-rw-rw-rw-' })],
    },
  })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')
  await page.locator('.connection-item').click()
  await expect(page.locator('.titlebar')).toBeVisible()
  await page.keyboard.press('Control+Shift+F')
  await expect(page.locator('.dual-pane-overlay')).toBeVisible()

  const localPane = page.locator('.dual-side').nth(0)
  const remotePane = page.locator('.dual-side').nth(1)
  await expect(localPane.locator('.tree-row.file', { hasText: 'local.txt' })).toBeVisible()
  await expect(remotePane.locator('.tree-row.file', { hasText: 'remote.txt' })).toBeVisible()
  await expect(localPane.locator('.tree-perm')).toHaveCount(0)
  await expect(remotePane.locator('.tree-perm')).toHaveText('-rw-r-----')
})

test('sort menu orders by name, size and modified time across loaded levels', async ({ page }) => {
  await openPanel(page, { wide: true })
  expect(await rowNames(page)).toEqual(['sub', 'alpha.txt', 'beta.txt', 'gamma.txt'])

  // Expand a subdirectory first; switching sort must reorder it without refetching.
  await rootRow(page, 'sub').click()
  await expect(rootRow(page, 'z.txt')).toBeVisible()
  const listCallsBefore = (await invokedCalls(page)).filter((c) => c.cmd === 'list_files').length

  const sortButton = page.locator('.file-path-sort')
  await expect(sortButton).toHaveAttribute('title', 'Sort: Name ↑')
  await sortButton.click()
  await expect(page.locator('.file-sort-menu')).toBeVisible()
  await page.locator('.file-sort-menu .context-menu-item', { hasText: 'Size' }).click()
  expect(await rowNames(page)).toEqual([
    'sub',
    'z.txt',
    'a.txt',
    'beta.txt',
    'gamma.txt',
    'alpha.txt',
  ])
  await sortButton.click()
  await page.locator('.file-sort-menu .context-menu-item', { hasText: 'Descending' }).click()
  expect(await rowNames(page)).toEqual([
    'sub',
    'a.txt',
    'z.txt',
    'alpha.txt',
    'gamma.txt',
    'beta.txt',
  ])

  // Modified: missing dates stay last in both directions.
  await sortButton.click()
  await page.locator('.file-sort-menu .context-menu-item', { hasText: 'Modified' }).click()
  expect(await rowNames(page)).toEqual([
    'sub',
    'z.txt',
    'a.txt',
    'beta.txt',
    'alpha.txt',
    'gamma.txt',
  ])
  await sortButton.click()
  await page.locator('.file-sort-menu .context-menu-item', { hasText: 'Descending' }).click()
  expect(await rowNames(page)).toEqual([
    'sub',
    'a.txt',
    'z.txt',
    'alpha.txt',
    'beta.txt',
    'gamma.txt',
  ])

  // Reordering existing loaded rows must not spend extra ListFiles round-trips.
  const listCallsAfter = (await invokedCalls(page)).filter((c) => c.cmd === 'list_files').length
  expect(listCallsAfter).toBe(listCallsBefore)
  expect(await page.evaluate(() => localStorage.getItem('wrolp-file-sort'))).toBe(
    JSON.stringify({ key: 'modified', dir: 'desc' }),
  )
  await expect(sortButton).toHaveAttribute('title', 'Sort: Modified ↓')
})
