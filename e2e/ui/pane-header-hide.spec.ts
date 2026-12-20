import { test, expect, type Page } from './helpers/fixtures'
import { installTauriMock } from './helpers/tauriMock'

const DEMO_CONN = { id: 'c1', name: 'Demo', host: 'demo.local', port: 22, username: 'root' }
const PROMPT = '[root@demo ~]# '

async function openTerminal(page: Page) {
  await installTauriMock(page, {
    connections: [DEMO_CONN],
    pollOutputChunks: [[PROMPT]],
    commandSnippets: [],
    commandSets: [],
  })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')
  await page.locator('.connection-item').first().click()
  await expect(page.locator('.xterm-rows')).toContainText(PROMPT)
}

test('hiding a pane header frees its row and hovering the top edge peeks it back', async ({
  page,
}) => {
  await openTerminal(page)
  const header = page.locator('.term-pane-header')
  const body = page.locator('.term-pane-body')
  const toggle = page.locator('.term-pane-header-toggle')

  await expect(header).toBeVisible()
  await expect(toggle).toHaveAttribute('aria-label', 'Hide pane header')
  const before = (await body.boundingBox())!
  expect(before).not.toBeNull()

  await toggle.click()
  await expect(header).toHaveClass(/is-hidden/)
  await expect(header).toBeHidden()
  await expect(page.locator('.term-pane-header-hotzone')).toBeVisible()
  await expect.poll(async () => (await body.boundingBox())!.y).toBeLessThan(before.y - 20)

  // Hovering the top edge peeks the header as an overlay without shifting the
  // terminal body back down.
  await page.locator('.term-pane-header-hotzone').hover()
  await expect(header).toBeVisible()
  await expect(header).toHaveClass(/is-peek/)
  await expect(toggle).toHaveAttribute('aria-label', 'Keep pane header visible')
  expect((await body.boundingBox())!.y).toBeLessThan(before.y - 20)

  // Pinning it from the peek restores the normal header and stays visible.
  await toggle.click()
  await expect(header).toBeVisible()
  await expect(header).not.toHaveClass(/is-(hidden|peek)/)
  await expect(toggle).toHaveAttribute('aria-label', 'Hide pane header')
  await page.locator('.term-pane-body').hover()
  await expect(header).toBeVisible()

  // Hide again and let the peek dismiss after the pointer leaves the header.
  await toggle.click()
  await expect(header).toBeHidden()
  await page.locator('.term-pane-header-hotzone').hover()
  await expect(header).toHaveClass(/is-peek/)
  await page.locator('.term-pane-body').hover()
  await expect(header).toBeHidden()
})
