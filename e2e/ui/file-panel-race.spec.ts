import { test, expect, type Page } from './helpers/fixtures'
import { selectRailMode } from './helpers/sections'
import { installTauriMock } from './helpers/tauriMock'

const DEMO_CONN = { id: 'c1', name: 'Demo', host: 'demo.local', port: 22, username: 'root' }

const dir = (parent: string, name: string) => ({
  name,
  path: `${parent}${name}`,
  isDir: true,
  size: 0,
  mode: 'drwxr-xr-x',
  modified: '',
})

const file = (parent: string, name: string) => ({
  name,
  path: `${parent}${name}`,
  isDir: false,
  size: 3,
  mode: '-rw-r--r--',
  modified: '',
})

const HOME = [dir('/home/root/', 'slow'), dir('/home/root/', 'fast')]
const FILES: Record<string, unknown[]> = {
  '.': HOME,
  '/home/root/slow': [file('/home/root/slow/', 'stale.txt')],
  '/home/root/fast': [file('/home/root/fast/', 'fresh.txt')],
}

async function openFiles(page: Page) {
  await installTauriMock(page, {
    connections: [DEMO_CONN],
    pollOutputChunks: [['root@demo:~$ ']],
    filesByDir: FILES,
    delayListByPath: { '/home/root/slow': 800, '/home/root/fast': 30 },
  })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')
  await page.locator('.connection-item').click()
  await selectRailMode(page, 'files')
  await expect(page.locator('.file-panel .tree-row', { hasText: 'slow' })).toBeVisible()
}

async function enterDir(page: Page, name: string) {
  await page.locator('.file-panel .tree-row', { hasText: name }).click({ button: 'right' })
  await page.locator('.context-menu-item', { hasText: 'Enter directory' }).click()
}

test('a stale directory response cannot overwrite the latest navigation', async ({ page }) => {
  await openFiles(page)

  // First navigation is intentionally slow and hides the tree while loading.
  await enterDir(page, 'slow')
  // Navigate again through the path bar before the slow response arrives.
  await page.locator('.file-path-text').click()
  await page.locator('.file-path-input').fill('/home/root/fast')
  await page.locator('.file-path-input').press('Enter')
  const confirm = page.locator('.modal.confirm-dialog')
  if (await confirm.isVisible()) {
    await confirm.locator('.btn-primary').click()
  }

  await expect(page.locator('.file-panel .tree-row', { hasText: 'fresh.txt' })).toBeVisible()
  await page.waitForTimeout(1000)
  await expect(page.locator('.file-panel .tree-row', { hasText: 'fresh.txt' })).toBeVisible()
  await expect(page.locator('.file-panel .tree-row', { hasText: 'stale.txt' })).toHaveCount(0)
})
