import { test, expect, type Page } from './helpers/fixtures'
import { installTauriMock, invokedCalls } from './helpers/tauriMock'

// A BMC's IPMI SOL session ends at a shell prompt like any other console, so the
// ghost completion applies there too (it used to be excluded alongside serial).

const BMC_CONN = {
  id: 'b1',
  name: 'Lab BMC',
  host: '192.168.1.100',
  port: 623,
  username: 'Administrator',
  kind: 'bmc',
}

const PROMPT = '[root@bmc ~]# '
const SNIPPETS = [
  {
    id: 's1',
    command: 'git status -sb',
    alias: 'short status',
    hidden: false,
    connectionId: null,
    description: null,
  },
]

/** Echoes `bmc_send_input` back through `poll_output`, like a SOL console would. */
async function installEcho(page: Page) {
  await page.evaluate((prompt) => {
    const internals = (
      window as unknown as {
        __TAURI_INTERNALS__: {
          invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
        }
      }
    ).__TAURI_INTERNALS__
    const orig = internals.invoke.bind(internals)
    const pending: string[] = []
    internals.invoke = async (cmd: string, args: Record<string, unknown> = {}) => {
      if (cmd === 'bmc_send_input') {
        const data = String(args.data ?? '')
        const visible = data
          .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
          .replace(/[\x00-\x1f\x7f]/g, '')
        if (visible) pending.push(visible)
        else if (/[\r\n]/.test(data)) pending.push('\r\n' + prompt)
      }
      const res = await orig(cmd, args)
      if (cmd === 'poll_output') return [...(res as string[]), ...pending.splice(0)]
      return res
    }
  }, PROMPT)
}

test('a BMC SOL console shows the ghost completion tail', async ({ page }) => {
  await installTauriMock(page, {
    connections: [BMC_CONN],
    pollOutputChunks: [[PROMPT]],
    commandSnippets: SNIPPETS,
  })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')
  await page.locator('.connection-item').first().click()
  await expect(page.locator('.xterm-rows')).toContainText(PROMPT)

  await installEcho(page)
  await page.locator('.xterm-screen').click()
  await page.keyboard.type('git s', { delay: 60 })

  await expect(page.locator('.term-ghost')).toBeVisible()
  await expect(page.locator('.term-ghost')).toContainText('tatus')
})

test('→ applies the argument tail a BMC prompt offers', async ({ page }) => {
  // The report (BUGS.md B84): `netstat` was on the line with ` -tnlp` greyed out
  // behind it, and → did nothing — the old new-argument guard handed the key to
  // the shell. The grey text is the promise; one press has to type exactly it.
  await installTauriMock(page, {
    connections: [BMC_CONN],
    pollOutputChunks: [[PROMPT]],
    commandSnippets: [
      {
        id: 's2',
        command: 'netstat -tnlp',
        alias: null,
        hidden: false,
        connectionId: null,
        description: null,
      },
    ],
  })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')
  await page.locator('.connection-item').first().click()
  await expect(page.locator('.xterm-rows')).toContainText(PROMPT)

  await installEcho(page)
  await page.locator('.xterm-screen').click()
  await page.keyboard.type('netstat', { delay: 60 })
  await expect(page.locator('.term-ghost')).toContainText('-tnlp')

  await page.keyboard.press('ArrowRight')
  const sent = (await invokedCalls(page))
    .filter((c) => c.cmd === 'bmc_send_input')
    .map((c) => String(c.args.data))
  expect(sent.at(-1)).toBe(' -tnlp')
  await expect(page.locator('.xterm-rows')).toContainText(`${PROMPT}netstat -tnlp`)
  await expect(page.locator('.term-ghost')).toHaveText('')
})
