import { test, expect, type Page } from './helpers/fixtures'
import {
  installTauriMock,
  resolvePendingCall,
  invokedCalls,
  type TauriMockOptions,
} from './helpers/tauriMock'

// P3-3: the subnet scan as the inspector's fourth tab.
//
// It used to be a modal mounted by the nav column, which meant the one thing you
// do with a scan — watch the host you just found in the shell next to it — was
// impossible while it ran: `scan_network` streams `scan-progress` for as long as
// the CIDR does, and the overlay covered the terminal for all of it.
//
// So these cases are mostly about the overlay *not* being there, and about the
// panel keeping its accumulated rows when it is hidden rather than unmounted.

const CONNS = [
  { id: 'c1', name: 'prod-web-01', host: '10.0.0.11', port: 22, username: 'app', group: 'prod' },
]

const SSH_ROW = {
  ip: '10.0.0.21',
  port: 22,
  open: true,
  service: 'ssh',
  banner: 'SSH-2.0-OpenSSH_9.6',
  latencyMs: 12,
}
const TELNET_ROW = { ip: '10.0.0.22', port: 23, open: true, service: 'telnet', latencyMs: 40 }
// Closed probes must never reach the list — the modal showed them in a table with
// an empty "Open" cell, which read like a rendering bug.
const CLOSED_ROW = { ip: '10.0.0.23', port: 22, open: false, service: 'unknown' }

async function boot(page: Page, extra: TauriMockOptions = {}) {
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await installTauriMock(page, {
    connections: CONNS,
    pollOutputChunks: [['app@prod-web-01:~$ ']],
    ...extra,
  })
  await page.goto('/')
  await page.locator('.connection-item').click()
  await expect(page.locator('.tab-item:not(.tab-home)')).toHaveCount(1)
}

const tabBtns = (page: Page) => page.locator('.inspector-tabs .tab-btn')
const networkTab = (page: Page) => tabBtns(page).nth(3)
const panel = (page: Page) => page.locator('.netscan-panel')
// The titlebar carries a second "Scan Network" button; these tests exercise the
// nav column's entry, so scope the locator to the connections sidebar.
const scanBtn = (page: Page) =>
  page.locator('.sidebar .panel-head button[aria-label="Scan Network"]')

test('the nav column opens the scan as a column tab and leaves the terminal alone', async ({
  page,
}) => {
  await boot(page)
  await expect(page.locator('.inspector')).toHaveCount(0)

  await scanBtn(page).click()

  await expect(networkTab(page)).toHaveAttribute('aria-selected', 'true')
  await expect(panel(page)).toBeVisible()
  // The whole point of the change: no overlay between you and the shell.
  await expect(page.locator('.modal-overlay')).toHaveCount(0)
  await expect(page.locator('.scan-dialog')).toHaveCount(0)
  await expect(page.locator('.terminal-split-root')).toBeVisible()
})

test('rows come from the scan-progress events and closed probes are dropped', async ({ page }) => {
  await boot(page, { scanResults: [SSH_ROW, TELNET_ROW, CLOSED_ROW], scanHold: true })
  await scanBtn(page).click()
  await panel(page).locator('#netscan-target').fill('10.0.0.0/24')
  await panel(page).getByRole('button', { name: 'Start Scan' }).click()

  // Still in flight — the promise is held — and the read-out says so.
  await expect(panel(page).getByRole('button', { name: 'Scanning…' })).toBeVisible()
  await expect(page.locator('.scan-progress')).toBeVisible()
  // The progress counter is *probes*, so it counts the closed host too; only the
  // result list filters. Mixing the two up would report a scan that missed a host.
  await expect(page.locator('.scan-progress')).toContainText('3/3 probed')

  await expect(page.locator('.scan-item')).toHaveCount(2)
  await expect(page.locator('.scan-item-addr')).toHaveText(['10.0.0.21:22', '10.0.0.22:23'])
  await expect(page.locator('.scan-results-count')).toHaveText('2')
  // The banner is the one field that needs the column's full width, so it gets a
  // line to itself rather than a seventh table cell.
  await expect(page.locator('.scan-banner')).toHaveText(['SSH-2.0-OpenSSH_9.6'])

  await resolvePendingCall(page)
  await expect(page.locator('.scan-progress')).toHaveCount(0)
  await expect(panel(page).getByRole('button', { name: 'Start Scan' })).toBeEnabled()
})

test('switching inspector tabs keeps the scan and its results mounted', async ({ page }) => {
  await boot(page, { scanResults: [SSH_ROW] })
  await scanBtn(page).click()
  await panel(page).locator('#netscan-target').fill('10.0.0.21')
  await panel(page).getByRole('button', { name: 'Start Scan' }).click()
  await expect(page.locator('.scan-item')).toHaveCount(1)

  // Hiding is not closing: a scan that found something is worth coming back to,
  // and an unmount would throw the accumulated rows away.
  await page.evaluate(() => {
    ;(document.querySelector('.netscan-panel') as HTMLElement).dataset.probe = 'mounted'
  })
  await tabBtns(page).nth(0).click()
  await expect(panel(page)).toBeHidden()
  await expect(page.locator('.host-analysis-panel')).toBeVisible()
  await expect(page.locator('.netscan-panel')).toHaveCount(1)

  await tabBtns(page).nth(3).click()
  await expect(panel(page)).toBeVisible()
  await expect(panel(page)).toHaveJSProperty('dataset.probe', 'mounted')
  await expect(page.locator('.scan-item')).toHaveCount(1)
})

test('adding a result saves a connection that matches the probe', async ({ page }) => {
  await boot(page, { scanResults: [SSH_ROW, TELNET_ROW] })
  await scanBtn(page).click()
  await panel(page).locator('#netscan-target').fill('10.0.0.0/24')
  await panel(page).locator('#netscan-group').selectOption('prod')
  await panel(page).getByRole('button', { name: 'Start Scan' }).click()

  await page.locator('.scan-item').first().getByRole('button', { name: 'Add' }).click()
  await expect(page.locator('.scan-added')).toHaveCount(1)

  const saved = (await invokedCalls(page)).filter((c) => c.cmd === 'save_connection')
  expect(saved).toHaveLength(1)
  expect(saved[0].args.config).toMatchObject({
    host: '10.0.0.21',
    port: 22,
    username: 'root',
    kind: 'ssh',
    group: 'prod',
  })

  // Telnet probes come back with no user to guess for them.
  await page.locator('.scan-item').nth(1).getByRole('button', { name: 'Add' }).click()
  const telnet = (await invokedCalls(page))
    .filter((c) => c.cmd === 'save_connection')
    .map((c) => c.args.config as Record<string, unknown>)
    .at(-1)
  expect(telnet).toMatchObject({ host: '10.0.0.22', port: 23, username: '', kind: 'telnet' })
})

test('the saved protocol can be corrected per row before adding', async ({ page }) => {
  const UNKNOWN_ROW = { ip: '10.0.0.24', port: 830, open: true, service: 'unknown', latencyMs: 5 }
  const VNC_ROW = {
    ip: '10.0.0.25',
    port: 5900,
    open: true,
    service: 'vnc',
    banner: 'RFB 003.008',
    latencyMs: 3,
  }
  await boot(page, { scanResults: [UNKNOWN_ROW, TELNET_ROW, VNC_ROW] })
  await scanBtn(page).click()
  await panel(page).locator('#netscan-target').fill('10.0.0.24')
  await panel(page).getByRole('button', { name: 'Start Scan' }).click()

  // Unknown banners preselect SSH (the historical default), an RFB banner
  // preselects VNC, and detected telnet rows keep their own protocol. The
  // select covers every connection kind the app can save.
  const unknownRow = page.locator('.scan-item').first()
  await expect(unknownRow.locator('.scan-protocol-select')).toHaveValue('ssh')
  await expect(page.locator('.scan-item').nth(1).locator('.scan-protocol-select')).toHaveValue(
    'telnet',
  )
  await expect(page.locator('.scan-item').nth(2).locator('.scan-protocol-select')).toHaveValue(
    'vnc',
  )
  await expect(page.locator('.scan-service')).toHaveText(['Unknown', 'Telnet', 'VNC'])
  await unknownRow.locator('.scan-protocol-select').selectOption('spice')

  await panel(page).getByRole('button', { name: 'Add All' }).click()
  const saved = (await invokedCalls(page))
    .filter((c) => c.cmd === 'save_connection')
    .map((c) => c.args.config as Record<string, unknown>)
  expect(saved).toHaveLength(3)
  expect(saved[0]).toMatchObject({ host: '10.0.0.24', port: 830, kind: 'spice', username: '' })
  expect(saved[1]).toMatchObject({ host: '10.0.0.22', port: 23, kind: 'telnet', username: '' })
  expect(saved[2]).toMatchObject({ host: '10.0.0.25', port: 5900, kind: 'vnc', username: '' })
})

test('the target field is a textarea that takes one target per line', async ({ page }) => {
  await boot(page, { scanResults: [] })
  await scanBtn(page).click()
  const target = panel(page).locator('textarea#netscan-target')
  await expect(target).toHaveCount(1)
  // The default port list covers the protocols a result can be saved as.
  await expect(panel(page).locator('#netscan-ports')).toHaveValue('22,23,5900,5930')

  await target.fill('10.0.0.0/30\n192.168.1.1-254')
  await panel(page).getByRole('button', { name: 'Start Scan' }).click()

  // The raw multi-line spec goes to the backend, which expands and dedupes it.
  const calls = (await invokedCalls(page)).filter((c) => c.cmd === 'scan_network')
  expect(calls).toHaveLength(1)
  expect(calls[0].args.request).toMatchObject({
    target: '10.0.0.0/30\n192.168.1.1-254',
    ports: [22, 23, 5900, 5930],
  })
})

test('Add All is dead until the scan found something', async ({ page }) => {
  await boot(page, { scanResults: [] })
  await scanBtn(page).click()
  const addAll = panel(page).getByRole('button', { name: 'Add All' })
  await expect(addAll).toBeDisabled()
  await expect(page.locator('.scan-empty')).toBeVisible()

  await panel(page).getByRole('button', { name: 'Start Scan' }).click()
  await expect(panel(page).locator('#netscan-target')).toHaveValue('')
  await expect(page.locator('.scan-error')).toHaveText('Please enter a target to scan')
})

test('ICMP sweep lists live hosts and drops silent ones', async ({ page }) => {
  const ALIVE_A = { ip: '10.0.0.31', alive: true, latencyMs: 3 }
  const ALIVE_B = { ip: '10.0.0.32', alive: true, latencyMs: 98 }
  const DEAD = { ip: '10.0.0.33', alive: false, latencyMs: null }
  await boot(page, {
    icmpScanResults: [ALIVE_A, DEAD, ALIVE_B],
    icmpScanHold: true,
  })
  await scanBtn(page).click()
  await panel(page).locator('#netscan-target').fill('10.0.0.0/24')
  await panel(page).locator('#netscan-method').selectOption('icmp')

  // TCP-only controls leave the form rather than sit there doing nothing.
  await expect(panel(page).locator('#netscan-ports')).toHaveCount(0)
  await expect(panel(page).locator('#netscan-group')).toHaveCount(0)
  await expect(panel(page).getByRole('button', { name: 'Add All' })).toHaveCount(0)
  await expect(page.locator('.scan-empty')).toHaveText(
    'No live hosts answered. Firewalls may be dropping ICMP.',
  )

  await panel(page).getByRole('button', { name: 'Start Scan' }).click()
  // The counter counts probes (silent hosts included); only the list filters.
  await expect(page.locator('.scan-progress')).toContainText('3/3 probed')
  await expect(page.locator('.scan-results-title')).toContainText('Live hosts')
  await expect(page.locator('.scan-item')).toHaveCount(2)
  await expect(page.locator('.scan-item-addr')).toHaveText(['10.0.0.31', '10.0.0.32'])
  await expect(page.locator('.scan-results-count')).toHaveText('2')
  // Live-host rows carry no port, so there is nothing to add as a connection.
  await expect(page.locator('.scan-add-btn')).toHaveCount(0)

  const calls = (await invokedCalls(page)).filter((c) => c.cmd === 'icmp_scan')
  expect(calls).toHaveLength(1)
  expect(calls[0].args.request).toMatchObject({ target: '10.0.0.0/24' })

  await resolvePendingCall(page)
  await expect(page.locator('.scan-progress')).toHaveCount(0)
})

test('UDP scan lists the answering ports with their services', async ({ page }) => {
  const DNS_ROW = { ip: '10.0.0.31', port: 53, open: true, service: 'dns', latencyMs: 4 }
  const SNMP_ROW = { ip: '10.0.0.31', port: 161, open: true, service: 'snmp', latencyMs: 8 }
  const SILENT_ROW = { ip: '10.0.0.32', port: 53, open: false, service: 'unknown' }
  await boot(page, { udpScanResults: [DNS_ROW, SILENT_ROW, SNMP_ROW], udpScanHold: true })
  await scanBtn(page).click()
  await panel(page).locator('#netscan-target').fill('10.0.0.31')
  await panel(page).locator('#netscan-method').selectOption('udp')

  // The ports field switches to the probeable UDP service defaults; the
  // TCP-only controls (group, Add All) leave the form.
  await expect(panel(page).locator('#netscan-ports')).toHaveValue('53,123,161,69')
  await expect(panel(page).locator('#netscan-group')).toHaveCount(0)
  await expect(panel(page).getByRole('button', { name: 'Add All' })).toHaveCount(0)

  await panel(page).getByRole('button', { name: 'Start Scan' }).click()
  await expect(page.locator('.scan-progress')).toContainText('3/3 probed')
  await expect(page.locator('.scan-item')).toHaveCount(2)
  await expect(page.locator('.scan-item-addr')).toHaveText(['10.0.0.31:53', '10.0.0.31:161'])
  await expect(page.locator('.scan-service')).toHaveText(['DNS', 'SNMP'])
  await expect(page.locator('.scan-results-count')).toHaveText('2')
  // UDP rows are read-only: there is no connection port to save.
  await expect(page.locator('.scan-add-btn')).toHaveCount(0)
  await expect(page.locator('.scan-protocol-select')).toHaveCount(0)

  const calls = (await invokedCalls(page)).filter((c) => c.cmd === 'udp_scan')
  expect(calls).toHaveLength(1)
  expect(calls[0].args.request).toMatchObject({
    target: '10.0.0.31',
    // parsePorts dedupes and sorts before the call goes out.
    ports: [53, 69, 123, 161],
  })

  await resolvePendingCall(page)
  await expect(page.locator('.scan-progress')).toHaveCount(0)
})
