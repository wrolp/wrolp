import { test, expect, type Page } from './helpers/fixtures'
import { installTauriMock } from './helpers/tauriMock'

// General used to be one scroll holding every card — a 370-line card mixed window
// opacity with the data root and the updater. It is now one pane per theme, so these
// pin the two things the split is for: a control lives in exactly ONE pane, and the
// pane header says the same name the sidebar button does.

async function openSettings(page: Page, opts: Parameters<typeof installTauriMock>[1] = {}) {
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.setViewportSize({ width: 1100, height: 760 })
  await installTauriMock(page, opts)
  await page.goto('/')
  await page.locator('.titlebar-btn.settings-btn').click()
  await expect(page.locator('.settings-content')).toBeVisible()
}

const nav = (page: Page) => page.locator('.settings-nav-item')
const header = (page: Page) => page.locator('.settings-pane-header h3')

/** `#id` is only in the DOM while its own pane is showing. */
const field = (page: Page, id: string) => page.locator(`#${id}`)

// About sits last, and it absorbed the updater.
// Security is third: the panes run interface → how it behaves → what it trusts →
// what it stores, and a host key policy belongs with neither the terminal nor the
// disk, so it gets its own entry rather than hiding inside one of them.
// Shortcuts is second because a key you press is part of the interface, not a
// behaviour of the terminal.
const PANES = [
  'Appearance',
  'Shortcuts',
  'Terminal',
  'Security',
  'Data',
  'Docker',
  'AI Assistant',
  'About',
]

test('the sidebar lists one entry per pane, in order', async ({ page }) => {
  await openSettings(page)
  await expect(nav(page)).toHaveText(PANES)
  // The first entry is the one showing on a fresh open, and the header agrees with it.
  await expect(nav(page).first()).toHaveClass(/active/)
  await expect(header(page)).toHaveText('Appearance')
})

test('picking an entry moves the header with it', async ({ page }) => {
  await openSettings(page)
  for (const name of PANES) {
    await nav(page).filter({ hasText: name }).click()
    await expect(header(page), `header for ${name}`).toHaveText(name)
  }
})

test('each control shows in exactly one pane', async ({ page }) => {
  await openSettings(page)
  // One field per pane, chosen for the theme it belongs to rather than for convenience:
  // opacity is appearance, keepalive is the terminal, the file-open limit is data.
  const home: Record<string, string> = {
    'ui-theme': 'Appearance',
    'ui-language': 'Appearance',
    maxScrollback: 'Terminal',
    keepaliveInterval: 'Terminal',
    maxFileOpenSize: 'Data',
    'docker-maxlines': 'Docker',
  }
  for (const [id, pane] of Object.entries(home)) {
    for (const name of PANES) {
      await nav(page).filter({ hasText: name }).click()
      const count = name === pane ? 1 : 0
      await expect(field(page, id), `#${id} under ${name}`).toHaveCount(count)
    }
  }
})

test('about is its own pane, last, and holds the updater', async ({ page }) => {
  await openSettings(page)
  await expect(page.locator('.app-version-info')).toHaveCount(0)
  const check = page.locator('.settings-card button', { hasText: 'Check for updates' })
  await expect(check).toHaveCount(0)

  await nav(page).filter({ hasText: 'About' }).click()
  await expect(page.locator('.app-version-info')).toBeVisible()
  // The updater merged into this pane rather than keeping a nav entry of its own.
  await expect(check).toBeVisible()
})

test('the built-in usage pack can be switched off in the Terminal pane', async ({ page }) => {
  await openSettings(page)
  await nav(page).filter({ hasText: 'Terminal' }).click()
  const box = page.locator('input[data-setting="terminal.usagePack"]')
  await expect(box).toBeChecked()
  await box.click()
  await expect(box).not.toBeChecked()
  // Boolean registry storage uses '1' / '0'.
  expect(await page.evaluate(() => localStorage.getItem('wrolp-terminal-usage-pack'))).toBe('0')
  const fetchBox = page.locator('input[data-setting="terminal.usageFetch"]')
  await expect(fetchBox).toBeChecked()
  await fetchBox.click()
  await expect(fetchBox).not.toBeChecked()
  expect(await page.evaluate(() => localStorage.getItem('wrolp-terminal-usage-fetch'))).toBe('0')
})

test('the command usage cache reports stats and clears', async ({ page }) => {
  await openSettings(page, {
    commandUsage: [
      { command: 'git', subcommand: 'rebase', version: '2.39.5', hash: 'h1', flags: [] },
    ],
  })
  await nav(page).filter({ hasText: 'Terminal' }).click()
  const card = page.locator('.settings-card', { hasText: 'Command usage cache' })
  await expect(card.locator('.settings-inline-value')).toContainText('1 usage bodies')
  await card.locator('button', { hasText: 'Clear usage cache' }).click()
  await expect(card.locator('.settings-inline-value')).toContainText('0 usage bodies')
})

test('the assistant’s own look moved out of General', async ({ page }) => {
  await openSettings(page)
  const card = page.locator('.settings-card', { hasText: 'AI appearance & settings' })
  await expect(card).toHaveCount(0)
  await nav(page).filter({ hasText: 'AI Assistant' }).click()
  await expect(card).toBeVisible()
})

// The endpoint list is the one thing you must fill in before the assistant does
// anything, so it leads the pane rather than sitting under the behaviour cards.
test('the endpoint list leads the AI pane', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.setViewportSize({ width: 1100, height: 760 })
  await installTauriMock(page, {
    aiConfig: {
      profiles: [
        {
          id: 'p1',
          name: 'Mock',
          endpoint: 'https://api.openai.com/v1',
          apiKeyEnc: 'enc',
          model: 'gpt-4o',
          toolCallFormat: 'nested',
          systemPrompt: '',
        },
      ],
      activeId: 'p1',
      defaultMode: 'command',
      runInTerminal: false,
    },
  })
  await page.goto('/')
  await page.locator('.titlebar-btn.settings-btn').click()
  await nav(page).filter({ hasText: 'AI Assistant' }).click()

  const titles = page.locator('.settings-pane .settings-card-title')
  await expect(titles.first()).toHaveText('Endpoints')
  // Everything the pane used to lead with stays, just behind it.
  await expect(titles.filter({ hasText: 'AI Mode' })).toHaveCount(1)
  await expect(titles.filter({ hasText: 'Max rounds per AI run' })).toHaveCount(1)
})
