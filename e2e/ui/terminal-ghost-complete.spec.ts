/**
 * Ghost command completion in a live terminal.
 *
 * The grey tail after the caret and the list Tab opens are both driven from the
 * projected input line (buffer + what this keystroke has not echoed yet), and
 * every accept is bytes the user could have typed themselves — so the assertions
 * here are about the payloads reaching the shell: a tail with no Enter in it, and
 * a key that reaches the shell untouched whenever nothing is on offer.
 *
 * The mock IPC has no shell, so `installEchoingShell` echoes `send_input` back
 * through `poll_output` the way a PTY would.
 */
import { test, expect, type Page } from './helpers/fixtures'
import { installTauriMock, invokedCalls, emitTauriEvent } from './helpers/tauriMock'

const DEMO_CONN = { id: 'c1', name: 'Demo', host: 'demo.local', port: 22, username: 'root' }
const PROMPT = '[root@sip ~]# '

/** The library the candidates come from: two snippets and one command set. */
const SNIPPETS = [
  {
    id: 's1',
    command: 'git status -sb',
    alias: 'short status',
    hidden: false,
    connectionId: null,
    description: null,
  },
  {
    id: 's2',
    command: 'git stash push -m wip',
    alias: null,
    hidden: false,
    connectionId: null,
    description: null,
  },
]
const SETS = [{ id: 'set1', name: 'daily', connectionId: null, commands: ['git switch main'] }]

const ghost = (page: Page) => page.locator('.term-ghost')
const rows = (page: Page) => page.locator('.term-ghost-suggest-row')

const sentInput = async (page: Page) =>
  (await invokedCalls(page)).filter((c) => c.cmd === 'send_input').map((c) => String(c.args.data))

/** The rendered HTML of the row holding `needle` — for "was this line coloured". */
const rowHtml = (page: Page, needle: string) =>
  page.locator('.xterm-rows > div', { hasText: needle }).last().innerHTML()

/** The last row that holds any text — the input line, however many blank rows sit under it. */
const renderedLine = (page: Page) =>
  page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('.xterm-rows > div'))
    for (let i = rows.length - 1; i >= 0; i--) {
      const text = (rows[i].textContent ?? '').replace(/\s+$/, '')
      if (text) return text
    }
    return ''
  })

/**
 * Right edge of the `idx`-th glyph on the row holding `needle`, measured off the
 * rendered DOM (a Range over one character), so the ghost's position can be
 * checked against where the text actually ends rather than against the same
 * cell-arithmetic the component used to place it.
 */
const glyphRight = (page: Page, needle: string, idx: number) =>
  page.evaluate(
    ({ text, i }) => {
      const row = Array.from(document.querySelectorAll('.xterm-rows > div')).find((d) =>
        (d.textContent ?? '').includes(text),
      )
      if (!row) return null
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
      let pos = 0
      while (walker.nextNode()) {
        const node = walker.currentNode as Text
        if (node.length && pos + node.length > i) {
          const range = document.createRange()
          range.setStart(node, i - pos)
          range.setEnd(node, i - pos + 1)
          return range.getBoundingClientRect().right
        }
        pos += node.length
      }
      return null
    },
    { text: needle, i: idx },
  )

async function installEchoingShell(page: Page) {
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
    // Lets a test play the *shell* writing to the row (a Tab completion's echo,
    // a readline redraw) without a keystroke having produced it.
    ;(window as unknown as { __GHOST_PUSH__: (s: string) => void }).__GHOST_PUSH__ = (s) =>
      pending.push(s)
    internals.invoke = async (cmd: string, args: Record<string, unknown> = {}) => {
      if (cmd === 'send_input' || cmd === 'local_send_input') {
        const data = String(args.data ?? '')
        // What a terminal *consumes* rather than prints must not come back as text.
        // Whole escape sequences first: dropping only the control byte would leave
        // the `[C` of a cursor key sitting on the line as literal text, which is
        // what made an arrow-key assertion depend on the mock rather than the app.
        const visible = data
          .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
          .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
          .replace(/[\x00-\x1f\x7f]/g, '')
        if (visible) pending.push(visible)
        // Enter (and only Enter) is what earns the fresh prompt; a cursor or
        // editing key leaves the line exactly as it was.
        else if (/[\r\n]/.test(data)) pending.push('\r\n' + prompt)
      }
      const res = await orig(cmd, args)
      if (cmd === 'poll_output') return [...(res as string[]), ...pending.splice(0)]
      return res
    }
  }, PROMPT)
}

async function installLibrary(page: Page, options: Record<string, unknown> = {}) {
  await installTauriMock(page, {
    connections: [DEMO_CONN],
    pollOutputChunks: [[PROMPT]],
    commandSnippets: SNIPPETS,
    commandSets: SETS,
    ...options,
  })
  await page.goto('/')
}

async function openTerminal(page: Page, options: Record<string, unknown> = {}) {
  await installLibrary(page, options)
  await page.locator('.connection-item').first().click()
  await expect(page.locator('.xterm-rows')).toContainText(PROMPT)
  await installEchoingShell(page)
  await page.locator('.xterm-screen').click()
}

test('typing a prefix paints the likeliest command’s tail in grey', async ({ page }) => {
  await openTerminal(page)
  await page.keyboard.type('git s', { delay: 60 })
  // The curated `git status -sb` outranks the set's `git switch main` and the
  // other snippet, so the tail is exactly what → would type.
  await expect(ghost(page)).toHaveText('tatus -sb')
  await expect(ghost(page)).toBeVisible()
})

test('the grey tail carries an Alt+/ chip to its right until the list opens', async ({ page }) => {
  await openTerminal(page)
  await page.keyboard.type('git s', { delay: 60 })
  const hint = page.locator('.term-ghost-hint')
  await expect(hint).toBeVisible()
  await expect(hint).toHaveText('Alt+/')

  const tailBox = await ghost(page).boundingBox()
  const hintBox = await hint.boundingBox()
  expect(tailBox).not.toBeNull()
  expect(hintBox).not.toBeNull()
  expect(hintBox!.x).toBeGreaterThan(tailBox!.x + tailBox!.width - 1)

  // Opening the list moves the affordance into its footer; the chip goes away.
  await page.keyboard.press('Alt+/')
  await expect(rows(page).first()).toBeVisible()
  await expect(hint).toHaveCount(0)
})

test('the cd dropdown retires the grey tail instead of leaving it under the pick', async ({
  page,
}) => {
  // User-reported (SSH, 2026-11-17): typing `cd k3s-offline` painted the grey
  // `-offline-v2.0.0-amd64/` tail, the `cd` listing opened on the same line a
  // moment later (its list is debounced, so no keystroke followed), and picking a
  // row typed exactly those characters — the tail then sat struck through the
  // shell's echo until some later keystroke retired it. The panel owns the line
  // while it is up, so the tail has to go when it opens.
  const DIR = 'k3s-offline-v2.0.0-amd64'
  await openTerminal(page, {
    connections: [
      {
        id: 'c1',
        name: 'demo-node-01',
        host: 'demo-node-01',
        port: 22,
        username: 'root',
        startupDir: '/opt/k3s',
      },
    ],
    commandHistory: [
      {
        command: `cd ${DIR}/`,
        tabType: 'terminal',
        host: 'demo-node-01',
        usedAtMs: 2000,
        count: 1,
      },
    ],
    filesByDir: {
      '/opt/k3s': [
        {
          name: DIR,
          path: `/opt/k3s/${DIR}`,
          isDir: true,
          size: 0,
          mode: 'drwxr-xr-x',
          modified: '',
        },
      ],
    },
  })

  await page.keyboard.type('cd k3s-offline', { delay: 60 })
  await expect(page.locator('.term-cd-suggest-row')).toHaveCount(1)
  // Nothing is left standing over the line the panel now owns.
  await expect(ghost(page)).toHaveText('')

  // Drill into the only row: the applied text is exactly the tail that was there.
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowRight')
  await expect(page.locator('.xterm-rows')).toContainText(`cd ${DIR}/`)
  await expect(ghost(page)).toHaveText('')
})

test('the tail starts one cell right of the last glyph typed, not on top of it', async ({
  page,
}) => {
  // A keystroke reaches `onData` before the shell's echo reaches the buffer, so the
  // caret the buffer reports is still one behind the text. Anchoring the tail on it
  // painted its first character over the glyph just typed (user-reported, and
  // measured at −8.3px = exactly one cell); the anchor has to be carried forward by
  // the not-yet-echoed tail.
  await openTerminal(page)
  await page.keyboard.type('git s', { delay: 90 })
  await page.waitForTimeout(300)
  const line = `${PROMPT}git s`
  const endsAt = await glyphRight(page, line, line.length - 1)
  const box = await ghost(page).boundingBox()
  expect(endsAt).not.toBeNull()
  expect(box).not.toBeNull()
  expect(box!.x).toBeGreaterThan(endsAt!)
  expect(Math.abs(box!.x - endsAt!)).toBeLessThan(1.5)
})

test('→ walks the tail one part at a time, End finishes the command', async ({ page }) => {
  // The default `word` mode. Each → applies the nearest part of the visible tail;
  // a part that starts a new argument comes with the blank before it — pressing →
  // must apply what the grey text shows (BUGS.md B84).
  await openTerminal(page)
  await page.keyboard.type('git s', { delay: 60 })
  await expect(ghost(page)).toHaveText('tatus -sb')

  await page.keyboard.press('ArrowRight')
  let bytes = await sentInput(page)
  expect(bytes[bytes.length - 1]).toBe('tatus')
  await expect(page.locator('.xterm-rows')).toContainText(`${PROMPT}git status`)
  // The rest stays offered; the next press takes the next argument whole.
  await expect(ghost(page)).toHaveText(' -sb')

  await page.keyboard.press('ArrowRight')
  bytes = await sentInput(page)
  expect(bytes[bytes.length - 1]).toBe(' -sb')
  await expect(page.locator('.xterm-rows')).toContainText(`${PROMPT}git status -sb`)
  await expect(ghost(page)).toHaveText('')

  // Nothing left to apply: the next → is the shell's own cursor move.
  await page.keyboard.press('ArrowRight')
  expect(await sentInput(page)).toContain('\x1b[C')
  // Inserted, never run — no press above put an Enter on the wire.
  expect((await sentInput(page)).filter((b) => b.includes('\r'))).toEqual([])
})

test('the setting hands the whole tail to → and leaves the part for End', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('wrolp-terminal-ghost-accept', 'all'))
  await openTerminal(page)
  await page.keyboard.type('git s', { delay: 60 })
  await expect(ghost(page)).toHaveText('tatus -sb')

  await page.keyboard.press('ArrowRight')
  const bytes = await sentInput(page)
  expect(bytes[bytes.length - 1]).toBe('tatus -sb')
  await expect(page.locator('.xterm-rows')).toContainText(`${PROMPT}git status -sb`)
})

test('the other key is the other half, whichever way the setting is set', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('wrolp-terminal-ghost-accept', 'all'))
  await openTerminal(page)
  await page.keyboard.type('git s', { delay: 60 })

  // `End` takes the nearest part when → takes everything.
  await page.keyboard.press('End')
  const bytes = await sentInput(page)
  expect(bytes[bytes.length - 1]).toBe('tatus')
  await expect(page.locator('.xterm-rows')).toContainText(`${PROMPT}git status`)
})

test('a list pick always puts the whole command on the line', async ({ page }) => {
  // Word mode is about the walk-off-the-tail keys; choosing a row is a decision
  // about a command, so it cannot land half of one.
  await openTerminal(page)
  await page.keyboard.type('git s', { delay: 60 })
  await page.keyboard.press('Alt+/')
  await rows(page).first().click()
  const bytes = await sentInput(page)
  expect(bytes[bytes.length - 1]).toBe('tatus -sb')
  await expect(page.locator('.xterm-rows')).toContainText(`${PROMPT}git status -sb`)
})

test('Enter alone picks the highlighted first row', async ({ page }) => {
  await openTerminal(page)
  await page.keyboard.type('git s', { delay: 60 })
  await page.keyboard.press('Alt+/')
  await expect(rows(page).first()).toHaveClass(/is-active/)
  await page.keyboard.press('Enter')
  const bytes = await sentInput(page)
  expect(bytes[bytes.length - 1]).toBe('tatus -sb')
  await expect(page.locator('.xterm-rows')).toContainText(`${PROMPT}git status -sb`)
})

test('holding Alt across the opening combo still lets Enter pick from the list', async ({
  page,
}) => {
  await openTerminal(page)
  await page.keyboard.type('git s', { delay: 60 })
  await page.keyboard.down('Alt')
  await page.keyboard.press('/')
  await expect(rows(page).first()).toBeVisible()
  await page.keyboard.press('Enter')
  await page.keyboard.up('Alt')
  const bytes = await sentInput(page)
  expect(bytes[bytes.length - 1]).toBe('tatus -sb')
  await expect(rows(page)).toHaveCount(0)
})

test('Enter after hovering a row picks the hovered row', async ({ page }) => {
  await openTerminal(page)
  await page.keyboard.type('git s', { delay: 60 })
  await page.keyboard.press('Alt+/')
  await rows(page).nth(1).hover()
  await expect(rows(page).nth(1)).toHaveClass(/is-active/)
  await page.keyboard.press('Enter')
  const bytes = await sentInput(page)
  expect(bytes[bytes.length - 1]).toBe('tash push -m wip')
})

test('Enter on an empty-prompt list inserts the whole command', async ({ page }) => {
  await openTerminal(page, { commandHistory: MANY_HISTORY })
  await page.keyboard.press('Alt+/')
  await expect(rows(page).first()).toBeVisible()
  await page.keyboard.press('Enter')
  const bytes = await sentInput(page)
  expect(bytes[bytes.length - 1]).toBe('git status -sb')
})

test('Alt+/ opens the list, ↓ picks, Enter inserts without running', async ({ page }) => {
  await openTerminal(page)
  await page.keyboard.type('git s', { delay: 60 })

  await page.keyboard.press('Alt+/')
  // Each row carries where its command came from, so a pick is not a guess. The
  // user library still leads; built-in usage templates follow below.
  await expect(rows(page).nth(0)).toHaveText('git status -sbcommand list · short status')
  await expect(rows(page).nth(1)).toHaveText('git stash push -m wipcommand list')
  await expect(rows(page).nth(2)).toHaveText('git switch maincommand set · daily')
  // The part already on the line is marked out from the part a pick would add.
  await expect(rows(page).first().locator('.term-ghost-suggest-typed')).toHaveText('git s')

  await page.keyboard.press('ArrowDown')
  await expect(rows(page).nth(1)).toHaveClass(/is-active/)
  await page.keyboard.press('Enter')

  const bytes = await sentInput(page)
  expect(bytes).toContain('tash push -m wip')
  expect(bytes[bytes.length - 1]).not.toContain('\r')
  await expect(rows(page)).toHaveCount(0)
  await expect(page.locator('.xterm-rows')).toContainText(`${PROMPT}git stash push -m wip`)
})

test('Tab is the shell’s even with the list open and a row highlighted', async ({ page }) => {
  await openTerminal(page)
  await page.keyboard.type('git s', { delay: 60 })
  await page.keyboard.press('Alt+/')
  const openRows = await rows(page).count()
  expect(openRows).toBeGreaterThan(0)

  // The strongest form of the rule: the panel is up, the highlight is on a row, and
  // Tab still goes straight through — its meaning cannot depend on what our overlay
  // happens to be showing at the moment the key is pressed reflexively.
  await page.keyboard.press('Tab')
  expect(await sentInput(page)).toContain('\t')
  await expect(rows(page)).toHaveCount(openRows)
  // And it is still a completion, not a submission: nothing was run.
  expect((await sentInput(page)).filter((s) => s.includes('\r'))).toEqual([])

  await page.keyboard.press('Escape')
  await expect(rows(page)).toHaveCount(0)
})

/** 15 candidates: enough to blow past the 8-row cap on the first press. */
const MANY_HISTORY = Array.from({ length: 12 }, (_, i) => ({
  command: `job${i} --flag`,
  tabType: 'terminal',
  host: 'demo.local',
  usedAtMs: 1000 - i,
  count: 1,
}))

test('Alt+/ at an empty prompt lists what is available', async ({ page }) => {
  await openTerminal(page, { commandHistory: MANY_HISTORY })
  await page.keyboard.press('Alt+/')

  // Eight rows on the first press, not the whole pool: the panel floats over a live
  // terminal, and a 5 000-row device index would bury the text under it.
  await expect(rows(page)).toHaveCount(8)
  // Revealing costs no keystroke: the line is still just the prompt
  // (`renderedLine` right-trims, hence the trimEnd) and nothing was typed.
  expect(await renderedLine(page)).toBe(PROMPT.trimEnd())
  expect((await sentInput(page)).filter((s) => s.includes('job'))).toEqual([])
})

test('Tab is never ours at an empty prompt — the shell keeps its own completion', async ({
  page,
}) => {
  await openTerminal(page, { commandHistory: MANY_HISTORY })
  // Twice, because the first press reaching the shell produces an echo: a rule that
  // only checked "is there state" would start swallowing Tab from the second one on,
  // which is exactly the native behaviour this must not touch.
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  // The pool is full of matches, and it makes no difference.
  expect((await sentInput(page)).filter((s) => s === '\t')).toHaveLength(2)
  await expect(rows(page)).toHaveCount(0)
})

test('a second Alt+/ lifts the cap and says how many are still hidden', async ({ page }) => {
  const many = Array.from({ length: 210 }, (_, i) => ({
    command: `unit${i}.service`,
    tabType: 'terminal',
    host: 'demo.local',
    usedAtMs: 1000,
    count: 1,
  }))
  await openTerminal(page, { commandHistory: many })
  // Narrow to the 210 history rows so built-in usage templates do not mix in.
  await page.keyboard.type('unit', { delay: 60 })
  await page.keyboard.press('Alt+/')
  await expect(rows(page)).toHaveCount(8)

  await page.keyboard.press('Alt+/')
  // 200 of 210: "all" is what fits to scroll through, and the remainder is named
  // rather than left for the user to discover by accident.
  await expect(rows(page)).toHaveCount(200)
  await expect(page.locator('.term-ghost-suggest-hint')).toContainText('10 more not shown')
  expect(await renderedLine(page)).toBe(`${PROMPT}unit`)

  // A third press has nothing left to reveal, so it does not swallow the key either.
  await page.keyboard.press('Alt+/')
  await expect(rows(page)).toHaveCount(200)
})

test('the empty prompt offers no tail, so → stays the shell’s cursor key', async ({ page }) => {
  await openTerminal(page, { commandHistory: MANY_HISTORY })
  // The list is open — the only thing Alt+/ ever does — and there is still no grey
  // tail, because a "remainder" of an empty line would be the whole command.
  await page.keyboard.press('Alt+/')
  await expect(rows(page).first()).toBeVisible()
  await expect(ghost(page)).toBeHidden()

  await page.keyboard.press('ArrowRight')
  expect(await sentInput(page)).toContain('\x1b[C')
  expect(await renderedLine(page)).toBe(PROMPT.trimEnd())
})

test('a prefix narrows the widened list again', async ({ page }) => {
  await openTerminal(page, { commandHistory: MANY_HISTORY })
  await page.keyboard.type('jo', { delay: 60 })
  await page.keyboard.press('Alt+/')
  await page.keyboard.press('Alt+/')
  await expect(rows(page)).toHaveCount(12)
  // Typing is the answer to "too many results", so the widened list must follow the
  // prefix rather than stay a stale dump of everything. `job1` really does match
  // three of the twelve (job1, job10, job11).
  await page.keyboard.type('b1', { delay: 60 })
  await expect(rows(page)).toHaveCount(3)
  await expect(rows(page).first()).toContainText('job1 --flag')
})

/**
 * Echo `local_send_input` the way ConPTY does: repaint the prompt's row with the
 * whole line, erase what is left of the old text, and park the caret after it.
 * Deletions have to be echoed too — a shell that never erased the character the
 * user removed is not the shape the completion has to survive.
 */
async function installConpty(page: Page, prompt: string, partialFlush = false) {
  await page.evaluate(
    ({ p, partial }) => {
      const internals = (
        window as unknown as {
          __TAURI_INTERNALS__: {
            invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
          }
        }
      ).__TAURI_INTERNALS__
      const orig = internals.invoke.bind(internals)
      const pending: string[] = []
      let typed = ''
      const repaint = () => {
        if (partial && typed.length > 12) {
          // ConPTY flushes a row in pieces: the screen holds the head of the line
          // while the rest is still on its way. Half-way through that, the buffer is
          // neither the old line nor the new one.
          const cut = Math.floor(typed.length / 2)
          pending.push(`\x1b[1;${p.length + 1}H${typed.slice(0, cut)}`)
          pending.push(
            `\x1b[1;${p.length + cut + 1}H${typed.slice(cut)}\x1b[K\x1b[1;${p.length + typed.length + 1}H`,
          )
          return
        }
        pending.push(`\x1b[1;${p.length + 1}H${typed}\x1b[K\x1b[1;${p.length + typed.length + 1}H`)
      }
      internals.invoke = async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'local_send_input') {
          const data = String(args.data ?? '')
          const deletes = (data.match(/\x7f/g) ?? []).length
          if (deletes) {
            typed = typed.slice(0, Math.max(0, typed.length - deletes))
            repaint()
          }
          const visible = data.replace(/[\x00-\x1f\x7f]/g, '')
          if (visible) {
            typed += visible
            repaint()
          }
        }
        const res = await orig(cmd, args)
        if (cmd === 'poll_output') {
          // Partial mode drains one piece per poll so the mid-repaint state lasts a
          // whole frame; the plain mode delivers the row as one write, the way a
          // fast local echo does — otherwise the buffer falls arbitrarily behind the
          // keystrokes and every projection in the spec is testing a lag that no
          // real shell produces.
          const drained = partial ? pending.splice(0, 1) : pending.splice(0, pending.length)
          return [...(res as string[]), ...drained]
        }
        return res
      }
    },
    { p: prompt, partial: partialFlush },
  )
}

test('a local shell gets it too, through ConPTY’s repaint of the input row', async ({ page }) => {
  // ConPTY re-serializes the SCREEN: each keystroke comes back as an absolute
  // move onto the prompt’s row plus the command text. The tail must survive that
  // shape, because the row it repaints is the one the caret reader looks at.
  const CMD_ENTRY = { id: 'lt-cmd', name: 'Cmd', cwd: '', shell: 'cmd' }
  const WIN_PROMPT = 'D:\\repo>'
  await installLibrary(page, {
    connections: [],
    localTerminals: [CMD_ENTRY],
    pollOutputChunks: [[WIN_PROMPT]],
  })
  await installConpty(page, WIN_PROMPT)
  await page.locator('.conn-item.local-term-item').filter({ hasText: CMD_ENTRY.name }).click()
  await expect(page.locator('.xterm-rows')).toContainText(WIN_PROMPT)
  await page.locator('.xterm-screen').click()

  await page.keyboard.type('git s', { delay: 60 })
  await expect(ghost(page)).toHaveText('tatus -sb')
  await page.keyboard.press('ArrowRight')
  const localSent = async () =>
    (await invokedCalls(page))
      .filter((c) => c.cmd === 'local_send_input')
      .map((c) => String(c.args.data))
  expect((await localSent()).at(-1)).toBe('tatus')
  // End takes the rest even though ConPTY repaints the row behind the caret.
  await page.keyboard.press('End')
  expect((await localSent()).at(-1)).toBe(' -sb')
  await expect(page.locator('.xterm-rows')).toContainText(`${WIN_PROMPT}git status -sb`)
})

test('deleting after an accept leaves no stray tail down the row', async ({ page }) => {
  // What the user saw: apply a long completion, press Backspace, and a lone `-`
  // stayed painted far to the right of the text. An accept injects bytes without a
  // keystroke, so the un-echoed tail the projection carries stops being a suffix of
  // the buffer and never clears — every line projected after it is longer than the
  // screen, and the anchor drifts out by the same amount, once more per press.
  const CMD_ENTRY = { id: 'lt-cmd', name: 'Cmd', cwd: '', shell: 'cmd' }
  const WIN_PROMPT = 'D:\\repo>'
  const LONG = 'python sip_light_control.py --mode dtmf --hold=30'
  await installLibrary(page, {
    connections: [],
    localTerminals: [CMD_ENTRY],
    pollOutputChunks: [[WIN_PROMPT]],
    commandSnippets: [
      { id: 's-long', command: LONG, alias: null, hidden: false, connectionId: null },
    ],
    commandSets: [],
  })
  await installConpty(page, WIN_PROMPT)
  await page.locator('.conn-item.local-term-item').filter({ hasText: CMD_ENTRY.name }).click()
  await expect(page.locator('.xterm-rows')).toContainText(WIN_PROMPT)
  await page.locator('.xterm-screen').click()

  await page.keyboard.type('python s', { delay: 80 })
  await page.waitForTimeout(300)
  await page.keyboard.press('End')
  // No wait: the backspace goes out while the accepted bytes are still on their way
  // back. That is the case the drift needs — the buffer then does not end with the
  // un-echoed tail, so the tail is never reconciled away and every later line is
  // projected longer than the screen.
  await page.keyboard.press('Backspace')
  await page.waitForTimeout(400)
  await expect(page.locator('.xterm-rows')).toContainText(`${WIN_PROMPT}${LONG.slice(0, -1)}`)

  for (let press = 1; press <= 3; press++) {
    if (press > 1) {
      await page.keyboard.press('Backspace')
      await page.waitForTimeout(300)
    }
    const expected = `${WIN_PROMPT}${LONG.slice(0, -press)}`
    // The partial-flush mock paces its pieces, so wait for the row to settle rather
    // than assume one poll did it.
    await expect
      .poll(() => renderedLine(page), { timeout: 5_000, message: `row after backspace ${press}` })
      .toBe(expected)
    const line = expected
    const endsAt = await glyphRight(page, line, line.length - 1)
    const box = await ghost(page).boundingBox()
    expect(endsAt).not.toBeNull()
    expect(box, `the tail after backspace ${press}`).not.toBeNull()
    const tail = await ghost(page).innerText()
    expect(tail, `backspace ${press} must offer the deleted characters again`).not.toBe('')
    expect(Math.abs(box!.x - endsAt!), `backspace ${press}: tail "${tail}"`).toBeLessThan(1.5)
  }
})

test('output that scrolls the view takes a standing tail with it', async ({ page }) => {
  // The overlay is `position: fixed`: it holds its viewport coordinate while the
  // buffer scrolls up under it. A tail left on screen when asynchronous output
  // arrives therefore ends up painted over an unrelated row — a lone glyph that
  // looks like debris the shell never cleared.
  await openTerminal(page)
  await page.keyboard.type('git s', { delay: 60 })
  const before = await ghost(page).boundingBox()
  expect(before).not.toBeNull()
  await expect(ghost(page)).toHaveText('tatus -sb')

  // Unsolicited output, no keystroke: rows scroll and the prompt moves up.
  await page.evaluate(() => {
    const internals = (
      window as unknown as {
        __TAURI_INTERNALS__: {
          invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
        }
      }
    ).__TAURI_INTERNALS__
    const orig = internals.invoke.bind(internals)
    const rows = Array.from({ length: 40 }, (_, i) => `noise ${i}\r\n`).join('')
    internals.invoke = async (cmd: string, args: Record<string, unknown> = {}) => {
      const res = await orig(cmd, args)
      if (cmd === 'poll_output') return [...(res as string[]), rows]
      return res
    }
  })
  await page.waitForTimeout(400)

  // Either gone, or still hugging the text it belongs to — never stranded.
  await expect(ghost(page)).toHaveText('')
})

/**
 * A shell that has history: ↑ replaces the input row with an older command and ↓
 * puts the typed line back — readline's behaviour, down to the repaint shape that
 * makes it hard (the row is rewritten in place, so the tail's row guard still
 * matches). Without this the arrow key is swallowed as a pure control sequence
 * and nothing is ever recalled, which is what made the ghost bug unreproducible.
 */
async function installHistoryShell(page: Page, prompt: string, recalled: string) {
  await page.evaluate(
    ({ p, history }) => {
      const internals = (
        window as unknown as {
          __TAURI_INTERNALS__: {
            invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
          }
        }
      ).__TAURI_INTERNALS__
      const orig = internals.invoke.bind(internals)
      const pending: string[] = []
      let typed = ''
      let typedBeforeRecall = '' // ↓ puts back the line ↑ replaced, not an empty one
      internals.invoke = async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'local_send_input') {
          const data = String(args.data ?? '')
          const repaint = () => {
            pending.push(
              `\x1b[1;${p.length + 1}H${typed}\x1b[K\x1b[1;${p.length + typed.length + 1}H`,
            )
          }
          if (/^\x1b(?:\[[\d;]*|O)A$/.test(data)) {
            typedBeforeRecall = typed
            typed = history
            repaint()
          } else if (/^\x1b(?:\[[\d;]*|O)B$/.test(data)) {
            typed = typedBeforeRecall
            repaint()
          } else {
            const deletes = (data.match(/\x7f/g) ?? []).length
            if (deletes) typed = typed.slice(0, Math.max(0, typed.length - deletes))
            const visible = data.replace(/[\x00-\x1f\x7f]/g, '')
            if (visible) typed += visible
            if (deletes || visible) repaint()
          }
        }
        const res = await orig(cmd, args)
        if (cmd === 'poll_output') return [...(res as string[]), ...pending.splice(0)]
        return res
      }
    },
    { p: prompt, history: recalled },
  )
}

test('↑/↓ history recall takes the standing tail with it', async ({ page }) => {
  // What the user saw: type `git s`, get the grey `tatus -sb`, press ↑ to reach
  // back to an older command — and the tail stayed exactly where it was, painted
  // on top of the recalled line.
  //
  // The overlay is `position: fixed` and the shell rewrites the recalled command
  // onto the SAME buffer row, so neither of the refresh's two guards can catch it:
  // the row still matches, and the recalled command is not an extension of what we
  // matched — a `startsWith` mismatch is ambiguous with a repaint still in flight,
  // which is why the tail has to be retired on the keystroke that asked for the
  // recall instead of waiting for the echo.
  const RECALLED = 'journalctl -u nginx --since today'
  const CMD_ENTRY = { id: 'lt-cmd', name: 'Cmd', cwd: '', shell: 'cmd' }
  const WIN_PROMPT = 'D:\\repo>'
  await installLibrary(page, {
    connections: [],
    localTerminals: [CMD_ENTRY],
    pollOutputChunks: [[WIN_PROMPT]],
  })
  // A shell with a history: ↑ swaps the whole row for an older command, exactly as
  // readline does — repaint the prompt's row, erase the rest, park the caret.
  await installHistoryShell(page, WIN_PROMPT, RECALLED)
  await page.locator('.conn-item.local-term-item').filter({ hasText: CMD_ENTRY.name }).click()
  await expect(page.locator('.xterm-rows')).toContainText(WIN_PROMPT)
  await page.locator('.xterm-screen').click()

  await page.keyboard.type('git s', { delay: 60 })
  await expect(ghost(page)).toHaveText('tatus -sb')

  await page.keyboard.press('ArrowUp')
  await expect
    .poll(() => renderedLine(page), { timeout: 5_000, message: 'the recalled line' })
    .toBe(`${WIN_PROMPT}${RECALLED}`)

  // Gone, not merely re-anchored: a tail drawn over the recalled command is the
  // bug, and `visibility: hidden` on an empty element is what "gone" means here.
  await expect(ghost(page)).toHaveText('')

  // And the shell's own history still works — the key was the shell's all along.
  const localSent = async () =>
    (await invokedCalls(page))
      .filter((c) => c.cmd === 'local_send_input')
      .map((c) => String(c.args.data))
  expect(await localSent()).toContain('\x1b[A')

  // Typing after a recall is a fresh question: ↓ puts the pre-recall line back,
  // and what the tail then offers is judged against THAT line, not the recalled
  // one the overlay was last anchored to.
  await page.keyboard.press('ArrowDown')
  await page.keyboard.type('x', { delay: 60 })
  await expect
    .poll(() => renderedLine(page), { timeout: 5_000, message: 'the edited line' })
    .toBe(`${WIN_PROMPT}git sx`)
  // `git sx` matches no candidate, so there is nothing to paint.
  await expect(ghost(page)).toBeHidden()
})

test('Enter submits what was typed, never the standing suggestion', async ({ page }) => {
  // A grey tail is an offer, not a decision. With the candidate list closed, Enter
  // belongs to the shell: swallowing it to insert the completion turned "run this"
  // into "type more", and the command never reached the shell at all.
  await openTerminal(page)
  await page.keyboard.type('git s', { delay: 40 })
  await expect(ghost(page)).toHaveText('tatus -sb')

  await page.keyboard.press('Enter')
  const bytes = await sentInput(page)
  expect(bytes).toContain('\r')
  expect(bytes[bytes.length - 1]).toBe('\r')
  // The suggestion stayed out of the submitted line.
  expect(bytes).not.toContain('tatus -sb')
  await expect(page.locator('.xterm-rows')).toContainText(`${PROMPT}git s`)
  await expect(ghost(page)).toHaveText('')
})

test('a write that lands on the same row cannot retire the tail', async ({ page }) => {
  // The refresh may only give up when the caret leaves the row the tail was placed
  // on. Inferring "the line is gone" from the row's *content* is wrong: a write that
  // rewrites the input line in place (the shell's own redraw, our input recolor) can
  // leave the row reading as neither a prefix nor an extension of what we matched,
  // and the completion then appears for a beat and disappears.
  await openTerminal(page)
  await page.keyboard.type('git s', { delay: 40 })
  await expect(ghost(page)).toHaveText('tatus -sb')

  await page.evaluate(() => {
    const internals = (
      window as unknown as {
        __TAURI_INTERNALS__: {
          invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
        }
      }
    ).__TAURI_INTERNALS__
    const orig = internals.invoke.bind(internals)
    internals.invoke = async (cmd: string, args: Record<string, unknown> = {}) => {
      const res = await orig(cmd, args)
      if (cmd === 'poll_output') {
        // The first byte of an in-place rewrite: the caret drops to column 0 while
        // the row still holds the whole line, so there is content to the right of it
        // and the input line cannot be read at all this instant.
        return [...(res as string[]), '\r']
      }
      return res
    }
  })
  await page.waitForTimeout(400)
  await expect(ghost(page)).toHaveText('tatus -sb')
})

test('a tail left standing while the user pauses stays where the text ended up', async ({
  page,
}) => {
  // The shape of the user's screenshot: apply a word, then stop and look. Nothing
  // is typed any more, so no keystroke re-places the tail — and ConPTY flushed the
  // row in pieces, so the position computed at the press was measured against a
  // caret that was still mid-move. Only watching the caret itself catches up with
  // the text.
  const CMD_ENTRY = { id: 'lt-cmd', name: 'Cmd', cwd: '', shell: 'cmd' }
  const WIN_PROMPT = 'D:\\repo>'
  await installLibrary(page, {
    connections: [],
    localTerminals: [CMD_ENTRY],
    pollOutputChunks: [[WIN_PROMPT]],
  })
  await installConpty(page, WIN_PROMPT, true)
  await page.locator('.conn-item.local-term-item').filter({ hasText: CMD_ENTRY.name }).click()
  await expect(page.locator('.xterm-rows')).toContainText(WIN_PROMPT)
  await page.locator('.xterm-screen').click()

  await page.keyboard.type('git s', { delay: 60 })
  await page.keyboard.press('ArrowRight')
  // Several polls, no keys: the row finishes flushing and the caret lands.
  await page.waitForTimeout(700)
  const line = await renderedLine(page)
  expect(line).toBe(`${WIN_PROMPT}git status`)
  const endsAt = await glyphRight(page, line, line.length - 1)
  const box = await ghost(page).boundingBox()
  expect(endsAt).not.toBeNull()
  expect(box, 'the tail should still be showing').not.toBeNull()
  expect(await ghost(page).innerText()).toBe(' -sb')
  expect(Math.abs(box!.x - endsAt!)).toBeLessThan(1.5)
})

test('a partial accept leaves the tail glued to the text, not adrift to its right', async ({
  page,
}) => {
  // The drift the user saw: each → pushed the tail another cell or two further
  // right, because the accept counted the already-echoed characters it had just
  // typed as "still on the way" on top of the bytes it injected. The deficit has
  // to be measured off the buffer, right after a press.
  await openTerminal(page, {
    commandSnippets: [
      {
        id: 's-long',
        command: 'git status -sb --porcelain',
        alias: null,
        hidden: false,
        connectionId: null,
      },
    ],
  })
  await page.keyboard.type('git s', { delay: 60 })
  await page.keyboard.press('ArrowRight')
  await page.waitForTimeout(300)
  // → finished the word; the rest of the suggestion is still on offer for End.
  await expect(ghost(page)).toHaveText(' -sb --porcelain')
  const line = await renderedLine(page)
  const endsAt = await glyphRight(page, line, line.length - 1)
  const box = await ghost(page).boundingBox()
  expect(endsAt).not.toBeNull()
  expect(box).not.toBeNull()
  // Measured against where the echoed text ends, not against the cell arithmetic
  // that placed it — a drift of even one cell is a whole character of gap here.
  expect(Math.abs(box!.x - endsAt!)).toBeLessThan(1.5)

  await page.keyboard.press('End')
  await page.waitForTimeout(300)
  await expect(page.locator('.xterm-rows')).toContainText(`${PROMPT}git status -sb --porcelain`)
  await expect(ghost(page)).toHaveText('')
})

test('a trailing space is part of the prefix once its echo has landed', async ({ page }) => {
  await openTerminal(page)
  await page.keyboard.type('git ', { delay: 60 })
  // The pause is the point: before it the line is carried by the not-yet-echoed
  // lag, after it the buffer is what gets read — and the two paths have to agree,
  // because a completion that appears while typing and vanishes the moment the
  // echo catches up is worse than none.
  await page.waitForTimeout(400)
  await page.keyboard.type('s', { delay: 60 })
  await expect(ghost(page)).toHaveText('tatus -sb')
  await page.keyboard.press('End')
  expect(await sentInput(page)).toContain('tatus -sb')
  await expect(page.locator('.xterm-rows')).toContainText(`${PROMPT}git status -sb`)
})

test('a prefix nothing matches takes no key at all', async ({ page }) => {
  await openTerminal(page)
  await page.keyboard.type('zzz', { delay: 60 })
  await expect(ghost(page)).toBeHidden()

  await page.keyboard.press('Tab')
  await page.keyboard.press('ArrowRight')
  const bytes = await sentInput(page)
  expect(bytes).toContain('\t')
  expect(bytes).toContain('\x1b[C')
})

test('a candidate that only differs in case paints no tail, so → stays the shell’s', async ({
  page,
}) => {
  await openTerminal(page, {
    commandSnippets: [{ id: 's9', command: 'DEMO TOOL', hidden: false, connectionId: null }],
    commandSets: [],
  })
  await page.keyboard.type('demo t', { delay: 60 })
  // `demo t` + `OOL` would leave `demo tOOL` on the line, which is not the command
  // the library holds — so nothing is greyed out.
  await expect(ghost(page)).toHaveText('')
  await page.keyboard.press('ArrowRight')
  expect(await sentInput(page)).toContain('\x1b[C')
})

test('the list still offers a case-different command, and picking rewrites the line', async ({
  page,
}) => {
  await openTerminal(page, {
    commandSnippets: [{ id: 's9', command: 'DEMO TOOL', hidden: false, connectionId: null }],
    commandSets: [],
  })
  await page.keyboard.type('demo t', { delay: 60 })
  // `Alt`+/ rather than `Tab`: a case-different candidate draws no tail, and with
  // nothing on screen `Tab` belongs to the shell. The candidate is still worth
  // listing — it just cannot be reached by the reflexive key.
  await page.keyboard.press('Alt+/')
  await expect(rows(page)).toHaveText(['DEMO TOOLcommand list'])
  await page.keyboard.press('Enter')
  // Ctrl-A Ctrl-K clears the line in a POSIX shell first, then the library's own
  // text goes down it — the user's casing cannot be kept.
  expect(await sentInput(page)).toContain('\x01\x0bDEMO TOOL')
})

test('the switch in Settings takes the whole feature away', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('wrolp-terminal-ghost-suggest', 'false'))
  await openTerminal(page)
  await page.keyboard.type('git s', { delay: 60 })
  await expect(ghost(page)).toBeHidden()

  await page.keyboard.press('Tab')
  expect(await sentInput(page)).toContain('\t')
})

test('a command installed on the device is offered even though it was never run', async ({
  page,
}) => {
  // The whole reason the index exists: a fresh session has no history, and the box
  // has `journalctl` on it. Nothing in the local pools could suggest this one.
  await openTerminal(page, {
    hostCommands: [
      { command: 'journalctl', sources: 'path' },
      { command: 'jobs', sources: 'builtin' },
    ],
  })
  const tabId = Number((await invokedCalls(page)).find((c) => c.cmd === 'connect')!.args.tabId)
  await emitTauriEvent(page, 'host-identified', {
    tabId,
    fingerprint: 'SHA256:journalctljournalctljournalctljournalcn',
    kind: 'ssh',
    host: 'demo.local',
    port: 22,
    username: 'root',
    isNew: false,
    changed: false,
    previousFingerprint: null,
  })
  // The read that follows the identity event is what warms the pool; asserting it
  // keeps "the ghost never appeared" from being mistaken for "the event was lost".
  await expect
    .poll(async () => {
      const cmds = (await invokedCalls(page)).map((c) => c.cmd)
      return cmds.filter((c) => c === 'list_host_commands').length
    })
    .toBeGreaterThanOrEqual(1)

  await page.keyboard.type('journal', { delay: 60 })
  await expect(ghost(page)).toContainText('ctl')

  // → types it; the command only lands on the line, and is never run.
  await page.keyboard.press('ArrowRight')
  await expect(page.locator('.xterm-rows')).toContainText(`${PROMPT}journalctl`)
  expect(await sentInput(page)).not.toContain('\r')
})

test('a command from the device’s own shell history is offered', async ({ page }) => {
  // The backend reads the remote shell's history on connect and ships it over
  // `host-history-updated`: a fresh session then suggests what the machine is
  // actually used for, which no local pool could know.
  await openTerminal(page)
  const tabId = Number((await invokedCalls(page)).find((c) => c.cmd === 'connect')!.args.tabId)
  const fingerprint = 'SHA256:devhistorydevhistorydevhistorydevhis'
  await emitTauriEvent(page, 'host-identified', {
    tabId,
    fingerprint,
    kind: 'ssh',
    host: 'demo.local',
    port: 22,
    username: 'root',
    isNew: false,
    changed: false,
    previousFingerprint: null,
  })
  // The identity handler attaches the fingerprint to the tab; the pool is keyed
  // on it, so give that state a beat before the history event lands on top.
  await expect
    .poll(async () => {
      const cmds = (await invokedCalls(page)).map((c) => c.cmd)
      return cmds.filter((c) => c === 'list_host_commands').length
    })
    .toBeGreaterThanOrEqual(1)
  await emitTauriEvent(page, 'host-history-updated', {
    fingerprint,
    commands: ['kustomize build overlays/prod', 'journalctl -u nginx --since today'],
  })

  await page.keyboard.type('kustomize b', { delay: 60 })
  await expect(ghost(page)).toHaveText('uild overlays/prod')
  // And the list names its source, the same as every other pool.
  await page.keyboard.press('Alt+/')
  await expect(rows(page).first()).toHaveText('kustomize build overlays/prodhistory')
})

/** Write to the row the way the shell would, with no keystroke involved. */
const pushShellOutput = (page: Page, text: string) =>
  page.evaluate(
    (s) => (window as unknown as { __GHOST_PUSH__: (t: string) => void }).__GHOST_PUSH__(s),
    text,
  )

/** The paste event Ctrl+V produces (the app's guard listens for it in capture). */
const pasteText = (page: Page, text: string) =>
  page.evaluate((t) => {
    const ta = document.querySelector('.xterm-helper-textarea')
    if (!ta) throw new Error('the terminal has no input textarea')
    const dt = new DataTransfer()
    dt.setData('text/plain', t)
    ta.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }),
    )
  }, text)

const RM = 'rm -f kylin-jre8.tar'

test('the shell’s Tab completion does not leave the tail under its own echo', async ({ page }) => {
  // User-reported (SSH, 2026-11-25, screenshot): typed `rm -f `, the tail offered
  // `kylin-jre8.tar`, Tab went to the shell (as designed), the shell completed to
  // exactly that filename — and the grey tail stayed painted on top of the echo as
  // it landed, the first characters drawn twice. `Tab` makes the line something
  // only the shell knows, so the tail has to be retired on the key itself; waiting
  // for the echo cannot work (a rewrite in flight reads as neither prefix nor
  // extension, which `refreshGhost` deliberately keeps).
  await openTerminal(page, {
    commandSnippets: [{ id: 's-rm', command: RM, alias: null, hidden: false, connectionId: null }],
    commandSets: [],
  })
  await page.keyboard.type('rm -f ', { delay: 60 })
  await expect(ghost(page)).toHaveText('kylin-jre8.tar')

  await page.keyboard.press('Tab')
  await expect(ghost(page)).toHaveText('')

  // The completion's echo (readline rewrites the row) finds no tail to overlap.
  await pushShellOutput(page, `\r${PROMPT}${RM}`)
  await expect(page.locator('.xterm-rows')).toContainText(`${PROMPT}${RM}`)
  await expect(ghost(page)).toHaveText('')
})

test('a paste retires the tail instead of leaving it under the pasted text', async ({ page }) => {
  // A real interactive shell enables bracketed paste, so `term.paste` hands
  // `onData` markers plus the text — a chunk the projection cannot apply. Falling
  // back to "the line on screen" there kept the tail for the line as it was before
  // the paste, and the paste's echo landed underneath it.
  await openTerminal(page, {
    // What a real shell prints at its first prompt.
    pollOutputChunks: [['\x1b[?2004h' + PROMPT]],
    commandSnippets: [{ id: 's-rm', command: RM, alias: null, hidden: false, connectionId: null }],
    commandSets: [],
  })
  await page.keyboard.type('rm -f ', { delay: 60 })
  await expect(ghost(page)).toHaveText('kylin-jre8.tar')

  await pasteText(page, 'k')
  // The premise: bracketed paste really was on, or the paste would have been
  // applied to the line and the tail would simply have followed it.
  await expect.poll(async () => (await sentInput(page)).join('')).toContain('\x1b[200~k\x1b[201~')
  await expect(ghost(page)).toHaveText('')
  await expect(page.locator('.xterm-rows')).toContainText(`${PROMPT}rm -f k`)

  // Typing on after the paste re-arms the tail from the real line.
  await page.keyboard.type('y', { delay: 60 })
  await expect(ghost(page)).toHaveText('lin-jre8.tar')
})

// ---- Parameter completion (form B) + usage templates (form A) ----

test('a built-in usage template completes a whole line when no flag token is active', async ({
  page,
}) => {
  await openTerminal(page, { commandSnippets: [], commandSets: [] })
  await page.keyboard.type('git rebase -i ', { delay: 60 })
  await expect(ghost(page)).toHaveText('--autosquash HEAD~3')
})

test('a flag token leads the tail while usage combos stay in the list below it', async ({
  page,
}) => {
  await openTerminal(page, { commandSnippets: [], commandSets: [] })
  await page.keyboard.type('git commit --am', { delay: 60 })
  // B wins the grey tail: just the missing flag suffix.
  await expect(ghost(page)).toHaveText('end')

  await page.keyboard.press('Alt+/')
  const first = rows(page).first()
  await expect(first.locator('.term-ghost-suggest-cmd')).toHaveText('git commit --amend')
  await expect(first.locator('.term-ghost-suggest-detail')).toContainText(
    'Amend the previous commit',
  )
  await expect(first.locator('.term-ghost-suggest-src')).toHaveText('built-in flag')

  // The whole-line usage combo is still listed, marked as such.
  const combo = rows(page).filter({
    has: page.locator('.term-ghost-suggest-src', { hasText: 'usage combo' }),
  })
  await expect(combo).toHaveCount(1)
  await expect(combo.locator('.term-ghost-suggest-cmd')).toHaveText('git commit --amend --no-edit')

  // Enter applies the top flag only — minimal completion, not the extra combo.
  await page.keyboard.press('Enter')
  const bytes = await sentInput(page)
  expect(bytes[bytes.length - 1]).toBe('end')
  await expect(page.locator('.xterm-rows')).toContainText(`${PROMPT}git commit --amend`)
})

test('a usage combo row below the flag can be picked for the whole line', async ({ page }) => {
  await openTerminal(page, { commandSnippets: [], commandSets: [] })
  await page.keyboard.type('git commit --am', { delay: 60 })
  await page.keyboard.press('Alt+/')
  const combo = rows(page).filter({
    has: page.locator('.term-ghost-suggest-src', { hasText: 'usage combo' }),
  })
  await combo.click()
  const bytes = await sentInput(page)
  expect(bytes[bytes.length - 1]).toBe('end --no-edit')
  await expect(page.locator('.xterm-rows')).toContainText(`${PROMPT}git commit --amend --no-edit`)
})

test('a flag seen in history is offered as a parameter candidate', async ({ page }) => {
  await openTerminal(page, {
    commandSnippets: [],
    commandSets: [],
    commandHistory: [
      {
        command: 'customtool --dry-run',
        tabType: 'terminal',
        host: 'demo.local',
        usedAtMs: 10,
        count: 1,
      },
    ],
  })
  await expect
    .poll(
      async () => (await invokedCalls(page)).filter((c) => c.cmd === 'list_command_history').length,
    )
    .toBeGreaterThan(0)
  await page.waitForTimeout(100)

  await page.keyboard.type('customtool --d', { delay: 60 })
  await expect(ghost(page)).toHaveText('ry-run')
  await page.keyboard.press('Alt+/')
  const first = rows(page).first()
  await expect(first.locator('.term-ghost-suggest-cmd')).toHaveText('customtool --dry-run')
  await expect(first.locator('.term-ghost-suggest-src')).toHaveText('history flag')
})

test('a mutually exclusive reset mode is not offered after another is used', async ({ page }) => {
  await openTerminal(page, { commandSnippets: [], commandSets: [] })
  await page.keyboard.type('git reset --soft --m', { delay: 60 })
  await expect(ghost(page)).toBeHidden()
})

test('the built-in usage pack switch removes built-in templates and flags', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('wrolp-terminal-usage-pack', 'false'))
  await openTerminal(page, { commandSnippets: [], commandSets: [] })
  // Neither the whole-line template nor the flag table from the pack shows up.
  await page.keyboard.type('git rebase -i ', { delay: 60 })
  await expect(ghost(page)).toBeHidden()
})

test('cached --help flags complete as parameter rows with their own badge', async ({ page }) => {
  await openTerminal(page, {
    commandSnippets: [],
    commandSets: [],
    commandUsage: [
      {
        command: 'git',
        subcommand: 'merge',
        version: '2.39.5',
        hash: 'h1',
        flags: [{ token: '--no-ff', description: 'No fast-forward', takesValue: false }],
      },
    ],
  })
  await expect
    .poll(
      async () => (await invokedCalls(page)).filter((c) => c.cmd === 'list_command_usage').length,
    )
    .toBeGreaterThan(0)
  await page.waitForTimeout(100)

  await page.keyboard.type('git merge --n', { delay: 60 })
  await expect(ghost(page)).toHaveText('o-ff')
  await page.keyboard.press('Alt+/')
  const first = rows(page).first()
  await expect(first.locator('.term-ghost-suggest-cmd')).toHaveText('git merge --no-ff')
  await expect(first.locator('.term-ghost-suggest-detail')).toContainText('No fast-forward')
  await expect(first.locator('.term-ghost-suggest-src')).toHaveText('cached --help')
})

test('a takesValue flag completes known values inline and after a separate space', async ({
  page,
}) => {
  await openTerminal(page, { commandSnippets: [], commandSets: [] })
  await page.keyboard.type('git commit --cleanup=st', { delay: 60 })
  await expect(ghost(page)).toHaveText('rip')
  await page.keyboard.press('Alt+/')
  const first = rows(page).first()
  await expect(first.locator('.term-ghost-suggest-cmd')).toHaveText('git commit --cleanup=strip')
  await expect(first.locator('.term-ghost-suggest-src')).toHaveText('built-in flag')
  await page.keyboard.press('Enter')
  const bytes = await sentInput(page)
  expect(bytes[bytes.length - 1]).toBe('rip')
})

test('value candidates also appear after a space-separated flag value prefix', async ({ page }) => {
  await openTerminal(page, { commandSnippets: [], commandSets: [] })
  await page.keyboard.type('git commit --cleanup st', { delay: 60 })
  await expect(ghost(page)).toHaveText('rip')
  await page.keyboard.press('Enter')
  const bytes = await sentInput(page)
  // Enter without opening the list submits the typed line, never the value tail.
  expect(bytes.join('')).not.toContain('strip')
})

test('the usage card opens on Alt+Shift+/, lists flags and inserts only on click', async ({
  page,
}) => {
  await openTerminal(page, { commandSnippets: [], commandSets: [] })
  await page.keyboard.type('git ', { delay: 60 })
  await page.keyboard.press('Alt+Shift+/')

  const card = page.locator('.term-usage-card')
  await expect(card).toBeVisible()
  await expect(card.locator('.term-usage-title')).toHaveText('git')
  await expect(card.locator('.term-usage-version')).toHaveText('2.39.5')
  await expect(card.locator('.term-usage-text')).toContainText('Usage: git')
  // The loading state must not freeze the card at one row once help arrives:
  // synopsis, flag chips and the help body should all have room to render.
  await expect.poll(async () => (await card.boundingBox())?.height ?? 0).toBeGreaterThan(120)
  await expect
    .poll(async () => (await card.locator('.term-usage-text').boundingBox())?.height ?? 0)
    .toBeGreaterThan(12)
  const calls = (await invokedCalls(page)).filter((c) => c.cmd === 'fetch_command_usage')
  expect(calls.length).toBeGreaterThan(0)
  expect(calls[0].args.input).toMatchObject({ command: 'git', subcommand: '' })

  // Esc closes the card only; a bare Esc outside the card is never swallowed.
  await page.keyboard.press('Escape')
  await expect(card).toHaveCount(0)

  await page.keyboard.press('Alt+Shift+/')
  await expect(card).toBeVisible()
  await card.locator('.term-usage-flag', { hasText: '--amend' }).click()
  await expect(card).toHaveCount(0)
  const bytes = await sentInput(page)
  expect(bytes[bytes.length - 1]).toBe('--amend ')
  expect(bytes.join('')).not.toContain('\r')
})

test('the usage card passes the local cmd shell so the backend can probe dir /?', async ({
  page,
}) => {
  await installTauriMock(page, {
    localTerminals: [{ id: 'lt1', name: 'cmd', cwd: 'C:/repo', shell: 'cmd' }],
    pollOutputChunks: [['C:\\repo> ']],
    commandSnippets: [],
    commandSets: [],
  })
  await page.goto('/')
  await page.locator('.conn-item.local-term-item').filter({ hasText: 'cmd' }).click()
  await expect(page.locator('.xterm-rows')).toContainText('C:\\repo>')
  await installEchoingShell(page)
  await page.locator('.xterm-screen').click()
  await page.keyboard.type('dir ', { delay: 60 })
  await page.keyboard.press('Alt+Shift+/')

  await expect
    .poll(
      async () => (await invokedCalls(page)).filter((c) => c.cmd === 'fetch_command_usage').length,
    )
    .toBeGreaterThan(0)
  const calls = (await invokedCalls(page)).filter((c) => c.cmd === 'fetch_command_usage')
  expect(calls[0].args.input).toMatchObject({
    command: 'dir',
    kind: 'local',
    shell: 'cmd',
  })
})

test('Enter closes the usage card (including its error state) without submitting', async ({
  page,
}) => {
  await openTerminal(page, {
    commandSnippets: [],
    commandSets: [],
    failCommands: {
      fetch_command_usage: 'No help text available for this command',
    },
  })
  await page.keyboard.type('dir ', { delay: 60 })
  await page.keyboard.press('Alt+Shift+/')
  const card = page.locator('.term-usage-card')
  await expect(card).toBeVisible()
  await expect(card.locator('.term-usage-error')).toContainText(
    'Could not read usage: No help text available for this command',
  )

  await page.keyboard.press('Enter')
  await expect(card).toHaveCount(0)
  const bytes = await sentInput(page)
  expect(bytes.join('')).not.toContain('\r')
  expect(bytes[bytes.length - 1]).toBe(' ')
})

test('long usage help keeps the bottom section intact and scrollable', async ({ page }) => {
  const longHelp = [
    'Usage: git demo [options]',
    ...Array.from({ length: 40 }, (_, i) => `  line ${i + 1} of the help body`),
    '  Full documentation at https://example.test/docs',
  ].join('\n')
  await openTerminal(page, {
    commandSnippets: [],
    commandSets: [],
    commandUsageDetail: {
      hash: 'long-help',
      command: 'git',
      subcommand: '',
      version: '2.39.5',
      synopsis: 'Usage: git demo [options]',
      text: longHelp,
      flags: [
        { token: '--all', description: 'Show all', takesValue: false },
        { token: '--color', description: 'Colorize output', takesValue: true },
      ],
      origin: 'device',
      bytes: longHelp.length,
      fetchedAt: 1,
      lastUsed: 1,
    },
  })
  await page.keyboard.type('git ', { delay: 60 })
  await page.keyboard.press('Alt+Shift+/')
  const card = page.locator('.term-usage-card')
  const pre = card.locator('.term-usage-text')
  await expect(card).toBeVisible()
  await expect.poll(async () => (await pre.boundingBox())?.height ?? 0).toBeGreaterThan(250)
  const body = card.locator('.term-usage-body')
  await body.evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  const box = await card.boundingBox()
  const lastLine = await pre.evaluate((el) => {
    const range = document.createRange()
    const text = el.lastChild
    if (!text) return 0
    range.setStart(text, Math.max(0, (text.textContent ?? '').length - 20))
    range.setEnd(text, (text.textContent ?? '').length)
    return range.getBoundingClientRect().bottom
  })
  expect(box).not.toBeNull()
  expect(lastLine).toBeLessThanOrEqual(box!.y + box!.height)
  expect(lastLine).toBeGreaterThan(box!.y + box!.height - 80)
})

test('with device lookup off the usage card shows local-only and never fetches', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('wrolp-terminal-usage-fetch', '0'))
  await openTerminal(page, { commandSnippets: [], commandSets: [] })
  await page.keyboard.type('git ', { delay: 60 })
  await page.keyboard.press('Alt+Shift+/')
  const card = page.locator('.term-usage-card')
  await expect(card).toBeVisible()
  await expect(card.locator('.term-usage-note')).toContainText('Device lookup is off')
  expect((await invokedCalls(page)).filter((c) => c.cmd === 'fetch_command_usage')).toHaveLength(0)
})

test('turning the built-in pack off still offers history-learned flags', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('wrolp-terminal-usage-pack', 'false'))
  await openTerminal(page, {
    commandSnippets: [],
    commandSets: [],
    commandHistory: [
      {
        command: 'customtool --dry-run',
        tabType: 'terminal',
        host: 'demo.local',
        usedAtMs: 10,
        count: 2,
      },
    ],
  })
  await expect
    .poll(
      async () => (await invokedCalls(page)).filter((c) => c.cmd === 'list_command_history').length,
    )
    .toBeGreaterThan(0)
  await page.waitForTimeout(100)

  await page.keyboard.type('customtool --d', { delay: 60 })
  await expect(ghost(page)).toHaveText('ry-run')
  await page.keyboard.press('Alt+/')
  await expect(rows(page).first().locator('.term-ghost-suggest-src')).toHaveText('history flag')
})
