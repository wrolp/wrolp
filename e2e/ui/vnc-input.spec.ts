import { test, expect } from './helpers/fixtures'
import { installTauriMock, invokedCalls } from './helpers/tauriMock'

// Keyboard path for VNC tabs: clicking the canvas must focus it (mousedown
// calls preventDefault, which otherwise suppresses focus), and keystrokes
// must reach `vnc_send_key` with RFB keysyms — including Space and shifted
// digits, which the old US-layout table dropped.

const VNC_CONN = {
  id: 'v1',
  name: 'VNC Box',
  host: '192.168.12.130',
  port: 5902,
  username: '',
  kind: 'vnc',
}

interface KeyCall {
  keysym: number
  down: boolean
}

async function sentKeys(page: import('@playwright/test').Page): Promise<KeyCall[]> {
  return (await invokedCalls(page))
    .filter((c) => c.cmd === 'vnc_send_key')
    .map((c) => c.args as unknown as KeyCall)
}

test('typing in the VNC canvas sends keysyms for letters, space and shifted symbols', async ({
  page,
}) => {
  await installTauriMock(page, { connections: [VNC_CONN] })
  await page.goto('/')
  await page.locator('.connection-item').click()

  const canvas = page.locator('.vnc-canvas')
  await expect(canvas).toBeVisible()
  // The "… connecting …" hint is pointer-transparent, so the click reaches
  // the canvas and it takes keyboard focus.
  await canvas.click()
  await expect(canvas).toBeFocused()

  await page.keyboard.press('a')
  await page.keyboard.press('Space')
  // The glyph (not the physical key) is what reaches the server.
  await page.keyboard.press('!')
  await page.keyboard.press('Enter')

  const keys = await sentKeys(page)
  const downs = keys.filter((k) => k.down).map((k) => k.keysym)
  // 'a' = 0x61, Space = 0x20, Shift+1 = '!' = 0x21, Enter = 0xff0d.
  expect(downs).toContain(0x61)
  expect(downs).toContain(0x20)
  expect(downs).toContain(0x21)
  expect(downs).toContain(0xff0d)
  // Every press must also release what it pressed.
  const ups = keys.filter((k) => !k.down).map((k) => k.keysym)
  expect(ups).toContain(0x61)
  expect(ups).toContain(0x20)
  expect(ups).toContain(0x21)
  expect(ups).toContain(0xff0d)
})
