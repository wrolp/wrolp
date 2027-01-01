import { test, expect, type Page } from './helpers/fixtures'
import { installTauriMock } from './helpers/tauriMock'
import { selectRailMode } from './helpers/sections'

// Built-in server settings survive a reload, and the running HTTP server shows
// the URLs to use — including the machine's real IPs with virtual ones excluded.

async function boot(
  page: Page,
  localIpAddresses: string[] = [],
  virtualIpAddresses: string[] = [],
) {
  await installTauriMock(page, { localIpAddresses, virtualIpAddresses })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')
  await expect(page.locator('.titlebar')).toBeVisible()
  await selectRailMode(page, 'nettools')
}

test('server ports and switches survive a reload, but secrets do not', async ({ page }) => {
  await boot(page)

  await page.locator('#ftp-port').fill('2222')
  await page.getByRole('button', { name: 'HTTP server', exact: true }).click()
  await expect(page.getByLabel('Read-only')).toBeChecked()
  await expect(page.getByLabel('Require token authentication')).toBeChecked()
  await expect(page.locator('#http-token')).toHaveValue(/^[0-9a-f]{32}$/)
  await page.locator('#http-port').fill('9090')
  await page.getByLabel('Read-only').uncheck()
  await page.locator('#http-token').fill('secret123')
  await page.getByRole('button', { name: 'TFTP server', exact: true }).click()
  await page.locator('#tftp-port').fill('6969')

  const stored = await page.evaluate(() => localStorage.getItem('wrolp-nettools-server-settings'))
  expect(stored).not.toContain('secret123')
  const parsed = JSON.parse(stored ?? '{}')
  expect(parsed.http?.token).toBe('')
  expect(parsed.ftp?.password).toBe('')

  await page.reload()
  await selectRailMode(page, 'nettools')
  await expect(page.locator('#ftp-port')).toHaveValue('2222')
  await page.getByRole('button', { name: 'HTTP server', exact: true }).click()
  await expect(page.locator('#http-port')).toHaveValue('9090')
  await expect(page.getByLabel('Read-only')).not.toBeChecked()
  await expect(page.getByLabel('Require token authentication')).toBeChecked()
  await expect(page.locator('#http-token')).not.toHaveValue('secret123')
  await expect(page.locator('#http-token')).toHaveValue(/^[0-9a-f]{32}$/)
  await page.getByRole('button', { name: 'TFTP server', exact: true }).click()
  await expect(page.locator('#tftp-port')).toHaveValue('6969')
})

test('the save-config toggle controls persistence and clears saved settings', async ({ page }) => {
  await boot(page)
  const toggle = page.getByLabel('Remember server settings')
  await expect(toggle).toBeChecked()

  await page.getByRole('button', { name: 'HTTP server', exact: true }).click()
  await page.locator('#http-port').fill('9090')
  await page.reload()
  await selectRailMode(page, 'nettools')
  await page.getByRole('button', { name: 'HTTP server', exact: true }).click()
  await expect(page.locator('#http-port')).toHaveValue('9090')

  await toggle.uncheck()
  await expect(page.locator('#http-port')).toHaveValue('8080')
  await page.locator('#http-port').fill('7070')
  await page.reload()
  await selectRailMode(page, 'nettools')
  await expect(page.getByLabel('Remember server settings')).not.toBeChecked()
  await page.getByRole('button', { name: 'HTTP server', exact: true }).click()
  await expect(page.locator('#http-port')).toHaveValue('8080')
})

test('running HTTP server lists localhost and real LAN IPs with open buttons', async ({ page }) => {
  await boot(page, ['192.168.1.23', '10.0.0.7'])
  await page.getByRole('button', { name: 'HTTP server', exact: true }).click()
  await expect(page.getByText('Local IPs: 192.168.1.23, 10.0.0.7')).toBeVisible()

  await page.locator('#http-root').fill('C:/share')
  await page.locator('#http-port').fill('9090')
  await page.getByLabel('Require token authentication').uncheck()
  await page.getByRole('button', { name: 'Start', exact: true }).click()

  const urls = page.locator('.nt-access-url')
  await expect(urls).toHaveText([
    'http://localhost:9090',
    'http://192.168.1.23:9090',
    'http://10.0.0.7:9090',
  ])
  await expect(page.locator('.nt-access .nt-btn')).toHaveCount(3)

  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(page.locator('.nt-access')).toHaveCount(0)
  await expect(page.getByText('Local IPs: 192.168.1.23, 10.0.0.7')).toBeVisible()
})

test('the virtual-IP toggle adds labeled virtual adapter addresses', async ({ page }) => {
  await boot(page, ['192.168.1.23'], ['192.168.56.1'])
  await page.getByRole('button', { name: 'HTTP server', exact: true }).click()
  const toggle = page.getByLabel('Show virtual adapter IPs')
  await expect(toggle).not.toBeChecked()
  await expect(page.getByText('Local IPs: 192.168.1.23')).toBeVisible()

  await toggle.check()
  await expect(page.getByText('Local IPs: 192.168.1.23, 192.168.56.1 (virtual)')).toBeVisible()

  await page.locator('#http-root').fill('C:/share')
  await page.getByLabel('Require token authentication').uncheck()
  await page.getByRole('button', { name: 'Start', exact: true }).click()
  await expect(page.locator('.nt-access-url')).toHaveText([
    'http://localhost:8080',
    'http://192.168.1.23:8080',
    'http://192.168.56.1:8080',
  ])
  await expect(page.locator('.nt-access .nt-virtual-tag')).toHaveText('virtual')

  await page.reload()
  await selectRailMode(page, 'nettools')
  await page.getByRole('button', { name: 'HTTP server', exact: true }).click()
  await expect(page.getByLabel('Show virtual adapter IPs')).toBeChecked()

  await page.getByLabel('Remember server settings').uncheck()
  await expect(page.getByLabel('Show virtual adapter IPs')).not.toBeChecked()
})
