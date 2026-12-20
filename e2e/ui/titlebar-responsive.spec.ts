import { test, expect } from './helpers/fixtures'
import { installTauriMock } from './helpers/tauriMock'

const ACTIONS = [
  '.cmd-trigger',
  '.titlebar-btn.ai-chat-btn',
  '.titlebar-btn.cmd-list-btn',
  '.titlebar-btn.scan-btn',
  '.titlebar-btn.pin-btn',
  '.titlebar-btn.settings-btn',
]

const boot = async (page: Parameters<typeof installTauriMock>[0]) => {
  await installTauriMock(page, {})
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')
  await expect(page.locator('.titlebar')).toBeVisible()
}

const visibleActions = async (page: Parameters<typeof installTauriMock>[0]) => {
  let n = 0
  for (const sel of ACTIONS) {
    if (await page.locator(`.titlebar ${sel}`).isVisible()) n += 1
  }
  return n
}

test('the titlebar hides the inspector toggle first, then folds actions into More', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 800 })
  await boot(page)

  const trailing = page.locator('.tb-tabs-trailing')
  await expect(trailing).toBeVisible()
  expect(await visibleActions(page)).toBe(6)
  await expect(page.locator('.tb-more-btn')).toHaveCount(0)

  // Narrower: the inspector ("view") button disappears before any action folds.
  await page.setViewportSize({ width: 900, height: 800 })
  await expect(trailing).toBeHidden()
  expect(await visibleActions(page)).toBe(6)
  await expect(page.locator('.tb-more-btn')).toHaveCount(0)

  // Narrower still: actions start moving into the More dropdown one by one.
  await page.setViewportSize({ width: 600, height: 800 })
  await expect(page.locator('.tb-more-btn')).toBeVisible()
  await expect.poll(async () => visibleActions(page)).toBeLessThan(6)
  const at600 = await visibleActions(page)
  expect(at600).toBeGreaterThan(0)
  await expect(page.locator('.titlebar .minimal-btn')).toBeVisible()
  await expect(page.locator('.titlebar-close')).toBeVisible()

  await page.setViewportSize({ width: 520, height: 800 })
  await expect.poll(async () => visibleActions(page)).toBeLessThan(at600)
  const at520 = await visibleActions(page)
  await expect(page.locator('.titlebar .minimal-btn')).toBeVisible()
  await expect(page.locator('.titlebar-close')).toBeVisible()

  // The overflow menu holds the hidden actions and still runs them.
  await page.locator('.tb-more-btn').click()
  const menu = page.locator('.tb-more-menu')
  await expect(menu).toBeVisible()
  await expect(menu.getByRole('menuitem')).toHaveCount(6 - at520)
  await menu.getByRole('menuitem', { name: 'Settings' }).click()
  await expect(page.locator('.settings-content')).toBeVisible()
})

test('the More menu closes on outside click and Escape', async ({ page }) => {
  await page.setViewportSize({ width: 520, height: 800 })
  await boot(page)
  const trigger = page.locator('.tb-more-btn')
  await trigger.click()
  await expect(page.locator('.tb-more-menu')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.locator('.tb-more-menu')).toHaveCount(0)
  await trigger.click()
  await expect(page.locator('.tb-more-menu')).toBeVisible()
  await page
    .locator('.terminal-container, .term-pane, .app-body')
    .first()
    .click({ position: { x: 20, y: 20 } })
  await expect(page.locator('.tb-more-menu')).toHaveCount(0)
})

test('minimal mode stays available and the titlebar still collapses at 760', async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 600 })
  await boot(page)
  await expect(page.locator('.tb-tabs-trailing')).toBeHidden()
  // All actions still fit at the 760px AI-layout test width.
  await expect(page.locator('.titlebar-btn.ai-chat-btn')).toBeVisible()
  await page.locator('.titlebar .minimal-btn').click()
  await expect(page.locator('.minimal-bar')).toBeVisible()
})
