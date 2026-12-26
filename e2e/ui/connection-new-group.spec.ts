import { test, expect } from './helpers/fixtures'
import { installTauriMock, invokedCalls } from './helpers/tauriMock'

// The group field is a path input now: `/` nests levels ("Prod/East"), the
// header "+" seeds it with the whole path, and a malformed path is refused
// before anything is sent to the backend.

const CONN_A = {
  id: 'c1',
  name: 'Web',
  host: '10.0.0.1',
  port: 22,
  username: 'root',
  group: 'Network',
}
const CONN_B = {
  id: 'c2',
  name: 'DB',
  host: '10.0.0.2',
  port: 22,
  username: 'root',
  group: 'Network',
}

test('the group add button seeds the full path and a nested path saves', async ({ page }) => {
  await installTauriMock(page, { connections: [CONN_A, CONN_B] })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')

  // The group header's "+" only materialises on hover; it seeds the editor with
  // that group's full path.
  await page.locator('.conn-group-header', { hasText: 'Network' }).hover()
  await page.locator('.conn-group-add[title="Add connection to Network"]').click()

  const modal = page.locator('.modal')
  await expect(modal).toBeVisible()

  const groupInput = modal.locator('.group-path-combo input')
  await expect(groupInput).toHaveValue('Network')
  await expect(groupInput).toHaveAttribute('placeholder', 'Group path, use / for sub-groups')

  // Focusing the field offers existing paths; the seeded group is listed.
  await groupInput.click()
  await expect(modal.locator('.group-path-suggestions')).toBeVisible()
  await expect(modal.locator('.group-path-option')).toHaveText(['Network'])

  // Typing a path with a level separator is kept and saved as-is.
  await groupInput.fill('Lab/Dev')
  await expect(groupInput).toHaveValue('Lab/Dev')

  await modal.locator('input[placeholder="My Server"]').fill('Nested')
  await modal.locator('input[placeholder="192.168.1.100"]').fill('10.0.0.9')
  await modal.locator('.btn-primary').click()

  await expect(modal).toBeHidden()
  const saved = (await invokedCalls(page)).filter((c) => c.cmd === 'save_connection').at(-1)?.args
    .config as Record<string, unknown>
  expect(saved.group).toBe('Lab/Dev')
})
