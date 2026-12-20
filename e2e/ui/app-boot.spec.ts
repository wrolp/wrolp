import { test, expect } from './helpers/fixtures'
import { installTauriMock } from './helpers/tauriMock'

// Smoke tests: the app must boot with the Tauri backend stubbed and render the
// core shell (titlebar, sidebar, settings tab) without crashing.

test.beforeEach(async ({ page }) => {
  await installTauriMock(page, {})
})

test('renders the titlebar with the workspace selector', async ({ page }) => {
  await page.goto('/')
  await expect(page.locator('.titlebar .workspace-selector')).toBeVisible()
})

test('shows the connections empty state when the backend has no connections', async ({ page }) => {
  await page.goto('/')
  await expect(page.locator('.empty-state')).toContainText('No connections yet')
})

test('opens the Settings tab from the titlebar', async ({ page }) => {
  await page.goto('/')
  await page.locator('.settings-btn').click()

  await expect(page.locator('.tab-item.active')).toContainText('Settings')
  await expect(page.locator('.settings-layout')).toBeVisible()
  // Opacity slider is part of the General settings pane. (The appearance card
  // added a second range — the interface text size — so this names the one it
  // means rather than trusting there to be only one slider on the page.)
  await expect(page.locator('.settings-range').first()).toBeVisible()
})

test('sidebar toggle hides and restores the sidebar', async ({ page }) => {
  await page.goto('/')
  await expect(page.locator('.sidebar')).toBeVisible()

  await page.keyboard.press('Control+b')
  await expect(page.locator('.sidebar')).toBeHidden()

  await page.keyboard.press('Control+b')
  await expect(page.locator('.sidebar')).toBeVisible()
})
