import { test, expect } from './helpers/fixtures'
import { installTauriMock, invokedCalls, invokedCommands } from './helpers/tauriMock'

// SPICE tabs reuse the remote-display canvas: `connect_spice` opens the
// session, frames arrive through `poll_spice_frame`, and input is translated to
// the inputs channel — PC scancodes for keys, absolute positions plus
// press/release for the pointer. Everything produced within a frame goes out as
// one ordered `spice_input` batch.

interface InputEvent {
  kind: 'move' | 'button' | 'key'
  x?: number
  y?: number
  code?: number
  button?: number
  down?: boolean
}

const SPICE_CONN = {
  id: 'sp1',
  name: 'SPICE VM',
  host: 'spice.local',
  port: 5900,
  username: '',
  kind: 'spice',
}

test('a SPICE tab connects and sends scancodes and pointer events', async ({ page }) => {
  await installTauriMock(page, { connections: [SPICE_CONN] })
  await page.goto('/')
  await page.locator('.connection-item').click()

  await expect
    .poll(async () => (await invokedCommands(page)).filter((c) => c === 'connect_spice').length)
    .toBe(1)
  const cfg = (await invokedCalls(page)).find((c) => c.cmd === 'connect_spice')?.args.cfg as Record<
    string,
    unknown
  >
  expect(cfg.host).toBe('spice.local')
  expect(cfg.port).toBe(5900)

  const canvas = page.locator('.vnc-canvas')
  await expect(canvas).toBeVisible()
  await canvas.click()
  await expect(canvas).toBeFocused()

  // 'a' → PC set-1 scancode 0x1e, with a matching release.
  await page.keyboard.press('a')
  await page.keyboard.press('ArrowUp') // extended: 0x148

  const batches = (await invokedCalls(page)).filter((c) => c.cmd === 'spice_input')
  const events: InputEvent[] = batches.flatMap((c) => (c.args.events ?? []) as InputEvent[])

  const keys = events.filter((e) => e.kind === 'key')
  expect(keys).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ code: 0x1e, down: true }),
      expect.objectContaining({ code: 0x1e, down: false }),
      expect.objectContaining({ code: 0x148, down: true }),
      expect.objectContaining({ code: 0x148, down: false }),
    ]),
  )

  // Clicking sends an absolute position and a left-button press/release — in
  // that order, inside one batch.
  expect(events.filter((e) => e.kind === 'move').length).toBeGreaterThan(0)
  expect(events.filter((e) => e.kind === 'button')).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ button: 0, down: true }),
      expect.objectContaining({ button: 0, down: false }),
    ]),
  )
})

test('the image-quality choice reaches connect_spice', async ({ page }) => {
  await installTauriMock(page, {
    connections: [{ ...SPICE_CONN, spiceCompression: 'low' }],
  })
  await page.goto('/')
  await page.locator('.connection-item').click()

  await expect
    .poll(async () => (await invokedCommands(page)).filter((c) => c === 'connect_spice').length)
    .toBe(1)
  const cfg = (await invokedCalls(page)).find((c) => c.cmd === 'connect_spice')?.args.cfg as Record<
    string,
    unknown
  >
  expect(cfg.compression).toBe('low')
})

test('a guest without the agent gets a paste button for the host clipboard', async ({ page }) => {
  // The frame header's CLIPBOARD_AGENT flag is clear (the mock never sets it),
  // so the canvas offers the explicit button instead of relying on a shortcut.
  await installTauriMock(page, {
    connections: [SPICE_CONN],
    pollVideo: { width: 4, height: 4 },
    clipboardText: 'ls -al',
  })
  await page.goto('/')
  await page.locator('.connection-item').click()

  const button = page.locator('.vnc-paste-host')
  await expect(button).toBeVisible()
  await button.click()

  await expect
    .poll(async () => (await invokedCalls(page)).filter((c) => c.cmd === 'spice_paste_text').length)
    .toBe(1)
  const call = (await invokedCalls(page)).find((c) => c.cmd === 'spice_paste_text')
  expect(call?.args.text).toBe('ls -al')
})

test('a frozen picture says so instead of leaving typing unexplained', async ({ page }) => {
  // The frame header carries the backend's "key sent, nothing painted for 2 s"
  // verdict; the canvas has to surface it, because "keys are ignored" and
  // "the picture is frozen" look identical otherwise.
  await installTauriMock(page, {
    connections: [SPICE_CONN],
    pollVideo: { width: 4, height: 4 },
    noEcho: true,
    spiceDiagLines: [
      'image type 0 (bitmap format 6) in message 304 is not decoded — its pixels are skipped',
    ],
  })
  await page.goto('/')
  await page.locator('.connection-item').click()

  await expect(page.locator('.vnc-no-echo')).toBeVisible()
  // The reason travels with the badge: a screenshot of the pane is then enough
  // to say *why* nothing repaints.
  await expect(page.getByText('bitmap format 6', { exact: false })).toBeVisible()
})
