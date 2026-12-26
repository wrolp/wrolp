import { test, expect, type Page } from './helpers/fixtures'
import { installTauriMock, invokedCalls } from './helpers/tauriMock'

// 方案 B-lite: groups can be declared on their own (empty groups, created with
// the "New group" dialog or a group's "New sub-group…" item), and their sibling
// order lives in a declared list — independent of the connection array.

const CONNS = [
  { id: 'c1', name: 'Alpha', host: '10.0.1.1', port: 22, username: 'root', group: 'A' },
  { id: 'c2', name: 'Beta', host: '10.0.1.2', port: 22, username: 'root', group: 'B' },
]

async function boot(page: Page, opts: Record<string, unknown> = {}) {
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await installTauriMock(page, { connections: CONNS, ...opts })
  await page.goto('/')
  await expect(page.locator('.conn-group-header')).not.toHaveCount(0)
}

const header = (page: Page, name: string) =>
  page.locator('.conn-group-header').filter({
    has: page.locator('.conn-group-name', { hasText: new RegExp(`^${name}$`) }),
  })

const calls = async (page: Page, cmd: string) =>
  (await invokedCalls(page)).filter((c) => c.cmd === cmd).map((c) => c.args)

const newGroupDialog = (page: Page) => page.locator('.modal', { hasText: 'New group' })

test('the New group dialog declares an empty group and shows it with a zero count', async ({
  page,
}) => {
  await boot(page)

  await page.locator('.conn-new-group-btn').click()
  const dialog = newGroupDialog(page)
  await expect(dialog).toBeVisible()

  // The box is a name: too long a name is refused before anything is sent.
  await dialog.locator('input').fill('L'.repeat(49))
  await dialog.locator('button[type="submit"]').click()
  await expect(dialog.locator('.form-error')).toContainText('1-48 characters')
  expect(await calls(page, 'create_group')).toEqual([])

  await dialog.locator('input').fill('Lab')
  await dialog.locator('button[type="submit"]').click()
  await expect(dialog).toBeHidden()
  expect(await calls(page, 'create_group')).toEqual([{ path: 'Lab' }])

  // The empty group is part of the tree with a zero count and no rows.
  const lab = header(page, 'Lab')
  await expect(lab).toBeVisible()
  await expect(lab.locator('.conn-group-count')).toHaveText('0')
  await expect(page.locator('.connection-item')).toHaveCount(2)

  // Declaring the same name again is refused with the conflict message.
  await page.locator('.conn-new-group-btn').click()
  await dialog.locator('input').fill('Lab')
  await dialog.locator('button[type="submit"]').click()
  await expect(dialog.locator('.form-error')).toHaveText('A group with this path already exists.')
  expect(await calls(page, 'create_group')).toEqual([{ path: 'Lab' }])
})

test('a name containing / (a subnet group) stays one group, stored escaped', async ({ page }) => {
  await boot(page)

  await page.locator('.conn-new-group-btn').click()
  const dialog = newGroupDialog(page)
  await dialog.locator('input').fill('192.168.1.0/24')
  await dialog.locator('button[type="submit"]').click()
  await expect(dialog).toBeHidden()

  // One level — the slash is part of the name, escaped in the stored path.
  expect(await calls(page, 'create_group')).toEqual([{ path: '192.168.1.0\\/24' }])
  await expect(page.locator('.conn-group-name')).toHaveText(['Local', '192.168.1.0/24', 'A', 'B'])
  const cidr = page.locator('.conn-group[data-group-path="192.168.1.0\\\\/24"]')
  await expect(cidr).toHaveCount(1)
  await expect(cidr.locator('.conn-group-name')).toHaveAttribute('title', '192.168.1.0/24')

  // The connection form's path field: the suggestion shows the readable name
  // and fills in the escaped path when clicked.
  await header(page, 'A').hover()
  await page.locator('.conn-group-add[title="Add connection to A"]').click()
  const combo = page.locator('.group-path-combo input')
  await combo.fill('192.168')
  const option = page.locator('.group-path-option', { hasText: '192.168.1.0/24' })
  await expect(option).toHaveCount(1)
  await option.click()
  await expect(combo).toHaveValue('192.168.1.0\\/24')
})

test('renaming a subnet group edits the readable name and keeps it escaped', async ({ page }) => {
  await boot(page, { groups: ['192.168.1.0\\/24'] })

  const cidr = page.locator('.conn-group[data-group-path="192.168.1.0\\\\/24"]')
  await expect(cidr.locator('.conn-group-name')).toHaveText('192.168.1.0/24')

  await header(page, '192.168.1.0/24').click({ button: 'right' })
  await page.locator('.context-menu-item', { hasText: 'Rename Group' }).click()
  const rename = page.locator('.modal', { hasText: 'Rename Group' })
  // Prefilled with the readable name (no visible backslash).
  await expect(rename.locator('input')).toHaveValue('192.168.1.0/24')
  await rename.locator('input').fill('10.0.0.0/8')
  await rename.locator('button[type="submit"]').click()
  await expect
    .poll(async () => await calls(page, 'rename_group'))
    .toEqual([{ oldName: '192.168.1.0\\/24', newName: '10.0.0.0\\/8' }])
  // Declared groups sort ahead of connection-derived ones.
  await expect(page.locator('.conn-group-name')).toHaveText(['Local', '10.0.0.0/8', 'A', 'B'])
})

test('the connection form takes a subnet group as an escaped path', async ({ page }) => {
  await boot(page)

  await page.getByRole('button', { name: 'New Connection' }).click()
  const modal = page.locator('.modal')
  await expect(modal).toBeVisible()
  await modal.locator('input[placeholder="My Server"]').fill('Subnet Host')
  await modal.locator('input[placeholder="192.168.1.100"]').fill('10.0.9.9')

  // This box is a *path*: an unescaped `/` starts a sub-group, so a subnet name
  // is typed with `\/` (the hint under the box says exactly that).
  const groupInput = modal.locator('.group-path-combo input')
  await expect(groupInput).toHaveAttribute('placeholder', 'Group path, use / for sub-groups')
  await expect(modal).toContainText('is written 192.168.1.0\\/24')
  await groupInput.fill('Prod/192.168.1.0\\/24/Web')
  await modal.locator('.btn-primary').click()
  await expect(modal).toBeHidden()

  const saved = (await invokedCalls(page)).filter((c) => c.cmd === 'save_connection').at(-1)?.args
    .config as Record<string, unknown>
  expect(saved.group).toBe('Prod/192.168.1.0\\/24/Web')

  // One header reads "192.168.1.0/24" under Prod — not two levels "192.168.1.0" › "24".
  await expect(header(page, '192.168.1.0/24')).toBeVisible()
  await expect(header(page, '24')).toHaveCount(0)
  await expect(page.locator('.conn-group-name')).toHaveText([
    'Local',
    'A',
    'B',
    'Prod',
    '192.168.1.0/24',
    'Web',
  ])
  await expect(page.locator('.connection-item', { hasText: 'Subnet Host' })).toBeVisible()
})

test('a group menu offers New sub-group and prefixes the parent path', async ({ page }) => {
  await boot(page)

  await header(page, 'A').click({ button: 'right' })
  await page.locator('.context-menu-item', { hasText: 'New sub-group…' }).click()

  const dialog = newGroupDialog(page)
  await expect(dialog).toBeVisible()
  await expect(dialog.locator('.group-rename-parent')).toContainText('A')

  await dialog.locator('input').fill('Sub')
  await dialog.locator('button[type="submit"]').click()
  await expect(dialog).toBeHidden()
  expect(await calls(page, 'create_group')).toEqual([{ path: 'A/Sub' }])
  await expect(header(page, 'Sub')).toBeVisible()
})

test('a declared group keeps the sibling order even when connections say otherwise', async ({
  page,
}) => {
  // Connection order says A then B; the declared list says B before A.
  await boot(page, { groups: ['B', 'A'] })

  await expect(page.locator('.conn-group-name')).toHaveText(['Local', 'B', 'A'])

  // Dragging A before B rewrites the declared list, not the connections.
  await page.evaluate(() => {
    const src = document.querySelector<HTMLElement>(
      '.conn-group[data-group-path="A"] .conn-group-header',
    )!
    const tgt = document.querySelector<HTMLElement>(
      '.conn-group[data-group-path="B"] .conn-group-header',
    )!
    const dt = new DataTransfer()
    const fire = (el: Element, type: string, x: number, y: number) =>
      el.dispatchEvent(
        new DragEvent(type, {
          bubbles: true,
          cancelable: true,
          dataTransfer: dt,
          clientX: x,
          clientY: y,
        }),
      )
    const r = tgt.getBoundingClientRect()
    fire(src, 'dragstart', 0, 0)
    fire(tgt, 'dragover', r.left + 10, r.top + 2)
    fire(tgt, 'drop', r.left + 10, r.top + 2)
    fire(src, 'dragend', 0, 0)
  })

  await expect.poll(async () => (await calls(page, 'reorder_groups')).length).toBe(1)
  expect((await calls(page, 'reorder_groups'))[0]).toEqual({ orderedPaths: ['A', 'B'] })
  expect(await calls(page, 'reorder_connections')).toEqual([])
  await expect(page.locator('.conn-group-name')).toHaveText(['Local', 'A', 'B'])
})

test('an empty group accepts a dropped connection', async ({ page }) => {
  await boot(page, { groups: ['Lab'] })
  await expect(header(page, 'Lab').locator('.conn-group-count')).toHaveText('0')

  await page.evaluate(() => {
    const src = document.querySelector<HTMLElement>('.connection-item[data-conn-id="c1"]')!
    const tgt = document.querySelector<HTMLElement>(
      '.conn-group[data-group-path="Lab"] .conn-group-header',
    )!
    const dt = new DataTransfer()
    const fire = (el: Element, type: string, x: number, y: number) =>
      el.dispatchEvent(
        new DragEvent(type, {
          bubbles: true,
          cancelable: true,
          dataTransfer: dt,
          clientX: x,
          clientY: y,
        }),
      )
    const r = tgt.getBoundingClientRect()
    fire(src, 'dragstart', 0, 0)
    fire(tgt, 'dragover', r.left + 10, r.bottom - 2)
    fire(tgt, 'drop', r.left + 10, r.bottom - 2)
    fire(src, 'dragend', 0, 0)
  })

  await expect.poll(async () => (await calls(page, 'reorder_connections')).length).toBe(1)
  const call = (await calls(page, 'reorder_connections'))[0]
  expect(call.groupUpdates).toEqual({ c1: 'Lab' })

  // The connection row shows up under the formerly empty group.
  await expect(header(page, 'Lab').locator('.conn-group-count')).toHaveText('1')
  await expect(page.locator('.connection-item', { hasText: 'Alpha' })).toBeVisible()
})

test('an empty group survives being emptied and until it is deleted', async ({ page }) => {
  await boot(page, { groups: ['Lab', 'Lab/Empty'] })

  // Rename the declared-only group: the declared list follows the new prefix.
  await header(page, 'Empty').click({ button: 'right' })
  await page.locator('.context-menu-item', { hasText: 'Rename Group' }).click()
  const rename = page.locator('.modal', { hasText: 'Rename Group' })
  await rename.locator('input').fill('Full')
  await rename.locator('button[type="submit"]').click()
  // Declared groups sort ahead of connection-derived ones: Lab, Full, then A, B.
  await expect(page.locator('.conn-group-name')).toHaveText(['Local', 'Lab', 'Full', 'A', 'B'])
  expect(await calls(page, 'rename_group')).toEqual([{ oldName: 'Lab/Empty', newName: 'Lab/Full' }])

  // Deleting it removes the declared entry for good.
  await header(page, 'Full').click({ button: 'right' })
  await page.locator('.context-menu-item', { hasText: 'Delete Group' }).click()
  const dialog = page.locator('.modal-actions')
  await expect(dialog).toBeVisible()
  await dialog.locator('.danger').click()
  await expect(header(page, 'Full')).toHaveCount(0)
})

test('a workspace with only declared groups still renders them (no "no connections" card)', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await installTauriMock(page, { connections: [], groups: ['Lab'] })
  await page.goto('/')

  await expect(header(page, 'Lab')).toBeVisible()
  await expect(page.locator('.empty-state')).toHaveCount(0)
})
