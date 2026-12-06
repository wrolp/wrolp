import { test, expect, type Page } from './helpers/fixtures'
import {
  installTauriMock,
  emitTauriEvent,
  invokedCalls,
  invokedCommands,
  type MockConnection,
} from './helpers/tauriMock'

// Connection-lifecycle feedback that the mocked backend can drive end-to-end:
// a failed serial open has to be visible, a saved tunnel has to flip between
// started/stopped, and `connection-closed` has to roll the tab back to a state
// the Reconnect button recovers from.

const SERIAL_CONN: MockConnection = {
  id: 's1',
  name: 'Console',
  host: 'COM9',
  port: 0,
  username: '',
  kind: 'serial',
  portName: 'COM9',
  baudRate: 115200,
}

const SSH_CONN: MockConnection = {
  id: 'c1',
  name: 'Web Server',
  host: '192.168.1.10',
  port: 22,
  username: 'root',
}

const TUNNEL_CONN: MockConnection = {
  ...SSH_CONN,
  id: 'c2',
  name: 'Bastion',
  tunnels: [
    {
      id: 't1',
      name: 'db',
      localAddr: '127.0.0.1',
      localPort: 5432,
      remoteHost: '10.0.0.9',
      remotePort: 5432,
    },
  ],
}

async function countInvoked(page: Page, cmd: string): Promise<number> {
  return (await invokedCommands(page)).filter((c) => c === cmd).length
}

test('a failed serial open reports the backend error instead of going green', async ({ page }) => {
  await installTauriMock(page, {
    connections: [SERIAL_CONN],
    // The port is busy: the real backend rejects `connect_serial` with this text.
    failCommands: { connect_serial: 'Access is denied (COM9 is in use)' },
  })
  await page.goto('/')

  await page.locator('.connection-item').click()
  await expect.poll(() => countInvoked(page, 'connect_serial')).toBeGreaterThan(0)

  // The tab is marked `error`, and the overlay carries the backend's reason —
  // the exact failure the previous silent path used to swallow.
  const placeholder = page.locator('.terminal-placeholder')
  await expect(placeholder).toBeVisible()
  await expect(placeholder).toContainText('Access is denied (COM9 is in use)')

  // An unsplit pane has no title bar, so the overlay itself carries Retry.
  const before = await countInvoked(page, 'connect_serial')
  await page.locator('.terminal-placeholder-reconnect').click()
  await expect.poll(() => countInvoked(page, 'connect_serial')).toBeGreaterThan(before)
})

test('a saved tunnel starts and stops from the sidebar tree', async ({ page }) => {
  await installTauriMock(page, { connections: [TUNNEL_CONN] })
  await page.goto('/')

  const row = page.locator('.conn-tunnel').filter({ hasText: '5432' })
  await expect(row).toBeVisible()
  await expect(row).not.toHaveClass(/active/)
  // The actions are hover-only: with no pointer on the row they stay out of the
  // flow, so the address line owns the full width.
  await expect(row.locator('.conn-tunnel-toggle')).toBeHidden()
  await expect(row.locator('.conn-tunnel-edit')).toBeHidden()
  await expect(row.locator('.conn-tunnel-del')).toBeHidden()

  // No connected carrier tab yet, so this opens the SSH tab first and starts the
  // tunnel once that tab reports `connected` (the pending-start queue).
  await row.click()
  await expect.poll(() => countInvoked(page, 'start_tunnel')).toBeGreaterThan(0)
  await expect(row).toHaveClass(/active/)

  await row.hover()
  await expect(row.locator('.conn-tunnel-toggle')).toBeVisible()
  await expect(row.locator('.conn-tunnel-edit')).toBeVisible()
  await expect(row.locator('.conn-tunnel-del')).toBeVisible()
  await row.locator('.conn-tunnel-toggle').click()
  await expect.poll(() => countInvoked(page, 'stop_tunnel')).toBeGreaterThan(0)
  await expect(row).not.toHaveClass(/active/)
})

test('connection-closed rolls the tab back and Reconnect starts a fresh session', async ({
  page,
}) => {
  await installTauriMock(page, { connections: [SSH_CONN] })
  await page.goto('/')

  await page.locator('.connection-item').click()
  await expect.poll(() => countInvoked(page, 'connect')).toBeGreaterThan(0)

  const tabId = (await invokedCalls(page)).filter((c) => c.cmd === 'connect').at(-1)?.args
    .tabId as number
  expect(typeof tabId).toBe('number')

  // The backend reports the drop (with its reason) instead of the promise
  // rejecting — the path that used to leave the dot green.
  await emitTauriEvent(page, 'connection-closed', {
    tabId,
    reason: 'ssh: connection reset by peer',
  })
  const placeholder = page.locator('.terminal-placeholder')
  await expect(placeholder).toBeVisible()
  await expect(placeholder).toContainText('Connection lost')
  // The reason survives even though the backend clears the output queue before
  // emitting the event, because App renders it on the disconnected overlay.
  await expect(placeholder).toContainText('ssh: connection reset by peer')

  const before = await countInvoked(page, 'connect')
  await page.locator('.term-pane-reconnect').click()
  // The status flips to `connecting`, so the lost overlay goes away at once...
  await expect(placeholder).toHaveCount(0)
  // ...and a new session is opened (the reconnect trigger bumped).
  await expect.poll(() => countInvoked(page, 'connect')).toBeGreaterThan(before)
})

const VNC_CONN: MockConnection = {
  id: 'v1',
  name: 'VNC Box',
  host: '192.168.12.130',
  port: 5902,
  username: '',
  kind: 'vnc',
}

const SPICE_CONN: MockConnection = {
  id: 'sp1',
  name: 'SPICE VM',
  host: 'spice.local',
  port: 5900,
  username: '',
  kind: 'spice',
}

test('the SPICE pointer is drawn as its own overlay layer', async ({ page }) => {
  await installTauriMock(page, {
    connections: [SPICE_CONN],
    pollVideo: { width: 4, height: 4 },
    pollCursor: { x: 2, y: 1, w: 1, h: 1, rgba: [255, 0, 0, 255] },
  })
  await page.goto('/')
  await page.locator('.connection-item').click()

  const overlay = page.locator('.vnc-cursor')
  await expect(overlay).toBeVisible()
  const pixel = async (x: number, y: number) =>
    page.evaluate(
      ([px, py]) => {
        const cv = document.querySelector('.vnc-cursor') as HTMLCanvasElement | null
        const ctx = cv?.getContext('2d')
        if (!ctx) return null
        return Array.from(ctx.getImageData(px as number, py as number, 1, 1).data)
      },
      [x, y],
    )
  // The pointer shape lands at its framebuffer position…
  await expect.poll(async () => pixel(2, 1)).toEqual([255, 0, 0, 255])
  // …everything else stays transparent (the overlay must not repaint the
  // screen), and the local arrow is hidden while the remote pointer is drawn.
  expect(await pixel(0, 0)).toEqual([0, 0, 0, 0])
  await expect
    .poll(async () =>
      page.evaluate(
        () => getComputedStyle(document.querySelector('.vnc-canvas') as Element).cursor,
      ),
    )
    .toBe('none')
})

test('a failed canvas open shows the reason once and then recovers on its own', async ({
  page,
}) => {
  const reason = 'VNC connect to 192.168.12.130:5902 failed: connection refused (os error 10061)'
  await installTauriMock(page, {
    connections: [VNC_CONN],
    // The first attempt fails; the automatic retry is not failed and connects.
    failCommands: { connect_vnc: [reason] },
    pollVideo: { width: 4, height: 4 },
  })
  await page.goto('/')
  await page.locator('.connection-item').click()

  // The reason appears exactly once (the tab placeholder's copy)…
  await expect(
    page.getByText('VNC connect to 192.168.12.130:5902 failed', { exact: false }),
  ).toHaveCount(1)

  // …and the tab retries by itself (1 s backoff), then paints frames.
  await expect.poll(() => countInvoked(page, 'connect_vnc')).toBeGreaterThanOrEqual(2)
  await expect(page.locator('.vnc-canvas')).toBeVisible()
  await expect(page.getByText('… connecting …')).toHaveCount(0)
})

test('connection-closed auto-reconnects a canvas tab', async ({ page }) => {
  await installTauriMock(page, {
    connections: [VNC_CONN],
    pollVideo: { width: 4, height: 4 },
  })
  await page.goto('/')
  await page.locator('.connection-item').click()
  await expect(page.locator('.vnc-canvas')).toBeVisible()

  const before = await countInvoked(page, 'connect_vnc')
  const tabId = (await invokedCalls(page)).find((c) => c.cmd === 'connect_vnc')?.args
    .tabId as number
  expect(typeof tabId).toBe('number')
  // The backend reports a dropped link; no user action follows.
  await emitTauriEvent(page, 'connection-closed', { tabId, reason: 'vnc-error' })
  await expect.poll(() => countInvoked(page, 'connect_vnc')).toBeGreaterThan(before)
})

test('the connecting overlay stays away after an in-place reconnect', async ({ page }) => {
  // Frames flow through poll_video. The canvas resizes once and hides the
  // "… connecting …" hint. A reconnect (pane header's ↻) resets that state
  // but resumes frames at the SAME dimensions — the resize path must still
  // re-arm, or the hint would come back and stay forever while frames paint
  // underneath.
  await installTauriMock(page, {
    connections: [VNC_CONN],
    pollVideo: { width: 4, height: 4 },
  })
  await page.goto('/')
  await page.locator('.connection-item').click()

  await expect(page.locator('.vnc-canvas')).toBeVisible()
  await expect(page.getByText('… connecting …')).toHaveCount(0)

  const before = await countInvoked(page, 'connect_vnc')
  await page.locator('.term-pane-reconnect').click()
  await expect.poll(() => countInvoked(page, 'connect_vnc')).toBeGreaterThan(before)
  await expect(page.getByText('… connecting …')).toHaveCount(0)
})

test('a partial frame paints at its own offset instead of resizing the canvas', async ({
  page,
}) => {
  // The backend sends the first frame whole, then only the rectangle that
  // changed. The canvas must apply the delta at (x, y) and leave the rest of
  // the surface untouched — painting it at (0,0) would shift the picture and
  // repainting the whole surface would defeat the delta transport.
  await installTauriMock(page, {
    connections: [VNC_CONN],
    pollVideo: { width: 4, height: 4 },
    pollVideoDeltas: [{ x: 1, y: 1, w: 1, h: 1, rgba: [255, 0, 0, 255] }],
  })
  await page.goto('/')
  await page.locator('.connection-item').click()

  const canvas = page.locator('.vnc-canvas')
  await expect(canvas).toBeVisible()

  const pixel = async (x: number, y: number) =>
    page.evaluate(
      ([px, py]) => {
        const cv = document.querySelector('.vnc-canvas') as HTMLCanvasElement | null
        const ctx = cv?.getContext('2d')
        if (!ctx) return null
        return Array.from(ctx.getImageData(px as number, py as number, 1, 1).data)
      },
      [x, y],
    )

  await expect.poll(async () => pixel(1, 1)).toEqual([255, 0, 0, 255])
  // Neighbours keep the full frame's grey, and the canvas keeps its size.
  expect(await pixel(0, 0)).toEqual([0x20, 0x20, 0x20, 0xff])
  expect(await canvas.evaluate((cv) => [cv.width, cv.height])).toEqual([4, 4])
})
