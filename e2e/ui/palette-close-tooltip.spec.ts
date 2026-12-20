import { test, expect } from './helpers/fixtures'
import { installTauriMock } from './helpers/tauriMock'

// The palette close button opts its tooltip into element anchoring
// (`data-tooltip-anchor`): inside a dialog, a bubble glued to the pointer reads
// as the OS tooltip it replaced. It should stay under its button instead.
test('the command palette close tooltip stays on its button, not on the pointer', async ({
  page,
}) => {
  await installTauriMock(page, {})
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')

  await page.locator('.cmd-trigger').click()
  await expect(page.locator('.palette-panel')).toBeVisible()

  const close = page.locator('.pal-close')
  await close.hover()
  const tip = page.locator('.wl-tooltip')
  await expect(tip).toHaveAttribute('data-visible', 'true')
  await expect(tip).toHaveText('Close')

  const tipBox = await tip.boundingBox()
  const btnBox = await close.boundingBox()
  expect(tipBox).not.toBeNull()
  expect(btnBox).not.toBeNull()
  expect(tipBox!.y).toBeGreaterThan(btnBox!.y + btnBox!.height - 1)

  // Move the pointer within the button. A cursor-following tooltip would shift
  // with it; an anchored one keeps its coordinates.
  const cx = btnBox!.x + btnBox!.width / 2
  const cy = btnBox!.y + btnBox!.height / 2
  await page.mouse.move(cx - 6, cy - 4)
  await page.mouse.move(cx + 6, cy + 4, { steps: 4 })
  const after = await tip.boundingBox()
  expect(after).not.toBeNull()
  expect(Math.abs(after!.x - tipBox!.x)).toBeLessThanOrEqual(1)
  expect(Math.abs(after!.y - tipBox!.y)).toBeLessThanOrEqual(1)

  // Closing the palette unmounts the hovered button; the tooltip must go with
  // it immediately, without waiting for the pointer to move away.
  await close.click()
  await expect(page.locator('.palette-panel')).toHaveCount(0)
  await expect(tip).toHaveAttribute('data-visible', 'false')
})
