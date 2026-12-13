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

test('the in-overlay Reconnect button retries a dropped session', async ({ page }) => {
  await installTauriMock(page, { connections: [SSH_CONN] })
  await page.goto('/')
  await page.locator('.connection-item').click()
  await expect.poll(() => countInvoked(page, 'connect')).toBeGreaterThan(0)
  const tabId = (await invokedCalls(page)).filter((c) => c.cmd === 'connect').at(-1)?.args
    .tabId as number

  await emitTauriEvent(page, 'connection-closed', { tabId })
  const placeholder = page.locator('.terminal-placeholder')
  await expect(placeholder).toBeVisible()

  const before = await countInvoked(page, 'connect')
  await placeholder.locator('.terminal-placeholder-reconnect').click()
  await expect(placeholder).toHaveCount(0)
  await expect.poll(() => countInvoked(page, 'connect')).toBeGreaterThan(before)
})

test('Enter retries the focused pane even when the workspace tab is active', async ({ page }) => {
  await installTauriMock(page, { connections: [SSH_CONN] })
  await page.goto('/')
  await page.locator('.connection-item').click()
  await expect.poll(() => countInvoked(page, 'connect')).toBeGreaterThan(0)
  const tabId = (await invokedCalls(page)).filter((c) => c.cmd === 'connect').at(-1)?.args
    .tabId as number

  await emitTauriEvent(page, 'connection-closed', { tabId })
  const placeholder = page.locator('.terminal-placeholder')
  await expect(placeholder).toBeVisible()

  const before = await countInvoked(page, 'connect')
  // Focus is still on xterm's hidden textarea, which stops the key from
  // bubbling — the retry listener has to see it in the capture phase.
  await page.keyboard.press('Enter')
  await expect(placeholder).toHaveCount(0)
  await expect.poll(() => countInvoked(page, 'connect')).toBeGreaterThan(before)
})

test('Enter retries the focused split pane after a drop', async ({ page }) => {
  await installTauriMock(page, { connections: [SSH_CONN] })
  await page.goto('/')
  await page.locator('.connection-item').click()
  await expect.poll(() => countInvoked(page, 'connect')).toBeGreaterThan(0)

  // Ctrl+\ duplicates the session into a second pane; the new pane is focused.
  await page.locator('.term-pane-title').click()
  await page.keyboard.press('Control+\\')
  await expect.poll(() => page.locator('.term-pane').count()).toBe(2)
  const paneTabId = (await invokedCalls(page)).filter((c) => c.cmd === 'connect').at(-1)?.args
    .tabId as number
  expect(typeof paneTabId).toBe('number')

  await emitTauriEvent(page, 'connection-closed', { tabId: paneTabId })
  const placeholder = page.locator('.terminal-placeholder')
  await expect(placeholder).toBeVisible()
  // Focus the pane that actually dropped — in a split, Enter must retry the
  // focused leaf rather than whichever session owns the top-level tab.
  await page.locator('.term-pane').filter({ has: placeholder }).locator('.term-pane-title').click()

  const before = await countInvoked(page, 'connect')
  await page.keyboard.press('Enter')
  await expect(placeholder).toHaveCount(0)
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

for (const remote of [
  { label: 'VNC', connection: VNC_CONN, inputCommand: 'vnc_send_pointer' },
  { label: 'SPICE', connection: SPICE_CONN, inputCommand: 'spice_input' },
]) {
  test(`${remote.label} fits the canvas and leaves its side bars to the application`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 720 })
    await installTauriMock(page, {
      connections: [remote.connection],
      pollVideo: { width: 400, height: 300 },
    })
    await page.goto('/')
    await page.locator('.connection-item').click()

    const canvas = page.locator('.vnc-canvas')
    const container = page.locator('.vnc-container')
    await expect(page.getByText('… connecting …')).toHaveCount(0)
    await expect
      .poll(async () => canvas.evaluate((cv) => [cv.width, cv.height]))
      .toEqual([400, 300])

    const initialWidth = (await canvas.boundingBox())?.width
    await page.setViewportSize({ width: 1100, height: 520 })
    await expect.poll(async () => (await canvas.boundingBox())?.width).not.toBe(initialWidth)

    const canvasBox = await canvas.boundingBox()
    const containerBox = await container.boundingBox()
    if (!canvasBox || !containerBox) throw new Error('remote display has no layout box')
    expect(canvasBox.width / canvasBox.height).toBeCloseTo(4 / 3, 2)
    expect(canvasBox.width).toBeLessThan(containerBox.width)
    expect(canvasBox.height).toBeCloseTo(containerBox.height, 0)
    expect(canvasBox.x).toBeGreaterThan(containerBox.x)

    // The side bar belongs to the application, not to a transparent extension
    // of the remote canvas, so it must not send a guest click.
    await page.mouse.click(containerBox.x + 4, containerBox.y + containerBox.height / 2)
    expect((await invokedCalls(page)).filter((c) => c.cmd === remote.inputCommand)).toHaveLength(0)

    await canvas.click()
    await expect
      .poll(
        async () => (await invokedCalls(page)).filter((c) => c.cmd === remote.inputCommand).length,
      )
      .toBeGreaterThan(0)

    // Press inside the remote picture, then release over the application side
    // bar. The guest must still receive the release or its button stays stuck.
    await page.mouse.move(canvasBox.x + canvasBox.width / 2, canvasBox.y + canvasBox.height / 2)
    await page.mouse.down()
    await page.mouse.move(containerBox.x + 4, containerBox.y + containerBox.height / 2)
    const beforeRelease = (await invokedCalls(page)).filter(
      (c) => c.cmd === remote.inputCommand,
    ).length
    await page.mouse.up()
    await expect
      .poll(
        async () => (await invokedCalls(page)).filter((c) => c.cmd === remote.inputCommand).length,
      )
      .toBeGreaterThan(beforeRelease)
    const releaseCalls = (await invokedCalls(page))
      .filter((c) => c.cmd === remote.inputCommand)
      .slice(beforeRelease)
    if (remote.label === 'VNC') {
      expect(releaseCalls.at(-1)?.args.buttonMask).toBe(0)
    } else {
      const events = releaseCalls.flatMap(
        (c) => (c.args.events ?? []) as Array<{ kind: string; button: number; down: boolean }>,
      )
      expect(events).toContainEqual(
        expect.objectContaining({ kind: 'button', button: 0, down: false }),
      )
    }
  })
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

test('a canvas tab that cannot connect retries without unmounting its placeholder', async ({
  page,
}) => {
  const reason = 'VNC connect to 192.168.12.130:5902 failed: connection refused (os error 10061)'
  await installTauriMock(page, {
    connections: [VNC_CONN],
    // A plain string fails EVERY attempt (an array only shifts one failure per
    // call), so this models a host that stays down.
    failCommands: { connect_vnc: reason },
  })
  await page.goto('/')

  // Count placeholder removals for the life of the test. The old code flipped
  // the tab status back to 'connecting' before every automatic attempt, which
  // unmounted the placeholder and re-mounted it on failure — one full-pane
  // flash per retry, forever.
  await page.evaluate(() => {
    const w = window as unknown as { __placeholderRemovals: number }
    w.__placeholderRemovals = 0
    new MutationObserver((records) => {
      for (const r of records) {
        for (const n of Array.from(r.removedNodes)) {
          if (
            n instanceof Element &&
            (n.matches('.terminal-placeholder') || n.querySelector('.terminal-placeholder'))
          ) {
            w.__placeholderRemovals += 1
          }
        }
      }
    }).observe(document.body, { childList: true, subtree: true })
  })

  await page.locator('.connection-item').click()
  await expect(page.locator('.terminal-placeholder')).toBeVisible()
  await expect(page.getByText('Auto-reconnecting (attempt 1)…')).toBeVisible()

  // Attempt 3 means attempts 1 and 2 already ran on the 1 s/2 s backoff.
  await expect.poll(() => countInvoked(page, 'connect_vnc')).toBeGreaterThanOrEqual(3)
  await expect(page.getByText('Auto-reconnecting (attempt 3)…')).toBeVisible()
  expect(
    await page.evaluate(
      () => (window as unknown as { __placeholderRemovals: number }).__placeholderRemovals,
    ),
  ).toBe(0)
  await expect(page.locator('.terminal-placeholder')).toBeVisible()
})

for (const remote of [
  { label: 'VNC', command: 'connect_vnc', connection: VNC_CONN },
  { label: 'SPICE', command: 'connect_spice', connection: SPICE_CONN },
]) {
  test(`${remote.label} authentication failures stop the automatic retry`, async ({ page }) => {
    const reason = `auth-failed: ${remote.label} auth rejected by server (wrong password)`
    await installTauriMock(page, {
      connections: [remote.connection],
      // Fails every attempt: a retry would keep failing identically.
      failCommands: { [remote.command]: reason },
    })
    await page.goto('/')
    await page.locator('.connection-item').click()

    const placeholder = page.locator('.terminal-placeholder')
    await expect(placeholder).toBeVisible()
    // The marker is plumbing: the user sees the reason without the prefix.
    await expect(placeholder).toContainText(`${remote.label} auth rejected by server`)
    await expect(placeholder).not.toContainText('auth-failed:')

    // Past two backoff steps (1 s, 2 s). The old unconditional schedule would
    // already be on attempt 3 here — and on a server that blacklists, each of
    // those attempts makes the next one worse.
    await page.waitForTimeout(2600)
    expect(await countInvoked(page, remote.command)).toBe(1)
    await expect(page.getByText('Auto-reconnecting', { exact: false })).toHaveCount(0)

    // Manual retry stays available: only the automatic loop is suppressed.
    await placeholder.locator('.terminal-placeholder-reconnect').click()
    await expect.poll(() => countInvoked(page, remote.command)).toBe(2)
  })
}

test('a flapping canvas session backs off instead of retrying every second', async ({ page }) => {
  await installTauriMock(page, { connections: [VNC_CONN] })
  await page.goto('/')
  await page.locator('.connection-item').click()

  // Every resolved handshake is followed by an immediate drop, like a console
  // whose display channel dies the moment the session starts. The backoff must
  // keep growing: the old code cleared the counter on each resolved handshake,
  // so every gap stayed at the 1 s floor.
  const times: number[] = []
  const handled = new Set<number>()
  const started = Date.now()
  while (times.length < 3 && Date.now() - started < 20_000) {
    const calls = (await invokedCalls(page)).filter((c) => c.cmd === 'connect_vnc')
    while (handled.size < calls.length) {
      const index = handled.size
      handled.add(index)
      times.push(Date.now())
      await emitTauriEvent(page, 'connection-closed', {
        tabId: calls[index].args.tabId,
        reason: 'vnc-error',
      })
    }
    await page.waitForTimeout(25)
  }
  expect(times).toHaveLength(3)
  // 1 s, then 2 s.
  expect(times[2] - times[1]).toBeGreaterThanOrEqual(1500)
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
