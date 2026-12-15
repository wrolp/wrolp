import { test, expect } from './helpers/fixtures'
import { selectRailMode } from './helpers/sections'
import { installTauriMock, invokedCalls } from './helpers/tauriMock'

const DEMO_CONN = { id: 'c1', name: 'Demo', host: 'demo.local', port: 22, username: 'alice' }
const ENTRIES = [
  {
    name: 'a.txt',
    path: '/home/alice/a.txt',
    isDir: false,
    size: 3,
    mode: '100644',
    modified: '',
  },
]

test('file panel shows the current connection user and reflects SFTP user switches', async ({
  page,
}) => {
  await installTauriMock(page, {
    connections: [DEMO_CONN],
    pollOutputChunks: [['alice@demo:~$ ']],
    fileEntries: ENTRIES,
  })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')
  await page.locator('.connection-item').click()
  await selectRailMode(page, 'files')
  await expect(page.locator('.tree-row.file', { hasText: 'a.txt' })).toBeVisible()

  const chip = page.locator('.file-panel .file-sftp-user')
  await expect(chip).toContainText('alice')
  await expect(chip).toHaveAttribute('title', /Current user: alice/)

  // Clicking the chip opens the existing switch-user form.
  await chip.click()
  const form = page.locator('.file-switch-user')
  await expect(form).toBeVisible()
  await form.locator('input').nth(0).fill('bob')
  await form.locator('input[type="password"]').fill('secret')
  await form.locator('button').first().click()

  await expect
    .poll(async () =>
      (await invokedCalls(page))
        .filter((c) => c.cmd === 'switch_sftp_user')
        .map((c) => c.args.username),
    )
    .toEqual(['bob'])
  await expect(chip).toContainText('bob')
  await expect(page.locator('.file-sftp-user')).toHaveCount(1)

  // Restoring the original identity brings back the connection's own user.
  await page.locator('.file-toolbar .icon-btn[title="Restore original user"]').click()
  await expect
    .poll(async () => (await invokedCalls(page)).filter((c) => c.cmd === 'revert_sftp_user').length)
    .toBe(1)
  await expect(chip).toContainText('alice')
})
