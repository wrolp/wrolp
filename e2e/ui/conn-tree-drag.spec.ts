import { test, expect, type Page } from './helpers/fixtures'
import { installTauriMock, invokedCalls } from './helpers/tauriMock'

// Drag-and-drop over the connection tree: connections move between levels and
// groups move subtrees. HTML5 drag events are dispatched with a real
// DataTransfer so React's own dragstart/dragover/drop handlers run.

const groupHeader = (page: Page, name: string) =>
  page.locator('.conn-group-header').filter({
    has: page.locator('.conn-group-name', { hasText: new RegExp(`^${name}$`) }),
  })

async function drag(page: Page, source: string, target: string, edge: 'before' | 'after') {
  await page.evaluate(
    ({ source, target, edge }) => {
      const src = document.querySelector<HTMLElement>(source)
      const tgt = document.querySelector<HTMLElement>(target)
      if (!src || !tgt) throw new Error(`missing drag element: ${source} -> ${target}`)
      const dataTransfer = new DataTransfer()
      const fire = (el: Element, type: string, clientX = 0, clientY = 0) => {
        el.dispatchEvent(
          new DragEvent(type, {
            bubbles: true,
            cancelable: true,
            dataTransfer,
            clientX,
            clientY,
          }),
        )
      }
      const rect = tgt.getBoundingClientRect()
      const x = rect.left + Math.min(24, rect.width / 2)
      const y = edge === 'before' ? rect.top + 2 : rect.bottom - 2
      fire(src, 'dragstart')
      fire(tgt, 'dragover', x, y)
      fire(tgt, 'drop', x, y)
      fire(src, 'dragend')
    },
    { source, target, edge },
  )
}

const reorderCalls = async (page: Page) =>
  (await invokedCalls(page)).filter((c) => c.cmd === 'reorder_connections').map((c) => c.args)

const callArgs = async (page: Page, cmd: string) =>
  (await invokedCalls(page)).filter((c) => c.cmd === cmd).map((c) => c.args)

type Conn = { id: string; name: string; host: string; port: number; group?: string }

async function boot(page: Page, connections: Conn[]) {
  await installTauriMock(page, { connections })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')
  await expect(page.locator('.connection-item')).toHaveCount(connections.length)
}

test('dragging a connection onto a child group moves it there', async ({ page }) => {
  await boot(page, [
    { id: 'p1', name: 'East One', host: '10.0.1.1', port: 22, group: 'Prod/East' },
    { id: 'p2', name: 'Web One', host: '10.0.1.2', port: 22, group: 'Prod/East/Web' },
    { id: 'p3', name: 'West One', host: '10.0.2.1', port: 22, group: 'Prod/West' },
  ])

  await drag(
    page,
    '.connection-item[data-conn-id="p1"]',
    '.conn-group[data-group-path="Prod/West"] .conn-group-header',
    'after',
  )

  await expect.poll(async () => (await reorderCalls(page)).length).toBe(1)
  const call = (await reorderCalls(page))[0]
  expect(call.orderedIds).toEqual(['p2', 'p3', 'p1'])
  expect(call.groupUpdates).toEqual({ p1: 'Prod/West' })

  // The row arrived in West; East still exists through its Web child.
  await expect(page.locator('.conn-name')).toHaveText(['Web One', 'West One', 'East One'])
  await expect(groupHeader(page, 'East')).toBeVisible()
  await expect(groupHeader(page, 'Web')).toBeVisible()
  await expect(groupHeader(page, 'West').locator('.conn-group-count')).toHaveText('2')
})

test('dragging a sibling group after another reorders the group list, not connections', async ({
  page,
}) => {
  await boot(page, [
    { id: 'p1', name: 'East One', host: '10.0.1.1', port: 22, group: 'Prod/East' },
    { id: 'p2', name: 'Web One', host: '10.0.1.2', port: 22, group: 'Prod/East/Web' },
    { id: 'p3', name: 'West One', host: '10.0.2.1', port: 22, group: 'Prod/West' },
  ])

  await drag(
    page,
    '.conn-group[data-group-path="Prod/East"] .conn-group-header',
    '.conn-group[data-group-path="Prod/West"] .conn-group-header',
    'after',
  )

  // Group order is its own list now: the connection array is not touched.
  await expect.poll(async () => (await callArgs(page, 'reorder_groups')).length).toBe(1)
  expect((await callArgs(page, 'reorder_groups'))[0]).toEqual({
    orderedPaths: ['Prod', 'Prod/West', 'Prod/East', 'Prod/East/Web'],
  })
  expect(await callArgs(page, 'rename_group')).toEqual([])
  expect(await reorderCalls(page)).toEqual([])
  await expect(page.locator('.conn-group-name')).toHaveText([
    'Local',
    'Prod',
    'West',
    'East',
    'Web',
  ])
})

test('dropping a group onto another parent renames the subtree and places it', async ({ page }) => {
  await boot(page, [
    { id: 'x1', name: 'Child Conn', host: '10.1.0.1', port: 22, group: 'A/Child' },
    { id: 'x2', name: 'Sub Conn', host: '10.2.0.1', port: 22, group: 'B/Sub' },
  ])

  // Drop Child on B/Sub's lower edge → Child becomes B's child, next to Sub.
  await drag(
    page,
    '.conn-group[data-group-path="A/Child"] .conn-group-header',
    '.conn-group[data-group-path="B/Sub"] .conn-group-header',
    'after',
  )

  // A cross-parent drop is a rename of the subtree plus the new group order;
  // the emptied `A` drops out of the order instead of lingering as a folder.
  await expect.poll(async () => (await callArgs(page, 'rename_group')).length).toBe(1)
  expect((await callArgs(page, 'rename_group'))[0]).toEqual({
    oldName: 'A/Child',
    newName: 'B/Child',
  })
  await expect.poll(async () => (await callArgs(page, 'reorder_groups')).length).toBe(1)
  expect((await callArgs(page, 'reorder_groups'))[0]).toEqual({
    orderedPaths: ['B', 'B/Sub', 'B/Child'],
  })
  await expect(page.locator('.conn-group-name')).toHaveText(['Local', 'B', 'Sub', 'Child'])
})

test('a group cannot be dropped into its own descendant', async ({ page }) => {
  await boot(page, [
    { id: 'y1', name: 'Parent Conn', host: '10.1.0.1', port: 22, group: 'A' },
    { id: 'y2', name: 'Child Conn', host: '10.1.0.2', port: 22, group: 'A/B' },
  ])

  await drag(
    page,
    '.conn-group[data-group-path="A"] .conn-group-header',
    '.conn-group[data-group-path="A/B"] .conn-group-header',
    'after',
  )

  expect(await reorderCalls(page)).toHaveLength(0)
  await expect(page.locator('.conn-group-name')).toHaveText(['Local', 'A', 'B'])
})
