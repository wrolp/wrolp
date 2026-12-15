import { test, expect, type Page } from './helpers/fixtures'
import { selectRailMode } from './helpers/sections'
import { installTauriMock, invokedCalls } from './helpers/tauriMock'

// Moving files/folders inside the Files panel by dragging a row onto a folder
// row (or onto the blank list area for the browsed directory). The drop reuses
// the rename command; collisions and self/descendant drops are refused.

const DEMO_CONN = { id: 'c1', name: 'Demo', host: 'demo.local', port: 22, username: 'root' }

const entry = (parent: string, name: string, isDir: boolean) => ({
  name,
  path: `${parent}${name}`,
  isDir,
  size: isDir ? 0 : 3,
  mode: isDir ? 'drwxr-xr-x' : '-rw-r--r--',
  modified: '',
})

const ROOT = [
  entry('/home/root/', 'a.txt', false),
  entry('/home/root/', 'b.txt', false),
  entry('/home/root/', 'sub', true),
  entry('/home/root/', 'inner', false),
]
const SUB = [entry('/home/root/sub/', 'deep', true)]
const DEEP = []

const row = (page: Page, name: string, isDir = false) =>
  page.locator(`.tree-row.${isDir ? 'dir' : 'file'}`, { hasText: name })

async function openPanel(page: Page, filesByDir: Record<string, unknown[]> = {}) {
  await installTauriMock(page, {
    connections: [DEMO_CONN],
    pollOutputChunks: [['root@demo:~$ ']],
    fileEntries: ROOT,
    filesByDir: { '/home/root/sub': SUB, '/home/root/sub/deep': DEEP, ...filesByDir },
  })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')
  await page.locator('.connection-item').click()
  await selectRailMode(page, 'files')
  await expect(row(page, 'a.txt')).toBeVisible()
}

/** Start a synthetic in-panel drag of `srcName`; keeps the DataTransfer on window
 *  so follow-up dragover/drop events can share it. */
async function dragStart(page: Page, srcName: string, isDir = false) {
  await page.evaluate(() => {
    const w = window as unknown as {
      __dragImageCalls?: Array<{ className: string; text: string; x: number; y: number }>
    }
    if (w.__dragImageCalls) return
    w.__dragImageCalls = []
    const proto = DataTransfer.prototype
    const orig = proto.setDragImage
    proto.setDragImage = function (el: Element, x: number, y: number) {
      w.__dragImageCalls!.push({
        className: (el as HTMLElement).className,
        text: el.textContent ?? '',
        x,
        y,
      })
      return orig.call(this, el, x, y)
    }
  })
  await page.evaluate(
    ({ srcName, isDir }) => {
      const dt = new DataTransfer()
      Object.assign(window, { __dragDt: dt })
      const src = Array.from(document.querySelectorAll(`.tree-row.${isDir ? 'dir' : 'file'}`)).find(
        (r) => r.textContent?.includes(srcName),
      )
      if (!src) throw new Error(`no draggable row ${srcName}`)
      src.dispatchEvent(
        new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }),
      )
    },
    { srcName, isDir },
  )
}

async function lastDragImage(page: Page) {
  return page.evaluate(
    () =>
      (
        window as unknown as {
          __dragImageCalls?: Array<{ className: string; text: string; x: number; y: number }>
        }
      ).__dragImageCalls?.at(-1) ?? null,
  )
}

async function dragOver(page: Page, destName: string, isDir = true) {
  await page.evaluate(
    ({ destName, isDir }) => {
      const dt = (window as unknown as { __dragDt: DataTransfer }).__dragDt
      const dest = Array.from(
        document.querySelectorAll(`.tree-row.${isDir ? 'dir' : 'file'}`),
      ).find((r) => r.textContent?.includes(destName))
      if (!dest) throw new Error(`no drop row ${destName}`)
      const rect = dest.getBoundingClientRect()
      const x = rect.left + 20
      const y = rect.top + rect.height / 2
      dest.dispatchEvent(
        new DragEvent('dragover', {
          bubbles: true,
          cancelable: true,
          clientX: x,
          clientY: y,
          dataTransfer: dt,
        }),
      )
    },
    { destName, isDir },
  )
}

async function drop(page: Page, destName: string, isDir = true) {
  await page.evaluate(
    ({ destName, isDir }) => {
      const dt = (window as unknown as { __dragDt: DataTransfer }).__dragDt
      const dest = Array.from(
        document.querySelectorAll(`.tree-row.${isDir ? 'dir' : 'file'}`),
      ).find((r) => r.textContent?.includes(destName))
      if (!dest) throw new Error(`no drop row ${destName}`)
      const rect = dest.getBoundingClientRect()
      const x = rect.left + 20
      const y = rect.top + rect.height / 2
      dest.dispatchEvent(
        new DragEvent('drop', {
          bubbles: true,
          cancelable: true,
          clientX: x,
          clientY: y,
          dataTransfer: dt,
        }),
      )
      dest.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }))
    },
    { destName, isDir },
  )
}

test('dragging a file onto a folder row moves it there', async ({ page }) => {
  await openPanel(page)

  await dragStart(page, 'a.txt')
  await expect(row(page, 'a.txt')).toHaveClass(/dragging/)
  expect(await lastDragImage(page)).toEqual({
    className: 'file-drag-ghost',
    text: 'a.txt',
    x: 14,
    y: 14,
  })
  await expect(page.locator('.file-drag-ghost')).toHaveText('a.txt')
  await dragOver(page, 'sub')
  await expect(row(page, 'sub', true)).toHaveClass(/drop-target/)
  await drop(page, 'sub')
  await expect(page.locator('.file-drag-ghost')).toHaveCount(0)

  await expect
    .poll(async () =>
      (await invokedCalls(page)).filter((c) => c.cmd === 'rename_file').map((c) => c.args),
    )
    .toEqual([{ tabId: 1, oldPath: '/home/root/a.txt', newPath: '/home/root/sub/a.txt' }])
  await expect(page.locator('.panel-toast-success')).toContainText(
    'Moved "a.txt" to /home/root/sub',
  )
  await expect(row(page, 'a.txt')).not.toHaveClass(/dragging/)
})

test('dragging a multi-selection moves every selected item', async ({ page }) => {
  await openPanel(page)
  await row(page, 'a.txt').click()
  await row(page, 'b.txt').click({ modifiers: ['Control'] })

  await dragStart(page, 'a.txt')
  await expect(row(page, 'a.txt')).toHaveClass(/dragging/)
  await expect(row(page, 'b.txt')).toHaveClass(/dragging/)
  expect(await lastDragImage(page)).toEqual({
    className: 'file-drag-ghost',
    text: 'a.txt+1',
    x: 14,
    y: 14,
  })
  await expect(page.locator('.file-drag-ghost-name')).toHaveText('a.txt')
  await expect(page.locator('.file-drag-ghost-count')).toHaveText('+1')
  await dragOver(page, 'sub')
  await expect(row(page, 'sub', true)).toHaveClass(/drop-target/)
  await drop(page, 'sub')

  await expect
    .poll(async () =>
      (await invokedCalls(page)).filter((c) => c.cmd === 'rename_file').map((c) => c.args),
    )
    .toEqual([
      { tabId: 1, oldPath: '/home/root/a.txt', newPath: '/home/root/sub/a.txt' },
      { tabId: 1, oldPath: '/home/root/b.txt', newPath: '/home/root/sub/b.txt' },
    ])
  await expect(page.locator('.panel-toast-success')).toContainText(
    'Moved 2 items to /home/root/sub',
  )
  await expect(row(page, 'a.txt')).not.toHaveClass(/dragging/)
  await expect(row(page, 'b.txt')).not.toHaveClass(/dragging/)
})

test('dropping a file onto blank list space moves it into the browsed directory', async ({
  page,
}) => {
  await openPanel(page)
  // Expand `sub` and drag its child back up to the root listing.
  await row(page, 'sub', true).click()
  await expect(row(page, 'deep', true)).toBeVisible()

  await dragStart(page, 'deep', true)
  await page.evaluate(() => {
    const dt = (window as unknown as { __dragDt: DataTransfer }).__dragDt
    const list = document.querySelector('.file-list')!
    const rect = list.getBoundingClientRect()
    const x = rect.left + rect.width / 2
    const y = rect.bottom - 8
    list.dispatchEvent(
      new DragEvent('dragover', {
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: y,
        dataTransfer: dt,
      }),
    )
    list.dispatchEvent(
      new DragEvent('drop', {
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: y,
        dataTransfer: dt,
      }),
    )
    list.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }))
  })

  await expect
    .poll(async () =>
      (await invokedCalls(page)).filter((c) => c.cmd === 'rename_file').map((c) => c.args),
    )
    .toEqual([{ tabId: 1, oldPath: '/home/root/sub/deep', newPath: '/home/root/deep' }])
})

test('a drop that would overwrite an existing name is refused', async ({ page }) => {
  await openPanel(page, {
    '/home/root/sub': [...SUB, entry('/home/root/sub/', 'a.txt', false)],
  })

  await dragStart(page, 'a.txt')
  await dragOver(page, 'sub')
  await drop(page, 'sub')

  await expect(page.locator('.panel-toast-error')).toContainText('already exists')
  expect((await invokedCalls(page)).filter((c) => c.cmd === 'rename_file')).toHaveLength(0)
})

test('a folder cannot be dropped into its own descendant', async ({ page }) => {
  await openPanel(page)
  await row(page, 'sub', true).click()
  await expect(row(page, 'deep', true)).toBeVisible()

  await dragStart(page, 'sub', true)
  await expect(row(page, 'sub', true)).toHaveClass(/dragging/)
  await dragOver(page, 'deep')
  await expect(row(page, 'deep', true)).not.toHaveClass(/drop-target/)
  await drop(page, 'deep')

  expect((await invokedCalls(page)).filter((c) => c.cmd === 'rename_file')).toHaveLength(0)
})
