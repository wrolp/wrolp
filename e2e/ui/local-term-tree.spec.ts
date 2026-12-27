import { test, expect, type Page } from './helpers/fixtures'
import { installTauriMock, invokedCalls } from './helpers/tauriMock'

// Local-terminal groups reuse the same `/`-separated group path model as
// connections: nested headers, descendant counts, collapse/filter, rename/delete,
// editor path validation and drag-and-drop.

const ENTRIES = [
  { id: 'lt1', name: 'Bash one', cwd: '/srv', shell: 'bash', group: 'Dev' },
  { id: 'lt2', name: 'Bash sub', cwd: '/srv/sub', shell: 'bash', group: 'Dev/Sub' },
  { id: 'lt3', name: 'Pwsh ops', cwd: 'C:\\ops', shell: 'powershell', group: 'Ops' },
  { id: 'lt4', name: 'Loose', cwd: 'C:\\tmp', shell: 'cmd' },
]

const localGroupHeader = (page: Page, name: string) =>
  page
    .locator('.local-terminals-group .conn-group .conn-group-header')
    .filter({ has: page.locator('.conn-group-name', { hasText: new RegExp(`^${name}$`) }) })

const localRow = (page: Page, name: string) =>
  page
    .locator('.local-terminals-group .local-term-item:not(.local-term-default)')
    .filter({ hasText: name })

const localNames = (page: Page) =>
  page.locator('.local-terminals-group .local-term-item:not(.local-term-default) .conn-item-name')

async function boot(page: Page, extras: Record<string, unknown> = {}) {
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await installTauriMock(page, { localTerminals: ENTRIES, ...extras })
  await page.goto('/')
  await expect(page.locator('.local-terminals-group')).toBeVisible()
}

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

test('renders nested local-terminal groups with counts and collapse/filter', async ({ page }) => {
  await boot(page)

  await expect(
    page.locator('.local-terminals-group .conn-group .conn-group-header .conn-group-name'),
  ).toHaveText(['Dev', 'Sub', 'Ops'])
  await expect(localGroupHeader(page, 'Dev').locator('.conn-group-count')).toHaveText('2')
  await expect(localGroupHeader(page, 'Sub').locator('.conn-group-count')).toHaveText('1')
  // Ungrouped entries sit directly under Local (no synthetic Ungrouped header).
  await expect(localNames(page)).toHaveText(['Loose', 'Bash one', 'Bash sub', 'Pwsh ops'])
  // Indentation: Local < root group header/rows < nested group header.
  const padLeft = (locator: ReturnType<typeof localGroupHeader>) =>
    locator.evaluate((el) => parseFloat(getComputedStyle(el).paddingLeft))
  const outerPad = await padLeft(page.locator('.local-terminals-group > .conn-group-header'))
  const devPad = await padLeft(localGroupHeader(page, 'Dev'))
  const subPad = await padLeft(localGroupHeader(page, 'Sub'))
  const loosePad = await padLeft(localRow(page, 'Loose'))
  const devRowPad = await padLeft(localRow(page, 'Bash one'))
  expect(devPad).toBeGreaterThan(outerPad)
  expect(subPad).toBeGreaterThan(devPad)
  expect(devRowPad).toBeGreaterThan(devPad)
  expect(loosePad).toBe(devPad)

  // Collapsing the parent hides both its entries and the nested header.
  await localGroupHeader(page, 'Dev').click()
  await expect(localGroupHeader(page, 'Sub')).toHaveCount(0)
  await expect(localNames(page)).toHaveText(['Loose', 'Pwsh ops'])

  // Filtering forces ancestors open and counts only the matches below them.
  await page.locator('.nav-search input').fill('Bash sub')
  await expect(localNames(page)).toHaveText(['Bash sub'])
  await expect(localGroupHeader(page, 'Dev').locator('.conn-group-count')).toHaveText('1')
  await expect(localGroupHeader(page, 'Sub')).toBeVisible()

  // Clearing restores the user's collapse choice.
  await page.locator('.nav-search input').fill('')
  await expect(localNames(page)).toHaveText(['Loose', 'Pwsh ops'])
})

test('renames and deletes a local group subtree', async ({ page }) => {
  await boot(page)

  await localGroupHeader(page, 'Dev').click({ button: 'right' })
  await page.locator('.context-menu-item', { hasText: 'Rename Group' }).click()
  const renameDialog = page.locator('.modal').filter({
    has: page.locator('.modal-title', { hasText: 'Rename Group' }),
  })
  const input = renameDialog.locator('input')
  await expect(input).toHaveValue('Dev')
  await input.fill('Platform')
  await page.keyboard.press('Enter')
  await expect
    .poll(async () =>
      (await invokedCalls(page))
        .filter((c) => c.cmd === 'rename_local_terminal_group')
        .map((c) => [c.args.oldName, c.args.newName]),
    )
    .toContainEqual(['Dev', 'Platform'])
  await expect(localGroupHeader(page, 'Platform')).toBeVisible()
  await expect(localGroupHeader(page, 'Sub')).toBeVisible()

  await localGroupHeader(page, 'Platform').click({ button: 'right' })
  await page.locator('.context-menu-item', { hasText: 'Delete Group' }).click()
  const confirm = page.locator('.modal', { hasText: 'Delete group "Platform"?' })
  await expect(confirm).toBeVisible()
  await confirm.locator('.modal-actions .danger').click()
  await expect
    .poll(async () =>
      (await invokedCalls(page))
        .filter((c) => c.cmd === 'delete_local_terminal_group')
        .map((c) => c.args.groupName),
    )
    .toContain('Platform')

  // Direct entries move up under Local, the child Sub survives as a root group.
  await expect(localGroupHeader(page, 'Sub')).toBeVisible()
  await expect(localGroupHeader(page, 'Ungrouped')).toHaveCount(0)
  await expect(localNames(page)).toHaveText(['Bash one', 'Loose', 'Bash sub', 'Pwsh ops'])
})

test('creates an empty local group from the section header', async ({ page }) => {
  await boot(page, { localTerminals: [], localTerminalGroups: [] })

  const outerHeader = page.locator('.local-terminals-group > .conn-group-header')
  await outerHeader.hover()
  await outerHeader.locator('button[aria-label="New group"]').click()
  const dialog = page.locator('.modal', { hasText: 'New group' })
  await dialog.locator('input').fill('Empty')
  await dialog.locator('button.primary').click()
  await expect
    .poll(async () =>
      (await invokedCalls(page))
        .filter((c) => c.cmd === 'create_local_terminal_group')
        .map((c) => c.args.path),
    )
    .toContain('Empty')
  const header = localGroupHeader(page, 'Empty')
  await expect(header).toBeVisible()
  await expect(header.locator('.conn-group-count')).toHaveText('0')
})

test('the local-terminal editor validates and normalizes the group path', async ({ page }) => {
  await boot(page)

  const row = localRow(page, 'Loose')
  await row.hover()
  await row.locator('.conn-item-edit').click()
  const modal = page.locator('.local-term-modal')
  await expect(modal).toBeVisible()

  const groupInput = modal.locator('.group-path-combo input')
  await groupInput.focus()
  const groupOption = modal.locator('.group-path-suggestions .group-path-option').first()
  await expect(groupOption).toBeVisible()
  expect(await groupOption.evaluate((el) => getComputedStyle(el).cursor)).toBe('pointer')
  const optionTextLeft = await groupOption.evaluate((el) => {
    const range = document.createRange()
    range.selectNodeContents(el)
    return range.getBoundingClientRect().left - el.getBoundingClientRect().left
  })
  expect(optionTextLeft).toBeLessThan(40)
  await groupInput.fill('Ops//Bad')
  await modal.locator('button.primary').click()
  await expect(modal.locator('.form-error')).toContainText('Use / between levels')
  await expect(modal).toBeVisible()
  expect((await invokedCalls(page)).filter((c) => c.cmd === 'save_local_terminals')).toHaveLength(0)

  await groupInput.fill(' Ops / Team ')
  await modal.locator('button.primary').click()
  await expect(modal).toBeHidden()
  const saved = (await invokedCalls(page)).filter((c) => c.cmd === 'save_local_terminals').at(-1)
    ?.args.entries as Array<Record<string, unknown>>
  expect(saved.find((e) => e.id === 'lt4')?.group).toBe('Ops/Team')
  await expect(localGroupHeader(page, 'Team')).toBeVisible()
})

test('the Local root header right-click menu creates groups and terminals', async ({ page }) => {
  await boot(page)

  const outerHeader = page.locator('.local-terminals-group > .conn-group-header')
  await outerHeader.click({ button: 'right' })
  const menu = page.locator('.context-menu')
  await expect(menu.locator('.context-menu-item')).toHaveText(['New group', 'Add Local Terminal'])

  await menu.locator('.context-menu-item', { hasText: 'New group' }).click()
  const dialog = page.locator('.modal', { hasText: 'New group' })
  await expect(dialog).toBeVisible()
  await dialog.locator('button', { hasText: 'Cancel' }).click()
  await expect(dialog).toHaveCount(0)

  await outerHeader.click({ button: 'right' })
  await page.locator('.context-menu-item', { hasText: 'Add Local Terminal' }).click()
  await expect(page.locator('.local-term-modal')).toBeVisible()
})

test('a local entry right-click menu moves it to another group', async ({ page }) => {
  await boot(page)

  await localRow(page, 'Loose').click({ button: 'right' })
  const menu = page.locator('.context-menu')
  await expect(menu.locator('.context-menu-label')).toHaveText('Move to group')
  await menu.locator('.context-menu-item[title="Dev"]').click()

  await expect
    .poll(async () =>
      (await invokedCalls(page))
        .filter((c) => c.cmd === 'save_local_terminals')
        .map(
          (c) =>
            (c.args.entries as Array<Record<string, unknown>>).find((e) => e.id === 'lt4')?.group,
        )
        .at(-1),
    )
    .toBe('Dev')
  await expect(localGroupHeader(page, 'Dev').locator('.conn-group-count')).toHaveText('3')
  await expect(localGroupHeader(page, 'Ungrouped')).toHaveCount(0)
})

test('dragging a local entry onto a group saves its new group and order', async ({ page }) => {
  await boot(page)

  await drag(
    page,
    '.local-terminals-group .local-term-item[data-row-key="litem:lt4"]',
    '.local-terminals-group .conn-group[data-group-path="Ops"] .conn-group-header',
    'after',
  )

  await expect
    .poll(
      async () => (await invokedCalls(page)).filter((c) => c.cmd === 'save_local_terminals').length,
    )
    .toBe(1)
  const saved = (await invokedCalls(page)).filter((c) => c.cmd === 'save_local_terminals').at(-1)
    ?.args.entries as Array<Record<string, unknown>>
  expect(saved.find((e) => e.id === 'lt4')?.group).toBe('Ops')
  expect(saved.map((e) => e.id)).toEqual(['lt1', 'lt2', 'lt3', 'lt4'])
  await expect(localGroupHeader(page, 'Ungrouped')).toHaveCount(0)
  await expect(localGroupHeader(page, 'Ops').locator('.conn-group-count')).toHaveText('2')
})

test('dropping a local entry on the Local header moves it back to no group', async ({ page }) => {
  await boot(page)

  await drag(
    page,
    '.local-terminals-group .local-term-item[data-row-key="litem:lt1"]',
    '.local-terminals-group > .conn-group-header',
    'after',
  )

  await expect
    .poll(async () =>
      (await invokedCalls(page))
        .filter((c) => c.cmd === 'save_local_terminals')
        .map(
          (c) =>
            (c.args.entries as Array<Record<string, unknown>>).find((e) => e.id === 'lt1')?.group,
        )
        .at(-1),
    )
    .toBeUndefined()
  await expect(localGroupHeader(page, 'Dev').locator('.conn-group-count')).toHaveText('1')
  // Ungrouped rows render directly under Local, before the named groups.
  await expect(localNames(page)).toHaveText(['Loose', 'Bash one', 'Bash sub', 'Pwsh ops'])
})

test('dragging a local group subtree only reorders the group list', async ({ page }) => {
  await boot(page)

  await drag(
    page,
    '.local-terminals-group .conn-group[data-group-path="Dev"] .conn-group-header',
    '.local-terminals-group .conn-group[data-group-path="Ops"] .conn-group-header',
    'after',
  )

  await expect
    .poll(async () =>
      (await invokedCalls(page))
        .filter((c) => c.cmd === 'reorder_local_terminal_groups')
        .map((c) => c.args.orderedPaths),
    )
    .toContainEqual(['Ops', 'Dev', 'Dev/Sub'])
  expect((await invokedCalls(page)).filter((c) => c.cmd === 'rename_local_terminal_group')).toEqual(
    [],
  )
  await expect(
    page.locator('.local-terminals-group .conn-group .conn-group-header .conn-group-name'),
  ).toHaveText(['Ops', 'Dev', 'Sub'])
})
