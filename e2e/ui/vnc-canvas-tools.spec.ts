import { test, expect } from './helpers/fixtures'
import { installTauriMock, invokedCalls, type MockConnection } from './helpers/tauriMock'

// The VNC canvas overlay tools: the send-keys menu (chords the host OS would
// swallow, so they cannot arrive through the canvas keydown path) and the zoom
// control (fit / actual size / stepped zoom).

const VNC_CONN: MockConnection = {
  id: 'v1',
  name: 'Lab BMC',
  host: '192.168.1.50',
  port: 5900,
  username: '',
  kind: 'vnc',
}

test('the send-keys menu pushes a chord through vnc_send_key', async ({ page }) => {
  await installTauriMock(page, {
    connections: [VNC_CONN],
    pollVideo: { width: 400, height: 300 },
  })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')
  await page.locator('.connection-item').click()

  const button = page.locator('.vnc-keys-btn')
  await expect(button).toBeVisible()
  await button.click()
  // The menu hangs directly under the pane title bar (the button lives there
  // now), not 40px down inside the canvas.
  const headerBox = (await page.locator('.term-pane-header').boundingBox())!
  const menuBox = (await page
    .locator('button', { hasText: 'Ctrl+Alt+Del' })
    .locator('xpath=..')
    .boundingBox())!
  expect(menuBox.y - (headerBox.y + headerBox.height)).toBeLessThanOrEqual(8)
  await page.locator('button', { hasText: 'Ctrl+Alt+Del' }).click()

  // Ctrl, Alt, Del down in order; released in reverse order a beat later.
  // Keysyms: Control_L 0xffe3, Alt_L 0xffe9, Delete 0xffff.
  await expect
    .poll(async () =>
      (await invokedCalls(page))
        .filter((c) => c.cmd === 'vnc_send_key')
        .slice(0, 6)
        .map((c) => `${c.args.keysym}:${c.args.down}`),
    )
    .toEqual([
      '65507:true',
      '65513:true',
      '65535:true',
      '65535:false',
      '65513:false',
      '65507:false',
    ])
})

test('the zoom control switches between fit, actual size and stepped zoom', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  await installTauriMock(page, {
    connections: [VNC_CONN],
    pollVideo: { width: 400, height: 300 },
  })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')
  await page.locator('.connection-item').click()

  const canvas = page.locator('.vnc-canvas')
  await expect.poll(async () => canvas.evaluate((cv) => [cv.width, cv.height])).toEqual([400, 300])

  // Fit upscales the 400×300 framebuffer inside the much larger pane.
  const width = async () => (await canvas.boundingBox())?.width ?? 0
  await expect.poll(width).toBeGreaterThan(400)
  // No scrollbar yet, so no hand tool.
  await expect(page.locator('.vnc-pan-toggle')).toHaveCount(0)

  // The percentage chip is the actual-size button.
  await page.locator('.vnc-zoom-actual').click()
  await expect.poll(width).toBe(400)

  // Zoom-in steps by 25%.
  await page.locator('.vnc-zoom-in').click()
  await expect.poll(width).toBe(500)

  // Zooming far past the pane makes the stage scrollable, and the scroller
  // paints a visible scrollbar (the global thumb is transparent).
  for (let i = 0; i < 6; i++) {
    await page.locator('.vnc-zoom-in').click()
  }
  const scroller = page.locator('.vnc-scroller')
  await expect
    .poll(async () => scroller.evaluate((el) => el.scrollWidth > el.clientWidth))
    .toBe(true)
  expect(await scroller.evaluate((el) => getComputedStyle(el).overflowX)).toBe('auto')

  // The header chips must not keep the UA button face: a transparent
  // background is what makes the zoom glyphs readable on the dark header, and
  // the chips are sized to sit inside the 26px bar. Move the pointer off the
  // button first — a hovering chip legitimately paints its hover tint.
  await page.mouse.move(0, 0)
  const zoomIn = await page.locator('.vnc-zoom-in').evaluate((el) => {
    const s = getComputedStyle(el)
    return { bg: s.backgroundColor, height: el.getBoundingClientRect().height }
  })
  expect(zoomIn.bg).toBe('rgba(0, 0, 0, 0)')
  expect(zoomIn.height).toBeLessThan(20)

  // A hand tool appears together with the scrollbar. With it on, dragging the
  // picture pans the scroller locally and sends no pointer events to the guest.
  const panToggle = page.locator('.vnc-pan-toggle')
  await expect(panToggle).toBeVisible()
  const pointers = async () =>
    (await invokedCalls(page)).filter((c) => c.cmd === 'vnc_send_pointer').length
  await page.mouse.move(500, 400) // remote mode: one genuine pointer event
  await expect.poll(pointers).toBeGreaterThan(0)
  const sentBefore = await pointers()

  await panToggle.click()
  await expect(panToggle).toHaveAttribute('aria-pressed', 'true')
  const scrollLeft = async () => scroller.evaluate((el) => el.scrollLeft)
  const before = await scrollLeft()
  await page.mouse.move(500, 400)
  await page.mouse.down()
  await page.mouse.move(380, 400, { steps: 6 })
  await page.mouse.up()
  await expect.poll(scrollLeft).toBeGreaterThan(before)
  expect(await pointers()).toBe(sentBefore)

  await panToggle.click()
  await expect(panToggle).toHaveAttribute('aria-pressed', 'false')

  // And fit restores the proportional size...
  await page.locator('.vnc-zoom-fit').click()
  await expect.poll(width).toBeGreaterThan(400)
  // ...and removes the scrollbar together with the hand tool.
  await expect(page.locator('.vnc-pan-toggle')).toHaveCount(0)
})

test('a floated console collapses its toolbar to one draggable button', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 700 })
  await installTauriMock(page, {
    connections: [VNC_CONN],
    pollVideo: { width: 400, height: 300 },
    floatContext: { title: 'Float VNC', tabType: 'vnc', consoleConfig: VNC_CONN },
  })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/?float=terminal&tab=42')
  await expect(page.locator('.float-window-root')).toBeVisible()
  await expect(page.locator('.vnc-canvas')).toBeVisible()

  const toggle = page.locator('.vnc-float-tools-toggle')
  await expect(toggle).toBeVisible()
  // Expanded by default, docked to the right: the tools open to the LEFT of
  // the grip, so the grip itself stays on the edge.
  await expect(page.locator('.vnc-shot-btn')).toBeVisible()
  const containerBox = (await page.locator('.vnc-container').boundingBox())!
  const expandedGrip = (await toggle.boundingBox())!
  const expandedTool = (await page.locator('.vnc-shot-btn').boundingBox())!
  expect(expandedGrip.x).toBeGreaterThan(expandedTool.x)
  expect(containerBox.x + containerBox.width - (expandedGrip.x + expandedGrip.width)).toBeLessThan(
    10,
  )

  // One click collapses the row to the grip button alone — without moving it.
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(page.locator('.vnc-shot-btn')).toHaveCount(0)
  const collapsedGrip = (await toggle.boundingBox())!
  expect(Math.abs(collapsedGrip.x - expandedGrip.x)).toBeLessThan(4)

  // Dragging the grip moves it; the press does not count as a click.
  const before = (await toggle.boundingBox())!
  await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2)
  await page.mouse.down()
  await page.mouse.move(before.x + before.width / 2 - 120, before.y + before.height / 2 + 60, {
    steps: 8,
  })
  await page.mouse.up()
  const after = (await toggle.boundingBox())!
  expect(after.x).toBeLessThan(before.x - 80)
  expect(after.y).toBeGreaterThan(before.y + 40)
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')

  // Clicking again brings the actions back; the grip itself does not move and
  // the tools open on the inside (left of it, since it is past the midpoint).
  const beforeExpand = (await toggle.boundingBox())!
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(page.locator('.vnc-shot-btn')).toBeVisible()
  const reGrip = (await toggle.boundingBox())!
  const reTool = (await page.locator('.vnc-shot-btn').boundingBox())!
  expect(Math.abs(reGrip.x - beforeExpand.x)).toBeLessThan(4)
  expect(reGrip.x).toBeGreaterThan(reTool.x)
})

test('a read-only VNC console sends no input and shows the badge', async ({ page }) => {
  await installTauriMock(page, {
    connections: [{ ...VNC_CONN, vncViewOnly: true }],
    pollVideo: { width: 400, height: 300 },
  })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')
  await page.locator('.connection-item').click()
  await expect(page.locator('.vnc-canvas')).toBeVisible()
  await expect(page.getByText('Read-only')).toBeVisible()

  // Click into the picture and type: neither may reach the backend.
  await page.locator('.vnc-canvas').click({ position: { x: 40, y: 40 } })
  await page.keyboard.press('a')
  await page.waitForTimeout(150)
  const cmds = (await invokedCalls(page)).map((c) => c.cmd)
  expect(cmds).not.toContain('vnc_send_key')
  expect(cmds).not.toContain('vnc_send_pointer')
})

test('a multi-monitor server offers a screen picker that focuses one screen', async ({ page }) => {
  await installTauriMock(page, {
    connections: [VNC_CONN],
    pollVideo: { width: 400, height: 300 },
    vncScreens: [
      { x: 0, y: 0, width: 400, height: 300 },
      { x: 400, y: 0, width: 640, height: 480 },
    ],
  })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')
  await page.locator('.connection-item').click()

  const picker = page.locator('select[title="Show one screen of a multi-monitor server"]')
  await expect(picker).toBeVisible()
  await expect(picker.locator('option')).toHaveCount(3)
  await picker.selectOption('1')
  await expect
    .poll(
      async () =>
        (await invokedCalls(page)).filter((c) => c.cmd === 'vnc_select_screen').pop()?.args,
    )
    .toMatchObject({ index: 1 })
})

test('the send-keys menu pushes SPICE chords as scancodes', async ({ page }) => {
  const spiceConn: MockConnection = {
    id: 's1',
    name: 'VM',
    host: '192.168.1.60',
    port: 5900,
    username: '',
    kind: 'spice',
  }
  await installTauriMock(page, { connections: [spiceConn] })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')
  await page.locator('.connection-item').click()

  const button = page.locator('.vnc-keys-btn')
  await expect(button).toBeVisible()
  await button.click()
  // The menu hangs directly under the pane title bar (the button lives there
  // now), not 40px down inside the canvas.
  const headerBox = (await page.locator('.term-pane-header').boundingBox())!
  const menuBox = (await page
    .locator('button', { hasText: 'Ctrl+Alt+Del' })
    .locator('xpath=..')
    .boundingBox())!
  expect(menuBox.y - (headerBox.y + headerBox.height)).toBeLessThanOrEqual(8)
  await page.locator('button', { hasText: 'Ctrl+Alt+Del' }).click()

  // Down Ctrl, Alt, Del (0x1d, 0x38, 0x153) then released in reverse order,
  // all through spice_input key events.
  await expect
    .poll(async () => {
      const keys = (await invokedCalls(page))
        .filter((c) => c.cmd === 'spice_input')
        .flatMap((c) => (c.args.events as Array<Record<string, unknown>>) ?? [])
        .filter((e) => e.kind === 'key')
      return keys.map((e) => `${e.code}:${e.down}`)
    })
    .toEqual(['29:true', '56:true', '339:true', '339:false', '56:false', '29:false'])
})

test('a multi-monitor SPICE desktop offers a local-only screen picker', async ({ page }) => {
  const spiceConn: MockConnection = {
    id: 's2',
    name: 'Dual',
    host: '192.168.1.61',
    port: 5900,
    username: '',
    kind: 'spice',
  }
  await installTauriMock(page, {
    connections: [spiceConn],
    pollVideo: { width: 1000, height: 400 },
    spiceScreens: [
      { x: 0, y: 0, width: 600, height: 400 },
      { x: 600, y: 0, width: 400, height: 300 },
    ],
  })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')
  await page.locator('.connection-item').click()

  const picker = page.locator('select[title="Show one screen of a multi-monitor server"]')
  await expect(picker).toBeVisible()
  await expect(picker.locator('option')).toHaveCount(3)

  // A SPICE surface already holds every head, so focusing one is a client-side
  // crop — the VNC-only backend command must not be involved.
  await picker.selectOption('1')
  await page.waitForTimeout(150)
  const cmds = (await invokedCalls(page)).map((c) => c.cmd)
  expect(cmds).not.toContain('vnc_select_screen')
})

test('a read-only SPICE console shows the badge and sends no input', async ({ page }) => {
  const spiceConn: MockConnection = {
    id: 's4',
    name: 'Watch VM',
    host: '192.168.1.63',
    port: 5900,
    username: '',
    kind: 'spice',
    vncViewOnly: true,
  }
  await installTauriMock(page, {
    connections: [spiceConn],
    pollVideo: { width: 400, height: 300 },
  })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')
  await page.locator('.connection-item').click()
  await expect(page.locator('.vnc-canvas')).toBeVisible()
  await expect(page.getByText('Read-only')).toBeVisible()

  await page.locator('.vnc-canvas').click({ position: { x: 40, y: 40 } })
  await page.keyboard.press('a')
  await page.waitForTimeout(150)
  const cmds = (await invokedCalls(page)).map((c) => c.cmd)
  expect(cmds).not.toContain('spice_input')
})

test('the PNG button saves a screenshot through the backend', async ({ page }) => {
  await installTauriMock(page, {
    connections: [VNC_CONN],
    pollVideo: { width: 400, height: 300 },
    dialogPath: 'C:/tmp/console.png',
  })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')
  await page.locator('.connection-item').click()
  await expect(page.locator('.vnc-canvas')).toBeVisible()
  // Console actions live in the pane title bar, not over the picture.
  await expect(page.locator('.term-pane-header .vnc-shot-btn')).toBeVisible()
  await expect
    .poll(async () => (await invokedCalls(page)).filter((c) => c.cmd === 'poll_video').length)
    .toBeGreaterThan(0)

  await page.locator('.vnc-shot-btn').click()
  await expect
    .poll(async () => {
      const call = (await invokedCalls(page))
        .filter((c) => c.cmd === 'save_console_screenshot')
        .pop()
      return call ? call.args.path : null
    })
    .toBe('C:/tmp/console.png')
  const args = (await invokedCalls(page)).filter((c) => c.cmd === 'save_console_screenshot').pop()
    ?.args as Record<string, string>
  // PNG magic ("\x89PNG") in base64.
  expect(args.pngBase64.startsWith('iVBOR')).toBe(true)
})

test('a long USB device list paints a visible scrollbar', async ({ page }) => {
  const spiceConn: MockConnection = {
    id: 's5',
    name: 'Many USB',
    host: '192.168.1.64',
    port: 5900,
    username: '',
    kind: 'spice',
  }
  const devices = Array.from({ length: 12 }, (_, i) => ({
    bus: 2,
    address: i + 1,
    vendorId: 0x1000 + i,
    productId: 0x2000 + i,
    product: `Device ${i + 1}`,
    manufacturer: 'Vendor',
    classCode: 0,
    subclass: 0,
    protocol: 0,
    interfaceClasses: [8],
    speed: 'full',
  }))
  await installTauriMock(page, {
    connections: [spiceConn],
    pollVideo: { width: 400, height: 300 },
    spiceUsbAvailable: true,
    spiceUsbDevices: devices,
  })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')
  await page.locator('.connection-item').click()
  await page.locator('.vnc-usb-btn').click()

  const list = page.locator('.spice-usb-list')
  await expect(list).toBeVisible()
  await expect.poll(async () => list.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true)
  // The shared overlay thumb is kept visible (not just on hover) while the
  // list overflows.
  const thumb = list.locator('.sidebar-scrollbar-thumb')
  await expect(thumb).toBeVisible()
  expect(await thumb.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe(
    'rgba(0, 0, 0, 0)',
  )
  // The rows leave a gutter on the right, so the thumb never covers a Connect
  // button (the thumb is pinned to the content box's right edge).
  const thumbBox = (await thumb.boundingBox())!
  const connectBox = (await list.getByRole('button', { name: 'Connect' }).first().boundingBox())!
  expect(thumbBox.x).toBeGreaterThanOrEqual(connectBox.x + connectBox.width)
  await list.evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  await expect(page.getByText('Device 12')).toBeVisible()
})

test('the USB picker redirects a host device through the backend', async ({ page }) => {
  const spiceConn: MockConnection = {
    id: 's3',
    name: 'USB VM',
    host: '192.168.1.62',
    port: 5900,
    username: '',
    kind: 'spice',
  }
  await installTauriMock(page, {
    connections: [spiceConn],
    pollVideo: { width: 400, height: 300 },
    spiceUsbAvailable: true,
    spiceUsbDevices: [
      {
        bus: 1,
        address: 5,
        vendorId: 0x046d,
        productId: 0xc52b,
        product: 'USB Receiver',
        manufacturer: 'Logitech',
        serial: 'ABC123',
        classCode: 0,
        subclass: 0,
        protocol: 0,
        interfaceClasses: [3],
        speed: 'full',
      },
      {
        bus: 2,
        address: 3,
        vendorId: 0x0781,
        productId: 0x5567,
        product: 'Cruzer',
        manufacturer: 'SanDisk',
        classCode: 0,
        subclass: 0,
        protocol: 0,
        interfaceClasses: [8],
        speed: 'high',
      },
      {
        bus: 3,
        address: 2,
        vendorId: 0x8087,
        productId: 0x0036,
        product: null,
        manufacturer: null,
        friendlyName: 'Intel(R) Wireless Bluetooth(R)',
        classCode: 0,
        subclass: 0,
        protocol: 0,
        interfaceClasses: [224],
        speed: 'full',
      },
    ],
  })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')
  await page.locator('.connection-item').click()

  await page.locator('.vnc-usb-btn').click()
  const panel = page.locator('.spice-usb-panel')
  await expect(panel).toBeVisible()
  // Same anchoring as the keys menu: right below the pane title bar.
  const headerBox = (await page.locator('.term-pane-header').boundingBox())!
  const panelBox = (await panel.boundingBox())!
  expect(panelBox.y - (headerBox.y + headerBox.height)).toBeLessThanOrEqual(8)
  await expect(panel.getByText('USB Receiver', { exact: false })).toBeVisible()
  await expect(panel.getByText('Cruzer', { exact: false })).toBeVisible()
  // Serial and interface-class labels distinguish otherwise identical rows…
  await expect(panel).toContainText('SN ABC123')
  await expect(panel).toContainText('HID')
  await expect(panel).toContainText('Mass storage')
  // …and a device libusb cannot open falls back to the Windows device name.
  await expect(panel).toContainText('Intel(R) Wireless Bluetooth(R)')
  await expect(panel).toContainText('· Wireless')

  await panel.getByRole('button', { name: 'Connect' }).first().click()
  await expect
    .poll(async () => {
      const call = (await invokedCalls(page)).filter((c) => c.cmd === 'spice_usb_attach').pop()
      return call ? { bus: call.args.bus, address: call.args.address } : null
    })
    .toEqual({ bus: 1, address: 5 })
})
