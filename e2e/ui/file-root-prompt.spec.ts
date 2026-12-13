import { test, expect, type Page } from './helpers/fixtures'
import { installTauriMock, invokedCalls } from './helpers/tauriMock'

// Typing a path outside the panel's root used to raise the WebView's native
// window.confirm — an OS-styled box with system-language buttons in the
// platform's order. The same question now goes through the app's own
// ConfirmDialog: dark modal, footer buttons right-aligned (Cancel, then OK).

const HOME = [
  {
    name: '.config',
    path: '/home/root/.config',
    isDir: true,
    size: 0,
    mode: 'drwxr-xr-x',
    modified: '',
  },
]
const FILES: Record<string, unknown[]> = { '': HOME, '~': HOME }

const listed = async (page: Page) =>
  (await invokedCalls(page))
    .filter((c) => c.cmd === 'list_files' || c.cmd === 'target_list_files')
    .map((c) => String(c.args.path))

/** Open a local shell tab and its Files panel. The panel roots at "" (the
 *  local shell's cwd), so a relative path like `~` counts as outside it. */
async function openLocalFiles(page: Page) {
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await installTauriMock(page, {
    pollOutputChunks: [['$ ']],
    filesByDir: FILES,
  })
  await page.goto('/')
  await page.locator('.conn-item.local-term-item').first().click()
  await page.locator('.rail-item[data-mode="files"]').click()
  await expect(page.locator('.file-panel')).toBeVisible()
  await expect(page.locator('.file-panel .tree-row').first()).toBeVisible()
}

async function typePath(page: Page, path: string) {
  await page.locator('.file-path-text').click()
  await page.locator('.file-path-input').fill(path)
  await page.locator('.file-path-input').press('Enter')
}

test('an outside-root path asks through the app dialog, not window.confirm', async ({ page }) => {
  const nativeDialogs: string[] = []
  page.on('dialog', (d) => {
    nativeDialogs.push(d.message())
    void d.dismiss()
  })
  await openLocalFiles(page)

  await typePath(page, '~')

  const dialog = page.locator('.modal.confirm-dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('"~" is outside the current root directory')
  expect(nativeDialogs).toEqual([])

  const footer = dialog.locator('.modal-footer')
  expect(await footer.evaluate((el) => getComputedStyle(el).justifyContent)).toBe('flex-end')
  const cancel = footer.locator('.btn-cancel')
  const ok = footer.locator('.btn-primary')
  await expect(cancel).toHaveText('Cancel')
  await expect(ok).toHaveText('OK')
  const [cancelBox, okBox, modalBox] = await Promise.all([
    cancel.boundingBox(),
    ok.boundingBox(),
    dialog.boundingBox(),
  ])
  if (!cancelBox || !okBox || !modalBox) throw new Error('dialog not laid out')
  // Right-aligned pair: cancel sits left of OK, and OK hugs the footer's edge.
  expect(cancelBox.x).toBeLessThan(okBox.x)
  expect(modalBox.x + modalBox.width - (okBox.x + okBox.width)).toBeLessThan(40)
})

test('cancel keeps the current directory; OK re-roots and lists the typed path', async ({
  page,
}) => {
  await openLocalFiles(page)

  await typePath(page, '~')
  await page.locator('.modal.confirm-dialog .btn-cancel').click()
  await expect(page.locator('.modal.confirm-dialog')).toHaveCount(0)
  expect(await listed(page)).not.toContain('~')

  await typePath(page, '~')
  await page.locator('.modal.confirm-dialog .btn-primary').click()
  await expect(page.locator('.modal.confirm-dialog')).toHaveCount(0)
  await expect.poll(() => listed(page)).toContain('~')
})
