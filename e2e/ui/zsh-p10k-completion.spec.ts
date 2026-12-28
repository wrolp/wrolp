/**
 * p10k's live prompt carries a RIGHT prompt — the status/clock segments — to the
 * right of the caret (`helpers/p10kCapture.ts`, captured from the test server).
 * Both the ghost completion and the `cd` dropdown read the input row and used to
 * reject any row with content right of the caret as "the caret is mid-line", so
 * neither feature ever appeared on this prompt.
 *
 * Replaying the exact captured bytes keeps the regression honest: the assertions
 * below only pass if the readers accept the right prompt and still hang the
 * suggestion off the real caret.
 */
import { test, expect, type Page } from './helpers/fixtures'
import { installTauriMock } from './helpers/tauriMock'
import { p10kChunks } from './helpers/p10kCapture'

const DEMO_CONN = { id: 'c1', name: 'Demo', host: 'demo.local', port: 22, username: 'root' }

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

const listEntry = (parent: string, name: string, isDir: boolean) => ({
  name,
  path: `${parent}${parent.endsWith('/') ? '' : '/'}${name}`,
  isDir,
  size: isDir ? 0 : 12,
  mode: isDir ? 'drwxr-xr-x' : '-rw-r--r--',
  modified: '',
})

const ghost = (page: Page) => page.locator('.term-ghost')
const cdPanel = (page: Page) => page.locator('.term-cd-suggest')
const cdRows = (page: Page) =>
  cdPanel(page).locator('.term-cd-suggest-row .term-cd-suggest-name').allTextContents()

/**
 * Echo printable input back through `poll_output`, the way a PTY would. The typed
 * characters overwrite the blanks between the caret and the right prompt, which is
 * exactly the row state the real server shows.
 *
 * `window.__out` lets a test push further output (a shell redrawing its status
 * segments) at any point, so the overlay can be judged against a row that moved
 * with no keystroke behind it.
 */
async function installEcho(page: Page) {
  await page.evaluate(() => {
    const internals = (
      window as unknown as {
        __TAURI_INTERNALS__: {
          invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
        }
      }
    ).__TAURI_INTERNALS__
    ;(window as unknown as { __out: string[] }).__out = []
    const orig = internals.invoke.bind(internals)
    const pending: string[] = []
    internals.invoke = async (cmd: string, args: Record<string, unknown> = {}) => {
      if (cmd === 'send_input') {
        const data = String(args.data ?? '')
        if (/^[\x20-\x7e]+$/.test(data)) pending.push(data)
      }
      const res = await orig(cmd, args)
      if (cmd === 'poll_output') {
        return [
          ...((res as string[]) ?? []),
          ...pending.splice(0),
          ...(window as unknown as { __out: string[] }).__out.splice(0),
        ]
      }
      return res
    }
  })
}

/** Push raw output the way a background redraw would land on the next poll. */
async function pushOutput(page: Page, chunk: string) {
  await page.evaluate((c) => {
    ;(window as unknown as { __out: string[] }).__out.push(c)
  }, chunk)
  await page.waitForTimeout(300)
}

async function openZsh(page: Page) {
  // The capture came from a 120x30 PTY. A narrower pane wraps the status line,
  // which would hide the very layout this spec is about.
  await page.setViewportSize({ width: 1900, height: 900 })
  await installTauriMock(page, {
    connections: [DEMO_CONN],
    pollOutputChunks: [[p10kChunks[0]]],
    commandSnippets: SNIPPETS,
    filesByDir: {
      '/': [
        listEntry('/', 'etc', true),
        listEntry('/', 'opt', true),
        listEntry('/', 'readme.txt', false),
      ],
    },
  })
  await page.goto('/')
  await page.locator('.connection-item').first().click()
  // The prompt is on screen with its right prompt.
  await expect(page.locator('.xterm-rows')).toContainText('with root@user')
  await page.locator('.xterm-screen').click()
  await installEcho(page)
}

test('the ghost tail appears on a prompt with a right prompt', async ({ page }) => {
  await openZsh(page)

  await page.keyboard.type('g', { delay: 60 })
  await expect(ghost(page)).toBeVisible()
  await expect(ghost(page)).toHaveText('it status -sb')
})

test('the cd dropdown opens on a prompt with a right prompt', async ({ page }) => {
  await openZsh(page)

  await page.keyboard.type('cd /o', { delay: 60 })
  await expect(cdPanel(page)).toBeVisible()
  // Real children of `/`, directories only — the right prompt no longer hides
  // the line from the reader.
  await expect.poll(() => cdRows(page)).toEqual(['opt'])
})

test('a shell autosuggestion replaces our tail instead of being painted twice', async ({
  page,
}) => {
  await openZsh(page)
  await page.keyboard.type('g', { delay: 60 })
  await expect(ghost(page)).toHaveText('it status -sb')
  const muted = await page.evaluate(() => {
    const probe = document.createElement('span')
    probe.style.color = 'var(--text-muted)'
    document.body.append(probe)
    const color = getComputedStyle(probe).color
    probe.remove()
    return color
  })
  await expect(ghost(page)).toHaveCSS('color', muted)

  // zsh-autosuggestions writes its own remainder after the caret, then puts the
  // caret back. The row now has real terminal glyphs where our DOM tail stands.
  await pushOutput(page, '\u001b[38;5;245mit status -sb\u001b[0m\u001b[13D')
  await expect(page.locator('.xterm-rows')).toContainText('git status -sb')
  await expect(ghost(page)).toHaveText('')
  const inputRow = page.locator('.xterm-rows > div').filter({ hasText: 'git status -sb' }).last()
  await expect(inputRow.locator('.xterm-fg-245').last()).toHaveCSS('color', 'rgb(138, 138, 138)')
})

/**
 * The shell's autosuggestion is not always the text WE would have offered: the
 * history entry it paints (grey, `fg=8`) can differ from our top candidate, and
 * then the tail is not "handed over" — it simply sits on top of the shell's own
 * glyphs, clipped to the cells left before them, with the `Alt+/` chip inside the
 * suggestion (user screenshot 2026-12-28: `ls -lh` + chip + `/etc/…`). Whatever
 * the shell painted right of the caret, our overlay has no business there.
 */
test('a shell autosuggestion that differs from our tail still retires it', async ({ page }) => {
  await openZsh(page)
  await page.keyboard.type('g', { delay: 60 })
  await expect(ghost(page)).toHaveText('it status -sb')

  // The shell paints the remainder of ANOTHER history entry after the caret and
  // restores the caret, as zsh-autosuggestions does.
  const other = 'it stash push -m wip'
  await pushOutput(page, `\u001b[38;5;8m${other}\u001b[0m\u001b[${other.length}D`)
  await expect(page.locator('.xterm-rows')).toContainText('git stash push -m wip')
  await expect(ghost(page)).toHaveText('')
  await expect(page.locator('.term-ghost-hint')).toHaveCount(0)
})

/**
 * The grey tail is an HTML overlay and `maxW` is where it has to stop. When the
 * caret has (almost) no blank cells ahead — the row's right prompt starts on the
 * very next one — the tail is clipped to an invisible sliver while the `Alt+/` chip
 * after it still painted, so the chip landed *inside* the status segments and
 * covered their Nerd Font icons. A chip with no tail under it is worse than no
 * chip.
 */
test('no overlay when the right prompt starts at the caret', async ({ page }) => {
  // 20 cells of p10k-style left prompt, then `g`; the right prompt is painted with
  // no blank gap after it, exactly where a status segment abuts the input.
  const left =
    '\u001b[47m\u001b[38;5;232m \uf31b \u001b[0m\u001b[44m\ue0b4\u001b[39m \uf015 ~/netbird \u001b[49m\ue0b4\u001b[39m '
  const right = '\ue0b6 \uf017 13m 10s ( x86_64 ) '
  const line = `\r\u001b[K${left}g\r\u001b[21C${right}\r\u001b[21C`

  await page.setViewportSize({ width: 1900, height: 900 })
  await installTauriMock(page, {
    connections: [DEMO_CONN],
    pollOutputChunks: [[line]],
    commandSnippets: SNIPPETS,
  })
  await page.goto('/')
  await page.locator('.connection-item').first().click()
  await expect(page.locator('.xterm-rows')).toContainText('13m 10s')
  await page.locator('.xterm-screen').click()
  await installEcho(page)

  // One more keystroke asks the completion for a line whose caret has no room.
  await page.keyboard.type('i', { delay: 60 })
  await pushOutput(page, line.replace('g', 'gi'))
  await expect(page.locator('.xterm-rows')).toContainText('13m 10s')
  await expect(page.locator('.term-ghost-hint')).toHaveCount(0)
})

/**
 * powerlevel10k's prompt can OPEN with a powerline segment cap (`\ue0b6`) instead
 * of a chevron. `splitPromptCommand`'s glyph pass took `cap + space` for the whole
 * prompt, so `highlightCurrentCommandLine` read the rest of the prompt — its
 * icons, separators and the right prompt — as the typed command: token colours
 * landed on the prompt glyphs and a `\x1b[0m` on every blank wiped the segments'
 * background SGRs. On the first echoed keystroke the pills collapsed into bare
 * glyphs (user screenshot 2026-12-28: typing `ls -lh …` stripped the prompt).
 */
test('a prompt opening with a powerline cap keeps its segment fills while typing', async ({
  page,
}) => {
  // Rounded cap (white on the terminal background), then the white and blue
  // segments with their icons, then the right prompt painted far right.
  const left =
    '\u001b[38;5;15m\ue0b6\u001b[47m\u001b[38;5;232m \uf31b \u001b[0m\u001b[44m\u001b[37m\ue0b4\u001b[0m\u001b[44m\u001b[38;5;254m \uf015 ~ \u001b[0m\u001b[34m\ue0b4\u001b[0m '
  const right = '\u001b[40m\u001b[32m\ue0b6 \u2713 \u001b[0m\u001b[43m\u001b[30m x86_64 \u001b[0m'
  const line = `\r\u001b[K${left}\r\u001b[120C${right}\r\u001b[13C`

  await page.setViewportSize({ width: 1900, height: 900 })
  await installTauriMock(page, {
    connections: [DEMO_CONN],
    pollOutputChunks: [[line]],
    commandSnippets: SNIPPETS,
  })
  await page.goto('/')
  await page.locator('.connection-item').first().click()
  await expect(page.locator('.xterm-rows')).toContainText('x86_64')
  await page.locator('.xterm-screen').click()
  await installEcho(page)

  await page.keyboard.type('ls', { delay: 60 })
  const row = page.locator('.xterm-rows > div').filter({ hasText: 'x86_64' }).last()
  // The typed command is coloured as the program token…
  await expect(row.locator('.xterm-bold.xterm-fg-13')).toHaveText('ls')
  // …while the prompt keeps its segment backgrounds, and nothing on the prompt
  // wears the plain-argument colour the mis-split line used to hand it.
  await expect(row.locator('.xterm-bg-7')).not.toHaveCount(0)
  await expect(row.locator('.xterm-bg-4')).not.toHaveCount(0)
  await expect(row.locator('.xterm-bg-3')).not.toHaveCount(0)
  await expect(row.locator('.xterm-fg-111')).toHaveCount(0)
})
