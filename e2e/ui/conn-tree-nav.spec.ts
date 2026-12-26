import { test, expect, type Page } from './helpers/fixtures'
import { installTauriMock, invokedCalls } from './helpers/tauriMock'

// Phase 4 of the connections tree: keyboard navigation (arrows / Enter), the
// roving tab stop, "Copy path" in the group menu, and the locate button that
// reveals the focused tab's connection.

const TREE_CONNS = [
  { id: 'c1', name: 'Web', host: '10.0.1.1', port: 22, username: 'root', group: 'Prod/East' },
  { id: 'c2', name: 'DB', host: '10.0.1.2', port: 22, username: 'root', group: 'Prod/West' },
  { id: 'c3', name: 'Loose', host: '10.0.1.3', port: 22, username: 'root' },
]

async function boot(page: Page, opts: Record<string, unknown> = {}) {
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await installTauriMock(page, { connections: TREE_CONNS, ...opts })
  await page.goto('/')
  await expect(page.locator('.connection-item')).toHaveCount(3)
}

/** data-row-key of whatever row currently owns keyboard focus. */
const focusedRow = (page: Page) =>
  page.evaluate(() => document.activeElement?.getAttribute('data-row-key') ?? null)

const header = (page: Page, name: string) =>
  page.locator('.conn-group-header').filter({
    has: page.locator('.conn-group-name', { hasText: new RegExp(`^${name}$`) }),
  })

test('arrow keys move through the visible tree and fold/unfold groups', async ({ page }) => {
  await boot(page)

  // Tree order: Prod → East → Web → West → DB → Ungrouped → Loose.
  const prod = header(page, 'Prod')
  await prod.focus()
  expect(await focusedRow(page)).toBe('group:Prod')

  await page.keyboard.press('ArrowDown')
  expect(await focusedRow(page)).toBe('group:Prod/East')

  // Right on an expanded group steps into its first child instead of re-opening.
  await page.keyboard.press('ArrowRight')
  expect(await focusedRow(page)).toBe('conn:c1')

  // Right on a connection does nothing (it has no children).
  await page.keyboard.press('ArrowRight')
  expect(await focusedRow(page)).toBe('conn:c1')

  await page.keyboard.press('ArrowDown')
  expect(await focusedRow(page)).toBe('group:Prod/West')

  await page.keyboard.press('ArrowUp')
  expect(await focusedRow(page)).toBe('conn:c1')

  // Left on a connection folds back to its own group header.
  await page.keyboard.press('ArrowLeft')
  expect(await focusedRow(page)).toBe('group:Prod/East')

  // Left on an expanded group collapses it; the first child leaves the list.
  await page.keyboard.press('ArrowLeft')
  await expect(header(page, 'East')).toHaveAttribute('aria-expanded', 'false')
  await expect(page.locator('.connection-item', { hasText: 'Web' })).toBeHidden()
  expect(await focusedRow(page)).toBe('group:Prod/East')

  // Left again on the now-collapsed child walks up to its parent header.
  await page.keyboard.press('ArrowLeft')
  expect(await focusedRow(page)).toBe('group:Prod')

  // Right on a collapsed group opens it in place (focus stays on the header).
  await page.keyboard.press('ArrowLeft')
  await expect(prod).toHaveAttribute('aria-expanded', 'false')
  await page.keyboard.press('ArrowRight')
  await expect(prod).toHaveAttribute('aria-expanded', 'true')
  expect(await focusedRow(page)).toBe('group:Prod')

  // Home / End jump to the two ends of the visible rows.
  await page.keyboard.press('End')
  expect(await focusedRow(page)).toBe('conn:c3')
  await page.keyboard.press('Home')
  expect(await focusedRow(page)).toBe('group:Prod')
})

test('Enter and Space activate the focused row like a click does', async ({ page }) => {
  await boot(page)

  // Space on a header toggles it (no pointer involved).
  const east = header(page, 'East')
  await east.focus()
  await page.keyboard.press(' ')
  await expect(east).toHaveAttribute('aria-expanded', 'false')
  await page.keyboard.press(' ')
  await expect(east).toHaveAttribute('aria-expanded', 'true')

  // Enter on a connection opens it — the same path a click takes.
  await page.locator('.connection-item', { hasText: 'Web' }).focus()
  await page.keyboard.press('Enter')
  await expect
    .poll(async () => (await invokedCalls(page)).filter((c) => c.cmd === 'record_connection_used'))
    .toEqual([{ cmd: 'record_connection_used', args: { connectionId: 'c1' } }])

  // An open tab makes the connection "active", which is what enables locating it.
  await expect(page.locator('.conn-locate-btn')).toHaveCount(1)
})

test('only one row sits in the tab order at a time (roving tabindex)', async ({ page }) => {
  await boot(page)

  const stops = page.locator('.sidebar-list [data-row-key][tabindex="0"]')
  await expect(stops).toHaveCount(1)
  await expect(stops).toHaveAttribute('data-row-key', 'group:Prod')

  // Focusing another row moves the tab stop there, and collapsing its owner
  // falls back to the first visible row instead of leaving none.
  await page.locator('.connection-item', { hasText: 'DB' }).focus()
  await expect(stops).toHaveCount(1)
  await expect(stops).toHaveAttribute('data-row-key', 'conn:c2')

  await header(page, 'Prod').focus()
  await page.keyboard.press('ArrowLeft')
  await expect(header(page, 'Prod')).toHaveAttribute('aria-expanded', 'false')
  await expect(stops).toHaveCount(1)
  await expect(stops).toHaveAttribute('data-row-key', 'group:Prod')
})

test('the group menu copies the full path, not just the last level', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: (text: string) => {
          ;(window as unknown as { __copied: string[] }).__copied.push(text)
          return Promise.resolve()
        },
      },
      configurable: true,
    })
    ;(window as unknown as { __copied: string[] }).__copied = []
  })
  await boot(page)

  await header(page, 'East').click({ button: 'right' })
  const menu = page.locator('.context-menu')
  await expect(menu).toBeVisible()
  await menu.locator('.context-menu-item', { hasText: 'Copy path' }).click()

  expect(await page.evaluate(() => (window as unknown as { __copied: string[] }).__copied)).toEqual(
    ['Prod/East'],
  )
  await expect(page.locator('.toast')).toContainText('Copied group path: Prod/East')
  await expect(menu).toBeHidden()
})

test('locate expands the ancestors and flashes the open connection', async ({ page }) => {
  await boot(page)

  // No open tab yet: there is nothing to locate, so no button.
  await expect(page.locator('.conn-locate-btn')).toHaveCount(0)

  await page.locator('.connection-item', { hasText: 'Web' }).click()
  await expect(page.locator('.conn-locate-btn')).toHaveCount(1)

  // Collapse the whole branch the connection lives in.
  await header(page, 'East').click()
  await header(page, 'Prod').click()
  await expect(page.locator('.connection-item', { hasText: 'Web' })).toBeHidden()

  await page.locator('.conn-locate-btn').click()

  // Both ancestors opened and the row is showing, marked with the flash class.
  await expect(header(page, 'Prod')).toHaveAttribute('aria-expanded', 'true')
  await expect(header(page, 'East')).toHaveAttribute('aria-expanded', 'true')
  const row = page.locator('.connection-item', { hasText: 'Web' })
  await expect(row).toBeVisible()
  await expect(row).toHaveClass(/located/)

  // The flash is transient: it clears itself after the animation window.
  await expect(row).not.toHaveClass(/located/, { timeout: 4000 })
})

test('locate clears a filter that was hiding the connection', async ({ page }) => {
  await boot(page)

  await page.locator('.connection-item', { hasText: 'Web' }).click()
  await expect(page.locator('.conn-locate-btn')).toHaveCount(1)

  const filter = page.locator('.nav-search input')
  await filter.fill('DB')
  await expect(page.locator('.connection-item')).toHaveCount(1)

  await page.locator('.conn-locate-btn').click()

  // The box emptied, the whole tree is back and the located row is the flash.
  await expect(filter).toHaveValue('')
  await expect(page.locator('.connection-item')).toHaveCount(3)
  await expect(page.locator('.connection-item', { hasText: 'Web' })).toHaveClass(/located/)
})
