import { test, expect } from './helpers/fixtures'
import { installTauriMock } from './helpers/tauriMock'

// The workspace selector's dropdown arrow must render at a visible size
// (it used to be a 10px `▾` glyph that was hard to see).

const WORKSPACES = {
  workspaces: [
    { id: 'default', name: 'Default', createdAt: '2026-08-01T00:00:00Z' },
    { id: 'w2', name: 'Staging', createdAt: '2026-08-01T00:00:00Z' },
  ],
  activeWorkspaceId: 'default',
}

test('workspace selector shows the active name and a visible dropdown arrow', async ({ page }) => {
  await installTauriMock(page, { workspaces: WORKSPACES })
  await page.goto('/')

  const trigger = page.locator('.workspace-selector-trigger')
  await expect(trigger).toBeVisible()
  await expect(trigger.locator('.workspace-name')).toHaveText('Default')

  const chevron = trigger.locator('.workspace-chevron svg')
  await expect(chevron).toBeVisible()
  const box = await chevron.boundingBox()
  expect(box?.width ?? 0).toBeGreaterThanOrEqual(12)
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(12)

  // Opening the menu rotates the arrow (still the same SVG icon).
  await trigger.click()
  await expect(page.locator('.workspace-dropdown')).toBeVisible()
  await expect(trigger.locator('.workspace-chevron')).toHaveClass(/open/)
})

test('the switcher lives in the titlebar, so hiding the sidebar keeps it', async ({ page }) => {
  // It used to be the first row of the sidebar, which meant the sidebar's own
  // hide button took the workspace switcher with it.
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await installTauriMock(page, { workspaces: WORKSPACES })
  await page.goto('/')

  // `.titlebar`, not the old `.titlebar-actions` wrapper: the switcher leads the
  // bar now (tabs / palette trigger / actions follow it).
  await expect(page.locator('.titlebar .workspace-selector')).toBeVisible()
  // The tab-bar toggle is gone; the rail folds the column (active mode = off).
  await page.locator('.rail-item[data-mode="hosts"]').click()
  await expect(page.locator('.sidebar-container.mode-panel')).toBeHidden()
  await expect(page.locator('.workspace-selector-trigger')).toBeVisible()
})

test('the dropdown opens inside the window', async ({ page }) => {
  await installTauriMock(page, { workspaces: WORKSPACES })
  await page.goto('/')

  // Left-anchored to the pill: the pill is the leftmost control in the titlebar,
  // so a right-anchored menu — or the old `left: 0; right: 0`, sized to the
  // sidebar column this control left behind — would hang off the window.
  const trigger = page.locator('.workspace-selector-trigger')
  await trigger.click()
  const pill = await trigger.boundingBox()
  const menu = await page.locator('.workspace-dropdown').boundingBox()
  expect(pill).not.toBeNull()
  expect(menu).not.toBeNull()
  expect(Math.abs(menu!.x - pill!.x)).toBeLessThanOrEqual(1)
  expect(menu!.x).toBeGreaterThanOrEqual(0)
  await expect(page.locator('.workspace-item')).toHaveCount(2)
})

test('many tabs give way inside the strip without squeezing the workspace pill', async ({
  page,
}) => {
  await installTauriMock(page, {
    connections: [{ id: 'c1', name: 'Demo', host: 'demo.local', port: 22, username: 'root' }],
    pollOutputChunks: [['root@demo:~$ ']],
    workspaces: WORKSPACES,
  })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')

  const pill = page.locator('.workspace-selector-trigger')
  const widthBefore = (await pill.boundingBox())!.width
  for (let i = 0; i < 16; i++) await page.locator('.connection-item').click()
  await expect(page.locator('.tab-item:not(.tab-home)')).toHaveCount(16)

  // The pill keeps its full width; the strip scrolls instead of eating it.
  const widthAfter = (await pill.boundingBox())!.width
  expect(widthAfter).toBeCloseTo(widthBefore, 0)
  const strip = await page
    .locator('.tb-tab-scroll')
    .evaluate((el) => ({ clientWidth: el.clientWidth, scrollWidth: el.scrollWidth }))
  expect(strip.scrollWidth).toBeGreaterThan(strip.clientWidth)
  // Labels stay whole: the strip scrolls rather than ellipsizing them.
  const clipped = await page
    .locator('.tab-item:not(.tab-home) .tab-label')
    .first()
    .evaluate((el) => el.scrollWidth > el.clientWidth + 1)
  expect(clipped).toBe(false)
})

test('a narrow window keeps the window controls and does not squeeze the pill', async ({
  page,
}) => {
  await page.setViewportSize({ width: 520, height: 500 })
  await installTauriMock(page, { workspaces: WORKSPACES })
  await page.goto('/')

  await expect(page.locator('.titlebar-close')).toBeInViewport()
  const pill = await page.locator('.workspace-selector-trigger').boundingBox()
  const name = await page.locator('.workspace-name').boundingBox()
  const nameFull = await page.locator('.workspace-name').evaluate((el) => el.scrollWidth)
  expect(pill).not.toBeNull()
  expect(name).not.toBeNull()
  expect(name!.width).toBeGreaterThanOrEqual(nameFull - 1)
})
