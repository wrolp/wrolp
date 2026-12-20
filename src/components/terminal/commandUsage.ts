// Command usage data for ghost completion — the pure half.
//
// One built-in pack feeds both completion shapes:
//
//  - Whole-line templates (`collectUsageTemplates`) become ordinary candidates in
//    the pool; the existing whole-line prefix matcher offers them as a grey tail.
//  - Flag definitions (`buildUsageBook` + `matchArgCandidates`) complete the
//    current `-`-prefixed token. Callers project each flag back to a complete
//    line ("prefix before the token + flag") so the same grey-tail overlay,
//    Alt+/ list and acceptance path handle it unchanged.
//
// History only adds observed flags on top of the pack; nothing here touches
// xterm, React or IPC, and no keystroke ever runs a remote command.

export type UsageOrigin = 'builtin' | 'history'

/** One flag a command accepts. Same vocabulary as command snippets' options. */
export interface UsageFlagDef {
  /** Exact flag token, e.g. `--amend`, `-a`. */
  token: string
  description?: string
  /** The flag expects a value (`--message <text>`); v1 completes the flag only. */
  takesValue?: boolean
  /** Flags sharing a non-empty group are mutually exclusive. */
  exclusiveGroup?: string
  /** A flag that may appear more than once is not filtered after one use. */
  repeatable?: boolean
}

export interface UsageSubcommandDef {
  flags?: readonly UsageFlagDef[]
  /** Common whole-line invocations for this subcommand. */
  templates?: readonly string[]
}

export interface UsageCommandDef {
  command: string
  flags?: readonly UsageFlagDef[]
  templates?: readonly string[]
  /** Keys may hold multiple words: `"compose ps"`, `"stash push"`. */
  subcommands?: Readonly<Record<string, UsageSubcommandDef>>
}

/** A flag as stored in the runtime book: pack flags first, history extras after. */
export interface UsageFlagEntry extends UsageFlagDef {
  origin: UsageOrigin
}

export interface UsageBookCommand {
  /** Command-level flags (fallback when no subcommand matched, plus history extras). */
  flags: UsageFlagEntry[]
  subcommands: Record<string, UsageFlagEntry[]>
  /** Known subcommand keys, longest (most words) first. */
  subcommandKeys: string[]
}

export interface UsageBook {
  commands: Record<string, UsageBookCommand>
}

export interface ArgSuggestion {
  /** Complete line with the current token's missing suffix appended. */
  line: string
  /** Canonical flag token. */
  flag: string
  detail?: string
  origin: UsageOrigin
}

export interface InputToken {
  text: string
  /** Offset in the original line where the token starts. */
  start: number
  end: number
  quoted: boolean
  operator?: boolean
  unclosed?: boolean
}

export interface SplitInputLine {
  tokens: InputToken[]
  /** Last token when the line ends inside one (not after whitespace/operator). */
  current: InputToken | null
  inQuote: boolean
}

const OPERATORS = new Set([';', '|', '&'])

/**
 * Split an input line into shell-ish tokens, keeping each token's start offset
 * and whether quotes were involved. Unsupported/exotic constructs fall back to
 * plain token text — the matcher only ever needs the last simple command.
 */
export function splitInputLine(line: string): SplitInputLine {
  const tokens: InputToken[] = []
  let buf = ''
  let start = -1
  let quoted = false
  let inSingle = false
  let inDouble = false

  const flush = (end: number, endQuote: boolean) => {
    if (start < 0) return
    tokens.push({ text: buf, start, end, quoted, unclosed: endQuote })
    buf = ''
    start = -1
    quoted = false
  }

  let i = 0
  while (i < line.length) {
    const ch = line[i]
    if (inSingle) {
      if (ch === "'") {
        inSingle = false
        i += 1
      } else {
        buf += ch
        i += 1
      }
      continue
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false
        i += 1
      } else if (ch === '\\' && i + 1 < line.length) {
        buf += line[i + 1]
        i += 2
      } else {
        buf += ch
        i += 1
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      if (start < 0) start = i
      quoted = true
      if (ch === "'") inSingle = true
      else inDouble = true
      i += 1
      continue
    }
    if (ch === '\\' && i + 1 < line.length) {
      if (start < 0) start = i
      buf += line[i + 1]
      i += 2
      continue
    }
    if (/\s/.test(ch)) {
      flush(i, false)
      i += 1
      continue
    }
    if (OPERATORS.has(ch)) {
      flush(i, false)
      let op = ch
      let next = i + 1
      if ((ch === '|' || ch === '&') && line[next] === ch) {
        op += ch
        next += 1
      }
      tokens.push({ text: op, start: i, end: next, quoted: false, operator: true })
      i = next
      continue
    }
    if (start < 0) start = i
    buf += ch
    i += 1
  }

  const unclosed = inSingle || inDouble
  if (start >= 0) flush(line.length, unclosed)

  const last = tokens[tokens.length - 1]
  const current = last && !last.operator && last.end === line.length ? last : null
  return { tokens, current, inQuote: unclosed }
}

/** Tokens after the last top-level `;` / `|` / `&&` / `&` — the simple command being edited. */
function lastSimpleSegment(tokens: readonly InputToken[]): InputToken[] {
  let from = 0
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].operator) from = i + 1
  }
  return tokens.slice(from)
}

const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/

function commandNameFor(tokens: readonly InputToken[]): string | null {
  for (const token of tokens) {
    if (ASSIGNMENT_RE.test(token.text)) continue
    const name = token.text.split('/').pop() ?? ''
    return name || null
  }
  return null
}

function cloneFlag(def: UsageFlagDef, origin: UsageOrigin): UsageFlagEntry {
  return {
    token: def.token,
    description: def.description,
    takesValue: def.takesValue,
    exclusiveGroup: def.exclusiveGroup,
    repeatable: def.repeatable,
    origin,
  }
}

function pushFlag(bucket: UsageFlagEntry[], flag: UsageFlagEntry): void {
  if (bucket.some((f) => f.token === flag.token)) return
  bucket.push(flag)
}

function sortSubcommandKeys(keys: readonly string[]): string[] {
  return [...keys].sort((a, b) => b.split(/\s+/).length - a.split(/\s+/).length)
}

function bootstrapBook(pack: readonly UsageCommandDef[]): UsageBook {
  const commands: Record<string, UsageBookCommand> = {}
  for (const def of pack) {
    const existing = commands[def.command] ?? {
      flags: [],
      subcommands: {},
      subcommandKeys: [],
    }
    for (const flag of def.flags ?? []) pushFlag(existing.flags, cloneFlag(flag, 'builtin'))
    for (const [subKey, sub] of Object.entries(def.subcommands ?? {})) {
      const bucket = (existing.subcommands[subKey] ??= [])
      for (const flag of sub.flags ?? []) pushFlag(bucket, cloneFlag(flag, 'builtin'))
    }
    existing.subcommandKeys = sortSubcommandKeys(Object.keys(existing.subcommands))
    commands[def.command] = existing
  }
  return { commands }
}

/** Find the longest declared subcommand whose words lead the non-flag tokens. */
function detectSubcommand(
  entry: UsageBookCommand,
  tokensAfterCommand: readonly InputToken[],
): string | null {
  if (!entry.subcommandKeys.length) return null
  const nonFlag: string[] = []
  for (const token of tokensAfterCommand) {
    if (token.operator) break
    if (token.text.startsWith('-')) continue
    nonFlag.push(token.text)
  }
  if (!nonFlag.length) return null
  for (const key of entry.subcommandKeys) {
    const words = key.split(/\s+/)
    if (words.length > nonFlag.length) continue
    if (words.every((word, i) => nonFlag[i] === word)) return key
  }
  return null
}

function contextFlags(entry: UsageBookCommand, subKey: string | null): UsageFlagEntry[] {
  const out: UsageFlagEntry[] = []
  if (subKey) {
    for (const flag of entry.subcommands[subKey] ?? []) pushFlag(out, flag)
  }
  for (const flag of entry.flags) pushFlag(out, flag)
  return out
}

function flagTokenFromRaw(raw: string, known: readonly UsageFlagEntry[]): string | null {
  if (!raw.startsWith('-') || raw === '-' || raw === '--') return null
  if (known.some((f) => f.token === raw)) return raw
  if (raw.startsWith('--') && raw.includes('=')) {
    const base = raw.slice(0, raw.indexOf('='))
    return base.length > 2 ? base : null
  }
  // Keep plain single flags (`-a`) and long flags; skip combined shorts like `-la`.
  if (/^--[A-Za-z0-9][A-Za-z0-9-]*$/.test(raw)) return raw
  if (/^-[A-Za-z0-9]$/.test(raw)) return raw
  return null
}

function usedFlagsOf(tokens: readonly InputToken[], known: readonly UsageFlagEntry[]): Set<string> {
  const used = new Set<string>()
  for (const token of tokens) {
    if (token.operator) continue
    if (token.text === '--') break
    const flag = flagTokenFromRaw(token.text, known)
    if (flag) used.add(flag)
  }
  return used
}

/**
 * Build the runtime flag book: pack entries first (their order is the curated
 * ranking), then flags observed in this tab's / device's / global history that
 * the pack does not already define. Higher frequency comes first among extras.
 */
export function buildUsageBook(
  pack: readonly UsageCommandDef[],
  histories: readonly (readonly string[])[] = [],
): UsageBook {
  const book = bootstrapBook(pack)
  const counts = new Map<
    string,
    { command: string; subKey: string | null; token: string; count: number }
  >()

  for (const history of histories) {
    for (const line of history) {
      const split = splitInputLine(line)
      if (!split || split.inQuote) continue
      const segment = lastSimpleSegment(split.tokens)
      const command = commandNameFor(segment)
      if (!command) continue
      const commandStart = segment.findIndex((t) => !ASSIGNMENT_RE.test(t.text))
      if (commandStart < 0) continue
      // Skip the command token itself and any assignment prefix.
      const rest = segment.slice(commandStart + 1)
      const entry = book.commands[command]
      const subKey = entry ? detectSubcommand(entry, rest) : null
      const known = entry ? contextFlags(entry, subKey) : []
      for (const token of rest) {
        if (token.operator) continue
        if (token.text === '--') break
        const flag = flagTokenFromRaw(token.text, known)
        if (!flag) continue
        // Only keep tokens that look like real flags (known ones pass above).
        if (!known.some((f) => f.token === flag)) {
          if (!/^--[A-Za-z0-9][A-Za-z0-9-]*$/.test(flag) && !/^-[A-Za-z0-9]$/.test(flag)) {
            continue
          }
        }
        const key = `${command}\u0000${subKey ?? ''}\u0000${flag}`
        const prev = counts.get(key)
        if (prev) prev.count += 1
        else counts.set(key, { command, subKey, token: flag, count: 1 })
      }
    }
  }

  const extras: {
    command: string
    subKey: string | null
    token: string
    count: number
    order: number
  }[] = []
  let order = 0
  for (const row of counts.values()) extras.push({ ...row, order: order++ })
  extras.sort((a, b) => b.count - a.count || a.order - b.order)

  for (const extra of extras) {
    const entry =
      book.commands[extra.command] ??
      (book.commands[extra.command] = { flags: [], subcommands: {}, subcommandKeys: [] })
    const bucket = extra.subKey ? (entry.subcommands[extra.subKey] ??= []) : entry.flags
    // A flag known at command level should not be repeated in every subcommand.
    if (entry.flags.some((f) => f.token === extra.token)) continue
    if (bucket.some((f) => f.token === extra.token)) continue
    bucket.push({ token: extra.token, origin: 'history' })
  }

  return book
}

/**
 * Match the current `-`-prefixed token against the resolved command/subcommand
 * flag table. Returns canonical flags in pack order (history extras after), with
 * used flags and used mutually-exclusive groups filtered out.
 */
export function matchArgCandidates(line: string, book: UsageBook): ArgSuggestion[] {
  const split = splitInputLine(line)
  if (!split || split.inQuote) return []
  const current = split.current
  if (!current) return []
  // Quoted flags are text to the shell; only bare tokens are completed.
  if (current.quoted || current.unclosed) return []
  if (!current.text.startsWith('-')) return []
  if (!line.slice(0, current.start).trim()) return []

  const completed = split.tokens.slice(0, -1)
  const segment = lastSimpleSegment(completed)
  const command = commandNameFor(segment)
  if (!command) return []
  const entry = book.commands[command]
  if (!entry) return []

  let commandIndex = -1
  for (let i = 0; i < segment.length; i++) {
    if (ASSIGNMENT_RE.test(segment[i].text)) continue
    commandIndex = i
    break
  }
  if (commandIndex < 0) return []
  const rest = segment.slice(commandIndex + 1)
  const subKey = detectSubcommand(entry, rest)
  const flags = contextFlags(entry, subKey)
  if (!flags.length) return []

  const used = usedFlagsOf(rest, flags)
  const tokenGroups = new Map<string, string>()
  for (const flag of flags) {
    if (flag.exclusiveGroup) tokenGroups.set(flag.token, flag.exclusiveGroup)
  }
  const usedGroups = new Set<string>()
  for (const token of used) {
    const group = tokenGroups.get(token)
    if (group) usedGroups.add(group)
  }

  const prefix = line.slice(0, current.start)
  const matches: ArgSuggestion[] = []
  for (const flag of flags) {
    if (!flag.token.startsWith(current.text)) continue
    if (flag.token.length <= current.text.length) continue
    if (used.has(flag.token) && !flag.repeatable) continue
    if (flag.exclusiveGroup && usedGroups.has(flag.exclusiveGroup)) continue
    const detailParts: string[] = []
    if (flag.description) detailParts.push(flag.description)
    if (flag.takesValue) detailParts.push('<value>')
    matches.push({
      line: prefix + flag.token,
      flag: flag.token,
      detail: detailParts.length ? detailParts.join(' · ') : undefined,
      origin: flag.origin,
    })
  }
  return matches
}

/**
 * Templates suitable for the whole-line pool: curated whole-line invocations
 * that never combine two flags from the same exclusive group, deduplicated in
 * pack order.
 */
export function collectUsageTemplates(pack: readonly UsageCommandDef[]): string[] {
  const book = bootstrapBook(pack)
  const out: string[] = []
  const seen = new Set<string>()
  const templates: string[] = []
  for (const def of pack) {
    for (const tpl of def.templates ?? []) templates.push(tpl)
    for (const sub of Object.values(def.subcommands ?? {})) {
      for (const tpl of sub.templates ?? []) templates.push(tpl)
    }
  }
  for (const raw of templates) {
    const line = raw.trim()
    if (!line || seen.has(line)) continue
    const split = splitInputLine(line)
    if (!split || split.inQuote) continue
    const segment = lastSimpleSegment(split.tokens)
    const command = commandNameFor(segment)
    if (!command) continue
    const entry = book.commands[command]
    if (!entry) continue
    let commandIndex = -1
    for (let i = 0; i < segment.length; i++) {
      if (ASSIGNMENT_RE.test(segment[i].text)) continue
      commandIndex = i
      break
    }
    if (commandIndex < 0) continue
    const rest = segment.slice(commandIndex + 1)
    const subKey = detectSubcommand(entry, rest)
    const known = contextFlags(entry, subKey)
    const groups = new Map<string, Set<string>>()
    let valid = true
    for (const token of rest) {
      if (token.operator) continue
      const flag = known.find((f) => f.token === token.text)
      if (!flag?.exclusiveGroup) continue
      const set = groups.get(flag.exclusiveGroup) ?? new Set<string>()
      set.add(flag.token)
      groups.set(flag.exclusiveGroup, set)
      if (set.size > 1) {
        valid = false
        break
      }
    }
    if (!valid) continue
    seen.add(line)
    out.push(line)
  }
  return out
}
