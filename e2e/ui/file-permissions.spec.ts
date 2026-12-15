import { test, expect, type Page } from './helpers/fixtures'
import { selectRailMode } from './helpers/sections'
import { installTauriMock, invokedCalls, type TauriMockOptions } from './helpers/tauriMock'

const DEMO_CONN = { id: 'c1', name: 'Demo', host: 'demo.local', port: 22, username: 'root' }

const entry = (parent: string, name: string, isDir: boolean, mode: string) => ({
  name,
  path: `${parent}${name}`,
  isDir,
  size: isDir ? 0 : 3,
  mode,
  modified: '',
})

const ROOT = [
  entry('/home/root/', 'a.txt', false, '100644'),
  entry('/home/root/', 'sub', true, '40755'),
]

async function openPanel(page: Page, opts: Partial<TauriMockOptions> = {}) {
  await installTauriMock(page, {
    connections: [DEMO_CONN],
    pollOutputChunks: [['root@demo:~$ ']],
    fileEntries: ROOT,
    ...opts,
  })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')
  await page.locator('.connection-item').click()
  await selectRailMode(page, 'files')
  await expect(page.locator('.tree-row', { hasText: 'a.txt' })).toBeVisible()
}

const openPermissions = async (page: Page, rowText: string) => {
  await page.locator('.tree-row', { hasText: rowText }).click({ button: 'right' })
  await page.locator('.context-menu .context-menu-item', { hasText: 'Permissions' }).click()
  await expect(page.locator('.file-perm-modal')).toBeVisible()
}

test('edits a file mode with rwx checkboxes and octal input', async ({ page }) => {
  await openPanel(page)
  await openPermissions(page, 'a.txt')

  const modal = page.locator('.file-perm-modal')
  const boxes = modal.locator('input[type="checkbox"]')
  const octal = modal.locator('.file-perm-octal input')
  await expect(boxes).toHaveCount(9)
  await expect(octal).toHaveValue('644')
  // owner r/w, group r, other r are set for 0644.
  await expect(boxes.nth(0)).toBeChecked()
  await expect(boxes.nth(1)).toBeChecked()
  await expect(boxes.nth(2)).not.toBeChecked()
  await expect(boxes.nth(3)).toBeChecked()

  await boxes.nth(2).check()
  await expect(octal).toHaveValue('744')
  await octal.fill('640')
  await expect(boxes.nth(0)).toBeChecked()
  await expect(boxes.nth(2)).not.toBeChecked()
  await expect(boxes.nth(3)).toBeChecked()
  await expect(boxes.nth(4)).not.toBeChecked()

  await modal.getByRole('button', { name: 'Save' }).click()
  await expect
    .poll(async () =>
      (await invokedCalls(page)).filter((c) => c.cmd === 'chmod_file').map((c) => c.args),
    )
    .toEqual([{ tabId: 1, path: '/home/root/a.txt', mode: 0o640 }])
  await expect(modal).toHaveCount(0)
  await expect(page.locator('.panel-toast-success')).toContainText('Permissions updated: a.txt')
})

test('directory defaults to 0755 and invalid octal stays open', async ({ page }) => {
  await openPanel(page)
  await openPermissions(page, 'sub')
  const modal = page.locator('.file-perm-modal')
  const octal = modal.locator('.file-perm-octal input')
  await expect(octal).toHaveValue('755')

  await octal.fill('888')
  await modal.getByRole('button', { name: 'Save' }).click()
  await expect(modal.locator('.file-perm-error')).toContainText('octal digits')
  expect((await invokedCalls(page)).filter((c) => c.cmd === 'chmod_file')).toHaveLength(0)

  await octal.fill('700')
  await modal.getByRole('button', { name: 'Save' }).click()
  await expect
    .poll(async () =>
      (await invokedCalls(page)).filter((c) => c.cmd === 'chmod_file').map((c) => c.args),
    )
    .toEqual([{ tabId: 1, path: '/home/root/sub', mode: 0o700 }])
})
