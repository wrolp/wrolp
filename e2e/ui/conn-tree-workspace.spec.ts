import { test, expect, type Page } from './helpers/fixtures'
import { installTauriMock, invokedCalls } from './helpers/tauriMock'

// Collapse state is scoped by workspace: window.json's `collapsedGroups` holds
// "<workspaceId>\u0000<key>" entries so a group closed in one workspace is
// still open in another. Pre-scoping (bare) keys are folded into the workspace
// that was active when the upgraded build first read them.

const WORKSPACES = {
  workspaces: [
    { id: 'default', name: 'Default', createdAt: '2026-01-01T00:00:00Z' },
    { id: 'w2', name: 'Work', createdAt: '2026-01-01T00:00:00Z' },
  ],
  activeWorkspaceId: 'default',
}

const CONNS = [
  { id: 'p1', name: 'Web', host: '10.0.0.1', port: 22, username: 'root', group: 'Prod/East' },
  { id: 'd1', name: 'Dev', host: '10.0.0.2', port: 22, username: 'root', group: 'Dev' },
]

const header = (page: Page, name: string) =>
  page.locator('.conn-group-header').filter({
    has: page.locator('.conn-group-name', { hasText: new RegExp(`^${name}$`) }),
  })

async function boot(page: Page, windowConfig?: Record<string, unknown>) {
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await installTauriMock(page, { connections: CONNS, workspaces: WORKSPACES, windowConfig })
  await page.goto('/')
  await expect(header(page, 'Dev')).toBeVisible()
}

async function switchTo(page: Page, name: string) {
  await page.locator('.workspace-selector-trigger').click()
  await page.locator('.workspace-item-label', { hasText: new RegExp(`^${name}$`) }).click()
  await expect(page.locator('.workspace-selector-trigger')).toContainText(name)
}

const lastSavedCollapsed = async (page: Page) =>
  (await invokedCalls(page))
    .filter((c) => c.cmd === 'save_window_config')
    .map((c) => (c.args.config as { collapsedGroups?: string[] }).collapsedGroups)
    .pop()

test('a collapse in one workspace does not follow you to another', async ({ page }) => {
  await boot(page)

  await header(page, 'Prod').click()
  await expect(header(page, 'Prod')).toHaveAttribute('aria-expanded', 'false')

  // The persisted list is scoped to the workspace it was made in.
  await expect.poll(async () => lastSavedCollapsed(page)).toEqual(['default\u0000Prod'])

  await switchTo(page, 'Work')
  // Same group name, no fold inherited from Default.
  await expect(header(page, 'Prod')).toHaveAttribute('aria-expanded', 'true')

  // Folding it here stays here: Default still has its own (collapsed) choice.
  await header(page, 'Dev').click()
  await expect(header(page, 'Dev')).toHaveAttribute('aria-expanded', 'false')
  await switchTo(page, 'Default')
  await expect(header(page, 'Prod')).toHaveAttribute('aria-expanded', 'false')
  await expect(header(page, 'Dev')).toHaveAttribute('aria-expanded', 'true')
})

test('legacy unscoped collapse keys bind to the workspace that was active', async ({ page }) => {
  // What an older build wrote: bare group paths, plus the Local-terminals
  // sentinel (which starts with a NUL of its own).
  await boot(page, { collapsedGroups: ['Prod', '\u0000local-terminals'] })

  // On the active workspace (Default) the old folds still hold.
  await expect(header(page, 'Prod')).toHaveAttribute('aria-expanded', 'false')
  await expect(page.locator('.local-terminals-group .conn-group-header')).toHaveAttribute(
    'aria-expanded',
    'false',
  )

  // Another workspace starts open: the legacy keys were migrated into Default,
  // not shared with everyone.
  await switchTo(page, 'Work')
  await expect(header(page, 'Prod')).toHaveAttribute('aria-expanded', 'true')

  // Touching the tree there writes scoped keys: Default's slice is untouched.
  await header(page, 'Dev').click()
  await expect
    .poll(async () => lastSavedCollapsed(page))
    .toEqual(['default\u0000Prod', 'default\u0000\u0000local-terminals', 'w2\u0000Dev'])
})
