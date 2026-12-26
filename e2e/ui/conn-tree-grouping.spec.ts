import { test, expect, type Page } from './helpers/fixtures'
import { installTauriMock, invokedCalls } from './helpers/tauriMock'

// Nested connection groups: `/` in `ConnectionConfig.group` is a hierarchy
// separator, the sidebar derives a tree (collapsible, filter-aware, renameable,
// deletable) from it, and the editor accepts a full path instead of a flat name.

const TREE_CONNS = [
  { id: 'p1', name: 'East One', host: '10.0.1.1', port: 22, username: 'root', group: 'Prod/East' },
  {
    id: 'p2',
    name: 'Web One',
    host: '10.0.1.2',
    port: 22,
    username: 'root',
    group: 'Prod/East/Web',
  },
  { id: 'p3', name: 'West One', host: '10.0.2.1', port: 22, username: 'root', group: 'Prod/West' },
  { id: 'u1', name: 'Loose', host: '10.0.3.1', port: 22, username: 'root' },
]

/** A group header matched by its displayed (last-segment) name. */
const groupHeader = (page: Page, name: string) =>
  page.locator('.conn-group-header').filter({
    has: page.locator('.conn-group-name', { hasText: new RegExp(`^${name}$`) }),
  })

async function boot(page: Page, connections = TREE_CONNS) {
  await installTauriMock(page, { connections })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')
  await expect(page.locator('.connection-item')).toHaveCount(connections.length)
}

test('renders nested groups as a tree with subtree counts', async ({ page }) => {
  await boot(page)

  // Pre-order: Local Terminals, then Prod → East → Web, Prod → West, then Ungrouped.
  await expect(page.locator('.conn-group-name')).toHaveText([
    'Local',
    'Prod',
    'East',
    'Web',
    'West',
    'Ungrouped',
  ])
  await expect(groupHeader(page, 'Prod').locator('.conn-group-count')).toHaveText('3')
  await expect(groupHeader(page, 'East').locator('.conn-group-count')).toHaveText('2')
  await expect(groupHeader(page, 'Web').locator('.conn-group-count')).toHaveText('1')
  // The header shows only the last segment; the full path is the tooltip.
  await expect(groupHeader(page, 'East').locator('.conn-group-name')).toHaveAttribute(
    'title',
    'Prod/East',
  )
  await expect(page.locator('.conn-name')).toHaveText(['East One', 'Web One', 'West One', 'Loose'])
})

test('group names keep their original casing', async ({ page }) => {
  await boot(page, [
    {
      id: 'm1',
      name: 'Camel',
      host: '10.0.1.1',
      port: 22,
      username: 'root',
      group: 'myApp/ProdEast',
    },
  ])

  // The header renders user data verbatim, not an uppercase label.
  await expect(page.locator('.conn-group-name')).toHaveText(['Local', 'myApp', 'ProdEast'])
  const name = groupHeader(page, 'ProdEast').locator('.conn-group-name')
  expect(await name.evaluate((el) => getComputedStyle(el).textTransform)).toBe('none')
})

test('collapsing a parent hides its descendants and expanding restores them', async ({ page }) => {
  await boot(page)

  await groupHeader(page, 'East').click()
  await expect(page.locator('.conn-name')).toHaveText(['West One', 'Loose'])
  await expect(groupHeader(page, 'Web')).toHaveCount(0)

  await groupHeader(page, 'East').click()
  await expect(page.locator('.conn-name')).toHaveText(['East One', 'Web One', 'West One', 'Loose'])
  await expect(groupHeader(page, 'Web')).toBeVisible()
})

test('filtering expands collapsed ancestors and counts matches only', async ({ page }) => {
  await boot(page)

  await groupHeader(page, 'Prod').click()
  await expect(page.locator('.conn-name')).toHaveText(['Loose'])

  const search = page.locator('.nav-search input')
  await search.fill('Web One')
  await expect(page.locator('.conn-name')).toHaveText(['Web One'])
  await expect(groupHeader(page, 'Prod')).toBeVisible()
  await expect(groupHeader(page, 'East')).toBeVisible()
  await expect(groupHeader(page, 'Web')).toBeVisible()
  await expect(groupHeader(page, 'Prod').locator('.conn-group-count')).toHaveText('1')

  // Clearing the filter restores the user's own collapse choice.
  await search.fill('')
  await expect(page.locator('.conn-name')).toHaveText(['Loose'])
})

test('renaming edits the last segment only and rewrites the subtree', async ({ page }) => {
  await boot(page)

  await groupHeader(page, 'East').click({ button: 'right' })
  await page.locator('.context-menu-item', { hasText: 'Rename Group' }).click()
  const dialog = page.locator('.modal').filter({
    has: page.locator('.modal-title', { hasText: 'Rename Group' }),
  })
  await expect(dialog).toBeVisible()
  await expect(dialog.locator('.group-rename-parent')).toContainText('Parent group: Prod')
  const input = dialog.locator('input')
  await expect(input).toHaveValue('East')

  // A sibling already owns "Prod/West": refuse instead of merging.
  await input.fill('West')
  await page.keyboard.press('Enter')
  await expect(dialog.locator('.form-error')).toHaveText('A group with this path already exists.')
  expect((await invokedCalls(page)).filter((c) => c.cmd === 'rename_group')).toHaveLength(0)

  await input.fill('EMEA')
  await page.keyboard.press('Enter')
  await expect(dialog).toHaveCount(0)
  await expect
    .poll(async () =>
      (await invokedCalls(page))
        .filter((c) => c.cmd === 'rename_group')
        .map((c) => [c.args.oldName, c.args.newName]),
    )
    .toContainEqual(['Prod/East', 'Prod/EMEA'])

  await expect(groupHeader(page, 'EMEA')).toBeVisible()
  await expect(groupHeader(page, 'East')).toHaveCount(0)
  await expect(page.locator('.conn-name')).toHaveText(['East One', 'Web One', 'West One', 'Loose'])
})

test('deleting a nested group moves its connections up one level', async ({ page }) => {
  await boot(page)

  await groupHeader(page, 'East').click({ button: 'right' })
  await page.locator('.context-menu-item', { hasText: 'Delete Group' }).click()

  // The in-app dialog must not call delete_group until its Delete button is clicked.
  const confirm = page.locator('.modal', { hasText: 'Delete group "Prod/East"?' })
  await expect(confirm).toBeVisible()
  await confirm.locator('button', { hasText: 'Cancel' }).click()
  await expect(confirm).toHaveCount(0)
  expect((await invokedCalls(page)).filter((c) => c.cmd === 'delete_group')).toEqual([])

  await groupHeader(page, 'East').click({ button: 'right' })
  await page.locator('.context-menu-item', { hasText: 'Delete Group' }).click()
  await page.locator('.modal-actions .danger').click()

  await expect
    .poll(async () =>
      (await invokedCalls(page))
        .filter((c) => c.cmd === 'delete_group')
        .map((c) => c.args.groupName),
    )
    .toContain('Prod/East')

  // East One moves under Prod, and the former child Web becomes Prod/Web.
  await expect(page.locator('.conn-group-name')).toHaveText([
    'Local',
    'Prod',
    'Web',
    'West',
    'Ungrouped',
  ])
  await expect(page.locator('.conn-name')).toHaveText(['East One', 'Web One', 'West One', 'Loose'])
})

test('the editor validates a group path and normalizes it on save', async ({ page }) => {
  await boot(page)

  await page.getByRole('button', { name: 'New Connection' }).click()
  const modal = page.locator('.modal')
  await expect(modal).toBeVisible()
  await modal.locator('input[placeholder="My Server"]').fill('Validated')
  await modal.locator('input[placeholder="192.168.1.100"]').fill('10.0.5.5')

  const groupInput = modal.locator('.group-path-combo input')
  await groupInput.fill('Prod//Bad')
  await modal.locator('.btn-primary').click()
  await expect(modal.locator('.form-error')).toContainText('Use / between levels')
  await expect(modal).toBeVisible()
  expect((await invokedCalls(page)).filter((c) => c.cmd === 'save_connection')).toHaveLength(0)

  // Whitespace around segments is trimmed; the stored path is canonical.
  await groupInput.fill(' Prod / APAC ')
  await modal.locator('.btn-primary').click()
  await expect(modal).toBeHidden()
  const saved = (await invokedCalls(page)).filter((c) => c.cmd === 'save_connection').at(-1)?.args
    .config as Record<string, unknown>
  expect(saved.group).toBe('Prod/APAC')
  await expect(groupHeader(page, 'Prod')).toBeVisible()
  await expect(groupHeader(page, 'APAC')).toBeVisible()
})
