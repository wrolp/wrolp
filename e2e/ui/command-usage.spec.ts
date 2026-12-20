import { test, expect } from '@playwright/test'
import {
  buildUsageBook,
  collectUsageTemplates,
  matchArgCandidates,
  resolveUsageTarget,
  splitInputLine,
  type UsageCommandDef,
} from '../../src/components/terminal/commandUsage'
import { BUILTIN_USAGE_PACK } from '../../src/components/terminal/usagePack'

// Pure tests for the command-usage half of ghost completion: both shapes (A:
// whole-line templates; B: flag token) share the pack and the runtime book.

test('the tokenizer keeps quote information, operators and the active token', () => {
  const line = splitInputLine('git commit --amend')
  expect(line.tokens.map((t) => t.text)).toEqual(['git', 'commit', '--amend'])
  expect(line.current?.text).toBe('--amend')
  expect(line.current?.start).toBe('git commit '.length)
  expect(line.inQuote).toBe(false)

  // Trailing whitespace means the next token has not started yet.
  expect(splitInputLine('git commit ').current).toBeNull()

  // Control operators split simple commands but stay inspectable.
  const compound = splitInputLine('echo "a b" && git log --on')
  expect(compound.tokens.map((t) => t.text)).toEqual(['echo', 'a b', '&&', 'git', 'log', '--on'])
  expect(compound.current?.text).toBe('--on')
  expect(compound.tokens[2].operator).toBe(true)

  const unclosed = splitInputLine('git commit "--a')
  expect(unclosed.inQuote).toBe(true)
  expect(unclosed.current?.unclosed).toBe(true)

  const quoted = splitInputLine('git commit "--a"')
  expect(quoted.inQuote).toBe(false)
  expect(quoted.current?.quoted).toBe(true)
})

test('a flag completes the current token and carries its built-in note', () => {
  const book = buildUsageBook(BUILTIN_USAGE_PACK)
  const matches = matchArgCandidates('git commit --am', book)
  expect(matches[0]).toEqual({
    line: 'git commit --amend',
    flag: '--amend',
    detail: 'Amend the previous commit',
    origin: 'builtin',
  })

  // Value-taking flags still complete only the token, with a visible value hint.
  const valueFlag = matchArgCandidates('git commit --mess', book)[0]
  expect(valueFlag.flag).toBe('--message')
  expect(valueFlag.detail).toContain('<value>')
})

test('subcommand context picks the right flag table, including multi-word keys', () => {
  const book = buildUsageBook(BUILTIN_USAGE_PACK)
  expect(matchArgCandidates('docker compose up --d', book).map((m) => m.flag)).toEqual(['--detach'])
  expect(matchArgCandidates('docker compose ps --q', book).map((m) => m.flag)).toEqual(['--quiet'])

  const stashPush = matchArgCandidates('git stash push --m', book)
  expect(stashPush[0]).toMatchObject({
    line: 'git stash push --message',
    flag: '--message',
    origin: 'builtin',
  })

  // A plain `git stash` line still resolves the shorter subcommand / command context.
  expect(matchArgCandidates('git stash --i', book).map((m) => m.flag)).toContain(
    '--include-untracked',
  )
})

test('already-used flags and used exclusive groups are filtered out', () => {
  const book = buildUsageBook(BUILTIN_USAGE_PACK)
  // `--all` is already on the line, so it is not offered again.
  const commit = matchArgCandidates('git commit --all --a', book).map((m) => m.flag)
  expect(commit).not.toContain('--all')
  expect(commit).toContain('--amend')

  // `--soft` selected the reset-mode group: every other member is excluded.
  expect(matchArgCandidates('git reset --m', book).map((m) => m.flag)).toEqual([
    '--mixed',
    '--merge',
  ])
  expect(matchArgCandidates('git reset --soft --m', book)).toEqual([])
})

test('repeatable flags stay offerable and repeatable ordering follows the pack', () => {
  const pack: UsageCommandDef[] = [
    {
      command: 'demo',
      flags: [
        { token: '-v', repeatable: true },
        { token: '--verbose', repeatable: true },
        { token: '-a', exclusiveGroup: 'mode' },
        { token: '-b', exclusiveGroup: 'mode' },
      ],
    },
  ]
  const book = buildUsageBook(pack)
  // `-a` was used and `-b` shares its exclusive group, so only the repeatable
  // flags survive; `-v` stays offered even after it has already been typed.
  expect(matchArgCandidates('demo -a -', book).map((m) => m.flag)).toEqual(['-v', '--verbose'])
  expect(matchArgCandidates('demo -v -', book).map((m) => m.flag)).toEqual([
    '-v',
    '--verbose',
    '-a',
    '-b',
  ])
  expect(matchArgCandidates('demo -b -', book).map((m) => m.flag)).toEqual(['-v', '--verbose'])
})

test('quoted, non-flag and command-less tokens never trigger parameter completion', () => {
  const book = buildUsageBook(BUILTIN_USAGE_PACK)
  expect(matchArgCandidates('git commit "--a', book)).toEqual([])
  expect(matchArgCandidates('git commit "--a"', book)).toEqual([])
  expect(matchArgCandidates('git commit message', book)).toEqual([])
  expect(matchArgCandidates('--a', book)).toEqual([])
})

test('compound commands complete the last simple command only', () => {
  const book = buildUsageBook(BUILTIN_USAGE_PACK)
  expect(matchArgCandidates('echo hi && git commit --am', book).map((m) => m.flag)).toEqual([
    '--amend',
  ])
  // `git` in the previous segment must not leak its flags into `echo`.
  expect(matchArgCandidates('git commit --am && echo --a', book)).toEqual([])
})

test('cmd slash flags complete only in windows mode with /flag:value choices', () => {
  const book = buildUsageBook([
    {
      command: 'dir',
      flags: [
        { token: '/s', description: 'Recurse' },
        { token: '/a', description: 'Attributes', takesValue: true, values: ['d', 'h'] },
      ],
    },
  ])
  expect(matchArgCandidates('dir /', book, 'posix')).toEqual([])
  expect(matchArgCandidates('dir /', book, 'windows').map((m) => m.flag)).toEqual(['/s', '/a'])
  expect(matchArgCandidates('dir /a:', book, 'windows').map((m) => [m.line, m.value])).toEqual([
    ['dir /a:d', 'd'],
    ['dir /a:h', 'h'],
  ])
})

test('takesValue flags complete known values inline, after a space and on trailing blank', () => {
  const pack: UsageCommandDef[] = [
    {
      command: 'demo',
      flags: [
        { token: '--color', takesValue: true, values: ['always', 'never', 'auto'] },
        { token: '--format', takesValue: true, values: ['json', 'yaml'] },
      ],
    },
  ]
  const book = buildUsageBook(pack)
  expect(matchArgCandidates('demo --color=al', book).map((m) => [m.line, m.value])).toEqual([
    ['demo --color=always', 'always'],
  ])
  expect(matchArgCandidates('demo --color al', book).map((m) => m.line)).toEqual([
    'demo --color always',
  ])
  expect(matchArgCandidates('demo --color a', book).map((m) => m.value)).toEqual(['always', 'auto'])
  expect(matchArgCandidates('demo --color ', book).map((m) => m.line)).toEqual([
    'demo --color always',
    'demo --color never',
    'demo --color auto',
  ])
})

test('cached help values complete and Windows matching is case-insensitive with colon', () => {
  const book = buildUsageBook(
    [],
    [],
    [
      {
        command: 'tool',
        flags: [{ token: '--Format', takesValue: true, values: ['json', 'yaml'] }],
      },
    ],
  )
  expect(matchArgCandidates('tool --format=j', book)).toEqual([])
  expect(matchArgCandidates('tool --format=j', book, 'windows').map((m) => m.line)).toEqual([
    'tool --Format=json',
  ])
  expect(matchArgCandidates('tool --Format:y', book, 'windows').map((m) => m.line)).toEqual([
    'tool --Format:yaml',
  ])
  expect(matchArgCandidates('tool --fo', book, 'windows').map((m) => m.flag)).toEqual(['--Format'])
})

test('subcommand detection skips values of command-level flags', () => {
  const book = buildUsageBook([
    {
      command: 'demo',
      flags: [{ token: '-C', takesValue: true }],
      subcommands: { status: { flags: [{ token: '--short' }] } },
    },
  ])
  expect(matchArgCandidates('demo -C repo status --sh', book).map((m) => m.flag)).toEqual([
    '--short',
  ])
  expect(matchArgCandidates('demo -C repo --sh', book)).toEqual([])
  expect(resolveUsageTarget('demo -C repo st', book)).toEqual({
    command: 'demo',
    subcommand: 'status',
  })
})

test('resolveUsageTarget picks command and prefix-matched subcommand', () => {
  const pack: UsageCommandDef[] = [
    {
      command: 'git',
      subcommands: { rebase: { flags: [] }, 'stash push': { flags: [] } },
    },
  ]
  const book = buildUsageBook(pack)
  expect(resolveUsageTarget('git ', book)).toEqual({ command: 'git', subcommand: '' })
  expect(resolveUsageTarget('git reb', book)).toEqual({ command: 'git', subcommand: 'rebase' })
  expect(resolveUsageTarget('git rebase -i ', book)).toEqual({
    command: 'git',
    subcommand: 'rebase',
  })
  expect(resolveUsageTarget('git stash p', book)).toEqual({
    command: 'git',
    subcommand: 'stash push',
  })
  expect(resolveUsageTarget('cd /tmp', book)).toEqual({ command: 'cd', subcommand: '' })
  expect(resolveUsageTarget('', book)).toBeNull()
  expect(resolveUsageTarget('"git reb', book)).toBeNull()
})

test('cached device help outranks the built-in pack and can declare subcommands', () => {
  const pack: UsageCommandDef[] = [
    {
      command: 'demo',
      flags: [
        { token: '--alpha', description: 'pack alpha' },
        { token: '--gamma', description: 'pack gamma' },
      ],
    },
  ]
  const book = buildUsageBook(
    pack,
    [],
    [
      {
        command: 'demo',
        flags: [
          { token: '--alpha', description: 'device alpha', takesValue: false },
          { token: '--beta', description: 'device beta', takesValue: true },
        ],
      },
      {
        command: 'tool',
        subcommand: 'deploy',
        flags: [{ token: '--dry-run', description: 'Dry run', takesValue: false }],
      },
    ],
  )
  const demo = matchArgCandidates('demo --', book)
  expect(demo.map((m) => [m.flag, m.origin, m.detail])).toEqual([
    ['--alpha', 'help', 'device alpha'],
    ['--beta', 'help', 'device beta · <value>'],
    ['--gamma', 'builtin', 'pack gamma'],
  ])
  // Cached rows carry their subcommand context even when the pack has none.
  expect(matchArgCandidates('tool deploy --d', book).map((m) => [m.flag, m.origin])).toEqual([
    ['--dry-run', 'help'],
  ])
  expect(matchArgCandidates('tool --d', book)).toEqual([])
})

test('persisted run counts weight history-learned flags', () => {
  const pack: UsageCommandDef[] = [{ command: 'demo', flags: [{ token: '--alpha' }] }]
  // `--zeta` was observed first but only once; `--beta` was run five times and
  // must still rank first among history extras.
  const book = buildUsageBook(pack, [
    [{ command: 'demo --zeta', count: 1 }],
    [{ command: 'demo --beta', count: 5 }],
  ])
  expect(matchArgCandidates('demo --', book).map((m) => [m.flag, m.origin])).toEqual([
    ['--alpha', 'builtin'],
    ['--beta', 'history'],
    ['--zeta', 'history'],
  ])
})

test('history adds flags for known commands and learns unknown commands', () => {
  const pack: UsageCommandDef[] = [{ command: 'demo', flags: [{ token: '--alpha' }] }]
  const book = buildUsageBook(pack, [
    ['demo --alpha --beta', 'demo --alpha --zeta'],
    ['demo --beta'],
    ['mytool --dry-run --verbose', 'mytool --dry-run'],
  ])
  const demo = matchArgCandidates('demo --', book)
  expect(demo.map((m) => [m.flag, m.origin])).toEqual([
    ['--alpha', 'builtin'],
    ['--beta', 'history'],
    ['--zeta', 'history'],
  ])
  // Frequency orders extras: --beta (2) precedes --zeta (1).
  const mytool = matchArgCandidates('mytool --', book)
  expect(mytool.map((m) => [m.flag, m.origin])).toEqual([
    ['--dry-run', 'history'],
    ['--verbose', 'history'],
  ])
})

test('templates that combine exclusive flags are dropped before entering the pool', () => {
  const pack: UsageCommandDef[] = [
    {
      command: 'demo',
      flags: [
        { token: '-a', exclusiveGroup: 'mode' },
        { token: '-b', exclusiveGroup: 'mode' },
      ],
      templates: ['demo -a -b', 'demo -a', 'demo -a', 'demo --x'],
    },
  ]
  expect(collectUsageTemplates(pack)).toEqual(['demo -a', 'demo --x'])
  // The built-in pack is curated but this guards it as it grows.
  const builtin = collectUsageTemplates(BUILTIN_USAGE_PACK)
  expect(builtin.length).toBeGreaterThan(40)
  expect(builtin).toContain('git rebase -i --autosquash HEAD~3')
})
