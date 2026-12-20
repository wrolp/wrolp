// App appearance/settings registry — the single source of truth for the
// display-grade settings the AI assistant can READ and CHANGE, plus what the
// settings page and the components consume. See
// task/plans/AI-UI-CONFIG-PLAN.md.
//
// Hard constraints (from the plan):
//  - The registry IS the whitelist: an unknown key is always rejected, so the AI
//    can never reach a credential / vault / data-root / connection field.
//  - localStorage stays the ONLY persistence for these values and the existing
//    key names are preserved verbatim (they are a user-data contract).
//  - Values are validated per kind; invalid input is rejected with a readable
//    error so the model can self-correct.
//  - Every apply() records an undo snapshot in `wrolp-appearance-history`.
//
// Display-only preferences → localStorage, never window.json / Rust (same
// precedent as highlightStore / themeStore / pasteGuard).

import { getLang, setLang, type Lang } from '../i18n'
import {
  getAccent,
  getDensity,
  getFocusRing,
  getMotion,
  getSavedUiFontSize,
  getStatusShapes,
  getTerminalPalette,
  getThemeMode,
  setAccent,
  setDensity,
  setFocusRing,
  setMotion,
  setStatusShapes,
  setTerminalPalette,
  setThemeMode,
  setUiFontSize,
  UI_FONT_SIZE,
  type AccentChoice,
  type Density,
  type Motion,
  type SwitchState,
  type TerminalPalette,
  type ThemeMode,
} from './themeStore'
import { highlightStore } from './highlightStore'
import {
  applyScheme,
  CATEGORY_ORDER,
  cloneDefaultConfig,
  isBuiltinSchemeId,
  setRuleColor,
  type CategoryKey,
} from './highlightRules'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type SettingKind = 'enum' | 'color' | 'number' | 'boolean' | 'string'
/// `security` is a group but deliberately not a *writable* one — see
/// `SETTING_GROUPS`, which lists what the AI appearance bridge may change.
export type SettingGroup = 'theme' | 'terminal' | 'highlight' | 'ui' | 'security'

interface SettingStorage {
  kind: 'localStorage' | 'memory'
  /** localStorage key (kept identical to the legacy key — user-data contract). */
  key?: string
}

export interface SettingDef {
  /** Stable dotted key shared by the AI tool contract and the frontend. */
  key: string
  kind: SettingKind
  /** Allowed values for `enum`. */
  values?: readonly string[]
  min?: number
  max?: number
  group: SettingGroup
  default: unknown
  storage: SettingStorage
  /** Optional custom read/write that bypasses the generic localStorage path
   *  (e.g. routed through themeStore / highlightStore / i18n). */
  read?: () => unknown
  write?: (value: unknown) => void
  /** One-line human/AI-readable description. */
  describe: string
  /** 'confirm' → the tool layer asks the user before applying (plan §3②). */
  risk?: 'safe' | 'confirm'
}

/** What `get_ui_settings` hands back for one key. */
export interface SettingView {
  key: string
  value: unknown
  kind: SettingKind
  values?: readonly string[]
  min?: number
  max?: number
  default: unknown
  description: string
  group: SettingGroup
}

export interface AppearanceSnapshot {
  undoId: string
  ts: number
  source: 'ai' | 'user'
  /** key → the value that was written. */
  changes: Record<string, unknown>
  /** key → the value that was in place before. */
  previous: Record<string, unknown>
}

// ---------------------------------------------------------------------------
// Defaults reused elsewhere
// ---------------------------------------------------------------------------

/** Terminal font stack (shared with `Terminal.tsx` so the registry default and
 *  the renderer can never drift). */
export const DEFAULT_TERMINAL_FONT_FAMILY =
  '"WrolpNerdFont", "FiraCode Nerd Font", "Fira Code Nerd Font", "CaskaydiaCove Nerd Font", "CaskaydiaCove NF", "JetBrainsMono Nerd Font", "MesloLGS NF", "Symbols Nerd Font", "Fira Code", "Cascadia Code", Consolas, "Courier New", "Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", monospace'

/** Nerd Font + emoji + monospace tail appended after a user's own font, so icon
 *  glyphs (powerline / nerdfont / starship's PUA codepoints) keep rendering no
 *  matter what the user — or the AI bridge — sets as the primary font. The bundled
 *  `WrolpNerdFont` (MesloLGS NF) carries the glyphs; the extra entries only help on
 *  machines that have more Nerd Fonts installed. */
export const NERD_FONT_FALLBACK =
  '"WrolpNerdFont", "FiraCode Nerd Font", "Fira Code Nerd Font", "CaskaydiaCove Nerd Font", "CaskaydiaCove NF", "JetBrainsMono Nerd Font", "MesloLGS NF", "Symbols Nerd Font", "Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", monospace'

/** Guarantee a font stack still names a Nerd Font. Returns the input unchanged when
 *  it already mentions one (so the default stack stays verbatim); otherwise the
 *  user's font goes first and the Nerd fallback is appended after it. */
export function withNerdFontFallback(fontFamily: string): string {
  const f = (fontFamily ?? '').trim()
  if (!f) return DEFAULT_TERMINAL_FONT_FAMILY
  if (/nerd\s*font|meslolgs/i.test(f)) return f
  return `${f}, ${NERD_FONT_FALLBACK}`
}

/** A monospace font offered in the Terminal font dropdown. `value` is what gets
 *  stored in `terminal.fontFamily` (a single family name, or the full default
 *  stack); `label` is the human-readable name shown in the menu. The Nerd Font
 *  fallback is re-appended at read time, so every choice keeps icon glyphs. */
export interface TerminalFontChoice {
  value: string
  label: string
}

/** Curated monospace fonts for the Terminal font dropdown. The first entry is the
 *  bundled default (a full Nerd Font stack); the rest are common terminal fonts
 *  the user may have installed. Ordering favours the fonts most terminals ship or
 *  developers install first. */
export const TERMINAL_FONT_CHOICES: readonly TerminalFontChoice[] = [
  { value: DEFAULT_TERMINAL_FONT_FAMILY, label: 'Wrolp Nerd Font' },
  { value: 'Cascadia Code', label: 'Cascadia Code' },
  { value: 'Fira Code', label: 'Fira Code' },
  { value: 'JetBrains Mono', label: 'JetBrains Mono' },
  { value: 'Consolas', label: 'Consolas' },
  { value: 'Source Code Pro', label: 'Source Code Pro' },
  { value: 'IBM Plex Mono', label: 'IBM Plex Mono' },
  { value: 'Roboto Mono', label: 'Roboto Mono' },
  { value: 'Ubuntu Mono', label: 'Ubuntu Mono' },
  { value: 'Menlo', label: 'Menlo' },
  { value: 'Monaco', label: 'Monaco' },
  { value: 'Inconsolata', label: 'Inconsolata' },
  { value: 'DejaVu Sans Mono', label: 'DejaVu Sans Mono' },
  { value: 'Lucida Console', label: 'Lucida Console' },
  { value: 'Courier New', label: 'Courier New' },
]

/** New localStorage keys introduced by this registry (stable contract). */
export const TERMINAL_APPEARANCE_KEYS = {
  fontSize: 'wrolp-terminal-font-size',
  fontFamily: 'wrolp-terminal-font-family',
  lineHeight: 'wrolp-terminal-line-height',
  smoothScroll: 'wrolp-terminal-smooth-scroll',
  scrollSensitivity: 'wrolp-terminal-scroll-sensitivity',
  cursorStyle: 'wrolp-terminal-cursor-style',
  cursorBlink: 'wrolp-terminal-cursor-blink',
  lineNumbers: 'wrolp-terminal-line-numbers',
  continuationSymbol: 'wrolp-terminal-continuation-symbol',
  cdSuggest: 'wrolp-terminal-cd-suggest',
  ghostSuggest: 'wrolp-terminal-ghost-suggest',
  ghostAccept: 'wrolp-terminal-ghost-accept',
  usagePack: 'wrolp-terminal-usage-pack',
  usageFetch: 'wrolp-terminal-usage-fetch',
} as const

export type TerminalCursorStyle = 'block' | 'underline' | 'bar'

/** Terminal font/cursor options read by `Terminal.tsx` (and re-read on change). */
export interface TerminalAppearance {
  fontSize: number
  fontFamily: string
  lineHeight: number
  /** xterm's smooth-scroll animation in ms; 0 keeps the jump-to-row feel. */
  smoothScrollDuration: number
  /** Wheel notches → rows multiplier (xterm `scrollSensitivity`; 1 = one row). */
  scrollSensitivity: number
  cursorStyle: TerminalCursorStyle
  cursorBlink: boolean
  /** Line-number gutter on the left of the terminal (drawn by us — xterm has no
   *  gutter API). Read here so the settings card, the pane status bar and the AI
   *  bridge all share one storage/subscribe path. */
  lineNumbers: boolean
  /** What that gutter draws on a wrapped line's continuation rows — one of
   *  `CONTINUATION_SYMBOLS` in `components/terminal/lineNumbers.ts`. */
  continuationSymbol: string
}

// Long enough for `DEFAULT_TERMINAL_FONT_FAMILY` (≈295 chars) plus a user's own
// font — otherwise "restore default" / reset / undo would be rejected by the
// string-length check and fail-fast the whole change.
const MAX_STRING_LEN = 400
const HEX_RE = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i

/** Bounds and default for each Home recency list. The two lists are independent
 *  and both default to ten rows. */
export const HOME_RECENT_COUNT = { default: 10, min: 1, max: 50 } as const

export type HomeRecentCountKey = 'ui.recentRemoteCount' | 'ui.recentLocalCount'

/** Which of the two Home recency lists sits on the left. `local-first` is the
 *  ordering the page has always shipped with, so an untouched install keeps it. */
export type HomeRecentOrder = 'local-first' | 'remote-first'

const defaultHighlightColors = cloneDefaultConfig().rules.reduce<Record<string, string>>(
  (acc, r) => {
    acc[r.key] = r.color
    return acc
  },
  {},
)

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

const DEFS: SettingDef[] = [
  // ---- theme -------------------------------------------------------------
  {
    key: 'theme.mode',
    kind: 'enum',
    values: ['system', 'dark', 'light'],
    group: 'theme',
    default: 'system',
    storage: { kind: 'localStorage', key: 'wrolp-theme' },
    read: () => getThemeMode(),
    write: (v) => setThemeMode(v as ThemeMode),
    describe: 'UI theme mode. "system" follows the OS setting; "dark"/"light" force it.',
  },
  {
    key: 'terminal.palette',
    kind: 'enum',
    values: ['follow', 'dark', 'light'],
    group: 'theme',
    default: 'follow',
    storage: { kind: 'localStorage', key: 'wrolp-terminal-palette' },
    read: () => getTerminalPalette(),
    write: (v) => setTerminalPalette(v as TerminalPalette),
    describe:
      'Terminal colour palette, independent of the UI theme ("follow" tracks the UI theme).',
  },
  {
    key: 'theme.accent',
    kind: 'color',
    values: ['default'],
    group: 'theme',
    default: 'default',
    storage: { kind: 'localStorage', key: 'wrolp-accent' },
    read: () => getAccent(),
    write: (v) => setAccent(v as AccentChoice),
    describe:
      'Accent colour as #rrggbb, or "default" for the accent from the theme table. Derived shades and the text colour on accent are recomputed per theme automatically.',
  },
  {
    key: 'theme.density',
    kind: 'enum',
    values: ['default', 'compact', 'comfy'],
    group: 'theme',
    default: 'default',
    storage: { kind: 'localStorage', key: 'wrolp-density' },
    read: () => getDensity(),
    write: (v) => setDensity(v as Density),
    describe:
      'Row height scale. "compact"/"comfy" resize the toolbars and rows; "default" keeps the density from the stylesheet.',
  },
  {
    key: 'theme.uiFontSize',
    kind: 'number',
    min: UI_FONT_SIZE.min,
    max: UI_FONT_SIZE.max,
    group: 'theme',
    default: UI_FONT_SIZE.base,
    storage: { kind: 'localStorage', key: 'wrolp-ui-font-size' },
    read: () => getSavedUiFontSize(),
    write: (v) => setUiFontSize(Number(v)),
    describe: `Interface text size in px (${UI_FONT_SIZE.min}–${UI_FONT_SIZE.max}, half-pixel steps). Independent of density.`,
  },
  {
    key: 'theme.motion',
    kind: 'enum',
    values: ['system', 'on', 'off'],
    group: 'theme',
    default: 'system',
    storage: { kind: 'localStorage', key: 'wrolp-motion' },
    read: () => getMotion(),
    write: (v) => setMotion(v as Motion),
    describe:
      'Transitions and animations. "system" follows the OS reduced-motion setting; "on" keeps motion even when the OS asks for reduce; "off" removes it.',
  },
  {
    key: 'theme.focusRing',
    kind: 'boolean',
    group: 'theme',
    default: true,
    storage: { kind: 'localStorage', key: 'wrolp-focus-ring' },
    read: () => getFocusRing() === 'on',
    write: (v) => setFocusRing(v as SwitchState | boolean),
    describe: 'Outline on keyboard-focused controls.',
  },
  {
    key: 'theme.statusShapes',
    kind: 'boolean',
    group: 'theme',
    default: true,
    storage: { kind: 'localStorage', key: 'wrolp-status-shapes' },
    read: () => getStatusShapes() === 'on',
    write: (v) => setStatusShapes(v as SwitchState | boolean),
    describe:
      'Give error/warning status dots a distinct shape as well as a distinct colour, so state survives colour-blindness and monochrome displays.',
  },

  // ---- terminal ----------------------------------------------------------
  {
    key: 'terminal.fontSize',
    kind: 'number',
    min: 8,
    max: 32,
    group: 'terminal',
    default: 14,
    storage: { kind: 'localStorage', key: TERMINAL_APPEARANCE_KEYS.fontSize },
    describe: 'Terminal font size in px (8–32).',
  },
  {
    key: 'terminal.fontFamily',
    kind: 'string',
    group: 'terminal',
    default: DEFAULT_TERMINAL_FONT_FAMILY,
    storage: { kind: 'localStorage', key: TERMINAL_APPEARANCE_KEYS.fontFamily },
    describe: 'CSS font-family list for the terminal (max 200 characters).',
  },
  {
    key: 'terminal.lineHeight',
    kind: 'number',
    min: 1,
    max: 2,
    group: 'terminal',
    default: 1,
    storage: { kind: 'localStorage', key: TERMINAL_APPEARANCE_KEYS.lineHeight },
    describe: 'Terminal line-height multiplier (1.0–2.0).',
  },
  {
    key: 'terminal.smoothScroll',
    kind: 'number',
    min: 0,
    max: 500,
    group: 'terminal',
    default: 0,
    storage: { kind: 'localStorage', key: TERMINAL_APPEARANCE_KEYS.smoothScroll },
    describe:
      'Smooth-scroll animation in milliseconds (0 = off; the settings page offers 0/80/120).',
  },
  {
    key: 'terminal.scrollSensitivity',
    kind: 'number',
    min: 0.5,
    max: 5,
    group: 'terminal',
    default: 1,
    storage: { kind: 'localStorage', key: TERMINAL_APPEARANCE_KEYS.scrollSensitivity },
    describe: 'Rows moved per wheel notch (xterm scrollSensitivity; 1 = one row).',
  },
  {
    key: 'terminal.cursorStyle',
    kind: 'enum',
    values: ['block', 'underline', 'bar'],
    group: 'terminal',
    default: 'block',
    storage: { kind: 'localStorage', key: TERMINAL_APPEARANCE_KEYS.cursorStyle },
    describe: 'Terminal cursor shape.',
  },
  {
    key: 'terminal.cursorBlink',
    kind: 'boolean',
    group: 'terminal',
    default: true,
    storage: { kind: 'localStorage', key: TERMINAL_APPEARANCE_KEYS.cursorBlink },
    describe: 'Whether the terminal cursor blinks.',
  },
  {
    key: 'terminal.tailRoom',
    kind: 'boolean',
    group: 'terminal',
    default: false,
    // Behaviour, not appearance — but it lives in this registry so the settings page,
    // the AI bridge and the per-terminal override all share one storage/subscribe path.
    // OFF by default: the room changes how scrolling feels, so it stays opt-in (each
    // terminal can switch it on from the pane's status bar).
    storage: { kind: 'localStorage', key: 'wrolp-terminal-tail-room' },
    describe:
      'Leave one viewport of scrollable blank space below the last line (per-terminal switch in the pane status bar).',
  },
  {
    key: 'terminal.lineNumbers',
    kind: 'boolean',
    group: 'terminal',
    default: false,
    // Same reasoning as `terminal.tailRoom`: behaviour, not appearance, but living in
    // this registry is what gives the settings page, the AI bridge and the per-terminal
    // switch one shared storage/subscribe path. OFF by default — the gutter costs
    // terminal columns, so it stays opt-in (each terminal switches it on from the
    // pane's status bar).
    storage: { kind: 'localStorage', key: TERMINAL_APPEARANCE_KEYS.lineNumbers },
    describe:
      'Show a line-number gutter on the left of the terminal (per-terminal switch in the pane status bar; hidden while a full-screen app owns the screen).',
  },
  {
    key: 'terminal.cdSuggest',
    kind: 'boolean',
    group: 'terminal',
    default: true,
    // Same reasoning as `terminal.tailRoom`: behaviour, not appearance, but this
    // registry is what gives the settings page, the AI bridge and the terminal's
    // own right-click menu one shared storage/subscribe path. ON by default — the
    // panel only appears while the input line reads `cd <partial path>`, costs
    // nothing when it doesn't, and a slow link is protected by the debounce +
    // TTL cache rather than by asking the user to discover the switch. Sessions
    // without a filesystem (Telnet, serial) stay off regardless.
    storage: { kind: 'localStorage', key: TERMINAL_APPEARANCE_KEYS.cdSuggest },
    describe:
      'Show a dropdown of real subdirectories under the caret while typing `cd <partial path>` (terminal right-click menu also toggles it).',
  },
  {
    key: 'terminal.ghostSuggest',
    kind: 'boolean',
    group: 'terminal',
    default: true,
    // ON by default like `terminal.cdSuggest`: it only ever appears once something
    // matches, and the keys it takes (→ to apply the tail, `Alt`+`/` to open the
    // list) are its whole purpose — behind a switch nobody finds, nobody uses them.
    // The terminal's right-click menu and the pane's status bar both toggle it, and
    // `Tab` stays the shell's whatever this is showing.
    storage: { kind: 'localStorage', key: TERMINAL_APPEARANCE_KEYS.ghostSuggest },
    describe:
      'Complete the command you are typing from the terminal history, the commands you added and what is installed on this device: a grey tail after the caret (→ applies it), Alt+/ for the candidate list. Nothing is run — a pick only lands on the input line, and Tab is left to the shell.',
  },
  {
    key: 'terminal.usagePack',
    kind: 'boolean',
    group: 'terminal',
    default: true,
    // Fallback knowledge, not measured device facts: turning it off removes the
    // bundled templates/flag notes but keeps flags learned from the user's own
    // history. ON by default so parameter completion is useful out of the box.
    storage: { kind: 'localStorage', key: TERMINAL_APPEARANCE_KEYS.usagePack },
    describe:
      'Use the built-in command usage pack (common whole-line templates and flag notes) in terminal completion. Flags learned from history still work when off.',
  },
  {
    key: 'terminal.usageFetch',
    kind: 'boolean',
    group: 'terminal',
    default: true,
    // Explicit action only: the usage card's shortcut asks the connected device
    // for `--version` / `--help` and caches the result. OFF keeps the card local
    // (built-in pack + history) and never executes anything remotely.
    storage: { kind: 'localStorage', key: TERMINAL_APPEARANCE_KEYS.usageFetch },
    describe:
      'Allow the command usage card to read `--version` and `--help` from the connected device on demand (explicit shortcut only). When off the card stays local and runs nothing.',
  },
  {
    key: 'terminal.ghostAccept',
    kind: 'enum',
    values: ['word', 'all'],
    group: 'terminal',
    default: 'word',
    // How far one → takes from a multi-word suggestion. `word` (the default)
    // finishes the nearest part of the tail — a new argument travels with the
    // blank before it, so repeated presses walk the command one part at a time;
    // `all` finishes the command in one press. `End` always takes the other half,
    // so both actions stay reachable however this is set, and a list pick is
    // always `all`.
    storage: { kind: 'localStorage', key: TERMINAL_APPEARANCE_KEYS.ghostAccept },
    describe:
      'What the right arrow applies from a ghost command suggestion: "word" the nearest part of the tail (End applies the whole command), or "all" the whole command at once (End applies just the current part).',
  },
  {
    key: 'terminal.continuationSymbol',
    kind: 'enum',
    values: ['return', 'arrow', 'dash', 'none'],
    group: 'terminal',
    default: 'arrow',
    // Only meaningful while `terminal.lineNumbers` is on (see Settings → Terminal).
    // Stored as an id rather than the glyph itself so the AI-facing contract stays
    // plain ASCII: "return" (↵), "arrow" (↪), "dash" (-), "none" (blank).
    // ↪ by default (user's choice): ↵ reads as "Enter was pressed here", which is not
    // what the row means — the wrapped-line arrow says "continues from the row above".
    storage: { kind: 'localStorage', key: TERMINAL_APPEARANCE_KEYS.continuationSymbol },
    describe:
      'What a wrapped line shows on its continuation rows in the line-number gutter: "return" (↵), "arrow" (↪), "dash" (-) or "none" (nothing).',
  },

  // ---- highlight ---------------------------------------------------------
  {
    key: 'highlight.scheme',
    kind: 'enum',
    values: ['default', 'nord', 'solarized', 'pastel', 'custom'],
    group: 'highlight',
    default: 'default',
    storage: { kind: 'localStorage', key: 'wrolp-terminal-highlight' },
    read: () => highlightStore.load().schemeId,
    write: (v) => {
      const cur = highlightStore.load()
      const id = String(v)
      if (id === 'custom') highlightStore.save({ ...cur, schemeId: 'custom' })
      else if (isBuiltinSchemeId(id)) highlightStore.save(applyScheme(cur, id))
    },
    describe: 'Colour scheme for terminal output category highlighting (ip/url/error/…).',
  },
  ...CATEGORY_ORDER.map<SettingDef>((key: CategoryKey) => ({
    key: `highlight.color.${key}`,
    kind: 'color',
    group: 'highlight',
    default: defaultHighlightColors[key],
    storage: { kind: 'localStorage', key: 'wrolp-terminal-highlight' },
    read: () => highlightStore.load().rules.find((r) => r.key === key)?.color ?? null,
    write: (v) => highlightStore.save(setRuleColor(highlightStore.load(), key, String(v))),
    describe: `Colour for the "${key}" terminal-highlight category (hex, e.g. #aabbcc). Selecting one switches the scheme to "custom".`,
  })),

  // ---- ui ----------------------------------------------------------------
  {
    key: 'ui.language',
    kind: 'enum',
    values: ['en', 'zh'],
    group: 'ui',
    default: 'en',
    storage: { kind: 'localStorage', key: 'wrolp-lang' },
    read: () => getLang(),
    write: (v) => setLang(v as Lang),
    describe: 'Interface language.',
  },
  {
    key: 'ui.alwaysShowHome',
    kind: 'boolean',
    group: 'ui',
    default: true,
    storage: { kind: 'localStorage', key: 'wrolp-always-show-home' },
    describe:
      'Keep the Home page pinned as the first tab bar entry, so it can be reopened while sessions are open. Off means Home only appears while no tab is open at all.',
  },
  {
    key: 'ui.showStatusBar',
    kind: 'boolean',
    group: 'ui',
    default: true,
    // The bar carries the connection state, the grid size, the recording mark and
    // the update pill. Hiding it is for people who want the last strip of vertical
    // space back; the same information stays reachable from the pane status bars.
    storage: { kind: 'localStorage', key: 'wrolp-show-status-bar' },
    describe: 'Show the status bar along the bottom edge of the window.',
  },
  {
    key: 'ui.minimalFullscreen',
    kind: 'boolean',
    group: 'ui',
    default: false,
    // The one part of minimal mode that is persisted: whether entering it also
    // goes fullscreen. The mode itself never survives a restart (see MinimalModeBar).
    storage: { kind: 'localStorage', key: 'wrolp-minimal-fullscreen' },
    describe: 'Enter fullscreen when toggling minimal mode.',
  },
  {
    key: 'ui.recentRemoteCount',
    kind: 'number',
    min: HOME_RECENT_COUNT.min,
    max: HOME_RECENT_COUNT.max,
    group: 'ui',
    default: HOME_RECENT_COUNT.default,
    storage: { kind: 'localStorage', key: 'wrolp-recent-remote-count' },
    describe: 'How many recently used remote hosts the Home page lists (1–50, default 10).',
  },
  {
    key: 'ui.recentLocalCount',
    kind: 'number',
    min: HOME_RECENT_COUNT.min,
    max: HOME_RECENT_COUNT.max,
    group: 'ui',
    default: HOME_RECENT_COUNT.default,
    storage: { kind: 'localStorage', key: 'wrolp-recent-local-count' },
    describe: 'How many recently used local terminals the Home page lists (1–50, default 10).',
  },
  {
    key: 'ui.recentOrder',
    kind: 'enum',
    values: ['local-first', 'remote-first'],
    group: 'ui',
    default: 'local-first',
    // Only the sides swap. Each list keeps its own content and cap (the two count
    // keys above), and `local-first` matches what the page shipped with.
    storage: { kind: 'localStorage', key: 'wrolp-recent-order' },
    describe:
      'Which Home page recency list sits on the left: "local-first" puts local terminals on the left (default), "remote-first" puts remote hosts on the left.',
  },
  {
    key: 'ui.showTray',
    kind: 'boolean',
    group: 'ui',
    default: true,
    // Rust owns the icon and cannot read localStorage, so the value is pushed
    // into AppState on mount and on every change (see App.tsx). The tray menu's
    // own "hide tray" item writes this key too, so the switch and the menu never
    // disagree. While it is off the close button quits even when
    // `ui.windowCloseAction` says "hide": a hidden window with no icon has no
    // way back.
    storage: { kind: 'localStorage', key: 'wrolp-show-tray' },
    describe:
      'Show the system tray icon (default on; the tray menu can also hide it). With the icon hidden, closing the window quits the app instead of hiding it.',
  },
  {
    key: 'ui.windowCloseAction',
    kind: 'enum',
    values: ['hide', 'quit'],
    group: 'ui',
    default: 'hide',
    // Rust owns the CloseRequested handler and cannot read localStorage, so the
    // resolved value is pushed into AppState on mount and on every change (see
    // App.tsx). 'hide' (default) parks the app in the tray; 'quit' ends it.
    storage: { kind: 'localStorage', key: 'wrolp-window-close-action' },
    describe:
      'What the window close button does: "hide" parks the app in the system tray (quit from the tray menu), "quit" closes the app directly.',
  },

  {
    key: 'ui.autoCheckUpdates',
    kind: 'boolean',
    group: 'ui',
    default: true,
    // Read on boot by App.tsx before the one-shot startup check; a mid-session
    // change simply takes effect on the next launch. Manual checks are always
    // allowed from Settings → About.
    storage: { kind: 'localStorage', key: 'wrolp-auto-check-updates' },
    describe:
      'Check for a new version automatically when the app starts. Off means updates are only looked for when the user clicks "Check for Updates" in Settings → About.',
  },

  // ---- git ---------------------------------------------------------------
  {
    key: 'git.localBin',
    kind: 'string',
    group: 'ui',
    default: '',
    // Empty means "probe PATH and the usual Windows install locations". A GUI
    // process on Windows often has no Git in PATH at all, so an explicit path is
    // the escape hatch; it is only ever applied to the local machine.
    storage: { kind: 'localStorage', key: 'wrolp-git-local-bin' },
    describe:
      'Absolute path to the local git executable (e.g. C:\\Program Files\\Git\\cmd\\git.exe). Empty means auto-detect.',
  },

  // ---- security ----------------------------------------------------------
  {
    key: 'security.strictHostKey',
    kind: 'boolean',
    group: 'security',
    default: false,
    // Off by default. Turning it on means an unrecognized key change stops the
    // connection, and a false positive (rebuilt lab box, re-imaged CI host) is
    // the kind of thing that must never happen to someone who did not ask for it.
    storage: { kind: 'localStorage', key: 'wrolp-strict-host-key' },
    describe:
      'Refuse an SSH connection when the server presents a different host key than the one recorded for that connection. Off means a change is only reported.',
  },
  {
    key: 'security.consoleClipboardSync',
    kind: 'boolean',
    group: 'security',
    default: true,
    // Pushed into AppState on mount and on every change (see App.tsx) — the
    // VNC / SPICE sessions live in Rust and cannot read localStorage.
    // Deliberately in `security` rather than `ui`: this is the switch that
    // keeps host clipboard text inside the machine, so the AI bridge must not
    // flip it.
    storage: { kind: 'localStorage', key: 'wrolp-console-clipboard-sync' },
    describe:
      'Sync the clipboard between this machine and the remote consoles (VNC and SPICE) in both directions: host copies are pushed to the server and server copies land on the host clipboard. Off stops all automatic clipboard traffic between this machine and both console types; explicit paste buttons keep working.',
  },
  {
    key: 'security.consoleClipboardIn',
    kind: 'boolean',
    group: 'security',
    default: true,
    // Direction half of `security.consoleClipboardSync`; the master switch
    // still gates both. Pushed to AppState like the other console switches.
    storage: { kind: 'localStorage', key: 'wrolp-console-clipboard-in' },
    describe:
      'Allow the remote console’s clipboard to be written to this machine (remote → host). Only effective while the master console clipboard switch is on.',
  },
  {
    key: 'security.consoleClipboardOut',
    kind: 'boolean',
    group: 'security',
    default: true,
    storage: { kind: 'localStorage', key: 'wrolp-console-clipboard-out' },
    describe:
      'Allow this machine’s clipboard to be pushed to the remote console (host → remote). Only effective while the master console clipboard switch is on.',
  },
]

const BY_KEY = new Map(DEFS.map((d) => [d.key, d]))

export function listSettingDefs(): readonly SettingDef[] {
  return DEFS
}

export function getSettingDef(key: string): SettingDef | undefined {
  return BY_KEY.get(key)
}

/// The groups the AI appearance bridge may write. `security` is missing on
/// purpose: an assistant that could turn strict host key checking off would hold
/// the one switch that decides whether a server identity change stops you. Keep
/// it out of this list and `sanitizeAiAppearanceConfig` can never accept it back,
/// whatever is in localStorage.
export const SETTING_GROUPS: readonly SettingGroup[] = ['theme', 'terminal', 'highlight', 'ui']

// ---------------------------------------------------------------------------
// Generic storage
// ---------------------------------------------------------------------------

function lsGet(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function lsSet(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch {
    // storage unavailable — keep running with the in-memory/library state
  }
}

function encode(def: SettingDef, value: unknown): string {
  if (def.kind === 'boolean') return value ? '1' : '0'
  return String(value)
}

function decode(def: SettingDef, raw: string): unknown {
  if (def.kind === 'number') {
    const n = Number(raw)
    return Number.isFinite(n) ? n : def.default
  }
  if (def.kind === 'boolean') return raw === '1'
  return raw
}

function readValue(def: SettingDef): unknown {
  if (def.read) return def.read()
  if (def.storage.kind === 'memory' || !def.storage.key) return def.default
  const raw = lsGet(def.storage.key)
  return raw === null ? def.default : decode(def, raw)
}

function writeValue(def: SettingDef, value: unknown): void {
  if (def.write) {
    def.write(value)
    return
  }
  if (def.storage.kind === 'memory' || !def.storage.key) return
  lsSet(def.storage.key, encode(def, value))
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

type Validated = { ok: true; value: unknown } | { ok: false; error: string }

/** Validate a raw value against a definition. Never throws. */
export function validateSettingValue(def: SettingDef, raw: unknown): Validated {
  switch (def.kind) {
    case 'enum': {
      if (typeof raw !== 'string') return { ok: false, error: `"${def.key}" must be a string` }
      if (!def.values || !def.values.includes(raw)) {
        return {
          ok: false,
          error: `"${def.key}": invalid value "${raw}" (allowed: ${(def.values ?? []).join(', ')})`,
        }
      }
      return { ok: true, value: raw }
    }
    case 'color': {
      if (typeof raw !== 'string') {
        return {
          ok: false,
          error: `"${def.key}": invalid colour "${String(raw)}" (use hex, e.g. #aabbcc)`,
        }
      }
      // A `color` def may whitelist a non-hex keyword alongside the colours — the
      // accent's `'default'` (restore the theme table). Checked here rather than
      // in `write`, because `applySettingChanges` validates every key before
      // writing any, and moving this into the writer would break that
      // all-or-nothing guarantee.
      if (def.values?.includes(raw)) return { ok: true, value: raw }
      if (!HEX_RE.test(raw)) {
        return {
          ok: false,
          error: `"${def.key}": invalid colour "${raw}" (use hex, e.g. #aabbcc${
            def.values?.length ? `, or one of: ${def.values.join(', ')}` : ''
          })`,
        }
      }
      return { ok: true, value: raw.toLowerCase() }
    }
    case 'number': {
      const n = typeof raw === 'number' ? raw : Number(raw)
      if (!Number.isFinite(n)) return { ok: false, error: `"${def.key}" must be a number` }
      if (def.min != null && n < def.min) {
        return { ok: false, error: `"${def.key}": ${n} is below the minimum ${def.min}` }
      }
      if (def.max != null && n > def.max) {
        return { ok: false, error: `"${def.key}": ${n} is above the maximum ${def.max}` }
      }
      return { ok: true, value: n }
    }
    case 'boolean': {
      if (typeof raw !== 'boolean')
        return { ok: false, error: `"${def.key}" must be true or false` }
      return { ok: true, value: raw }
    }
    case 'string': {
      if (typeof raw !== 'string') return { ok: false, error: `"${def.key}" must be a string` }
      if (raw.length > MAX_STRING_LEN) {
        return {
          ok: false,
          error: `"${def.key}": value too long (max ${MAX_STRING_LEN} characters)`,
        }
      }
      return { ok: true, value: raw }
    }
  }
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

export function toView(def: SettingDef, value?: unknown): SettingView {
  return {
    key: def.key,
    value: value === undefined ? readValue(def) : value,
    kind: def.kind,
    values: def.values,
    min: def.min,
    max: def.max,
    default: def.default,
    description: def.describe,
    group: def.group,
  }
}

export function readSetting(key: string): SettingView | null {
  const def = BY_KEY.get(key)
  return def ? toView(def) : null
}

/** One Home recency count, clamped to the registry's bounds. Corrupt storage or
 *  an out-of-range legacy value reads as the default, never as a broken list. */
export function readHomeRecentCount(key: HomeRecentCountKey): number {
  const def = BY_KEY.get(key)
  const n = Number(def ? readValue(def) : NaN)
  return Number.isFinite(n)
    ? Math.min(HOME_RECENT_COUNT.max, Math.max(HOME_RECENT_COUNT.min, Math.round(n)))
    : HOME_RECENT_COUNT.default
}

/** Which side the local Home list takes. An unknown stored value reads as the
 *  default (`local-first`), so a corrupt key can only ever restore the shipped order. */
export function readHomeRecentOrder(): HomeRecentOrder {
  const def = BY_KEY.get('ui.recentOrder')
  const raw = def ? String(readValue(def)) : ''
  return raw === 'remote-first' ? 'remote-first' : 'local-first'
}

/** Whether the tray icon is shown. Unknown / corrupt storage reads as the
 *  shipped default (`true`). */
export function readShowTray(): boolean {
  return readSetting('ui.showTray')?.value !== false
}

/** Whether the app checks for updates on startup. Unknown / corrupt storage
 *  reads as the shipped default (`true`). */
export function readAutoCheckUpdates(): boolean {
  return readSetting('ui.autoCheckUpdates')?.value !== false
}

/** Whether the remote consoles (VNC and SPICE) sync the clipboard. Unknown /
 *  corrupt storage reads as the shipped default (`true`). */
export function readConsoleClipboardSync(): boolean {
  return readSetting('security.consoleClipboardSync')?.value !== false
}

/** Remote → host direction of the console clipboard switch (default on). */
export function readConsoleClipboardIn(): boolean {
  return readSetting('security.consoleClipboardIn')?.value !== false
}

/** Host → remote direction of the console clipboard switch (default on). */
export function readConsoleClipboardOut(): boolean {
  return readSetting('security.consoleClipboardOut')?.value !== false
}

/** What the window close button does. An unknown / corrupt stored value reads
 *  as the default (`hide`), matching the pre-setting behaviour. */
export type WindowCloseAction = 'hide' | 'quit'
export function readWindowCloseAction(): WindowCloseAction {
  const def = BY_KEY.get('ui.windowCloseAction')
  const raw = def ? String(readValue(def)) : ''
  return raw === 'quit' ? 'quit' : 'hide'
}

/** Read all registered settings (or a validated subset of keys). */
export function readSettings(keys?: unknown): Record<string, SettingView> {
  const defs =
    Array.isArray(keys) && keys.length > 0
      ? (keys.map((k) => BY_KEY.get(String(k))).filter(Boolean) as SettingDef[])
      : DEFS
  const out: Record<string, SettingView> = {}
  for (const def of defs) out[def.key] = toView(def)
  return out
}

/** Terminal appearance bundle consumed by `Terminal.tsx` (single localStorage read path). */
export function getTerminalAppearance(): TerminalAppearance {
  const get = (key: string) => {
    const def = BY_KEY.get(key)!
    return readValue(def)
  }
  return {
    fontSize: Number(get('terminal.fontSize')) || 14,
    fontFamily: withNerdFontFallback(String(get('terminal.fontFamily'))),
    lineHeight: Number(get('terminal.lineHeight')) || 1,
    smoothScrollDuration: Number(get('terminal.smoothScroll')) || 0,
    scrollSensitivity: Number(get('terminal.scrollSensitivity')) || 1,
    cursorStyle: (get('terminal.cursorStyle') as TerminalCursorStyle) ?? 'block',
    cursorBlink: get('terminal.cursorBlink') !== false,
    lineNumbers: get('terminal.lineNumbers') === true,
    continuationSymbol: String(get('terminal.continuationSymbol') || 'arrow'),
  }
}

// ---------------------------------------------------------------------------
// Subscribe
// ---------------------------------------------------------------------------

type Listener = () => void
const listeners = new Set<Listener>()

export function subscribeAppSettings(fn: Listener): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

function notify(): void {
  for (const fn of [...listeners]) fn()
}

// ---------------------------------------------------------------------------
// Apply + undo snapshots
// ---------------------------------------------------------------------------

const HISTORY_KEY = 'wrolp-appearance-history'
export const APPEARANCE_HISTORY_MAX = 20

export interface ApplyResult {
  undoId: string
  applied: Record<string, unknown>
  previous: Record<string, unknown>
}

export class SettingError extends Error {}

/** Validate + apply a map of changes, recording one undo snapshot. Throws
 *  `SettingError` (readable) when any key/value is rejected — nothing is applied
 *  in that case (fail-fast, all-or-nothing). */
export function applySettingChanges(
  changes: Record<string, unknown>,
  source: 'ai' | 'user' = 'ai',
): ApplyResult {
  const keys = Object.keys(changes)
  if (keys.length === 0) throw new SettingError('No settings were provided.')
  if (keys.length > 30) throw new SettingError('Too many settings in one change (max 30).')

  const values: Record<string, unknown> = {}
  for (const key of keys) {
    const def = BY_KEY.get(key)
    if (!def) throw new SettingError(`Unknown setting key "${key}".`)
    const res = validateSettingValue(def, changes[key])
    if (!res.ok) throw new SettingError(res.error)
    values[key] = res.value
  }

  const previous: Record<string, unknown> = {}
  for (const key of keys) previous[key] = readValue(BY_KEY.get(key)!)
  for (const key of keys) writeValue(BY_KEY.get(key)!, values[key])
  notify()

  const snapshot: AppearanceSnapshot = {
    undoId: `ui-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    ts: Date.now(),
    source,
    changes: values,
    previous,
  }
  pushHistory(snapshot)
  return { undoId: snapshot.undoId, applied: values, previous }
}

function readHistory(): AppearanceSnapshot[] {
  try {
    const raw = lsGet(HISTORY_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (s): s is AppearanceSnapshot =>
        !!s && typeof s === 'object' && typeof s.undoId === 'string' && !!s.previous,
    )
  } catch {
    return []
  }
}

function writeHistory(list: AppearanceSnapshot[]): void {
  lsSet(HISTORY_KEY, JSON.stringify(list.slice(0, APPEARANCE_HISTORY_MAX)))
}

function pushHistory(snapshot: AppearanceSnapshot): void {
  writeHistory([snapshot, ...readHistory()].slice(0, APPEARANCE_HISTORY_MAX))
}

export function listAppearanceHistory(): AppearanceSnapshot[] {
  return readHistory()
}

/** Undo one snapshot by re-applying its `previous` values (unguarded: these are
 *  known-good values read back from the registry). */
export function undoAppearance(undoId: string): boolean {
  const list = readHistory()
  const snap = list.find((s) => s.undoId === undoId)
  if (!snap) return false
  for (const [key, value] of Object.entries(snap.previous)) {
    const def = BY_KEY.get(key)
    if (!def) continue
    const res = validateSettingValue(def, value)
    if (res.ok) writeValue(def, res.value)
  }
  notify()
  writeHistory(list.filter((s) => s.undoId !== undoId))
  return true
}

export function clearAppearanceHistory(): void {
  writeHistory([])
}
