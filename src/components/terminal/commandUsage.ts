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

export type UsageOrigin = 'builtin' | 'help' | 'history'

/** One flag a command accepts. Same vocabulary as command snippets' options. */
export interface UsageFlagDef {
  /** Exact flag token, e.g. `--amend`, `-a`. */
  token: string
  description?: string
  /** The flag expects a value (`--message <text>`). */
  takesValue?: boolean
  /** Finite value choices for a `takesValue` flag (`--color=always` / `--color always`). */
  values?: readonly string[]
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

/** One history sample for usage learning. `count` is the persisted run count. */
export type UsageHistoryLine = string | { command: string; count?: number }

/** One cached `--help` extraction row (`command_usage_versions` + flags JSON). */
export interface UsageCachedHelp {
  command: string
  subcommand?: string
  flags: readonly Pick<UsageFlagDef, 'token' | 'description' | 'takesValue' | 'values'>[]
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

export type ArgShellKind = 'posix' | 'windows'

export interface ArgSuggestion {
  /** Complete line with the current token's missing suffix appended. */
  line: string
  /** Canonical flag token (for a value candidate, the flag it belongs to). */
  flag: string
  /** Present when completing a value rather than a flag. */
  value?: string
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
    values: def.values,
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

function tokensEqual(a: string, b: string, shell: ArgShellKind): boolean {
  return shell === 'windows' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/** Flag token start: POSIX `-` / `--`, plus cmd-style `/Flag` in windows mode. */
function isFlagStart(raw: string, shell: ArgShellKind): boolean {
  if (raw.startsWith('-')) return true
  return shell === 'windows' && raw.startsWith('/')
}

function rawFlagBase(raw: string, shell: ArgShellKind): string {
  const eq = raw.indexOf('=')
  const colon = shell === 'windows' ? raw.indexOf(':') : -1
  const cut = [eq, colon].filter((n) => n > 0)
  return cut.length ? raw.slice(0, Math.min(...cut)) : raw
}

/** Find the longest declared subcommand whose words lead the non-flag tokens. */
function detectSubcommand(
  entry: UsageBookCommand,
  tokensAfterCommand: readonly InputToken[],
  shell: ArgShellKind = 'posix',
): string | null {
  if (!entry.subcommandKeys.length) return null
  const nonFlag: string[] = []
  let expectValue = false
  for (const token of tokensAfterCommand) {
    if (token.operator || token.text === '--') break
    if (expectValue) {
      expectValue = false
      continue
    }
    if (isFlagStart(token.text, shell)) {
      const base = rawFlagBase(token.text, shell)
      const flag = entry.flags.find((f) => tokensEqual(f.token, base, shell))
      if (flag?.takesValue && base === token.text) expectValue = true
      continue
    }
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
  if (raw === '-' || raw === '--') return null
  if (known.some((f) => f.token === raw)) return raw
  if (!raw.startsWith('-')) return null
  if (raw.startsWith('--') && raw.includes('=')) {
    const base = raw.slice(0, raw.indexOf('='))
    return base.length > 2 ? base : null
  }
  // Keep plain single flags (`-a`) and long flags; skip combined shorts like `-la`.
  if (/^--[A-Za-z0-9][A-Za-z0-9-]*$/.test(raw)) return raw
  if (/^-[A-Za-z0-9]$/.test(raw)) return raw
  return null
}

function usedFlagsOf(
  tokens: readonly InputToken[],
  known: readonly UsageFlagEntry[],
  shell: ArgShellKind = 'posix',
): Set<string> {
  const used = new Set<string>()
  for (const token of tokens) {
    if (token.operator) continue
    if (token.text === '--') break
    const base = rawFlagBase(token.text, shell)
    const canonical = known.find((f) => tokensEqual(f.token, base, shell))?.token
    const flag = canonical ?? flagTokenFromRaw(token.text, known)
    if (flag) used.add(flag)
  }
  return used
}

/**
 * Merge cached device `--help` flags in front of the built-in pack: the pack is
 * fallback knowledge, so a flag the device actually reported outranks it and
 * replaces any duplicate token description. Cached subcommand names are learned
 * into the book too, so commands absent from the pack still resolve context.
 */
function applyCachedHelp(book: UsageBook, cachedHelp: readonly UsageCachedHelp[]): void {
  for (const row of cachedHelp) {
    const command = row.command.trim()
    if (!command) continue
    const subKey = (row.subcommand ?? '').trim()
    const entry =
      book.commands[command] ??
      (book.commands[command] = { flags: [], subcommands: {}, subcommandKeys: [] })
    if (subKey) {
      entry.subcommands[subKey] ??= []
      entry.subcommandKeys = sortSubcommandKeys(Object.keys(entry.subcommands))
    }
    const bucket = subKey ? entry.subcommands[subKey] : entry.flags
    if (!bucket) continue
    const incoming: UsageFlagEntry[] = []
    for (const raw of row.flags) {
      const token = (raw.token ?? '').trim()
      if (
        (!token.startsWith('-') && !token.startsWith('/')) ||
        incoming.some((f) => f.token === token)
      )
        continue
      incoming.push({
        token,
        description: raw.description,
        takesValue: raw.takesValue === true,
        values: raw.values,
        origin: 'help',
      })
    }
    if (!incoming.length) continue
    const tokens = new Set(incoming.map((f) => f.token))
    const rest = bucket.filter((f) => !tokens.has(f.token))
    bucket.splice(0, bucket.length, ...incoming, ...rest)
  }
}

/**
 * Build the runtime flag book: cached device `--help` flags first, then pack
 * entries (fallback curated ranking, deduped against the cache), then flags
 * observed in this tab's / device's / global history that neither defines.
 * Higher frequency comes first among history extras.
 */
export function buildUsageBook(
  pack: readonly UsageCommandDef[],
  histories: readonly (readonly UsageHistoryLine[])[] = [],
  cachedHelp: readonly UsageCachedHelp[] = [],
): UsageBook {
  const book = bootstrapBook(pack)
  applyCachedHelp(book, cachedHelp)
  const counts = new Map<
    string,
    { command: string; subKey: string | null; token: string; count: number }
  >()

  for (const history of histories) {
    for (const sample of history) {
      // Bare strings carry one observation; persisted rows carry their run count
      // so flags used many times rank ahead of a once-tried sibling.
      const line = typeof sample === 'string' ? sample : sample.command
      const weight = typeof sample === 'string' ? 1 : Math.max(1, Math.floor(sample.count ?? 1))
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
        if (prev) prev.count += weight
        else counts.set(key, { command, subKey, token: flag, count: weight })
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

/** Command + subcommand identity resolved from the line before the caret. */
export interface UsageTarget {
  command: string
  subcommand: string
}

/**
 * Resolve the usage-card target from an input line: the command token plus the
 * longest declared subcommand whose words match the leading non-flag tokens
 * (the last word may still be a typed prefix, e.g. `git reb` -> `rebase`).
 * Unknown commands still resolve to their command name with no subcommand.
 */
export function resolveUsageTarget(
  line: string,
  book?: UsageBook | null,
  shell: ArgShellKind = 'posix',
): UsageTarget | null {
  const split = splitInputLine(line)
  if (!split || split.inQuote) return null
  const segment = lastSimpleSegment(split.tokens)
  const command = commandNameFor(segment)
  if (!command) return null
  const commandIndex = segment.findIndex((t) => !ASSIGNMENT_RE.test(t.text))
  if (commandIndex < 0) return null
  const rest = segment.slice(commandIndex + 1)
  const entry = book?.commands[command]
  if (!entry?.subcommandKeys.length) return { command, subcommand: '' }

  const typed: string[] = []
  let expectValue = false
  for (const token of rest) {
    if (token.operator || token.text === '--') break
    if (expectValue) {
      expectValue = false
      continue
    }
    if (isFlagStart(token.text, shell)) {
      const base = rawFlagBase(token.text, shell)
      const flag = entry.flags.find((f) => tokensEqual(f.token, base, shell))
      if (flag?.takesValue && base === token.text) expectValue = true
      continue
    }
    typed.push(token.text)
  }
  let best = ''
  for (const key of entry.subcommandKeys) {
    const words = key.split(/\s+/)
    if (!words.length) continue
    let ok = true
    for (let i = 0; i < words.length; i++) {
      const t = typed[i]
      if (t === undefined) {
        ok = false
        break
      }
      if (i === words.length - 1 && typed.length <= words.length) {
        if (!words[i].startsWith(t)) {
          ok = false
          break
        }
      } else if (words[i] !== t) {
        ok = false
        break
      }
    }
    if (ok && key.length > best.length) best = key
  }
  return { command, subcommand: best }
}

/**
 * Match the current token against the resolved command/subcommand flag table:
 *
 *  - a `-`-prefixed token completes flags (also `--flag=<prefix>` value choices);
 *  - a non-flag token completes values when the previous token is a `takesValue`
 *    flag with known choices (`--color al` -> `always`), and trailing whitespace
 *    after such a flag lists every choice;
 *  - Windows/PowerShell matching is case-insensitive and also accepts `-Flag:value`.
 *
 * Values are projected to finished lines exactly like flags so the grey tail and
 * `Alt`+`/` list use one path. Used flags and exclusive groups are filtered.
 */
export function matchArgCandidates(
  line: string,
  book: UsageBook,
  shell: ArgShellKind = 'posix',
): ArgSuggestion[] {
  const split = splitInputLine(line)
  if (!split || split.inQuote) return []
  const current = split.current
  // Quoted flags are text to the shell; only bare tokens are completed.
  if (current?.quoted || current?.unclosed) return []

  const completed = current ? split.tokens.slice(0, -1) : split.tokens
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
  const subKey = detectSubcommand(entry, rest, shell)
  const flags = contextFlags(entry, subKey)
  if (!flags.length) return []

  const findFlag = (raw: string): UsageFlagEntry | undefined => {
    const base = rawFlagBase(raw, shell)
    return (
      flags.find((f) => f.token === base) ??
      (shell === 'windows' ? flags.find((f) => tokensEqual(f.token, base, shell)) : undefined)
    )
  }

  const valueSuggestions = (
    flag: UsageFlagEntry,
    valuePrefix: string,
    beforeValue: string,
  ): ArgSuggestion[] => {
    if (!flag.takesValue || !flag.values?.length) return []
    const prefixCmp = shell === 'windows' ? valuePrefix.toLowerCase() : valuePrefix
    const out: ArgSuggestion[] = []
    for (const value of flag.values) {
      const cmp = shell === 'windows' ? value.toLowerCase() : value
      if (!cmp.startsWith(prefixCmp) || cmp.length <= prefixCmp.length) continue
      out.push({
        line: beforeValue + value,
        flag: flag.token,
        value,
        detail: flag.description,
        origin: flag.origin,
      })
    }
    return out
  }

  if (current && isFlagStart(current.text, shell)) {
    // Inline value form: `--flag=value` (POSIX) or `-Flag:value` (PowerShell).
    const separators = [current.text.indexOf('=')]
    if (shell === 'windows') separators.push(current.text.indexOf(':'))
    const sepIdx = Math.min(...separators.filter((n) => n > 1))
    if (Number.isFinite(sepIdx)) {
      const flag = findFlag(current.text.slice(0, sepIdx))
      if (flag?.takesValue && flag.values?.length) {
        const sep = current.text[sepIdx]
        return valueSuggestions(
          flag,
          current.text.slice(sepIdx + 1),
          line.slice(0, current.start) + flag.token + sep,
        )
      }
    }

    if (!line.slice(0, current.start).trim()) return []
    const typed = shell === 'windows' ? current.text.toLowerCase() : current.text
    const used = usedFlagsOf(rest, flags, shell)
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
      const tokenCmp = shell === 'windows' ? flag.token.toLowerCase() : flag.token
      if (!tokenCmp.startsWith(typed)) continue
      if (tokenCmp.length <= typed.length) continue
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

  // Value position: either a typed non-flag token after a takesValue flag, or
  // trailing whitespace right after such a flag (list all choices).
  const prev = completed[completed.length - 1]
  if (!prev || prev.operator) return []
  const prevRaw = prev.text
  if (prevRaw.includes('=') || (shell === 'windows' && prevRaw.includes(':'))) return []
  const prevFlag = findFlag(prevRaw)
  if (!prevFlag?.takesValue || !prevFlag.values?.length) return []
  return valueSuggestions(
    prevFlag,
    current ? current.text : '',
    current ? line.slice(0, current.start) : line,
  )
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
