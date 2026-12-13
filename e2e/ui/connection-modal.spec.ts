import { test, expect, type Page } from './helpers/fixtures'
import { installTauriMock, invokedCalls } from './helpers/tauriMock'

// The New / Edit Connection dialog is a draggable floating window: no scrim,
// portaled to <body>, and above the floating command list.

const DEMO_CONN = {
  id: 'c1',
  name: 'Demo',
  host: 'demo.local',
  port: 22,
  username: 'root',
  group: 'Network',
}

async function boot(page: Page) {
  await installTauriMock(page, { connections: [DEMO_CONN], commandSnippets: [] })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')
}

/** `fromWelcome` opens the editor straight from Home's own CTA. */
async function openEditor(page: Page, fromWelcome = false) {
  if (fromWelcome) {
    await page.getByRole('button', { name: 'New SSH connection' }).click()
  } else {
    await page.locator('.conn-group-header', { hasText: 'Network' }).hover()
    await page.locator('.conn-group-add[title="Add connection to Network"]').click()
  }
  await expect(page.locator('.conn-editor-modal')).toBeVisible()
}

test('the Home CTA opens the editor directly', async ({ page }) => {
  await boot(page)
  // The default layout already shows the hosts panel, so the button used to
  // look dead; it must open the form, not merely park the rail.
  await page.getByRole('button', { name: 'New SSH connection' }).click()
  await expect(page.locator('.conn-editor-modal')).toBeVisible()
})

test('the connection editor floats above the command list with no scrim', async ({ page }) => {
  await boot(page)
  // The command list needs a focused terminal to open.
  await page.locator('.connection-item').first().click()
  await page.waitForSelector('.xterm-helper-textarea', { state: 'attached' })
  await page.keyboard.press('Control+Shift+p')
  await expect(page.locator('.cmd-list-float')).toBeVisible()
  await openEditor(page)

  const layers = await page.evaluate(() => {
    const root = getComputedStyle(document.documentElement)
    const overlay = document.querySelector('.conn-editor-overlay') as HTMLElement
    const cs = getComputedStyle(overlay)
    return {
      float: Number(root.getPropertyValue('--z-float')),
      overlay: Number(cs.zIndex),
      background: cs.backgroundColor,
      pointerEvents: cs.pointerEvents,
      modalPointerEvents: getComputedStyle(overlay.querySelector('.modal')!).pointerEvents,
      portal: overlay.parentElement === document.body,
    }
  })
  expect(layers.portal).toBe(true)
  expect(layers.overlay).toBeGreaterThan(layers.float)
  // No mask: fully transparent, and the full-screen layer does not swallow
  // clicks meant for the app underneath.
  expect(layers.background).toBe('rgba(0, 0, 0, 0)')
  expect(layers.pointerEvents).toBe('none')
  expect(layers.modalPointerEvents).toBe('auto')
})

test('a VNC connection can be saved to run through an SSH tunnel', async ({ page }) => {
  await installTauriMock(page, {
    connections: [
      DEMO_CONN,
      {
        id: 'b2',
        name: 'Bastion',
        host: 'bastion.local',
        port: 22,
        username: 'root',
        group: 'Jump',
      },
      // Same host as the VNC target below: pinned to the top of the picker.
      {
        id: 'b3',
        name: 'Same Box',
        host: 'vnc.local',
        port: 22,
        username: 'root',
        group: 'Vault',
      },
    ],
    commandSnippets: [],
  })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')

  await page.getByRole('button', { name: 'New SSH connection' }).click()
  await page.locator('.auth-type-toggle label', { hasText: 'VNC' }).click()
  await page.locator('.conn-editor-modal input[placeholder="192.168.1.100"]').fill('vnc.local')

  // The tunnel picker is a searchable combobox over saved SSH connections,
  // grouped by the connection's group (named groups first, ungrouped last).
  const viaInput = page.locator('.conn-editor-modal .vnc-via-input')
  await viaInput.click()
  const suggestions = page.locator('.vnc-via-suggestions')
  await expect(suggestions).toBeVisible()
  // The field sits near the modal's bottom edge: the list must open upward
  // (drop-up). The clipping ancestor is the scrolling body, not the modal —
  // measuring against the modal let the list run under the header / footer.
  const ulBox = (await suggestions.boundingBox())!
  const bodyBox = (await page.locator('.conn-editor-body').boundingBox())!
  expect(ulBox.y).toBeGreaterThanOrEqual(bodyBox.y)
  expect(ulBox.y + ulBox.height).toBeLessThanOrEqual(bodyBox.y + bodyBox.height + 1)
  const groupNames = suggestions.locator('.vnc-via-group-name')
  // The same-host SSH connection is pinned in its own top section instead of
  // being buried in its group (Vault has no other members, so it disappears).
  await expect(groupNames).toHaveText(['Same host (vnc.local)', 'Jump', 'Network'])
  await expect(suggestions.locator('li', { hasText: 'Same Box' })).toBeVisible()
  // Sticky total: every SSH connection is accounted for (this list scrolls).
  await expect(suggestions.locator('.vnc-via-total')).toContainText('3 SSH connections')

  // Group headers collapse and expand their section.
  const jumpHeader = suggestions.locator('.vnc-via-group', { hasText: 'Jump' })
  await jumpHeader.click()
  await expect(suggestions.locator('li', { hasText: 'Bastion' })).toHaveCount(0)
  await expect(jumpHeader).toHaveClass(/collapsed/)
  await jumpHeader.click()
  await expect(suggestions.locator('li', { hasText: 'Bastion' })).toBeVisible()

  // Typing narrows the list; the group header follows its matches.
  await viaInput.fill('bast')
  await expect(suggestions.locator('li', { hasText: 'Bastion' })).toBeVisible()
  await expect(suggestions.locator('li', { hasText: 'Demo' })).toHaveCount(0)
  await expect(groupNames).toHaveText(['Jump'])
  await expect(suggestions.locator('.vnc-via-total')).toContainText('1 SSH connections')

  await suggestions.locator('li', { hasText: 'Bastion' }).click()
  await expect(suggestions).toBeHidden()
  await expect(viaInput).toHaveValue('Bastion (root@bastion.local)')

  // Choosing a jump host reveals the "as seen from the tunnel" address.
  const remoteHost = page.locator(
    '.conn-editor-modal .form-group:has(label:text("Remote host (inside the tunnel)")) input',
  )
  await expect(remoteHost).toHaveValue('127.0.0.1')

  await page.getByRole('button', { name: 'Create' }).click()
  const saved = (await invokedCalls(page)).filter((c) => c.cmd === 'save_connection').at(-1)?.args
    .config as Record<string, unknown>
  expect(saved.kind).toBe('vnc')
  expect(saved.vncViaConnectionId).toBe('b2')
  expect(saved.vncViaRemoteHost).toBe('127.0.0.1')
})

test('the tunnel picker stays inside the scrolled form body', async ({ page }) => {
  // Short window: the form body scrolls under the header and footer. With the
  // body scrolled to its end, the picker sits high with little real room
  // above; measuring against the modal (header included) overshot and let the
  // list's first rows be clipped by the body's top edge.
  await page.setViewportSize({ width: 1280, height: 620 })
  await installTauriMock(page, {
    connections: [
      DEMO_CONN,
      ...Array.from({ length: 18 }, (_, i) => ({
        id: `j${i}`,
        name: `Jump ${i}`,
        host: `j${i}.local`,
        port: 22,
        username: 'root',
        group: 'Jump',
      })),
    ],
    commandSnippets: [],
  })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')

  await page.getByRole('button', { name: 'New SSH connection' }).click()
  await page.locator('.auth-type-toggle label', { hasText: 'VNC' }).click()
  await page.locator('.conn-editor-modal input[placeholder="192.168.1.100"]').fill('vnc.local')

  const body = page.locator('.conn-editor-body')
  await body.evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  const viaInput = page.locator('.conn-editor-modal .vnc-via-input')
  await viaInput.click()
  const suggestions = page.locator('.vnc-via-suggestions')
  await expect(suggestions).toBeVisible()

  const box = (await suggestions.boundingBox())!
  const bodyBox = (await body.boundingBox())!
  expect(box.y).toBeGreaterThanOrEqual(bodyBox.y)
  expect(box.y + box.height).toBeLessThanOrEqual(bodyBox.y + bodyBox.height)

  await suggestions.locator('li', { hasText: 'Jump 0' }).click()
  await expect(viaInput).toHaveValue(/Jump 0/)
})

test('duplicating an SSH connection keeps it available as a tunnel host', async ({ page }) => {
  await installTauriMock(page, {
    connections: [
      { id: 's1', name: 'Source', host: '10.0.0.9', port: 22, username: 'root', group: 'Lab' },
    ],
    commandSnippets: [],
  })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')

  // Duplicate the SSH entry…
  await page.locator('.connection-item', { hasText: 'Source' }).click({ button: 'right' })
  await page.locator('.context-menu-item', { hasText: 'Duplicate Connection' }).click()
  await expect(page.locator('.conn-editor-modal')).toBeVisible()

  // …turn the copy into a VNC connection on the same host…
  await page.locator('.auth-type-toggle label', { hasText: 'VNC' }).click()

  // …and the template record must still be offered as the jump host (the
  // copy is saved under a new id, so excluding the template by id was wrong).
  const viaInput = page.locator('.conn-editor-modal .vnc-via-input')
  await viaInput.click()
  const suggestions = page.locator('.vnc-via-suggestions')
  await expect(suggestions).toBeVisible()
  await expect(suggestions.locator('.vnc-via-group-name').first()).toHaveText(
    'Same host (10.0.0.9)',
  )
  await suggestions.locator('li', { hasText: 'Source' }).click()
  await expect(viaInput).toHaveValue('Source (root@10.0.0.9)')

  await page.getByRole('button', { name: 'Create' }).click()
  const saved = (await invokedCalls(page)).filter((c) => c.cmd === 'save_connection').at(-1)?.args
    .config as Record<string, unknown>
  expect(saved.kind).toBe('vnc')
  expect(saved.vncViaConnectionId).toBe('s1')
  // The duplicate itself gets a fresh id.
  expect(saved.id).not.toBe('s1')
})

test('SPICE options stay aligned while only the form body scrolls', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 520 })
  await boot(page)
  await openEditor(page, true)
  await page.locator('.auth-type-toggle label', { hasText: 'SPICE' }).click()

  // Checkbox rows keep the native control inline with its label (the
  // text-input width rule no longer stretches it across the row).
  const tlsRow = page
    .locator('.conn-editor-modal .form-group', { hasText: 'TLS encryption' })
    .first()
  const checkboxBox = (await tlsRow.locator('input[type="checkbox"]').boundingBox())!
  const labelBox = (await tlsRow.locator('label').boundingBox())!
  expect(checkboxBox.width).toBeLessThan(24)
  expect(checkboxBox.x - labelBox.x).toBeLessThan(8)

  // Header, protocol picker and footer are chrome; only the body scrolls.
  const body = page.locator('.conn-editor-body')
  const kinds = page.locator('.conn-editor-kinds')
  const footer = page.locator('.conn-editor-modal .modal-footer')
  await expect(body.locator('.auth-type-toggle')).toHaveCount(0)
  const before = {
    kinds: (await kinds.boundingBox())!,
    footer: (await footer.boundingBox())!,
  }
  await expect.poll(async () => body.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true)
  const thumb = body.locator('.sidebar-scrollbar-thumb')
  await expect(thumb).toBeVisible()
  expect(await thumb.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe(
    'rgba(0, 0, 0, 0)',
  )
  // The rows leave a gutter, so the thumb never lies on top of an input.
  const thumbBox = (await thumb.boundingBox())!
  const widest = (await body.evaluate((el) => {
    let best: { x: number; width: number } | null = null
    const selector = 'input:not([type="checkbox"]):not([type="radio"]), select, textarea'
    for (const node of el.querySelectorAll<HTMLElement>(selector)) {
      const rect = node.getBoundingClientRect()
      if (!best || rect.right > best.x + best.width) {
        best = { x: rect.x, width: rect.width }
      }
    }
    return best
  }))!
  expect(thumbBox.x - (widest.x + widest.width)).toBeGreaterThanOrEqual(4)
  await body.evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  expect(await body.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
  const after = {
    kinds: (await kinds.boundingBox())!,
    footer: (await footer.boundingBox())!,
  }
  expect(after.kinds.y).toBe(before.kinds.y)
  expect(after.footer.y).toBe(before.footer.y)
})

test('the editor offers a BMC (IPMI SOL) connection', async ({ page }) => {
  await boot(page)
  await openEditor(page, true)

  await page.locator('input[placeholder="My Server"]').fill('BMC console')
  await page.locator('input[placeholder="192.168.1.100"]').fill('127.0.0.1')
  const bmc = page.locator('.auth-type-toggle label', { hasText: 'BMC' })
  await expect(bmc).toBeVisible()
  await bmc.click()

  // An untouched SSH port follows the kind's default (IPMI 623).
  await expect(page.locator('input[placeholder="623"]')).toHaveValue('623')

  await page.getByRole('button', { name: 'Create' }).click()
  const saved = (await invokedCalls(page)).filter((c) => c.cmd === 'save_connection').at(-1)?.args
    .config as Record<string, unknown>
  expect(saved.kind).toBe('bmc')
  expect(saved.port).toBe(623)
})

test('the connection editor can be dragged by its header', async ({ page }) => {
  await boot(page)
  await openEditor(page, true)

  const modal = page.locator('.conn-editor-modal')
  const header = modal.locator('.modal-header')
  const before = await modal.boundingBox()
  const hb = await header.boundingBox()
  if (!before || !hb) throw new Error('editor header is not measurable')

  await page.mouse.move(hb.x + 80, hb.y + hb.height / 2)
  await page.mouse.down()
  await page.mouse.move(hb.x + 170, hb.y + hb.height / 2 + 70, { steps: 8 })
  await page.mouse.up()

  const after = await modal.boundingBox()
  expect(after?.x).toBeGreaterThan(before.x + 60)
  expect(after?.y).toBeGreaterThan(before.y + 50)
})

test('editing a VNC connection keeps the TLS-before-RFB switch', async ({ page }) => {
  await installTauriMock(page, {
    connections: [
      {
        id: 'v9',
        name: 'BMC console',
        host: '10.0.0.20',
        port: 5900,
        username: '',
        group: 'Lab',
        kind: 'vnc',
      },
    ],
    commandSnippets: [],
  })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')

  const row = page.locator('.connection-item', { hasText: 'BMC console' })
  await row.hover()
  await row.locator('[title="Edit Connection"]').click()
  await expect(page.locator('.conn-editor-modal')).toBeVisible()

  // The flag must reach save_connection — it is dropped silently at
  // persistence when either side forgets it (see the Rust round-trip test).
  const tls = page.getByLabel('TLS encryption (TLS before RFB)')
  await expect(tls).not.toBeChecked()
  await tls.check()
  await page.getByRole('button', { name: 'Update', exact: true }).click()

  const saved = (await invokedCalls(page)).filter((c) => c.cmd === 'save_connection').at(-1)?.args
    .config as Record<string, unknown>
  expect(saved.kind).toBe('vnc')
  expect(saved.vncTls).toBe(true)
})
