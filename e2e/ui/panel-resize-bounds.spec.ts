import { test, expect } from './helpers/fixtures'
import { installTauriMock } from './helpers/tauriMock'

// The sidebar and the inspector column used to clamp their drag-to-resize
// between fixed bounds (160–500 / 240–640). The user owns the split: only the
// window itself bounds them now.

test('the sidebar resizes past the old 160–500 bounds', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  await installTauriMock(page, { connections: [] })
  await page.goto('/')

  const sidebar = page.locator('.sidebar-container')
  await expect(sidebar).toBeVisible()
  const divider = page.locator('.main-content > .panel-divider')

  const drag = async (dx: number) => {
    const box = (await divider.boundingBox())!
    const x = box.x + box.width / 2
    const y = box.y + box.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + dx, y, { steps: 10 })
    await page.mouse.up()
  }

  await drag(600)
  const wide = (await sidebar.boundingBox())!.width
  expect(wide).toBeGreaterThan(500)

  await drag(-(wide - 100))
  expect((await sidebar.boundingBox())!.width).toBeLessThan(160)
})

test('the inspector column resizes past the old 240–640 bounds', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  await installTauriMock(page, {
    connections: [],
    layout: JSON.stringify({
      inspector: { visible: true, side: 'right', width: 308, tab: 'analysis' },
    }),
  })
  await page.goto('/')

  const inspector = page.locator('.inspector')
  await expect(inspector).toBeVisible()
  const grip = page.locator('.inspector > .inspector-resize')

  const drag = async (dx: number) => {
    const box = (await grip.boundingBox())!
    const x = box.x + box.width / 2
    const y = box.y + box.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + dx, y, { steps: 10 })
    await page.mouse.up()
  }

  await drag(-500)
  const wide = (await inspector.boundingBox())!.width
  expect(wide).toBeGreaterThan(640)

  await drag(wide - 100)
  expect((await inspector.boundingBox())!.width).toBeLessThan(240)
})
