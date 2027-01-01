import React, { useEffect, useRef, useCallback, useState, useLayoutEffect } from 'react'
import { Terminal } from '@xterm/xterm'
import type { ILink } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SerializeAddon } from '@xterm/addon-serialize'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { ansiThemeColors, xtermTheme } from '../lib/theme'
import { getTerminalTheme, subscribeTheme } from '../lib/themeStore'
import {
  applySettingChanges,
  getTerminalAppearance,
  readSetting,
  subscribeAppSettings,
} from '../lib/appSettings'
import { listen } from '@tauri-apps/api/event'
import '@xterm/xterm/css/xterm.css'
import {
  connect,
  sendInput,
  pollOutput,
  resizeTerminal,
  openLocalShell,
  openLocalDockerShell,
  openLocalKubectlShell,
  openLocalKubectlDebugShell,
  localSendInput,
  localResize,
  pollWorkingDir,
  fsListFiles,
  fsFileExists,
  listLocalDrives,
  connectSerial,
  serialSendInput,
  connectTelnet,
  telnetSendInput,
  connectBmc,
  bmcSendInput,
  fetchCommandUsage,
  modemCancel,
  modemStatus,
  modemSetPrefs,
  modemStartReceive,
  modemStartSend,
} from '../commands'
import { open as openDialog } from '@tauri-apps/plugin-dialog'
import { getModemPrefs, subscribeModemPrefs } from '../lib/modemPrefs'
import { Icon } from './Icon'
import { useI18n } from '../i18n'
import { useShortcutLabel } from '../hooks/useShortcuts'
import { stripAnsi, highlightTableText, outputHasColor } from '../lib/termHighlight'
import { highlightStore } from '../lib/highlightStore'
import type { HighlightConfig } from '../lib/highlightRules'
import {
  isPosixLocalShell,
  isPosixSession,
  isWslShell,
  loadPasteGuard,
  pasteLineCount,
  pastePreview,
  planPaste,
  sanitizePasteText,
  toQuotedInsert,
} from '../lib/pasteGuard'
import type { SessionKind } from '../lib/pasteGuard'
import { PasteConfirmDialog } from './PasteConfirmDialog'
import {
  detectLsCommand,
  parseLsBlock,
  extractCwdFromPrompt,
  resolveCdTarget,
} from '../lib/lsParse'
import type { LsEntry } from '../lib/lsParse'
import { detectTableCommand } from '../lib/tableOutput'
import type { AiTermMark, CommandUsageDto, FileEntry, K8sExecTarget, TargetRef } from '../types'
import {
  activeTerminalByTab,
  latestTerminalByTab,
  scrollbackCache,
  replayScrollback,
  registerSerialize,
  unregisterSerialize,
  registerPaste,
  unregisterPaste,
  registerExpectEcho,
  unregisterExpectEcho,
  markInputEcho,
} from './terminal/registry'
import type { CaptureState } from './terminal/capture'
import {
  clearCaptureTimers,
  feedCapture,
  ensureHighlightLanguagesPreloaded,
} from './terminal/capture'
import {
  AI_CMD_FG,
  AI_OUTPUT_FG,
  ANSI_RESET,
  AI_MARK_TIMEOUT_MS,
  truncateCmd,
} from './terminal/aiMark'
import type { AiMarkState } from './terminal/aiMark'
import { colorizeChunk, colorizeOutputChunk } from './terminal/aiMark'
import { AnsiHighlighter, HL_MAX_CHUNK } from './terminal/highlightStream'
// Delay before flushing a held-back trailing token fragment when output goes
// quiet. Must stay comfortably above the 100ms output-poll cadence below, or
// the flush fires between two polls and colorizes a half-received token.
const HL_FLUSH_DELAY_MS = 300

/**
 * Start the PTY behind a local tab: this machine's own shell, or a container's shell
 * when the tab was opened from the local Docker group (`dockerContainer` set). Both
 * register as a local shell, so input / resize / close / polling are identical after
 * this point.
 */
function openLocalPty(
  tabId: number,
  container: string | null | undefined,
  kubectlExec: K8sExecTarget | null | undefined,
  shellType: string | undefined,
  cwd: string | undefined,
  distro: string | undefined,
  reuseExisting: boolean,
  cols: number,
  rows: number,
): Promise<void> {
  if (kubectlExec) {
    return kubectlExec.debug
      ? openLocalKubectlDebugShell(tabId, kubectlExec, reuseExisting, cols, rows)
      : openLocalKubectlShell(tabId, kubectlExec, reuseExisting, cols, rows)
  }
  return container
    ? openLocalDockerShell(tabId, container, reuseExisting, cols, rows)
    : openLocalShell(tabId, shellType, cwd, reuseExisting, cols, rows, distro)
}
// An inline TUI that uses neither the alternate buffer nor mouse tracking (e.g.
// Qoder CLI) is invisible to `isApplicationScreen`, so the highlighter would run
// on it and corrupt its frames (BUGS.md B46 ④): its cross-chunk holdback delays
// bytes past the app's line-erase (leaving stale rows / duplicated group markers)
// and orphans split escapes (leaving raw SGR params like `72;71;67m` on screen).
// `CURSOR_REPOSITION` / `VERTICAL_MOVE` (see promptLine.ts) are the tells; the
// local ConPTY case is why there are two of them.
// A frame can span several poll chunks; keep bypassing the highlighter briefly
// after the last reposition byte so the frame's continuation chunks (which may
// carry no move) are passed through untouched too. Above the 100ms poll cadence and
// the 300ms flush delay, short enough to resume highlighting promptly on a shell.
const APP_FRAME_HOLD_MS = 600
// How long a submitted line may be waiting to be repainted after the shell redraws
// it (powerlevel10k's transient prompt). Long enough for the redraw to arrive on a
// slow link, short enough that a stale row is never addressed after a scroll.
const SUBMIT_REPAINT_HOLD_MS = 1500
// An empty Enter waiting for its next prompt is coalesced only while the shell is
// plausibly still answering; past this the guard lets a fresh Enter through even
// if the response prompt was never recognised (unusual PS1, echo disabled).
const EMPTY_SUBMIT_EXPIRE_MS = 10_000
import {
  LS_CAPTURE_TIMEOUT_MS,
  LS_MAX_BYTES,
  extractLsTargetArg,
  resolveLsBaseDir,
  expandTilde,
  isNestedSessionEntry,
  parseDockerExecContainer,
  isNestedSessionExit,
} from './terminal/lsCapture'
import type { LsCaptureState, LsClickableEntry, LsLinkCandidate } from './terminal/lsCapture'
import { pickLsLinkEntry, resolveLsEntryPath, parseMvMove, type MvMove } from './terminal/lsCapture'
import { fixLowContrastSgr } from './terminal/sgrContrast'
import { resolveLsFsTarget } from './terminal/lsFsTarget'
import { createCwdQueryStripper } from './terminal/cwdQuery'
import type { CwdQueryStripper } from './terminal/cwdQuery'
import { computeRowLabels, continuationGlyph, lineNumberDigits } from './terminal/lineNumbers'
import {
  getCurrentCommandLine,
  readSubmittedLine,
  repaintSubmittedRow,
  renderedPromptHead,
  splitPromptCommand,
  highlightCurrentCommandLine,
  getInputLineAtCursorEnd,
  getPendingInputText,
  commitSubmittedCommands,
  isPagerPrompt,
  isApplicationScreen,
  isInteractiveQuestion,
  looksLikeInteractivePrompt,
  getInputTextBeforeCaret,
  CURSOR_REPOSITION,
  VERTICAL_MOVE,
} from './terminal/promptLine'
import { commandHighlighter } from './terminal/langHighlight'
import type { TableCaptureState } from './terminal/tableCapture'
import { feedTable } from './terminal/tableCapture'
import type { CdCandidate, CdShellKind } from './terminal/cdSuggest'
import {
  CD_DEBOUNCE_MS,
  CdListCache,
  CompletionFetchCooldown,
  applyKeystroke,
  buildCdCandidates,
  cdCacheKey,
  cdCommandFor,
  clearLineBytes,
  isFetchTimeout,
  isHistoryRecall,
  parseCdInput,
  planCdAccept,
  projectInputLine,
  splitCdArg,
  unechoedTail,
  withFetchTimeout,
} from './terminal/cdSuggest'
import { KeyInterceptRouter } from './terminal/keyIntercept'
import { isDismissKey, matchShortcut } from '../lib/keybindings'
import { CdSuggestPanel } from './terminal/CdSuggestPanel'
import type { CdSuggestAnchor } from './terminal/CdSuggestPanel'
import { GhostSuggestPanel } from './terminal/GhostSuggestPanel'
import { UsageCardPanel, type UsageCardTarget } from './terminal/UsageCardPanel'
import { matchArgCandidates, resolveUsageTarget, type UsageBook } from './terminal/commandUsage'
import type { GhostAcceptMode, GhostCandidate } from './terminal/ghostComplete'
import {
  ghostMatches,
  ghostRemainder,
  GHOST_LIST_ALL_ROWS,
  GHOST_MAX_ROWS,
  planGhostAccept,
} from './terminal/ghostComplete'
import type { TerminalComponentProps } from './terminal/types'

export {
  focusTerminal,
  getTerminalInputText,
  pasteToTerminal,
  markInputEcho,
} from './terminal/registry'

/** Give an HTML overlay that sits on the grid (the line-number gutter, the ghost
 *  completion) the terminal's own font, so its metrics match the terminal cells and
 *  it looks like part of the terminal. Called on mount and whenever the appearance
 *  registry pushes a font change (never per frame — it reads localStorage). */
function applyTerminalFont(el: HTMLElement | null): void {
  if (!el) return
  const a = getTerminalAppearance()
  el.style.fontFamily = a.fontFamily
  el.style.fontSize = `${a.fontSize}px`
}

/** Live state of the `cd` directory dropdown (plan §2/§4.1). */
interface CdSuggestState {
  /** The projected input line (`cd <arg>`) — NOT necessarily what the buffer shows. */
  line: string
  /** Directory the candidates were listed from; null ⇒ nothing to list. */
  base: string | null
  /** Filter prefix (last path segment). */
  prefix: string
  items: CdCandidate[]
  /**
   * Highlighted row, or -1 for "the user has not picked anything yet". The panel
   * opens with nothing highlighted, so a reflexive Enter runs the typed
   * `cd <arg>` instead of silently taking row 0.
   */
  active: number
  omitted: number
  loading: boolean
  /** The listing was abandoned because the response timed out. */
  canceled: boolean
  anchor: CdSuggestAnchor
}

/** Live state of the ghost command completion. */
interface GhostState {
  /** The projected input line the candidates were matched against. */
  line: string
  /** Ranked matches, best first — the first one is what the grey tail shows. */
  items: GhostCandidate[]
  /** Matches the cap left out, so the panel can say "还有 N 条" honestly. */
  hidden: number
  /** How many rows the current cap allows: `Alt`+`/` widens it, typing narrows the set. */
  limit: number
  /** Highlighted row; also which one → applies. */
  active: number
  /** `Alt`+`/` opened the candidate list. While it is closed the completion takes no
   *  key at all, so a plain history search with ↑ is never disturbed. */
  open: boolean
  anchor: CdSuggestAnchor & { maxW: number; cellW: number }
  /** Absolute buffer row the caret was on when the tail was placed — the accept
   *  carries it over so a half-flushed repaint cannot be mistaken for a new line. */
  row: number
}

/** Live state of the command usage card (`Alt`+`Shift`+`/`, i.e. Alt+?). */
interface UsageCardState {
  target: UsageCardTarget
  result: CommandUsageDto | null
  loading: boolean
  error: string | null
  anchor: CdSuggestAnchor
}

export const TerminalComponent: React.FC<TerminalComponentProps> = ({
  tabId,
  isActive,
  isFocused,
  isVisible = true,
  shellView,
  reconnectTrigger,
  connectConfig,
  autoConnect,
  attachOnly = false,
  maxScrollback,
  onStatusChange,
  tailRoomOverride,
  onSetTailRoom,
  lineNumbersOverride,
  onSetLineNumbers,
  onSizeChange,
  onCommandSubmitted,
  commandPool,
  commandUsage,
  deviceFingerprint,
  onAskAi,
  onAddCommandSnippet,
  onOpenFile,
  onCwdChange,
  isLocal,
  isSerial,
  isTelnet,
  isBmc,
  dockerContainer,
  kubectlExec,
  localCwd,
  localShellType,
  localDistro,
  onNotify,
}) => {
  const { t } = useI18n()
  // The grey-tail hint quotes the combo from the shortcut table, so a rebind
  // (Settings → Shortcuts) moves the hint with it.
  const ghostListKeys = useShortcutLabel('openCompletionList')
  const clearInputKeys = useShortcutLabel('clearInput')
  const containerRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  /** Serializes this instance's screen for the float-window hand-over. */
  const serializeRef = useRef<(() => string) | null>(null)
  // True until cleanup runs. Guards the deferred connect/poll timers from firing
  // on a disposed xterm instance after the pane closes (they can't all be
  // tracked by id, so a mount check is the reliable gate).
  const mountedRef = useRef(true)
  const isActiveRef = useRef(isActive)
  const isFocusedRef = useRef(!!isFocused)
  // Whether this terminal's workspace is currently on screen. A hidden
  // workspace keeps its component mounted (so scrollback survives), but its
  // poll loop must not keep hammering the backend for output nobody can see.
  const isVisibleRef = useRef(isVisible)
  const tabIdRef = useRef(tabId)
  const connectConfigRef = useRef(connectConfig)
  const onStatusChangeRef = useRef(onStatusChange)
  const onSizeChangeRef = useRef(onSizeChange)
  const onCommandSubmittedRef = useRef(onCommandSubmitted)
  const onOpenFileRef = useRef(onOpenFile)
  const onNotifyRef = useRef(onNotify)
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  // Single-poll-loop state (see startPolling): at most one `poll_output` round is
  // in flight, and a tick that arrives meanwhile only asks for one catch-up pull.
  const pollInFlightRef = useRef(false)
  const pollPendingRef = useRef(false)
  // Set when `connection-closed` arrives: one more round drains the session's
  // closing/failure text before the loop stops for good.
  const pollCloseDrainRef = useRef(false)
  const pollFailuresRef = useRef(0)
  const pollErrorNotifiedRef = useRef(false)
  // Assigned by the mount effect, called from the reconnect effect and from
  // focus/visibility changes so every path shares one loop.
  const startPollingRef = useRef<() => void>(() => {})
  // Keystroke echo flush. Routed through the SAME single-flight poll as the
  // interval loop: a second concurrent `poll_output` can resolve out of order and
  // interleave chunks in xterm. Assigned by the mount effect.
  const flushPollRef = useRef<() => void>(() => {})

  // rAF retry counter for the initial fit-wait loop (capped to avoid a 60 fps
  // spin when a pane stays 0-sized, e.g. hidden behind a file editor overlay).
  const layoutWaitFrames = useRef(0)
  const hasRun = useRef(false)
  const reconnectTriggerRef = useRef(reconnectTrigger ?? 0)
  const localShellTypeRef = useRef(localShellType)
  const localDistroRef = useRef(localDistro)
  // Tracks the CURRENT working directory for `ls` link resolution. For local
  // shells the backend's `LocalShell.cwd` is only the startup dir (never updated
  // on `cd`); for SSH the prompt only shows a *relative* basename (e.g. "lac724"
  // for `[root@host lac724]#`). We keep the real (absolute) cwd by querying the
  // shell's actual directory (see fetchRemoteCwd) and by following `cd` commands.
  const cwdRef = useRef<string | null>(localCwd ?? null)
  // Recent `mv` destinations (B22). An `ls` listing stays clickable after the
  // move; when its captured path is gone, these let the click follow the file.
  const mvMovesRef = useRef<MvMove[]>([])
  // Depth of nested interactive sessions (docker exec shell / nested interactive
  // ssh). Inside one, the tracked cwd and any hidden `pwd` query describe the
  // OUTER shell, not the session shown on screen — so `ls` link bases must come
  // from the prompt alone (see startLsCaptureIfMatch).
  const nestedDepthRef = useRef(0)
  // Container/remote-shell cwd while nested (docker exec / nested ssh). Unlike
  // `cwdRef` this describes the INNER shell; caching it means `ls` does not have
  // to inject a hidden `pwd` query on every single listing (B60).
  const nestedCwdRef = useRef<string | null>(null)
  // Non-null when this session was opened as a `docker exec` shell from the
  // Docker sidebar (the docker exec itself is sent programmatically, so the
  // Enter-handler nested tracking never fires — see prop docs).
  const dockerContainerRef = useRef<string | null>(dockerContainer)
  dockerContainerRef.current = dockerContainer
  // Non-null when this local tab is a `kubectl exec -it` shell. Like the Docker
  // flag, it makes nested-session heuristics treat the shell as inside another host.
  const kubectlExecRef = useRef<K8sExecTarget | null>(kubectlExec ?? null)
  kubectlExecRef.current = kubectlExec ?? null
  // Both spawn-time shells run *inside* another host, so the tracked host cwd and
  // `pwd` describe the outer machine. (Only the nested-session heuristics read this;
  // container file access still keys off `dockerContainerRef` alone.)
  const nestedShellRef = useRef(false)
  nestedShellRef.current = dockerContainerRef.current != null || kubectlExecRef.current != null
  // Wrapper that keeps cwdRef in sync AND notifies the parent (so the FilePanel
  // shell-sync follows the real directory instead of $HOME from poll_working_dir).
  const onCwdChangeRef = useRef(onCwdChange)
  onCwdChangeRef.current = onCwdChange
  const setCwd = useCallback((path: string | null) => {
    cwdRef.current = path
    onCwdChangeRef.current?.(path)
  }, [])
  // Every directory change (a typed `cd`, an `ls` link click) is applied through
  // ONE ordered chain. Adopting a target needs an async `fsFileExists` check over
  // SFTP — and each check opens its own SSH connection — while a *relative* `cd`
  // target is resolved from the tracked value. Run in parallel, a burst of
  // quickly typed `cd`s all resolved against the same stale cwd, and whichever
  // check finished last won: the tracked directory stalled several levels behind
  // the shell (e.g. after `cd ..` + `cd /etc/rancher` it still held
  // `/opt/k3s/prod-k3s/build/app-ws`), and every `ls` link then resolved
  // against that stale base — clicking `org` inside
  // `/opt/k3s/.../app-ws` produced `/opt/org`, and a file in
  // `/etc/rancher/k3s` was `cd`-ed as `/opt/.../app-ws/k3s.yaml`.
  // Serializing makes the last command win; `ls` captures join the chain before
  // computing their base (see startLsCaptureIfMatch), so a listing submitted in
  // the middle of a burst still gets the right directory.
  const cwdTrackRef = useRef<Promise<void>>(Promise.resolve())
  const queueCwdChange = (task: () => Promise<void> | void) => {
    cwdTrackRef.current = cwdTrackRef.current.then(task).catch(() => {})
  }
  // Cache of the SSH session's $HOME, fetched from poll_working_dir so a leading
  // `~` (from the prompt or `ls -l ~/docs`) can be expanded to an absolute path
  // (SFTP doesn't expand `~`, and the backend `expand_tilde` uses the *local*
  // machine's home, not the remote one).
  const homeRef = useRef<string | null>(null)
  // Most recent prompt-derived cwd (a bare basename on default shells, e.g.
  // "lac724" for `[root@host lac724]#`). Fallback only when we have no better cwd.
  const promptCwdRef = useRef<string | null>(null)
  // --- Hidden shell `pwd` query (SSH) ---------------------------------------
  // The prompt only shows a relative basename and `poll_working_dir` runs `pwd`
  // in a *fresh* exec channel (which starts in $HOME, NOT the shell's cwd), so
  // neither can tell us the real directory. The only reliable source is the
  // interactive shell itself. We send a marker-wrapped `pwd`, capture the result
  // from the output stream, and strip the echo+result from the terminal so the
  // user never sees it. The strip itself lives in ./terminal/cwdQuery.ts: it has
  // to survive chunk boundaries and the shell's own line wrapping (a per-chunk
  // marker regex leaked half the echoed command to the screen).
  const cwdQueryRef = useRef<CwdQueryStripper | null>(null)
  cwdQueryRef.current ??= createCwdQueryStripper()
  const cwdQuery = cwdQueryRef.current
  // Single in-flight cwd query. Only the latest query is ever honored — starting
  // a new one cancels the previous (stale) one so a late `pwd` result can never
  // clobber a newer, correctly-tracked working directory (e.g. the connect-time
  // seed resolving after the user has already `cd`'d somewhere else).
  const cwdQueryPendingRef = useRef<{
    resolve: (v: string | null) => void
    timer: ReturnType<typeof setTimeout> | null
  } | null>(null)
  // Strip our hidden `pwd` query from a chunk, resolving the pending cwd promise
  // with the captured path. Returns the cleaned chunk (may be empty).
  const stripCwdQuery = (chunk: string): string => {
    const { text, path } = cwdQuery.strip(chunk)
    if (path && cwdQueryPendingRef.current) {
      const pending = cwdQueryPendingRef.current
      cwdQueryPendingRef.current = null
      if (pending.timer) clearTimeout(pending.timer)
      pending.resolve(path)
      // Query answered: stop holding ambiguous prefixes, and put anything the attempt
      // still had in hand (e.g. a `_` typed while it was in flight) out with this chunk.
      return text + cwdQuery.disarm()
    }
    return text
  }
  // Holding a partial prefix is only safe while the query is actually in flight — a
  // typed `_` is exactly the first character of the marker. Disarming is not enough on
  // its own though: inside that window a keystroke can still be held, and a held
  // character is invisible until more output arrives (the very bug this guards). So
  // anything the strip is still holding is handed back once output goes quiet.
  const CWD_HOLD_FLUSH_MS = 300 // comfortably above the 100ms output-poll cadence
  const cwdFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  /** Put released text on screen through the highlighter but *around* the stripper —
   *  feeding it back in would let the same prefix be held all over again. */
  const writeReleasedCwd = (text: string) => {
    const term = termRef.current
    if (!term || !text) return
    const hl = highlighterRef.current
    if (hl && hlEnabledRef.current && text.length <= HL_MAX_CHUNK) {
      term.write(hl.push(text), () => {
        if (shellReadyRef.current) recolorLiveLine()
      })
      scheduleHlFlush()
      return
    }
    term.write(text)
  }
  const flushHeldCwd = () => {
    if (cwdFlushTimerRef.current) {
      clearTimeout(cwdFlushTimerRef.current)
      cwdFlushTimerRef.current = null
    }
    const held = cwdQuery.release()
    if (held) writeReleasedCwd(held)
  }
  const scheduleCwdFlush = () => {
    if (cwdFlushTimerRef.current) clearTimeout(cwdFlushTimerRef.current)
    cwdFlushTimerRef.current = setTimeout(flushHeldCwd, CWD_HOLD_FLUSH_MS)
  }
  // Ask the interactive shell for its real absolute cwd. Resolves with the path
  // (or null on timeout/error). The query output is stripped by stripCwdQuery.
  const fetchRemoteCwd = (): Promise<string | null> => {
    // Telnet has no shell-side query path. A plain local shell tracks its cwd from
    // `cd` already; a LOCAL `docker exec` / `kubectl exec` PTY does not — the
    // container's prompt may carry no path at all (starship prints it on another
    // row), and the local shell's own bookkeeping never learns the inner cwd. That
    // shell gets the same hidden query SSH uses, sent through its own PTY.
    if (isTelnet || isBmc || (isLocal && !nestedShellRef.current)) return Promise.resolve(null)
    // Cancel any in-flight query so a stale result can't clobber a newer cwd.
    if (cwdQueryPendingRef.current) {
      const old = cwdQueryPendingRef.current
      cwdQueryPendingRef.current = null
      if (old.timer) clearTimeout(old.timer)
      old.resolve(null)
      // The abandoned attempt may be holding part of the user's own typing; hand it
      // back before the new query takes over the stream.
      const held = cwdQuery.disarm()
      if (held) writeReleasedCwd(held)
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (cwdQueryPendingRef.current && cwdQueryPendingRef.current.resolve === resolve) {
          cwdQueryPendingRef.current = null
        }
        // Gave up on the result: nothing may stay held for the query that never came.
        const held = cwdQuery.disarm()
        if (held) writeReleasedCwd(held)
        resolve(null)
      }, 4000)
      cwdQueryPendingRef.current = { resolve, timer }
      // Until the result (or the timeout) the echo and the result line may arrive split
      // across chunks, so the stripper is allowed to hold a partial prefix.
      cwdQuery.arm()
      // Defer the injection by one macrotask. Callers run inside onData's Enter
      // handler, i.e. BEFORE the user's own `\r` is written to the pty; sending
      // now would put the query ahead of that newline in the input stream, so the
      // shell would run `ls` + `echo …` as a single line (`lsecho …` — and `cd /`
      // + `echo …` as a `cd` with too many arguments). A macrotask lets the
      // newline go first, so the query lands as its own line at the next prompt.
      setTimeout(() => {
        const line = `${cwdQuery.command}\r`
        if (isLocal) localSendInput(tabIdRef.current, line).catch(() => {})
        else sendInput(tabIdRef.current, line)
      }, 0)
    })
  }
  // Seed the best-known remote cwd right after connecting: a configured startup
  // directory is authoritative (the backend `cd`s into it before handing over
  // the interactive shell). Otherwise use `poll_working_dir`, which opens a fresh
  // exec channel — at connect time that channel starts in the user's $HOME, the
  // same place the interactive shell starts, so it gives a reliable initial cwd
  // without injecting anything into the terminal stream and racing user input.
  const seedInitialRemoteCwd = () => {
    if (isLocal) return
    const sd = connectConfigRef.current?.startupDir
    if (sd) {
      setCwd(sd)
      return
    }
    pollWorkingDir(tabIdRef.current)
      .then((real) => {
        if (real && cwdRef.current == null) setCwd(real)
      })
      .catch(() => {})
  }
  // Best-known remote cwd when no `cd`-tracked absolute path exists yet. A
  // configured startup directory is authoritative (the shell `cd`s into it on
  // connect). Otherwise fall back to the (relative) prompt name — never guess
  // by prepending $HOME, since the dir need not live under $HOME.
  const seedRemoteCwd = (prompt: string | null): string | null => {
    const sd = connectConfigRef.current?.startupDir
    if (sd) return sd
    return prompt ?? null
  }
  const resizeObserverRef = useRef<ResizeObserver | null>(null)
  // B16: last successfully-sent geometry, used to skip redundant resize sends.
  const lastColsRef = useRef(0)
  const lastRowsRef = useRef(0)
  // Guards sendResize until the backend shell is registered (otherwise ResizeObserver
  // fires before openLocalShell resolves, producing "local_resize: Local shell not found").
  const connectedRef = useRef(false)
  // Set when a `connection-closed` event arrives for this tab. `connect` resolves
  // before the handshake finishes, and a failed one emits this event immediately
  // afterwards — possibly before the promise's `.then()` runs. Without this flag
  // that `.then()` would flip the tab the event just marked disconnected back to
  // "connected", leaving a green dot, an enabled prompt and a polling loop behind.
  const closedDuringConnectRef = useRef(false)
  // `pending` snapshots how much text sits on the shell's input line when the
  // menu opens, so "Clear input" can be disabled when there is nothing to clear.
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; pending: string } | null>(null)
  const ctxMenuRef = useRef<HTMLDivElement | null>(null)
  // Tail room: blank scrollable space below the last line, like the editor's
  // `scrollBeyondLastLine`. The per-terminal override is owned by the pane — its status
  // bar is the switch — and arrives as a prop; `null` means "follow the global setting"
  // (pane-scoped state, deliberately not persisted: reconnecting falls back to global).
  const [tailRoomGlobal, setTailRoomGlobal] = useState(
    () => readSetting('terminal.tailRoom')?.value === true,
  )
  const tailRoomOn = tailRoomOverride ?? tailRoomGlobal
  // Read by `syncTailRoom` (inside the init effect, so it can't capture the state) and
  // by the effect that re-applies it whenever the value changes.
  const tailRoomRef = useRef(false)
  const tailRoomSyncRef = useRef<() => void>(() => {})
  // How far `.xterm-screen` is currently shifted up (0 when the room is off) — the link
  // tooltip anchors with `getBoundingClientRect()` and has to subtract it.
  const tailRoomShiftRef = useRef(0)
  // Where the user parked the view: px past the buffer bottom (0 = at the buffer bottom,
  // i.e. a plain terminal that follows its output). xterm re-pins `scrollTop` to the
  // buffer bottom on *every* write while `ydisp` sits at the bottom — which is exactly
  // where the room lives — so the offset is held by us and restored after such a re-pin.
  // Without that, any output (a Windows local shell repaints on every keystroke) yanked
  // the view back to the bottom and the room was effectively unusable.
  const tailRoomOffsetRef = useRef(0)
  // Timestamp of the last *scroll gesture* (wheel, xterm's Shift+Page/arrow keys, dragging
  // our overlay scrollbar). A scroll event alone cannot tell "the user moved back down"
  // from "xterm re-pinned the view on a write", hence this window.
  const tailRoomUserScrollAtRef = useRef(0)
  // Line numbers (the left gutter): the same override model as the tail room — the
  // pane's status bar owns the per-terminal value, `null` = follow the global setting.
  const [lnGlobal, setLnGlobal] = useState(() => getTerminalAppearance().lineNumbers)
  const lineNumbersOn = lineNumbersOverride ?? lnGlobal
  // Read by `syncGutter` (inside the init effect, so it can't capture the state) and by
  // the effect that re-applies it whenever the value changes.
  const lnRef = useRef(false)
  const lnSyncRef = useRef<() => void>(() => {})
  const rootRef = useRef<HTMLDivElement | null>(null)
  const gutterRef = useRef<HTMLDivElement | null>(null)
  const gutterRowsRef = useRef<HTMLDivElement | null>(null)
  // Label rows the gutter renders (= `term.rows`). React state because the row list is
  // rendered declaratively; `lnRowsRef` mirrors it for the sync path.
  const [lnRows, setLnRows] = useState(0)
  const lnRowsRef = useRef(0)
  // Gutter width (digits, grow-only) and row height (px, = xterm's cell height). Both are
  // pushed to the root as CSS custom properties so the styling stays in the stylesheet.
  const lnDigitsRef = useRef(0)
  const lnRowHRef = useRef(0)
  // What a wrapped line's continuation rows draw (`terminal.continuationSymbol` → glyph;
  // an empty string = off). Read once + on every appearance change, never per frame.
  const [lnSymbol, setLnSymbol] = useState(() =>
    continuationGlyph(getTerminalAppearance().continuationSymbol),
  )
  const lnSymbolRef = useRef(lnSymbol)
  // Clickable hover card shown over a clickable `ls`/`dir` entry, like VSCode's
  // terminal link tooltip ("Enter folder" / "Open file" + modifier hint). The
  // card itself is clickable and triggers the same action as the link. It is
  // anchored to the top-left of the entry name (not the mouse) and appears
  // after a short delay.
  const [linkTooltip, setLinkTooltip] = useState<{
    x: number
    y: number
    below?: boolean
    entry: LsClickableEntry
  } | null>(null)
  // Delay hiding the card after leaving the link, so the mouse can reach the
  // card and click it (the card floats above the link).
  const linkTooltipHideTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Whether the pointer is currently on the card. This is what makes the card
  // reachable: while it is true the link's `leave` must not schedule a hide at
  // all — that `leave` can arrive *after* the pointer is already on the card
  // (see `hideLinkCard`), and a timer alone then wipes it out from under the
  // cursor before the click lands.
  const pointerOnCardRef = useRef(false)
  // Delay showing the card until the mouse has rested on the link.
  const linkTooltipShowTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // The entry whose card is currently displayed (prevents re-arming the delay on
  // repeat hover callbacks for the same link).
  const linkTooltipEntryRef = useRef<LsClickableEntry | null>(null)
  // One place to take the card down. It has to clear the entry ref too: the
  // `hover` handler skips re-arming while that ref still names the entry, so a
  // card that hid without it would never come back for that same file.
  const hideLinkCard = () => {
    if (linkTooltipHideTimer.current) {
      clearTimeout(linkTooltipHideTimer.current)
      linkTooltipHideTimer.current = null
    }
    linkTooltipEntryRef.current = null
    setLinkTooltip(null)
  }

  // Compute the screen position of a link's top-left corner. `bufferRow` is the
  // 0-based buffer row and `col` the 0-based column where the link text starts.
  const computeLinkAnchor = (
    term: Terminal,
    bufferRow: number,
    col: number,
  ): { x: number; y: number; cellH: number } | null => {
    const rect = term.element?.getBoundingClientRect()
    if (!rect) return null
    const core = (
      term as unknown as {
        _core?: {
          _renderService?: { dimensions?: { css?: { cell?: { width: number; height: number } } } }
        }
      }
    )._core
    let cellW = core?._renderService?.dimensions?.css?.cell?.width
    let cellH = core?._renderService?.dimensions?.css?.cell?.height
    if (!cellW || !cellH) {
      cellW = rect.width / Math.max(1, term.cols)
      cellH = rect.height / Math.max(1, term.rows)
    }
    // `viewportY` (the top of what is on screen), NOT `baseY`: the latter is the top
    // of the *bottom* page and stays put while the view is scrolled back, so every
    // anchor landed `baseY - viewportY` rows above the row under the cursor.
    const rowInViewport = bufferRow - term.buffer.active.viewportY
    return {
      x: rect.left + col * cellW,
      // The content layer can be shifted up by the tail room — anchor on where it is.
      y: rect.top + rowInViewport * cellH - tailRoomShiftRef.current,
      cellH,
    }
  }

  // ---- custom overlay scrollbar (B13: terminal needs a visible scrollbar) ----
  const [scrollThumb, setScrollThumb] = useState({ h: 0, t: 0, show: false })
  // Keep the overlay scrollbar widened for the whole drag: the pointer routinely
  // strays outside the grab zone mid-drag, where CSS :hover alone would drop it.
  const [thumbDragging, setThumbDragging] = useState(false)
  const scrollThumbDragging = useRef(false)
  const scrollThumbDragY = useRef(0)
  const scrollThumbDragStart = useRef(0)
  const viewportRef = useRef<HTMLElement | null>(null)
  const scrollHideTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const scheduleScrollHide = useRef<() => void>(() => {})

  // ---- terminal output syntax highlighting (cat/head/tail) ----
  const captureRef = useRef<CaptureState | null>(null)

  const resetCapture = () => {
    const c = captureRef.current
    if (c) clearCaptureTimers(c)
    captureRef.current = null
  }

  // ---- clickable `ls` output (ls/ll/dir) ----
  const lsCaptureRef = useRef<LsCaptureState | null>(null)
  // Parsed ls entries keyed by absolute buffer row (0-based), consumed by the
  // link provider that is registered once per terminal. Multiple listings
  // accumulate here (a new `ls` does NOT clear the old ones) — entries from
  // older listings stay clickable as long as their rows remain in the buffer,
  // each carrying its own baseDir so a click resolves against the right dir.
  const lsEntriesRef = useRef<Map<number, LsClickableEntry[]>>(new Map())
  // Cache of `ls -F`/plain-`ls` dir-vs-file lookups, keyed by the listing's
  // base dir → (name → isDir). Plain `ls` entries are tagged `unknown` (the
  // output carries no type info), so on click we list the base dir once and
  // memoize the result to avoid re-listing on every click of the same listing.
  const lsDirCacheRef = useRef<Map<string, Map<string, boolean>>>(new Map())
  // After any completion-side fetch times out, skip further completion lookups
  // for 30s instead of piling up requests to a host that answers slowly
  // (whether due to the network or system load).
  const completionCooldownRef = useRef(new CompletionFetchCooldown())
  // Base directory of the listing currently being captured (set by
  // startLsCaptureIfMatch, consumed by finalizeLsCapture → setLsEntries to bind
  // onto each entry). Not read at click time — clicks use entry.baseDirPromise.
  const lsBaseDirPromiseRef = useRef<Promise<string | null> | null>(null)

  const clearLsLinks = () => {
    lsEntriesRef.current.clear()
    lsDirCacheRef.current.clear()
  }

  const resetLsCapture = () => {
    const c = lsCaptureRef.current
    if (c && c.timeout) clearTimeout(c.timeout)
    lsCaptureRef.current = null
    lsBaseDirPromiseRef.current = null
    // NOTE: do NOT clearLsLinks() here. A new `ls`/`ll`/`dir` must NOT wipe the
    // previous listing's clickable entries — they stay clickable while their
    // rows are still in the buffer (the link provider matches live line text,
    // so scrolled-off entries can't produce phantom links). Only the true
    // resets (clear / disconnect / reconnect / AI command / unmount) call
    // clearLsLinks().
  }

  const tableCaptureRef = useRef<TableCaptureState | null>(null)
  // True from the moment we send a keystroke until its echo has been recolored.
  // Gates the writeOutput recolor so we only recolor *typed* lines and never
  // unrelated program output that merely ends in a prompt-like token (e.g.
  // `echo "price is $10"`).
  const expectingEchoRef = useRef(false)
  // Telnet/Serial sessions start at a login prompt, and local shells may run
  // interactive programs (ssh host-key confirmation, sudo, password prompts...).
  // Live input coloring relies on shell-prompt heuristics that misidentify those
  // lines and corrupt the echoed first character. Stay disabled (Telnet/Serial
  // start disabled; local starts enabled) until a real shell prompt appears, or
  // while an interactive prompt is on screen.
  const shellReadyRef = useRef(!isTelnet && !isSerial && !isBmc)

  const resetTableCapture = () => {
    const c = tableCaptureRef.current
    if (c) {
      if (c.timeout) clearTimeout(c.timeout)
    }
    tableCaptureRef.current = null
  }

  // Recolor the line the user is currently typing, AFTER the shell has echoed the
  // keystroke into the buffer (so the newest character is colored too). Only runs
  // while we are awaiting an echo for a keystroke we just sent (expectingEchoRef),
  // so program output is never recolored as if it were a typed command.
  //
  // Must stay synchronous with the write callback. Coalescing it to the next
  // animation frame was tried and is wrong: the echo window can close in between
  // (the next chunk may be the submitted line's own `\r\n`), and the repaint then
  // lands on the NEW prompt row — an e2e (tail room) showed a typed character
  // disappearing from the input line.
  const recolorLiveLine = () => {
    const term = termRef.current
    if (!term) return
    if (!expectingEchoRef.current) return
    if (tableCaptureRef.current || captureRef.current || lsCaptureRef.current || aiMarkRef.current)
      return
    // Anywhere on the live input line counts, not only at its end: ← into the
    // middle of a command and typing there used to leave the whole line uncolored
    // (and disarmed the echo-await, so the next keystroke stayed plain too).
    // `highlightCurrentCommandLine` puts the caret back where it was after painting.
    const pending = getPendingInputText(term)
    if (pending === null) {
      // Not a live input line — program output, a pager or a TUI. Stop waiting for
      // an echo (it went somewhere else, e.g. a continuation prompt).
      expectingEchoRef.current = false
      return
    }
    if (!pending) {
      // Only a bare prompt is currently on screen (the echoed keystroke hasn't
      // arrived yet). Don't recolor yet and, crucially, DON'T reset expectingEcho:
      // the 100ms interval poll can fire before the echo and would otherwise
      // flip the flag, leaving the typed character uncolored when its echo lands.
      return
    }
    highlightCurrentCommandLine(term)
    // Stay armed: over a real link the echo of fast typing arrives in pieces, so
    // this write may hold only part of the newest command. Clearing here would
    // leave the later pieces uncolored until the NEXT keystroke re-arms the flag
    // (the reported "tail only highlights when you type again"). Each further echo
    // write re-runs the recolor idempotently and catches the line up. The flag is
    // released by Enter (`\r`/`\n` in writeOutput) or when the caret leaves the
    // input line (the `!at` branch above) — so command output is never recolored.
  }

  // Heuristics for Telnet/Serial login detection. We disable live input coloring
  // while the remote is showing login/password prompts, then enable it once a
  // real shell prompt appears. SSH/local sessions bypass this (shellReadyRef is
  // initialized to true).
  function looksLikeLoginPrompt(line: string): boolean {
    return /\b(?:login|user(?:name| name|-name)?|password|passwort|passcode|pin|passwd)\s*[:：]\s*$/i.test(
      line,
    )
  }
  function looksLikeShellPrompt(line: string): boolean {
    return /[$#%>❯]\s*$/.test(line.trimEnd())
  }

  // Start a table capture for known table commands (df/ps/free/ss/...). Only
  // one command runs at a time, so clears the print/ls captures first to avoid
  // double capture. (docker ps/images are excluded — handled by the multiline
  // block tokenizer instead.)
  const startTableCaptureIfMatch = (cmd: string, prompt: string) => {
    const spec = detectTableCommand(cmd)
    if (!spec) return
    resetTableCapture()
    resetCapture()
    resetLsCapture()
    lsDirCacheRef.current.clear()
    tableCaptureRef.current = {
      spec,
      prompt: prompt || '',
      partial: '',
      lineCount: 0,
      bytes: 0,
      done: false,
      timeout: null,
    }
  }

  // Resolve whether a plain-`ls` (`unknown`-kind) entry is a directory, by
  // listing its base dir (cached per base dir). Returns null when the lookup
  // can't be performed (no base dir, or the listing failed) — callers fall
  // back to a best-effort default.
  // Target used to query the filesystem for `ls` click type resolution / file
  // opening. A docker exec shell (dockerContainerRef set) queries the
  // CONTAINER's filesystem, listed through the host session's docker CLI — the
  // host session's SFTP would resolve container paths against the host and
  // fail. Everything else uses the session's SFTP, or the local FS.
  // Which line editor / quoting flavour this session's shell speaks: POSIX shells
  // (SSH, WSL, git-bash) vs cmd.exe / PowerShell. Every place that writes a
  // command on the user's behalf goes through this, so there is one answer to
  // "how do I quote a path here" instead of one per call site.
  const cdShellKind = useCallback((): CdShellKind => {
    const kind: SessionKind = isSerial
      ? 'serial'
      : isTelnet
        ? 'telnet'
        : isBmc
          ? 'bmc'
          : isLocal
            ? 'local'
            : 'ssh'
    return isPosixSession(kind, localShellTypeRef.current) ? 'posix' : 'windows'
  }, [isLocal, isSerial, isTelnet, isBmc])

  const lsFsTarget = (): TargetRef =>
    resolveLsFsTarget({
      isLocal: isLocal === true,
      isWsl: isWslShell(localShellTypeRef.current) ?? false,
      tabId: tabIdRef.current,
      distro: localDistroRef.current ?? null,
      dockerContainer: dockerContainerRef.current ?? null,
      k8sExec: kubectlExecRef.current,
    })

  /**
   * Cache the INNER shell's directory map while the shell is idle.
   *
   * A bare `ls` prints names only, so painting it by kind needs the listing map
   * before the first output row arrives. Inside a local container/pod PTY the cwd
   * cannot come from the prompt (starship prints its path on another row), and a
   * fetch started at submit (~200 ms through the docker CLI) loses that race
   * against the shell's own output — so the map is pulled right after the shell
   * opens, when nothing is on screen yet.
   */
  const prefetchInnerDirMap = (dir: string) => {
    // `nestedShellRef` is recomputed during render; a container entered by a typed
    // command sets `dockerContainerRef` mid-handler, so ask the refs themselves.
    if (!(dockerContainerRef.current || kubectlExecRef.current)) return
    if (!dir || lsDirCacheRef.current.has(dir)) return
    if (completionCooldownRef.current.isActive()) return
    void withFetchTimeout(fsListFiles(lsFsTarget(), dir))
      .then((got) => {
        if (!lsDirCacheRef.current.has(dir)) {
          lsDirCacheRef.current.set(dir, new Map(got.map((e) => [e.name, e.isDir])))
        }
      })
      .catch((err) => {
        if (isFetchTimeout(err)) markCompletionSlow()
        /* no map: names stay plain, links still work */
      })
  }

  /** Ask the inner shell where it is, once, then remember and prefetch that dir. */
  const seedInnerCwd = () => {
    if (!isLocal || !(dockerContainerRef.current || kubectlExecRef.current)) return
    if (nestedCwdRef.current) {
      prefetchInnerDirMap(nestedCwdRef.current)
      return
    }
    void fetchRemoteCwd().then((cwd) => {
      // A `cd` typed while the query was in flight already knows better.
      if (!cwd || nestedCwdRef.current) return
      nestedCwdRef.current = cwd
      prefetchInnerDirMap(cwd)
    })
  }

  const lookupIsDir = async (base: string | null, name: string): Promise<boolean | null> => {
    if (!base) return null
    const cache = lsDirCacheRef.current
    let dirMap = cache.get(base)
    if (dirMap?.has(name)) return dirMap.get(name) ?? null
    if (completionCooldownRef.current.isActive()) return null
    try {
      const entries = await withFetchTimeout(fsListFiles(lsFsTarget(), base))
      dirMap = new Map(entries.map((e) => [e.name, e.isDir]))
      cache.set(base, dirMap)
      return dirMap.get(name) ?? null
    } catch (err) {
      if (isFetchTimeout(err)) markCompletionSlow()
      return null
    }
  }

  const onLsEntryClick = async (entry: LsClickableEntry) => {
    // Resolve the entry's absolute path. By default this uses the listing's
    // captured base directory (bound to the entry at submit time), so a click
    // lands in the directory the listing was produced from even after the user
    // has `cd`'d away. B22: if the file is no longer there (e.g. it was `mv`'d
    // out of the listing's dir), `resolveLsEntryPath` falls back to the current
    // cwd so a moved file still opens — only when the captured path is confirmed
    // gone AND the cwd path exists, preserving every other behavior.
    const capturedBase = (await entry.baseDirPromise) ?? null
    // The fallback below reads `cwdRef`; join the tracking chain first so a `cd`
    // the user typed a moment ago is already applied (see queueCwdChange).
    await cwdTrackRef.current
    const { abs, base } = await resolveLsEntryPath({
      capturedBase,
      name: entry.name,
      cwd: cwdRef.current,
      nested: nestedShellRef.current,
      moves: mvMovesRef.current,
      exists: (p) => fsFileExists(lsFsTarget(), p),
    })
    // Plain `ls` (multi format) carries no type info — resolve dir-vs-file at
    // click time. On lookup failure, default to treating it as a directory: a
    // `cd` into a file fails gently in the shell, whereas opening a directory
    // in the editor pops an error dialog.
    let isDir = entry.kind === 'dir'
    if (entry.kind === 'unknown') {
      const resolved = await lookupIsDir(base, entry.name)
      isDir = resolved === null ? true : resolved
    }
    if (isDir) {
      // One quoting rule (`cdSuggest.ts`), so this click and the `cd` dropdown
      // rewrite can never drift apart. `~` stays unquoted so the shell expands
      // it; everything else is quoted per dialect to survive spaces and quotes.
      const cmd = `${cdCommandFor(cdShellKind(), abs)}\r`
      if (isLocal) {
        localSendInput(tabIdRef.current, cmd).catch((e) =>
          console.error('local_send_input error:', e),
        )
      } else {
        sendInput(tabIdRef.current, cmd)
      }
      // Track the new directory so the FilePanel shell-sync can follow it.
      // This programmatic `sendInput` bypasses term.onData, so the Enter-handler
      // cd tracking never sees it — resolve the target here instead. Unresolvable
      // targets (`~`-relative, bare names without a base) keep the old value.
      // In a docker exec shell the path is container-side (base came from the
      // container's prompt or is a bare relative name) — the host-tracked cwd
      // can't describe it, so skip the host-side tracking there.
      if (!nestedShellRef.current) {
        // Queued (not applied inline): a click resolves asynchronously and must
        // not overwrite a `cd` the user typed after it (see queueCwdChange).
        queueCwdChange(() => {
          const next = resolveCdTarget(abs, cwdRef.current)
          if (next) setCwd(next)
        })
      } else if (abs.startsWith('/')) {
        // Container-side absolute path: remember it so the next `ls` reuses the
        // base instead of injecting another hidden query.
        nestedCwdRef.current = abs
        prefetchInnerDirMap(abs)
      }
      // The click was on the floating tooltip card (or a ctrl+click on the link),
      // both of which can steal keyboard focus from xterm — give it back so the
      // user can keep typing immediately after `cd`. Opening a *file* keeps the
      // focus in the editor, so only the directory branch restores it.
      termRef.current?.focus()
      return
    }
    void openLsFile(abs)
  }

  const openLsFile = async (absPath: string) => {
    const cb = onOpenFileRef.current
    if (!cb) return
    cb(lsFsTarget(), absPath)
  }

  // The parsed `entry.line` is a logical-line index into the (ANSI-stripped)
  // captured buffer, which only equals the rendered absolute row when there is a
  // perfect 1:1 mapping between logical lines and terminal rows. That assumption
  // breaks when the terminal wraps a long line (a long prompt + command, or a
  // long entry line) or inserts an extra blank/redraw line between the echoed
  // command and the listing — every following entry then lands one or more rows
  // away from `startRow + entry.line`, so a click would `cd` into the directory
  // rendered *above* the one that was clicked. Resolve the real absolute buffer
  // row by matching the entry name against the live terminal near the expected
  // row (searching outward in both directions).
  const resolveLsRow = (term: Terminal, expectedRow: number, entry: LsEntry): number => {
    const buf = term.buffer.active
    // Column-anchored + name-boundary match. The name must sit exactly at
    // [col, col+len) on the candidate row, AND the character immediately after
    // it must be a boundary (EOL / whitespace / start of a ` -> ` symlink
    // arrow). Otherwise a shorter name like `password-platform` wrongly passes
    // when evaluated against a row that actually contains the longer name
    // `password-platform-dev` at the same column (the first 17 chars match,
    // but `-dev` follows so it's a different entry).
    const nameAt = (y: number): boolean => {
      const line = buf.getLine(y)
      if (!line) return false
      const text = line.translateToString(true)
      const len = entry.name.length
      // Mirror the link provider: the name begins on its "home" visual row at
      // `entry.col % cols` (the raw column for an unwrapped line). Accept either
      // the full name or, when the wrap splits it, just the visible leading
      // chunk.
      const cols = term.cols
      const homeCol = cols > 0 ? entry.col % cols : entry.col
      const visOnHome = cols > 0 ? Math.min(len, cols - homeCol) : len
      const wrapped = cols > 0 && entry.col >= cols
      if (visOnHome === len) {
        if (text.slice(homeCol, homeCol + len) !== entry.name) return false
      } else if (visOnHome > 0) {
        if (text.slice(homeCol, homeCol + visOnHome) !== entry.name.slice(0, visOnHome))
          return false
      } else {
        return false
      }
      // Before-boundary: skip for wrapped entries (the char before is wrapped
      // remainder text); for non-wrapped entries require whitespace/row-start so
      // a shorter name doesn't match inside a longer neighbor.
      if (!wrapped) {
        const before = homeCol > 0 ? text[homeCol - 1] : undefined
        if (before !== undefined && !/\s/.test(before)) return false
      }
      if (visOnHome === len) {
        const end = homeCol + len
        const after = text[end]
        // Boundary: EOL / whitespace / symlink arrow / an `ls -F` type indicator
        // (`/ @ * = |`) — the indicator trails the name on screen but isn't part
        // of entry.name (parseMultiLine strips it), so it must count as a valid
        // boundary or `dir/` won't match the `dir` entry.
        if (
          !(
            after === undefined ||
            /\s/.test(after) ||
            text.slice(end, end + 4) === ' -> ' ||
            /[@*=|/]/.test(after)
          )
        )
          return false
      }
      return true
    }
    if (nameAt(expectedRow)) return expectedRow
    // The expected row can drift when the buffer scrolled between submit and
    // finalize (full scrollback) or an extra blank/redraw line was emitted —
    // search outward for the real row.
    for (let d = 1; d <= 12; d++) {
      if (nameAt(expectedRow - d)) return expectedRow - d
      if (nameAt(expectedRow + d)) return expectedRow + d
    }
    return expectedRow
  }

  // Append a freshly parsed ls block's entries to the link table. Rows are
  // resolved against the live terminal buffer (not just `startRow + entry.line`)
  // so the link provider matches the lines xterm actually renders. Each entry is
  // bound to its listing's `baseDirPromise` so a click resolves against the
  // right directory even when several listings coexist on screen. Also paints a
  // subtle background highlight on each entry name. Does NOT clear previous
  // listings — those stay clickable while their rows remain in the buffer.
  const setLsEntries = (
    startRow: number,
    entries: LsEntry[],
    baseDirPromise: Promise<string | null>,
  ) => {
    const term = termRef.current
    const map = lsEntriesRef.current
    // GC: drop entries whose row has scrolled out of the buffer. Keeps the map
    // bounded across many ls invocations without affecting visible listings
    // (the link provider reads live line text anyway, so a stale row can never
    // match once it's gone from the buffer).
    if (term) {
      const bufLen = term.buffer.active.length
      if (bufLen > 0) {
        for (const row of map.keys()) {
          if (row >= bufLen) map.delete(row)
        }
      }
    }
    for (const entry of entries) {
      const row = term ? resolveLsRow(term, startRow + entry.line, entry) : startRow + entry.line
      const clickable: LsClickableEntry = { ...entry, baseDirPromise }
      const arr = map.get(row)
      if (arr) {
        // Same row, same name, same column: `resolveLsRow` has placed this
        // entry on a row an older listing already owns. Drop the older one —
        // keeping both leaves two links over the same text, and the older is
        // the one xterm picks.
        const i = arr.findIndex((e) => e.name === entry.name && e.col === entry.col)
        if (i >= 0) arr.splice(i, 1)
        arr.push(clickable)
      } else {
        map.set(row, [clickable])
      }
      // Colour by kind is already baked into these rows by `paintLsText`. What
      // stays off is a *background* decoration: xterm decorations only support
      // backgroundColor/foregroundColor (no underline), and a persistent
      // highlight was judged too noisy for a listing the user just asked for.
      // The link provider's hover underline + pointer cursor carries "this is
      // clickable".
    }
  }

  // Resolve the dir/file type for plain-`ls` entries (kind === 'unknown', which
  // carry no type info) by listing the base directory once. Reuses lsDirCacheRef
  // so repeated listings of the same dir are cheap. Entries whose name isn't
  // found in the listing are left as 'unknown' (callers fall back gracefully).
  const resolveLsKinds = async (
    entries: LsEntry[],
    baseDirPromise: Promise<string | null> | null,
  ): Promise<LsEntry[]> => {
    if (!baseDirPromise) return entries
    if (!entries.some((e) => e.kind === 'unknown')) return entries
    let base: string | null = null
    try {
      base = await baseDirPromise
    } catch {
      return entries
    }
    if (!base) return entries
    const cache = lsDirCacheRef.current
    let dirMap = cache.get(base)
    if (!dirMap) {
      if (completionCooldownRef.current.isActive()) return entries
      try {
        const got = await withFetchTimeout(fsListFiles(lsFsTarget(), base))
        dirMap = new Map(got.map((e) => [e.name, e.isDir]))
        cache.set(base, dirMap)
      } catch (err) {
        if (isFetchTimeout(err)) markCompletionSlow()
        return entries
      }
    }
    return entries.map((e) => {
      if (e.kind !== 'unknown') return e
      const isDir = dirMap!.get(e.name)
      if (isDir === undefined) return e
      return { ...e, kind: isDir ? 'dir' : 'file' }
    })
  }

  const finalizeLsCapture = async (
    term: Terminal,
    ls: LsCaptureState,
    promptEnd: string | null,
  ) => {
    if (ls.timeout) {
      clearTimeout(ls.timeout)
      ls.timeout = null
    }
    lsCaptureRef.current = null
    let text = ls.buf
    if (promptEnd) text = text.slice(0, text.length - promptEnd.length)
    // Flush the leftover trailing partial line: it never got its newline, so it
    // was held back above. Colorize it here unless the shell already did.
    if (ls.pending) {
      term.write(paintLsText(ls, ls.pending))
      ls.pending = ''
    }
    const rawEntries = parseLsBlock(text, ls.format)
    const baseDirPromise = lsBaseDirPromiseRef.current
    const entries =
      rawEntries.length > 0 && baseDirPromise
        ? await resolveLsKinds(rawEntries, baseDirPromise)
        : rawEntries
    if (entries.length > 0 && baseDirPromise) {
      setLsEntries(ls.startRow, entries, baseDirPromise)
    }
  }

  // The listing's text as it should reach the screen: the shell's own bytes when
  // it printed colour, otherwise hue-wrapped by name (`dir` blue, symlink cyan,
  // executable green, plain files untouched).
  //
  // Only the FIRST group written for a listing starts with the echoed command
  // line. ConPTY flushes each output row as its own chunk — a `dir` entry even
  // arrives split from its own `\r\n` — so a later group's line 0 IS an entry
  // row; skipping it left local `ls`/`dir` entirely uncoloured while the links
  // (parsed once, from the whole buffer) still worked.
  const paintLsText = (ls: LsCaptureState, text: string): string => {
    if (ls.colored) return text
    const skipEchoLine = ls.firstGroup
    ls.firstGroup = false
    // The flushed tail ends with the NEXT prompt, and that row is ordinary
    // output — not listing content. A bare `ls` (`multi`) parses every token of
    // every line as an entry name, so left here the prompt was taken for one
    // (uncolored) bogus name and never reached the category highlighter — the
    // prompt's path stayed plain while the listing above it was colored.
    // `dir` / `ls -l` reject a prompt line in their parsers, which is why only
    // the bare `ls` forms lost the prompt highlighting. Split it off and
    // highlight it like any other non-name segment.
    let tail = ''
    if (ls.prompt && stripAnsi(text).endsWith(ls.prompt)) {
      const idx = text.lastIndexOf(ls.prompt)
      if (idx >= 0) {
        tail = text.slice(idx)
        text = text.slice(0, idx)
      }
    }
    const painted = highlightTableText(
      text,
      ls.format,
      ls.dirFlags,
      skipEchoLine,
      (segment) => highlighterRef.current?.colorizeLine(segment) ?? segment,
    ).join('\n')
    if (!tail) return painted
    return painted + (highlighterRef.current?.colorizeLine(tail) ?? tail)
  }

  const writeLsChunk = (term: Terminal, ls: LsCaptureState, chunk: string) => {
    ls.buf += stripAnsi(chunk)
    ls.bytes += chunk.length
    if (ls.bytes > LS_MAX_BYTES) {
      // Give back everything we are still holding: the line we sliced off has
      // already reached the screen, but the partial one has not, and dropping it
      // would silently swallow output the shell printed.
      if (ls.pending) term.write(ls.pending)
      resetLsCapture()
      return
    }
    if (!ls.colored && outputHasColor(chunk)) ls.colored = true
    // Hold the incomplete trailing line back: its name is still growing, and
    // colorizing half a span would paint the wrong run of cells.
    ls.pending += chunk
    const nl = ls.pending.lastIndexOf('\n')
    if (nl >= 0) {
      const complete = ls.pending.slice(0, nl + 1)
      ls.pending = ls.pending.slice(nl + 1)
      term.write(paintLsText(ls, complete))
    }
    if (ls.prompt && ls.buf.endsWith(ls.prompt)) {
      void finalizeLsCapture(term, ls, ls.prompt)
      return
    }
    // A RENDERED prompt (powerlevel10k) never repeats byte-for-byte — its clock
    // ticks — so `endsWith` above can never see it and the links would sit out
    // LS_CAPTURE_TIMEOUT_MS. Its opening icons do repeat: the row that starts with
    // them is the next prompt, so cut the buffer there and finalize now.
    if (ls.promptHead) {
      const tailStart = ls.buf.lastIndexOf('\n') + 1
      if (ls.buf.slice(tailStart).startsWith(ls.promptHead)) {
        ls.buf = ls.buf.slice(0, tailStart)
        ls.prompt = ''
        ls.promptHead = ''
        void finalizeLsCapture(term, ls, null)
        return
      }
    }
    if (ls.timeout) clearTimeout(ls.timeout)
    ls.timeout = setTimeout(() => {
      ls.timeout = null
      void finalizeLsCapture(term, ls, null)
    }, LS_CAPTURE_TIMEOUT_MS)
  }

  const startLsCaptureIfMatch = (cmd: string, prompt: string) => {
    const format = detectLsCommand(cmd)
    if (!format) return
    // All ls/dir forms are clickable here, and every one of them is colorized by
    // writeLsChunk as it streams (`paintLsText`) — unless the shell already sent
    // colour, in which case its bytes go through untouched and only the links are
    // added.
    resetCapture()
    resetLsCapture()
    const term = termRef.current
    if (!term) return
    // Capture the listing's base directory now (at submit time) so later clicks
    // resolve the correct absolute path regardless of the current cwd.
    //
    // SSH: the interactive shell's cwd is parsed from the *prompt* — the prompt
    // reflects the real session cwd. A fresh `poll_working_dir` connection runs
    // `pwd` in the user's $HOME, NOT the shell's current dir, so it can't be
    // trusted for the cwd; it's fired only to fetch $HOME so a leading `~` (from
    // the prompt or from `ls -l ~/docs`) can be expanded to an absolute path
    // (SFTP doesn't expand `~`, and the backend `expand_tilde` uses the *local*
    // machine's home, not the remote one).
    // Local: track the cwd via `cd` commands (the backend's LocalShell.cwd is
    // only the *startup* dir and is never updated on `cd`), so links resolve
    // against the real current directory. The prompt is a fallback only.
    const targetArg = extractLsTargetArg(cmd)
    const promptCwd = extractCwdFromPrompt(prompt || '')
    promptCwdRef.current = promptCwd
    // $HOME (via poll_working_dir) is only used to expand a leading `~`. The real
    // cwd comes from the shell itself: `cwdRef` (seeded at connect / on every
    // `cd`), or a hidden `pwd` query when we have nothing tracked yet. Inside a
    // nested session (docker exec / nested ssh) both the tracked cwd and the
    // `pwd` query describe the OUTER shell — and the prompt is not a reliable
    // source either: bare prompts like `bash-5.0#` carry no path at all (the
    // version token would be misread as a cwd), and bracketed ones show the
    // OUTER cwd. So no base is captured; links resolve relative and the nested
    // shell resolves them against its own working directory. The outer $HOME
    // must not be used to expand `~` either.
    const nested = nestedDepthRef.current > 0 || nestedShellRef.current
    const homePromise: Promise<string | null> =
      isLocal || nested ? Promise.resolve(null) : pollWorkingDir(tabIdRef.current).catch(() => null)
    const cwdPromise: Promise<string | null> = (async () => {
      // Join the ordered cd-tracking chain before reading `cwdRef`: a `cd` typed
      // just before this `ls` may still be waiting on its existence check, and a
      // base captured from a half-applied chain is several directories behind —
      // every link of this listing would resolve against the wrong directory
      // (see queueCwdChange).
      await cwdTrackRef.current
      if (nested) {
        // Docker exec / nested ssh sessions: never take the cwd from the
        // prompt — it either carries no path (bare `bash-5.0#`, a starship
        // prompt whose path sits on another row) or encodes the OUTER context.
        // Query the interactive shell itself instead (it IS the container/remote
        // shell) with the hidden marker-wrapped `pwd`, so ls links resolve to
        // the real container-side absolute path and clicking a directory keeps
        // working after the shell has `cd`'d elsewhere. On failure this resolves
        // null and links fall back to relative paths (`cd -- 'x'`) resolved by
        // the nested shell.
        // `fetchRemoteCwd` itself defers the injection by a macrotask, so it
        // can never splice into the command line the user just submitted.
        if (nestedCwdRef.current) return nestedCwdRef.current
        const real = await fetchRemoteCwd()
        if (real) nestedCwdRef.current = real
        return real
      }
      if (isLocal) return cwdRef.current ?? promptCwd ?? localCwd ?? null
      if (cwdRef.current) return cwdRef.current
      const real = await fetchRemoteCwd()
      if (real) {
        // Don't clobber a cwd set (by a `cd` handler) while we were awaiting.
        if (cwdRef.current == null) setCwd(real)
        return cwdRef.current ?? real
      }
      return seedRemoteCwd(promptCwd)
    })()
    lsBaseDirPromiseRef.current = Promise.all([homePromise, cwdPromise]).then(([home, cwd]) => {
      if (!isLocal) homeRef.current = home ?? null
      const base = resolveLsBaseDir(cwd, targetArg)
      return isLocal ? base : expandTilde(base, home)
    })
    const buf = term.buffer.active
    const ls: LsCaptureState = {
      format,
      prompt: prompt || '',
      promptHead: renderedPromptHead(prompt || ''),
      startRow: buf.baseY + buf.cursorY,
      buf: '',
      bytes: 0,
      timeout: null,
      pending: '',
      firstGroup: true,
      colored: false,
      dirFlags: null,
    }
    lsCaptureRef.current = ls
    // A bare `ls` prints only names, so telling a directory from a file needs the
    // directory itself. Fetch it now — the command has not even reached the shell
    // yet, so the map is normally in hand before the first line of output needs
    // it. Long/`-F`/`dir` listings state the type in the text, so they don't pay
    // for the listing (and a remote one is an SFTP round trip).
    //
    // Two bases are tried: the prompt's own path, which is known immediately and
    // good enough here (a wrong base only means the names miss the map and stay
    // plain), and the captured base the click path resolves to — that one waits on
    // a hidden `pwd` query over SSH, so it can easily lose the race.
    if (format === 'multi') {
      const seed = (base: string | null) => {
        if (!base || ls.dirFlags || lsCaptureRef.current !== ls) return
        void (async () => {
          const cached = lsDirCacheRef.current.get(base)
          if (cached) {
            ls.dirFlags = cached
            return
          }
          if (completionCooldownRef.current.isActive()) return
          try {
            const got = await withFetchTimeout(fsListFiles(lsFsTarget(), base))
            const map = new Map(got.map((e) => [e.name, e.isDir]))
            lsDirCacheRef.current.set(base, map)
            if (lsCaptureRef.current === ls) ls.dirFlags = map
          } catch (err) {
            if (isFetchTimeout(err)) markCompletionSlow()
            // No map: directories simply stay uncoloured, links still work.
          }
        })()
      }
      // A `~`-relative prompt can't be listed until $HOME is known.
      if (promptCwd && !promptCwd.startsWith('~')) seed(promptCwd)
      void lsBaseDirPromiseRef.current?.then(seed)
    }
  }

  // ---- AI-issued command/output highlight (ai-term-mark) ----
  const aiMarkRef = useRef<AiMarkState | null>(null)
  const aiMarkTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Terminal output category highlighting (IP/URL/number/… with configurable colors).
  const highlighterRef = useRef<AnsiHighlighter | null>(null)
  const hlEnabledRef = useRef(true)
  // Timestamp until which the stream is treated as application-owned because a
  // recent chunk carried a cursor reposition (see CURSOR_REPOSITION). The
  // highlighter bypasses while `performance.now() < appFrameUntilRef`.
  const appFrameUntilRef = useRef(0)
  // The input line as of the keystroke BEFORE the current one, with the tail the
  // shell has not echoed yet appended — ConPTY repaints a local shell's input line
  // a poll later, so at Enter the buffer can still be missing the end of what was
  // typed. The command history records THIS line, not the truncated echo.
  const typedLineRef = useRef('')
  // The matching not-yet-echoed tail (same projection the `cd` dropdown and the
  // ghost completion use; see `projectInputLine`).
  const typedLagRef = useRef('')
  // The buffer row (absolute, so scrollback counts) that the previous Enter submitted.
  // ConPTY repaints a local shell's screen a poll late, so the caret can still be on
  // the row of the command that was already recorded when the next Enter arrives;
  // `staleSubmit` in the input handler is what keeps that window from writing the old
  // command into the history a second time.
  const lastSubmitRowRef = useRef(-1)
  // A bare-prompt Enter is in flight, waiting for the shell to print its next
  // prompt. Extra Enters pressed in that window are dropped (see onData): each
  // queued `\r` reaches the tty before the slow shell reads it, and the echoed
  // newline lands on screen as a blank row before the prompt arrives.
  const emptySubmitPendingRef = useRef(false)
  const emptySubmitAtRef = useRef(0)
  const emptySubmitRowRef = useRef(-1)
  // The text is needed as well as the row: a late repaint can put that same submitted
  // command on a DIFFERENT row, where the pending tail of the next command would
  // otherwise be appended to it.
  const lastSubmitCommandRef = useRef('')
  // Commands this pane has recorded, newest first (bounded). A stale row can carry a
  // much OLDER command as its prefix — the user may have run or recalled it minutes
  // ago — so the guards below cannot compare against the last submit alone.
  const recentSubmitCommandsRef = useRef<string[]>([])
  // Printable keys typed since the last submit, or `null` once an in-place edit or a
  // programmatic send makes them unknowable. A late shell repaint can weld the next
  // command's first keys onto a command already on screen; this is the evidence that
  // tells such a welded line apart from one the user actually composed.
  const typedSinceSubmitRef = useRef<string | null>('')
  // True from submitting a command until the shell moves past its input line.
  // ConPTY re-serializes the *screen*, so the echo of that line arrives wrapped
  // in absolute cursor moves (`ESC[4;20Hdir ESC[4;23H`) — indistinguishable from
  // an app frame by `CURSOR_REPOSITION` alone.
  const pendingSubmitEchoRef = useRef(false)
  /** Row the shell is expected to redraw after Enter, for `repaintSubmittedRow`. */
  const submittedRepaintRef = useRef<{ row: number; at: number; command: string } | null>(null)
  // The streaming highlighter holds back a trailing token fragment until it is
  // complete (or a newline arrives). A short debounce ensures such a fragment is
  // still flushed when output goes quiet (e.g. a prompt ending in a path char),
  // so no characters are ever left hanging.
  const hlFlushTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const scheduleHlFlush = () => {
    if (hlFlushTimeoutRef.current) clearTimeout(hlFlushTimeoutRef.current)
    hlFlushTimeoutRef.current = setTimeout(() => {
      hlFlushTimeoutRef.current = null
      const hl = highlighterRef.current
      const term = termRef.current
      if (!hl || !term) return
      // Keep a held partial escape (don't orphan its tail across the quiet gap);
      // a plain token fragment is still released so nothing visible hangs.
      const f = hl.flush(true)
      if (f) term.write(f)
    }, HL_FLUSH_DELAY_MS)
  }
  const flushHlNow = () => {
    if (hlFlushTimeoutRef.current) {
      clearTimeout(hlFlushTimeoutRef.current)
      hlFlushTimeoutRef.current = null
    }
    const hl = highlighterRef.current
    const term = termRef.current
    if (!hl || !term) return
    // Drain every held character (emitted plain when a token is still
    // incomplete, never lost) — `flush()` never re-holds it.
    const f = hl.flush()
    if (f) term.write(f)
  }

  // Execution-status badge ("AI running → done/error") driven by the same
  // ai-term-mark events, rendered as a DOM overlay on top of the terminal.
  interface AiBadgeState {
    state: 'running' | 'done' | 'error'
    seq: number
    command: string
    elapsedMs?: number
    timedOut?: boolean
    truncated?: boolean
    error?: string | null
  }
  const [aiBadge, setAiBadge] = useState<AiBadgeState | null>(null)
  const aiBadgeTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const clearAiBadgeTimeout = () => {
    if (aiBadgeTimeoutRef.current) {
      clearTimeout(aiBadgeTimeoutRef.current)
      aiBadgeTimeoutRef.current = null
    }
  }

  const clearAiMarkTimeout = () => {
    if (aiMarkTimeoutRef.current) {
      clearTimeout(aiMarkTimeoutRef.current)
      aiMarkTimeoutRef.current = null
    }
  }

  // Restore default color on `end`. (No timed-out/truncated status text is
  // written here: appending anything after the shell prompt would desync the
  // cursor the same way injecting extra rows does for ConPTY/readline repaints.
  // Those hints already surface in the AI chat panel's result note.)
  const endAiMark = (mark: AiTermMark) => {
    const st = aiMarkRef.current
    if (!st || mark.seq !== st.seq) return // stale end — ignore
    clearAiMarkTimeout()
    aiMarkRef.current = null
    // AI output bypassed the highlighter; resync its SGR/base state.
    flushHlNow()
    highlighterRef.current?.reset()
    termRef.current?.write(ANSI_RESET)
  }

  // Read the shell's current prompt (last non-empty viewport line) at `begin`
  // time, before the AI command is typed. Used by the output colorizer to stop
  // tinting when the shell redraws this prompt after the command finishes.
  const readPromptFromTerm = (term: Terminal): string => {
    const buf = term.buffer.active
    const cursorRow = buf.baseY + buf.cursorY
    for (let y = cursorRow; y >= 0; y--) {
      const line = buf.getLine(y)
      if (!line) continue
      const text = line.translateToString(true).trim()
      if (text) return text
    }
    return ''
  }

  const beginAiMark = (mark: AiTermMark) => {
    // An AI command supersedes any in-flight cat/head/tail capture and any
    // stale clickable `ls` overlays.
    resetCapture()
    resetLsCapture()
    resetTableCapture()
    clearLsLinks()
    const term = termRef.current
    aiMarkRef.current = {
      mode: 'cmd',
      seq: mark.seq,
      prompt: term ? readPromptFromTerm(term) : '',
    }
    clearAiMarkTimeout()
    // Safety net: if the backend dies before emitting `end`, stop coloring.
    aiMarkTimeoutRef.current = setTimeout(() => {
      aiMarkTimeoutRef.current = null
      aiMarkRef.current = null
      flushHlNow()
      highlighterRef.current?.reset()
      termRef.current?.write(ANSI_RESET)
    }, AI_MARK_TIMEOUT_MS)
  }

  const writeAiChunk = (st: AiMarkState, chunk: string) => {
    const term = termRef.current
    if (!term) return
    // After the trailing prompt has been seen, pass everything through untouched
    // (the `end` event hasn't arrived yet, but coloring is done).
    if (st.mode === 'done') {
      term.write(chunk)
      return
    }
    if (st.mode === 'output') {
      // The shell redraws its prompt after the command finishes, and that prompt
      // arrives as part of the output stream *before* the `end` event. Tinting
      // it leaves the prompt stuck in the AI output color. Detect the prompt
      // (captured at `begin`) and stop coloring at it. Only checked for plain
      // chunks: a chunk carrying ANSI (colored PS1, or grep/git output) is
      // already passed through untouched by colorizeOutputChunk, so its prompt
      // keeps its color already.
      if (st.prompt && st.prompt.length >= 3 && !chunk.includes('\x1b[')) {
        const idx = chunk.indexOf(st.prompt)
        if (idx !== -1) {
          const before = chunk.slice(0, idx)
          term.write(AI_OUTPUT_FG + before + ANSI_RESET + chunk.slice(idx))
          st.mode = 'done'
          return
        }
      }
      term.write(colorizeOutputChunk(chunk))
      return
    }
    // cmd mode: the echoed command line is everything up to its first newline;
    // what follows is output.
    const idx = chunk.indexOf('\n')
    if (idx === -1) {
      term.write(colorizeChunk(chunk, AI_CMD_FG))
    } else {
      term.write(colorizeChunk(chunk.slice(0, idx + 1), AI_CMD_FG))
      st.mode = 'output'
      const rest = chunk.slice(idx + 1)
      if (rest.length > 0) writeAiChunk(st, rest)
    }
  }

  /**
   * Release the bare-Enter guard once the shell's answer prompt is on screen: the
   * cursor has moved off the submitted row and that row now holds a prompt with
   * nothing typed after it. A newline echoed before a slow prompt is not enough —
   * the row is blank until the prompt actually lands.
   */
  const settleEmptySubmit = () => {
    if (!emptySubmitPendingRef.current) return
    const term = termRef.current
    if (!term) return
    const buf = term.buffer.active
    if (buf.baseY + buf.cursorY <= emptySubmitRowRef.current) return
    const parsed = readSubmittedLine(term)
    if (parsed && parsed.prompt.trim() && !parsed.command.trim()) {
      emptySubmitPendingRef.current = false
    }
  }

  // Single funnel for all output chunks: AI-command coloring first, then the
  // ls clickable capture, then the cat/head/tail capture machine, then the
  // generic-table capture machine, otherwise passthrough.
  const writeOutput = (chunk: string) => {
    const term = termRef.current
    if (!term) return
    // Strip our hidden `pwd` query (the echoed command + its result) so the
    // terminal never shows it; the resolved cwd is captured separately.
    chunk = stripCwdQuery(chunk)
    // Whatever that strip decided to hold (only ever a query's own output in flight)
    // must not sit there unseen — give it back if output goes quiet.
    scheduleCwdFlush()
    // dircolors paints world-writable dirs blue-on-green (34;42), which is
    // unreadable on the themed palettes — keep the background, fix the
    // foreground. See ./terminal/sgrContrast.ts for the (deliberately narrow)
    // scope; other SGR bytes stay untouched.
    chunk = fixLowContrastSgr(chunk, ansiThemeColors(term.options.theme))
    const ai = aiMarkRef.current
    if (ai) {
      writeAiChunk(ai, chunk)
      return
    }
    const ls = lsCaptureRef.current
    if (ls) {
      writeLsChunk(term, ls, chunk)
      return
    }
    const c = captureRef.current
    if (c) {
      feedCapture(term, c, chunk, () => {
        captureRef.current = null
      })
      return
    }
    const t = tableCaptureRef.current
    if (t) {
      feedTable(term, t, chunk, () => {
        tableCaptureRef.current = null
      })
      return
    }
    // Category highlighting: inject SGR before the passthrough write. Skipped
    // while we're still awaiting a typed-line echo (that line is repainted by
    // the command-line colorizer with cursor math we must not disturb).
    const hl = highlighterRef.current
    // xterm parses `write()` asynchronously — WriteBuffer defers to a later
    // macrotask unless the write directly follows user input — so the terminal
    // buffer is NOT yet updated when `write()` returns. recolorLiveLine reads
    // that buffer back, so it must run from the write callback: running it
    // inline repainted the line as it was BEFORE this chunk and its trailing
    // `\x1b[K` then wiped the freshly written bytes, so an appended snippet's
    // ` && …` echo never showed up (a keystroke echo survived only because a
    // post-input write is parsed synchronously).
    const afterWrite = () => {
      settleEmptySubmit()
      if (shellReadyRef.current) recolorLiveLine()
      // powerlevel10k repaints the accepted line as its *transient* prompt — `❯ cmd`
      // with no SGR — as the first thing it writes after Enter, wiping the colours
      // painted before the command was sent. Repaint that row once the shell has
      // moved off it; armed by the Enter handler below.
      const repaint = submittedRepaintRef.current
      if (repaint) {
        if (performance.now() - repaint.at > SUBMIT_REPAINT_HOLD_MS) {
          submittedRepaintRef.current = null
        } else if (repaintSubmittedRow(term, repaint.row, repaint.command)) {
          submittedRepaintRef.current = null
        }
      }
    }
    // The highlighter holds a chunk's trailing word back when it may be the
    // leading fragment of a longer token (an IPv6 address, a path, `0%` …) and
    // releases it with the NEXT chunk. Safe for a shell's sequential stream,
    // fatal for an application-owned screen: a TUI repositions the cursor to
    // repaint, so a delayed byte lands in the wrong cell AND advances the cursor,
    // desyncing the app's following erase/relative math — stale rows, duplicated
    // group markers, stray box-drawing and raw SGR params leaking as text
    // (BUGS.md B46 ④). Category coloring means nothing on a TUI frame either.
    // A chunk carrying a cursor reposition marks the stream as application-owned
    // for a short window (see CURSOR_REPOSITION / APP_FRAME_HOLD_MS), so an inline
    // TUI that opens neither the alternate buffer nor mouse tracking (Qoder CLI)
    // is still recognised — Ink redraws by moving up + rewriting, which the
    // absolute-`H`-only signal used to miss.
    //
    // ConPTY breaks that signal for local shells: it re-serializes the *screen*, so
    // the input line is repainted with ABSOLUTE moves — once per keystroke
    // (`ESC[1;20Hnetstat -ano ESC[1;32H`) and once after every prompt (a lone
    // `ESC[8;20H` parking the cursor on the input column). Counting those kept the
    // 600 ms hold lit straight through the command's own output and every following
    // prompt line (the reported "本地终端没有数字/IP着色" / "执行 ls 后提示符没
    // 匹配分类高亮"). For a local shell the signal is therefore narrowed to a move
    // that changes the ROW — what an inline TUI redraws with (`ESC[<n>A` + rewrite)
    // and what ConPTY's input-line repaint never is. Alternate-buffer and
    // mouse-tracking apps are still caught by `isApplicationScreen`.
    // (Comparing the move's target against `cursorY` was tried first and cannot
    // work: writes parse asynchronously, so every chunk of one poll batch reads the
    // same pre-batch row.)
    const frameSignal = isLocal ? VERTICAL_MOVE : CURSOR_REPOSITION
    if (frameSignal.test(chunk)) {
      appFrameUntilRef.current = performance.now() + APP_FRAME_HOLD_MS
    }
    const appScreen =
      isApplicationScreen(term) ||
      // The submitted line's own echo is repainted by the input-line colorizer.
      (isLocal && pendingSubmitEchoRef.current && !chunk.includes('\n')) ||
      performance.now() < appFrameUntilRef.current
    if (
      !appScreen &&
      hl &&
      hlEnabledRef.current &&
      !expectingEchoRef.current &&
      chunk.length <= HL_MAX_CHUNK
    ) {
      term.write(hl.push(chunk), afterWrite)
      scheduleHlFlush()
    } else {
      // Huge chunk (or highlight disabled) bypasses the highlighter — drain any
      // held-back fragment first so it isn't lost.
      flushHlNow()
      term.write(chunk, afterWrite)
    }
    // A NEWLINE (`\n`) means the line advanced — a command started producing
    // output, so we're no longer awaiting a typed-line echo; drop the gate to
    // avoid recoloring output. A bare carriage return (`\r`) is NOT that: bash /
    // readline / ConPTY redraw the *same* input line with a leading `\r` on every
    // keystroke, so clearing on `\r` disarmed the flag before the async recolor
    // callback and killed live highlighting (the reported "typing after a command
    // isn't highlighted until Enter"). Only `\n` (or the Enter submit handler)
    // ends the echo-await.
    if (chunk.includes('\n')) {
      expectingEchoRef.current = false
      // The shell has moved off the submitted line: from here on a cursor move is
      // the app's own doing again, so the frame signal resumes.
      pendingSubmitEchoRef.current = false
    }
    // Telnet/Serial: detect login vs shell-prompt state from the latest output.
    // Login/password prompts disable live coloring so the echoed first character
    // isn't duplicated; a real shell prompt re-enables it. This also handles sudo
    // password prompts, nested session logins, and interactive prompts inside a
    // local shell (e.g. `ssh` host-key confirmation) inside an already-colored
    // session.
    if (isTelnet || isSerial || isBmc || isLocal) {
      const lines = stripAnsi(chunk).split(/[\r\n]+/)
      const last = lines[lines.length - 1] || ''
      if (looksLikeLoginPrompt(last) || looksLikeInteractivePrompt(last)) {
        shellReadyRef.current = false
      } else if (looksLikeShellPrompt(last)) {
        shellReadyRef.current = true
      }
    }
  }

  const startPrintCapture = (
    lang: string,
    highlighter: (t: string) => string[],
    prompt: string,
  ) => {
    resetCapture()
    // NOTE: do NOT clearLsLinks() here. A previous `ls` listing may still be
    // visible on screen and should stay clickable. The link provider matches
    // live line text (column-anchored + name-boundary), so `cat`/`head`/`tail`
    // output can only produce a link where it genuinely matches an entry name
    // at the right column — which is benign (the user sees the name and can
    // click it). Listings are cleared only on clear/disconnect/reconnect/AI
    // command/unmount.
    captureRef.current = {
      lang,
      highlighter,
      prompt: prompt || '',
      buf: '',
      writtenLines: 0,
      bytes: 0,
      timeout: null,
      flushTimer: null,
    }
  }

  const startCaptureIfPrint = (cmd: string, prompt: string) => {
    const h = commandHighlighter(cmd)
    if (!h) return
    startPrintCapture(h.lang, h.highlighter, prompt)
  }

  // Keep the right-click menu fully on-screen (e.g. when triggered near the
  // bottom edge of the shell pane it would otherwise be clipped).
  useLayoutEffect(() => {
    if (!ctxMenu) return
    const el = ctxMenuRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const vh = window.innerHeight
    const vw = window.innerWidth
    let top = ctxMenu.y
    if (top + rect.height > vh - 8) {
      top = Math.max(8, vh - rect.height - 8)
    }
    let left = ctxMenu.x
    if (left + rect.width > vw - 8) {
      left = Math.max(8, vw - rect.width - 8)
    }
    el.style.top = `${top}px`
    el.style.left = `${left}px`
  }, [ctxMenu])

  useEffect(() => {
    isActiveRef.current = isActive
  }, [isActive])
  // Focus / workspace visibility decide the poll cadence, and a workspace that
  // becomes visible again must pull the output that accumulated while hidden.
  useEffect(() => {
    isFocusedRef.current = !!isFocused
    isVisibleRef.current = isVisible !== false
    if (isVisible !== false) startPollingRef.current()
  }, [isFocused, isVisible])
  useEffect(() => {
    tabIdRef.current = tabId
  }, [tabId])
  // Terminal output category highlighting: follow settings changes live.
  useEffect(() => {
    const apply = (cfg: HighlightConfig) => {
      hlEnabledRef.current = cfg.enabled
      if (!highlighterRef.current) highlighterRef.current = new AnsiHighlighter(cfg)
      else highlighterRef.current.update(cfg)
    }
    const unsubscribe = highlightStore.subscribe(apply)
    apply(highlightStore.load())
    return unsubscribe
  }, [])
  // On reconnect the shell restarts in its start dir, so drop the tracked cwd
  // (it would otherwise stay stale at the pre-reconnect directory).
  useEffect(() => {
    setCwd(localCwd ?? null)
    homeRef.current = null
    // `setCwd` is a stable wrapper (useCallback([])); listing `localCwd` would
    // re-run this on every cwd change and undo the tracking it performs.
  }, [reconnectTrigger])
  useEffect(() => {
    connectConfigRef.current = connectConfig
    localShellTypeRef.current = localShellType
    localDistroRef.current = localDistro
    onStatusChangeRef.current = onStatusChange
    onSizeChangeRef.current = onSizeChange
    onCommandSubmittedRef.current = onCommandSubmitted
    onOpenFileRef.current = onOpenFile
    onNotifyRef.current = onNotify
  })

  // Calculate terminal cols/rows and send resize command
  const sendResize = useCallback(
    (term: Terminal) => {
      const cols = term.cols
      const rows = term.rows
      console.log(`[Terminal] resizing to ${cols}x${rows}`)
      onSizeChangeRef.current?.(cols, rows)
      if (isLocal) {
        if (connectedRef.current) {
          localResize(tabIdRef.current, cols, rows).catch((err) =>
            console.error('local_resize error:', err),
          )
        }
      } else {
        if (connectedRef.current) {
          resizeTerminal(tabIdRef.current, cols, rows).catch((err) =>
            console.error('resize_terminal error:', err),
          )
        }
      }
    },
    [isLocal],
  )

  // Create terminal + start connection + poll output
  useEffect(() => {
    console.log(
      '[Terminal] effect running, containerRef=',
      !!containerRef.current,
      'autoConnect=',
      autoConnect,
      'hasRun=',
      hasRun.current,
    )
    if (!containerRef.current || !autoConnect || hasRun.current) {
      console.log('[Terminal] effect early return')
      return
    }
    hasRun.current = true

    ensureHighlightLanguagesPreloaded()

    const cfg = connectConfigRef.current
    console.log('[Terminal] connectConfig=', cfg)
    // Local shells have no SSH connectConfig — only SSH sessions need it. Without
    // this guard, opening a local terminal would bail here and never start. A
    // float window (`attachOnly`) never connects, so it needs no config either.
    if (!cfg && !isLocal && !attachOnly) {
      // Returning silently here used to leave the pane on "connecting" with an
      // empty screen and no way to tell that nothing was ever attempted (the tab
      // pointed at a connection missing from the cache). Surface it instead.
      console.error('[Terminal] no connectConfig for tab', tabIdRef.current)
      onStatusChangeRef.current('error', 'connection config unavailable')
      return
    }

    const currentTabId = tabIdRef.current

    // Colorize AI-issued command lines and their output on this terminal (see
    // the ai-term-mark state machine above). Filtered to this tab; the backend
    // emits begin/end around every run_command_on_terminal.
    let unlistenAiMark: (() => void) | null = null
    listen<AiTermMark>('ai-term-mark', (event) => {
      const m = event.payload
      if (m.tabId !== currentTabId) return
      if (m.mark === 'begin') {
        beginAiMark(m)
        clearAiBadgeTimeout()
        setAiBadge({ state: 'running', seq: m.seq, command: m.command })
      } else if (m.mark === 'end') {
        endAiMark(m)
        // Only the badge for the currently running command gets updated; a
        // stale end (different seq) is ignored.
        setAiBadge((prev) => {
          if (prev && prev.seq !== m.seq) return prev
          return {
            state: 'done',
            seq: m.seq,
            command: m.command,
            elapsedMs: m.elapsedMs ?? 0,
            timedOut: m.timedOut,
            truncated: m.truncated,
          }
        })
        clearAiBadgeTimeout()
        aiBadgeTimeoutRef.current = setTimeout(() => setAiBadge(null), 3000)
      } else if (m.mark === 'error') {
        // Error marks reset the coloring state machine too (a begin may or may
        // not have fired before the rejection).
        endAiMark(m)
        setAiBadge({
          state: 'error',
          seq: m.seq,
          command: m.command,
          error: m.error ?? t('aiTermError'),
        })
        clearAiBadgeTimeout()
        aiBadgeTimeoutRef.current = setTimeout(() => setAiBadge(null), 5000)
      }
    }).then((un) => {
      unlistenAiMark = un
    })

    // Font / cursor come from the appearance registry so the settings page and
    // the AI bridge can change them live (subscription below).
    const appearance = getTerminalAppearance()
    const term = new Terminal({
      cursorBlink: appearance.cursorBlink,
      cursorStyle: appearance.cursorStyle,
      fontSize: appearance.fontSize,
      fontFamily: appearance.fontFamily,
      lineHeight: appearance.lineHeight,
      smoothScrollDuration: appearance.smoothScrollDuration,
      scrollSensitivity: appearance.scrollSensitivity,
      scrollback: maxScrollback ?? 5000,
      // NOTE: do NOT enable `windowsMode`. It is the legacy winpty / pre-1903
      // ConPTY workaround (forces a line feed at the right edge and disables
      // reflow) and actively misaligns rows against a modern ConPTY, which
      // already emits proper VT sequences.
      // Palette lives in src/lib/theme.ts (shared with SessionViewer) and follows
      // both the UI theme and the "terminal palette" setting. The subscription
      // registered below re-applies it whenever either changes.
      theme: xtermTheme(getTerminalTheme()),
      // Left at 1 on purpose: this option rewrites *every* low-contrast cell,
      // which would override the themed palette and our injected 24-bit
      // highlight colours. Unreadable dircolors pairs are handled narrowly in
      // ./terminal/sgrContrast.ts instead.
      minimumContrastRatio: 1,
      allowProposedApi: true,
    })

    const fitAddon = new FitAddon()
    term.loadAddon(fitAddon)
    // Serialize addon snapshots the full screen (colors + cursor) so a re-mounted
    // instance (float pop-out / dock-back) can replay it exactly.
    const serializeAddon = new SerializeAddon()
    term.loadAddon(serializeAddon)
    // Published so the pane can be handed to a float window *before* this
    // instance is unmounted (the teardown snapshot below only reaches this
    // window's cache, and the float window has its own heap).
    serializeRef.current = () => serializeAddon.serialize()
    // Unicode 11 width table: the xterm default (v6) sizes emoji like 🌐 as one
    // cell while the emoji font draws them ~2 cells wide, so the glyph swallows
    // the following space and prompts (starship `$os`) render cramped. Other
    // terminals (Windows Terminal / VS Code) already use v11 widths.
    const unicode11Addon = new Unicode11Addon()
    term.loadAddon(unicode11Addon)
    term.unicode.activeVersion = '11'
    term.open(containerRef.current)

    // The DOM renderer ignores `customGlyphs`, so ░/▒/▓ and box-drawing characters
    // come from the font face — coarse dot matrices that alias at terminal sizes
    // (BUGS.md B46 ③). The webgl renderer draws those glyphs itself, crisply and
    // independent of which font the machine has. Loaded behind a dynamic import so
    // a webview without WebGL silently keeps the DOM renderer.
    let webglAddon: { dispose(): void } | null = null
    let webglDisposed = false
    // A lost context (sleep/resume, remote-desktop switch, driver reset) used to
    // leave the pane on the DOM renderer for the rest of the session — visibly
    // slower with no way back. Recreate the addon a bounded number of times.
    let webglRetries = 0
    const WEBGL_MAX_RETRIES = 3
    const WEBGL_RETRY_DELAY_MS = 1500
    // @xterm/addon-webgl waits 3 s after `webglcontextlost` before firing
    // onContextLoss (it hopes for a `webglcontextrestored` first); measured
    // recovery was 3 s + our 1.5 s retry. Watch the canvas ourselves and rebuild
    // after a short grace, so a real loss recovers in about 1 s. The addon's
    // late callback is ignored through `earlyLoss`.
    const WEBGL_EARLY_LOSS_GRACE_MS = 600
    const earlyLoss = new WeakSet<object>()
    const rebuildWebgl = (addon: { dispose(): void }, immediate: boolean) => {
      if (earlyLoss.has(addon)) return
      earlyLoss.add(addon)
      try {
        addon.dispose()
      } catch {
        /* already torn down */
      }
      if (webglAddon === addon) webglAddon = null
      if (webglDisposed || webglRetries >= WEBGL_MAX_RETRIES || !mountedRef.current) return
      webglRetries += 1
      if (immediate) {
        loadWebglAddon()
        return
      }
      window.setTimeout(() => {
        if (!webglDisposed && mountedRef.current) loadWebglAddon()
      }, WEBGL_RETRY_DELAY_MS)
    }
    const watchEarlyContextLoss = (addon: { dispose(): void }) => {
      // `loadAddon` creates the renderer canvas synchronously, but keep a few
      // retries in case a future version defers it.
      const attach = (attempt: number) => {
        if (webglDisposed || webglAddon !== addon) return
        const canvases = term.element?.querySelectorAll<HTMLCanvasElement>('.xterm-screen canvas')
        if (!canvases || canvases.length === 0) {
          if (attempt < 5) window.setTimeout(() => attach(attempt + 1), 100)
          return
        }
        canvases.forEach((canvas) => {
          canvas.addEventListener(
            'webglcontextlost',
            () => {
              window.setTimeout(() => {
                if (webglDisposed || webglAddon !== addon || earlyLoss.has(addon)) return
                const gl = canvas.getContext('webgl2') || canvas.getContext('webgl')
                if (!gl || !gl.isContextLost()) return
                rebuildWebgl(addon, true)
              }, WEBGL_EARLY_LOSS_GRACE_MS)
            },
            { once: true },
          )
        })
      }
      attach(0)
    }
    // e2e asserts against the DOM grid (`.xterm-rows`); the flag is set by the
    // playwright fixture (e2e/ui/helpers/fixtures.ts).
    const e2eDomRenderer = (window as { __WROLP_E2E__?: boolean }).__WROLP_E2E__ === true
    const loadWebglAddon = () => {
      if (webglDisposed) return
      void import('@xterm/addon-webgl')
        .then(({ WebglAddon }) => {
          if (webglDisposed || !mountedRef.current) return
          const addon = new WebglAddon()
          addon.onContextLoss(() => rebuildWebgl(addon, false))
          term.loadAddon(addon)
          webglAddon = addon
          watchEarlyContextLoss(addon)
        })
        .catch(() => {
          /* no WebGL in this webview: stay on the DOM renderer */
        })
    }
    if (!e2eDomRenderer) loadWebglAddon()

    // Replay any scrollback cached from a previous mount (float pop-out / dock-back)
    // before fitting/connecting, so the user's prior output is restored. Done here
    // (not in the fit step) so every re-mounted instance restores content rather than
    // a transient instance overwriting the cache with empty output.
    replayScrollback(term, currentTabId)

    termRef.current = term
    fitRef.current = fitAddon
    // Announce the instance: effects that need a live xterm (the shared key
    // interceptor among them) key off this.
    setTermCreated((n) => n + 1)
    // xterm owns its palette in JS, so CSS tokens can't reach it — re-apply on
    // every theme / terminal-palette change for this instance's lifetime.
    const unsubTheme = subscribeTheme(() => {
      term.options.theme = xtermTheme(getTerminalTheme())
    })
    // Live-apply font / cursor changes pushed by the appearance registry (the
    // settings page or the AI UI bridge) to every open terminal instance.
    // Track the last-applied font so the atlas is only rebuilt when the font
    // actually changed (a change to an unrelated key must not flash the view).
    let lastFontFamily = ''
    let lastFontSize = 0
    const unsubAppearance = subscribeAppSettings(() => {
      const a = getTerminalAppearance()
      term.options.fontSize = a.fontSize
      term.options.fontFamily = a.fontFamily
      term.options.lineHeight = a.lineHeight
      term.options.smoothScrollDuration = a.smoothScrollDuration
      term.options.scrollSensitivity = a.scrollSensitivity
      term.options.cursorStyle = a.cursorStyle
      term.options.cursorBlink = a.cursorBlink
      // Reload the bundled Nerd Font at the new size and rebuild the renderer's
      // texture atlas when the font changed — xterm derives its cell metrics from
      // the font, so without this a changed font leaves stale glyphs and ghosts.
      if (a.fontFamily !== lastFontFamily || a.fontSize !== lastFontSize) {
        lastFontFamily = a.fontFamily
        lastFontSize = a.fontSize
        document.fonts.load(`${a.fontSize}px "WrolpNerdFont"`).then(
          () => {
            if (term.cols > 0 && term.rows > 0) {
              try {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                ;(term as any)._core?._renderService?.clear()
                fitAddon.fit()
                term.refresh(0, term.rows - 1)
              } catch {
                /* container may be momentarily 0-sized */
              }
            }
          },
          () => {
            console.warn('Terminal: bundled Nerd Font failed to load (size', a.fontSize + ')')
          },
        )
      }
      setTailRoomGlobal(readSetting('terminal.tailRoom')?.value === true)
      setLnGlobal(a.lineNumbers)
      setCdSuggestGlobal(readSetting('terminal.cdSuggest')?.value === true)
      setGhostSuggestGlobal(readSetting('terminal.ghostSuggest')?.value === true)
      setGhostAcceptMode(readSetting('terminal.ghostAccept')?.value === 'all' ? 'all' : 'word')
      setUsageFetchOn(readSetting('terminal.usageFetch')?.value !== false)
      setLnSymbol(continuationGlyph(a.continuationSymbol))
      applyTerminalFont(gutterRef.current)
      applyTerminalFont(ghostTextRef.current)
      fitAddon.fit()
    })
    // Register this instance so external callers (reconnect, "send to terminal")
    // can focus it. Overwrites any stale instance for the same tabId.
    latestTerminalByTab.set(currentTabId, term)

    // Clickable `ls` output: a single link provider makes directory/file names
    // from any parsed `ls` block hoverable (underline + pointer) and clickable.
    // Multiple listings accumulate (a new `ls` doesn't clear the old ones); the
    // provider matches against the live hovered line, so only entries whose
    // names are actually visible at the cursor produce links. xterm's linkifier
    // handles the mouse events natively — far more reliable than decoration
    // overlays for receiving clicks.
    const lsLinkProviderDisposable = term.registerLinkProvider({
      provideLinks: (bufferLineNumber, callback) => {
        const term = termRef.current
        const entries = lsEntriesRef.current
        if (!term || entries.size === 0) {
          callback([])
          return
        }
        const buf = term.buffer.active
        // Match entries against the *live* hovered line, not cached row keys.
        // xterm's `bufferLineNumber` is 1-based and `getLine` is 0-based, so the
        // hovered row is `bufferLineNumber - 1`. Reading the line text and
        // requiring the entry's name to sit exactly at its recorded column (plus
        // a name boundary) makes the click land on whatever is visibly under the
        // cursor — immune to scroll, to substring names (`dir` won't match a row
        // showing `dir1`), and to multiple listings sharing the buffer.
        const line = buf.getLine(bufferLineNumber - 1)
        if (!line) {
          callback([])
          return
        }
        // Candidates are grouped by the occurrence they matched, and only ONE
        // link is built per occurrence — see `pickLsLinkEntry`. Emitting one link
        // per entry let two listings of different directories that share a file
        // name both link the same text, and xterm's `links.find(…)` then took the
        // first: the older listing's entry, whose base dir is the other
        // directory. That is the "clicked the file in the new listing, got the
        // old listing's file" bug.
        const occurrences = new Map<
          string,
          { idx: number; len: number; cands: LsLinkCandidate<LsClickableEntry>[] }
        >()
        const links: ILink[] = []
        const cols = term.cols
        if (cols <= 0) {
          callback([])
          return
        }
        // A long `ls -l` line is wrapped by xterm across several visual rows of
        // width `cols`. The name may therefore be split across rows (e.g.
        // `longfile…` at the end of one row, `…name` at the start of the next),
        // and CJK / wide characters make a naive character-count mapping
        // between `entry.col` and xterm columns incorrect. We rebuild the full
        // logical line directly from the buffer, then map the name occurrence
        // back to the hovered visual row using each character's real xterm cell
        // column.
        // Walk up while the line at `firstRow` itself is marked `isWrapped`
        // (`isWrapped` means "this line is a continuation of the line above").
        let firstRow = bufferLineNumber - 1
        while (firstRow > 0) {
          const cur = buf.getLine(firstRow)
          if (cur && cur.isWrapped) firstRow--
          else break
        }
        const hoveredRowIdx = bufferLineNumber - 1 - firstRow

        // Reconstruct the logical line and a map from each logical character to
        // its global (0-based) xterm column. Reading cells directly handles
        // wide characters exactly as xterm renders them.
        //
        // NOTE on `isWrapped` semantics: a row with `isWrapped === true` is a
        // *continuation* of the row above, so the logical line's FIRST row
        // always has `isWrapped === false`. To walk down through the rest of
        // the logical line we must therefore check the NEXT row's `isWrapped`
        // (it continues the current row), never the current row's — checking
        // the current row breaks immediately after the first row, leaving the
        // wrapped remainder of the name out of `logicalText` and breaking
        // every wrapped `ls` link.
        type LogicalChar = { ch: string; globalCol: number; w: number }
        const logicalChars: LogicalChar[] = []
        let scanRow = firstRow
        while (true) {
          const l = buf.getLine(scanRow)
          if (!l) break
          const rowBase = (scanRow - firstRow) * cols
          for (let x = 0; x < l.length; x++) {
            const cell = l.getCell(x)
            if (!cell) continue
            const w = cell.getWidth()
            if (w === 0) continue // wide-char padding cell
            const ch = cell.getChars()
            // A never-written cell still occupies its column. Skipping it glued the
            // names of adjacent columns into one word, and the boundary check below
            // then rejected every `ls` column after the first (no whitespace before
            // it). Continuation cells of wide characters are gone already — they have
            // width 0 — so anything blank here is a one-column space.
            logicalChars.push({ ch: ch === '' ? ' ' : ch, globalCol: rowBase + x, w })
          }
          const next = buf.getLine(scanRow + 1)
          if (!next || !next.isWrapped) break
          scanRow++
        }
        if (logicalChars.length === 0) {
          callback([])
          return
        }
        const logicalText = logicalChars.map((c) => c.ch).join('')

        // Pass 1 — every entry that matches this line, grouped by the occurrence
        // it matched (same start + same length is the same piece of text). `row`
        // travels with it: it is a row of the entry's OWN listing, which is what
        // tells two same-named entries from different listings apart.
        let order = 0
        for (const [row, arr] of entries) {
          for (const entry of arr) {
            order += 1
            if (entry.name.length === 0) continue

            // Find the occurrence of the name nearest to the parsed column.
            // `entry.col` is a character offset in the (unwrapped) source text,
            // which matches `logicalText` because both are derived from the same
            // terminal output. Multiple matches are disambiguated by proximity.
            let bestIdx = -1
            let bestDist = Infinity
            let searchPos = 0
            while (true) {
              const idx = logicalText.indexOf(entry.name, searchPos)
              if (idx === -1) break
              const dist = Math.abs(idx - entry.col)
              if (dist < bestDist) {
                bestDist = dist
                bestIdx = idx
              }
              searchPos = idx + 1
            }
            if (bestIdx === -1) continue
            const len = entry.name.length

            // Boundary check so `bar` doesn't match inside `foobar`.
            const before = bestIdx > 0 ? logicalChars[bestIdx - 1].ch : undefined
            if (before !== undefined && !/\s/.test(before)) continue
            const afterChar =
              bestIdx + len < logicalChars.length ? logicalChars[bestIdx + len].ch : undefined
            const afterSlice = logicalChars
              .slice(bestIdx + len, bestIdx + len + 4)
              .map((c) => c.ch)
              .join('')
            const boundaryOk =
              afterChar === undefined ||
              /\s/.test(afterChar) ||
              afterSlice === ' -> ' ||
              /[@*=|/]/.test(afterChar)
            if (!boundaryOk) continue

            // Same start + same length is the same text, i.e. the same link —
            // two entries landing in one group are two listings that both
            // printed this name.
            const key = `${bestIdx}:${len}`
            const cand: LsLinkCandidate<LsClickableEntry> = { entry, row, order }
            const occ = occurrences.get(key)
            if (occ) occ.cands.push(cand)
            else occurrences.set(key, { idx: bestIdx, len, cands: [cand] })
          }
        }

        // Pass 2 — one link per occurrence, built from the entry this piece of
        // text actually belongs to (see `pickLsLinkEntry`).
        for (const { idx, len, cands } of occurrences.values()) {
          // Global column range of this occurrence (end is exclusive). The end is
          // the last character's own cell plus its width — NOT the next entry in
          // `logicalChars`, because that list skips empty cells and `ls` pads its
          // columns with empty cells: taking the next character's column drew the
          // underline across the whole padding gap, and for the last name on a line
          // all the way to the right margin.
          const startGlobalCol = logicalChars[idx].globalCol
          const lastChar = logicalChars[idx + len - 1]
          const endGlobalCol = lastChar.globalCol + lastChar.w

          // Which visual rows does the occurrence span?
          const occStartRow = Math.floor(startGlobalCol / cols)
          const occEndRow = Math.floor((endGlobalCol - 1) / cols)
          if (hoveredRowIdx < occStartRow || hoveredRowIdx > occEndRow) continue

          // Clip to the hovered row.
          const rowStartGlobalCol = hoveredRowIdx * cols
          const rowEndGlobalCol = (hoveredRowIdx + 1) * cols
          const linkStartGlobalCol = Math.max(startGlobalCol, rowStartGlobalCol)
          const linkEndGlobalCol = Math.min(endGlobalCol, rowEndGlobalCol)
          const localStart = linkStartGlobalCol - rowStartGlobalCol
          const localEnd = linkEndGlobalCol - rowStartGlobalCol
          if (localStart < 0 || localEnd <= localStart || localStart >= cols) continue

          // Top-left of the link text in buffer coordinates (for anchoring the
          // hover card above the entry name, independent of the mouse).
          const linkTopBufferRow = firstRow + occStartRow
          const linkLeftCol = startGlobalCol % cols
          // Which listing this text belongs to. Several listings can print the
          // same name, and each of their entries matched it above.
          const picked = pickLsLinkEntry(cands, linkTopBufferRow)
          if (!picked) continue
          const entry = picked.entry
          links.push({
            range: {
              start: { x: localStart + 1, y: bufferLineNumber },
              end: { x: localEnd + 1, y: bufferLineNumber },
            },
            text: entry.name,
            decorations: { pointerCursor: true, underline: true },
            hover: () => {
              // Card appears after a delay, anchored to the top-left of the entry
              // name (like VSCode) instead of following the mouse.
              if (linkTooltipEntryRef.current === entry) return
              if (linkTooltipShowTimer.current) clearTimeout(linkTooltipShowTimer.current)
              linkTooltipShowTimer.current = setTimeout(() => {
                linkTooltipShowTimer.current = null
                const pos = computeLinkAnchor(term, linkTopBufferRow, linkLeftCol)
                if (!pos) return
                linkTooltipEntryRef.current = entry
                // Render the card below the entry when it's near the top of the
                // viewport, so it isn't clipped/overlapped at the top-left corner.
                // A small downward nudge keeps it clearly under the name.
                let below = pos.y < 90
                // Above the name: nudge down 2px; below the name: nudge up 2px.
                let top = below ? pos.y + pos.cellH - 2 : pos.y + 2
                // Safety: even in the above case, never let the card climb above
                // the viewport — flip it below if it would.
                if (!below && top < 8) {
                  below = true
                  top = pos.y + pos.cellH - 2
                }
                setLinkTooltip({ x: pos.x, y: top, below, entry })
              }, 800)
            },
            leave: () => {
              if (linkTooltipShowTimer.current) {
                clearTimeout(linkTooltipShowTimer.current)
                linkTooltipShowTimer.current = null
              }
              // The pointer moved off the link *onto the card*: that is the
              // intended way to use it, so nothing is scheduled and the card stays.
              if (pointerOnCardRef.current) return
              // Otherwise give the pointer time to travel the couple of pixels onto
              // the card before it goes away.
              if (linkTooltipHideTimer.current) clearTimeout(linkTooltipHideTimer.current)
              linkTooltipHideTimer.current = setTimeout(hideLinkCard, 400)
            },
            activate: (event) => {
              // Follow the link only when Ctrl (Linux/Windows) or Cmd (macOS) is
              // held, matching VSCode's terminal link behavior.
              if (event.ctrlKey || event.metaKey) {
                onLsEntryClick(entry)
              }
            },
          })
        }
        callback(links)
      },
    })

    // ---- custom overlay scrollbar: track xterm's internal viewport ----
    scheduleScrollHide.current = () => {
      if (scrollHideTimer.current) clearTimeout(scrollHideTimer.current)
      scrollHideTimer.current = setTimeout(() => {
        setScrollThumb((p) => ({ ...p, show: false }))
      }, 1000)
    }
    const updateThumb = () => {
      const vp = viewportRef.current
      if (!vp) return
      const { scrollTop, scrollHeight, clientHeight } = vp
      const pct = scrollHeight > 0 ? clientHeight / scrollHeight : 0
      const h = Math.max(20, Math.round(clientHeight * pct))
      const maxT = clientHeight - h
      const maxS = scrollHeight - clientHeight
      const t = maxS > 0 ? Math.round((scrollTop / maxS) * maxT) : 0
      setScrollThumb((prev) => {
        if (prev.h === h && prev.t === t && prev.show) return prev
        return { h, t, show: true }
      })
      scheduleScrollHide.current()
    }

    // ---- tail room (末尾留白): xterm has no `scrollBeyondLastLine` equivalent ----
    //
    // xterm does not translate the DOM when scrolling: `Viewport.handleWheel` moves
    // `scrollTop`, `_handleScroll` maps it to `ydisp` (clamped to the buffer bottom) and
    // the renderer *repaints* the rows. A plain spacer would therefore be invisible — the
    // room needs two pieces:
    //
    //  1. `padding-bottom` on `.xterm-scroll-area`, which gives the viewport real scroll
    //     range *below* the buffer. The element is content-box and xterm only writes its
    //     inline `height` (its own `syncScrollArea` recomputes that on every buffer change,
    //     so a height tweak would be overwritten at once) — hence padding, and hence the
    //     explicit `box-sizing`: the app's global reset is border-box, which would make the
    //     padding eat into that height instead of extending it. The range is
    //     `min(viewport − one row, content − one row)`: the first term is the full-page
    //     case (the last line comes to rest on the top edge of the view instead of being
    //     pushed out of it), the second keeps a partly filled screen — a fresh shell, or
    //     one right after `cls` / `reset` / `clear` — from having blank scroll range where
    //     the wheel moves but nothing on screen does.
    //  2. Translating `.xterm-screen` by the overflow past the buffer bottom — that is what
    //     reveals the blank space. Only the *content* moves: `.xterm` (and with it the
    //     scrollable `.xterm-viewport`) has to keep covering the whole pane, otherwise the
    //     revealed strip is a dead zone where the wheel cannot scroll the terminal back.
    //     xterm's mouse maths reads `.xterm-screen`'s rect (`SelectionService`,
    //     `getCoordsRelativeToElement`), so selection / link hover stay aligned;
    //     `computeLinkAnchor` compensates with `tailRoomShiftRef`.
    //  3. Holding the user's offset against xterm's own re-pin. `Viewport._innerRefresh`
    //     writes `scrollTop = ydisp * rowHeight` on every buffer change, and while the user
    //     is in the room `ydisp` is already clamped to `baseY` (the bottom) — so any output
    //     snapped the view straight back to the buffer bottom and the room vanished. A
    //     Windows local shell (ConPTY) repaints on every keystroke, which made it look like
    //     the room never worked there at all.
    //  4. Anchoring on the *content* rather than the buffer. `scrollTop − bufferBottom` is
    //     how far past the last line the user has scrolled — but only while the buffer is
    //     at least one page tall, where "the buffer bottom" and "the bottom of the content"
    //     are the same row. In a partly filled screen (`baseY = 0`, i.e. the screen top)
    //     that formula pushed the handful of real lines straight out of the pane — exactly
    //     what a fresh shell, or one right after `cls` / `reset`, looks like. The last
    //     non-empty line is therefore the anchor, and both the room and the shift are
    //     clamped to it. On a full page the clamp equals the old value, so nothing about
    //     the established behaviour changes there.
    const syncTailRoom = () => {
      const el = term.element
      const vp = viewportRef.current
      if (!el || !vp) return
      const screen = el.querySelector<HTMLElement>('.xterm-screen')
      const scrollArea = el.querySelector<HTMLElement>('.xterm-scroll-area')
      // The line-number labels have to travel with the content, so they take the same
      // shift — otherwise the numbers would stay behind while their rows move up.
      const lnRowsEl = gutterRowsRef.current
      const clearRoom = () => {
        if (scrollArea?.style.paddingBottom) scrollArea.style.paddingBottom = ''
        if (scrollArea?.style.boxSizing) scrollArea.style.boxSizing = ''
        if (screen?.style.transform) screen.style.transform = ''
        if (lnRowsEl?.style.transform) lnRowsEl.style.transform = ''
        tailRoomShiftRef.current = 0
        tailRoomOffsetRef.current = 0
      }
      // A screen an interactive application owns — the alternate buffer (vim / less /
      // top …) AND inline TUIs such as CodeBuddy CLI — must never get the room: those
      // apps draw their own chrome below the input line, and shifting the grid under
      // them makes their frames land at the wrong offset (ghosted rows, borders drawn a
      // pixel off; BUGS.md B46).
      if (!tailRoomRef.current || isApplicationScreen(term)) {
        clearRoom()
        return
      }

      const rowHeight = screen && term.rows > 0 ? screen.clientHeight / term.rows : 0
      const buf = term.buffer.active
      // The last non-empty line of the *viewport*: the anchor everything is clamped to.
      // Scanning up from the bottom is O(1) in practice (the shell prompt is the bottom
      // line) and bounded by `term.rows`; `getLine` may return undefined for rows the
      // buffer has not grown into yet, hence the `length - 1 - baseY` cap.
      const bottomRow = Math.min(term.rows - 1, buf.length - 1 - buf.baseY)
      let lastContentRow = 0
      for (let r = bottomRow; r > 0; r--) {
        const line = buf.getLine(buf.baseY + r)
        if (line && line.translateToString(true).length > 0) {
          lastContentRow = r
          break
        }
      }
      // How far the content may be pushed up: far enough for its last line to sit on the
      // top edge of the view, not one pixel further. On a full page this is
      // `(rows - 1) * rowHeight` — the value the room has always used.
      const maxShift = Math.max(0, lastContentRow * rowHeight)
      const roomPx = Math.max(0, Math.min(Math.round(vp.clientHeight - rowHeight), maxShift))
      const room = roomPx > 0 ? `${roomPx}px` : ''
      if (scrollArea) {
        if (roomPx > 0) {
          if (scrollArea.style.boxSizing !== 'content-box') {
            scrollArea.style.boxSizing = 'content-box'
          }
        } else if (scrollArea.style.boxSizing) {
          // The content does not fill the view: there is no room to scroll into.
          scrollArea.style.boxSizing = ''
        }
        if (scrollArea.style.paddingBottom !== room) scrollArea.style.paddingBottom = room
      }

      // `ydisp` is clamped to `baseY`, so everything past `baseY * rowHeight` is pure
      // overflow — exactly the room added above.
      const bufferBottom = rowHeight > 0 ? buf.baseY * rowHeight : 0
      if (rowHeight > 0) {
        const userMoved = performance.now() - tailRoomUserScrollAtRef.current < 250
        if (userMoved) {
          // A real gesture: this offset is the user's choice (clamped to the room, so a
          // resize or a cleared screen can only shorten it).
          tailRoomOffsetRef.current = Math.max(0, Math.min(vp.scrollTop - bufferBottom, roomPx))
        } else if (vp.scrollTop < bufferBottom + tailRoomOffsetRef.current - 1) {
          // xterm pulled the view back to the buffer bottom (a write, a fit, a repaint).
          // Restore where the user put it; output keeps flowing below the last line.
          vp.scrollTop = bufferBottom + tailRoomOffsetRef.current
        }
      }
      const extra = rowHeight > 0 ? Math.max(0, Math.min(vp.scrollTop - bufferBottom, maxShift)) : 0
      // Snap to whole pixels. `rowHeight` is `clientHeight / rows`, almost always
      // fractional, so `extra` is too — and a fractional `translateY` puts the whole
      // grid on a half pixel, where the browser RESAMPLES every glyph: text turns
      // blurred/hatched and the previous frame bleeds through instead of settling
      // (exactly what the B46 screenshots show). `tailRoomShiftRef` must hold the
      // rounded value — `computeLinkAnchor` subtracts it to place the link tooltip.
      const shift = extra > 0.5 ? Math.round(extra) : 0
      const transform = shift > 0 ? `translateY(${-shift}px)` : ''
      if (screen && screen.style.transform !== transform) screen.style.transform = transform
      if (lnRowsEl && lnRowsEl.style.transform !== transform) lnRowsEl.style.transform = transform
      tailRoomShiftRef.current = shift
    }
    tailRoomSyncRef.current = syncTailRoom

    // --- Line-number gutter --------------------------------------------------
    // xterm has no gutter API, so this column is our own DOM: a real flex sibling of the
    // terminal (`.term-ln-gutter`) that takes width *away* from it rather than overlaying
    // it — which also means the existing `ResizeObserver` + `fit()` pick up the new `cols`
    // by themselves. Only the labels are ours to keep in step: xterm repaints its rows on
    // every scroll and every write, so `onRender` (and `onResize` for the row count) is
    // the only signal that knows which buffer line sits on which screen row.
    applyTerminalFont(gutterRef.current)
    const syncGutter = () => {
      const root = rootRef.current
      const rows = gutterRowsRef.current
      const el = term.element
      if (!root || !rows || !el) return
      const on = lnRef.current
      if (root.classList.contains('has-line-numbers') !== on) {
        root.classList.toggle('has-line-numbers', on)
      }
      // An interactive application gets no numbers: they would be meaningless, and an
      // inline TUI repaints every frame so the labels would also jitter. The *column*
      // stays in place while it is blank — collapsing it would narrow the terminal, and
      // the SIGWINCH that follows would make the app re-lay-out on every toggle. Covers
      // the alternate buffer (vim / less / top) and inline TUIs alike (BUGS.md B46).
      const appScreen = isApplicationScreen(term)
      if (root.classList.contains('is-alt') !== appScreen) {
        root.classList.toggle('is-alt', appScreen)
      }
      if (!on || appScreen) return
      // Keep the row list in step with the terminal. Self-healing on purpose: this covers
      // the initial fit, every resize and every font change without another subscription.
      if (lnRowsRef.current !== term.rows) {
        lnRowsRef.current = term.rows
        setLnRows(term.rows)
      }
      const buf = term.buffer.active
      // Width grows with the digit count only (never back down): the width change re-fits
      // the terminal and re-flows whatever runs on the far end, which is worth paying when
      // the count gains a digit but not when the scrollback prunes and it would shrink.
      const digits = lineNumberDigits(buf.length)
      if (digits > lnDigitsRef.current) {
        lnDigitsRef.current = digits
        root.style.setProperty('--ln-digits', String(digits))
      }
      // Row height = the cell height xterm is really using (the same read `syncTailRoom`
      // already does in this frame), so the labels sit on the glyph rows instead of
      // drifting by the 1–2px a `1lh` guess is out by.
      const screen = el.querySelector<HTMLElement>('.xterm-screen')
      const h = screen && term.rows > 0 ? screen.clientHeight / term.rows : 0
      if (h > 0 && Math.abs(h - lnRowHRef.current) > 0.5) {
        lnRowHRef.current = h
        root.style.setProperty('--ln-row-h', `${h}px`)
      }
      // Labels: O(rows) buffer reads, and a DOM write only where the text actually
      // changes — this runs once per rendered frame.
      const labels = computeRowLabels(buf, term.rows, lnSymbolRef.current)
      const nodes = rows.children
      for (let r = 0; r < labels.length && r < nodes.length; r++) {
        const node = nodes[r] as HTMLElement
        const next = labels[r] == null ? '' : String(labels[r])
        if (node.textContent !== next) node.textContent = next
      }
    }
    lnSyncRef.current = syncGutter
    // A `rows` change rebuilds the label list; `onRender` would only catch it on the next
    // painted frame, and a resize can arrive with nothing left to paint.
    const lnResizeDisposable = term.onResize(() => syncGutter())

    // Switching into the alternate buffer (vim / less / top) must drop the room even if
    // nothing scrolls — the guard above lives in `syncTailRoom`, so revisit it here. The
    // line numbers react to the same switch (they go blank), hence both syncs.
    const bufferChangeDisposable = term.buffer.onBufferChange(() => {
      syncTailRoom()
      syncGutter()
    })
    // The room's size depends on the *content* since B41, so it has to be revisited when the
    // content changes — `onRender` is the cheap signal for that (the renderer already batches
    // it once per frame, unlike `onWriteParsed`, which fires per output chunk). The gutter
    // reads the same signal: xterm repaints its rows on every scroll and every write, so
    // this is the only place that knows which buffer line sits on which screen row.
    const tailRoomRenderDisposable = term.onRender(() => {
      syncTailRoom()
      syncGutter()
    })

    const viewport = term.element?.querySelector('.xterm-viewport') as HTMLElement | null
    const onViewportScroll = () => {
      updateThumb()
      syncTailRoom()
    }
    if (viewport) {
      viewportRef.current = viewport
      viewport.addEventListener('scroll', onViewportScroll, { passive: true })
      updateThumb()
      syncTailRoom()
    }

    // Scroll *gestures*, told apart from xterm's own re-pin (see
    // `tailRoomUserScrollAtRef`): the wheel and xterm's Shift+Page/arrow scrolling. Plain
    // keystrokes deliberately do not count — typing while parked in the room keeps it.
    // Dragging the overlay scrollbar marks itself in `handleThumbMouseDown`.
    const markUserScroll = () => {
      tailRoomUserScrollAtRef.current = performance.now()
    }
    const tailRoomScrollKeys = new Set([
      'PageUp',
      'PageDown',
      'ArrowUp',
      'ArrowDown',
      'Home',
      'End',
    ])
    const onTailRoomWheel = () => markUserScroll()
    const onTailRoomKeyDown = (e: KeyboardEvent) => {
      if (e.shiftKey && tailRoomScrollKeys.has(e.key)) markUserScroll()
    }
    const gestureEl = containerRef.current
    gestureEl.addEventListener('wheel', onTailRoomWheel, { passive: true, capture: true })
    gestureEl.addEventListener('keydown', onTailRoomKeyDown, { capture: true })

    const onViewportMouseEnter = () => {
      if (scrollHideTimer.current) clearTimeout(scrollHideTimer.current)
      setScrollThumb((p) => ({ ...p, show: true }))
    }
    const onViewportMouseLeave = (e: MouseEvent) => {
      const rel = e.relatedTarget as HTMLElement | null
      if (rel?.closest('.term-scrollbar')) return
      scheduleScrollHide.current()
    }
    const vpEl = viewport as HTMLElement | undefined
    if (vpEl) {
      vpEl.addEventListener('mouseenter', onViewportMouseEnter)
      vpEl.addEventListener('mouseleave', onViewportMouseLeave)
    }

    // ResizeObserver on the viewport so the thumb updates when xterm re-flows — and so
    // the tail room is recomputed: both the room and the shift derive from the viewport
    // height and the row height, which `fit()` changes.
    let viewportRO: ResizeObserver | null = null
    if (viewport) {
      viewportRO = new ResizeObserver(() => {
        updateThumb()
        syncTailRoom()
      })
      viewportRO.observe(viewport)
    }

    // User input → SSH. During a transient double-mount (React mounts the new
    // terminal before unmounting the old one — e.g. on split/close/reconcile),
    // both instances for the same session can briefly be alive. The guard below
    // (activeTerminalByTab) ensures ONLY the registered, focused instance sends,
    // so a single keystroke is delivered exactly once — no dropped characters
    // (janky/laggy echo or input) and no duplicated characters (e.g. "ls"
    // reaching the shell as "lss").
    term.onData((data) => {
      // Only the registered active instance for this tabId may send. Stale
      // duplicate instances (transient double-mounts) are blocked here, so a
      // single keystroke is sent exactly once.
      if (activeTerminalByTab.get(currentTabId) !== term) return
      // Track the typed line for the command history BEFORE this keystroke is
      // applied: at Enter, `data` clears the projection, so the submitted command
      // has to be captured on the keystroke that owns it. `null` from the
      // projection means "cannot be known" (arrow keys, in-place edits) — the
      // buffer is then the only honest answer, so the line is dropped.
      const liveCmd = getInputLineAtCursorEnd(term)?.command ?? null
      const lag = typedLagRef.current
      const proj = projectInputLine(liveCmd, lag, data)
      typedLagRef.current = proj.lag
      typedLineRef.current =
        liveCmd === null || proj.line === null ? '' : liveCmd + unechoedTail(liveCmd, lag)
      // Keys typed since the last submit — the evidence used below to recognise a
      // stale row with the next command's first keys welded onto it. Anything that
      // edits in place or is injected (arrows, ^A, Tab completion, paste) makes the
      // typed text unknowable: drop the guard for that line rather than guess.
      if (!data.includes('\r') && !data.includes('\n')) {
        if (/[\x00-\x1f\x7f]/.test(data)) typedSinceSubmitRef.current = null
        else if (typedSinceSubmitRef.current !== null) typedSinceSubmitRef.current += data
      }
      // `cd` directory dropdown: judge the line BEFORE this keystroke's echo is
      // written back (it lags by one keystroke — plan §4.1). Must run before any
      // early return below, or a keystroke could go unjudged.
      cdEvalRef.current(data)
      // Ghost command completion: same projection, same reason, same rule about
      // running before the early returns — the grey tail has to follow the caret
      // key for key, not one key behind it.
      ghostEvalRef.current(data)
      // Capture the full command line (with tab-completed text) when the user
      // submits it, before the remote echo changes the buffer row.
      if (data.includes('\r') || data.includes('\n')) {
        // A command is being submitted — any pending echo recolor is for the line
        // we just highlighted above; stop awaiting it so stray output isn't
        // mistaken for a typed line.
        expectingEchoRef.current = false
        // An interactive application (a TUI) owns the screen: what looks like a
        // submitted command line is really the app's own input. Recording it as a
        // command is wrong, and starting an `ls`/print capture on it is worse — the
        // capture BUFFERS and re-emits the app's output, so its frames come back
        // with the cursor/clear sequences stripped (stale rows, broken box borders,
        // exactly BUGS.md B46). Skip every shell-oriented heuristic in that case.
        const appScreen = isApplicationScreen(term)
        // A lone Enter submits the buffer line under the caret, so read it once and
        // share it between the staleness test below and the parse further down.
        const isLoneEnter = /^[\r\n]+$/.test(data) && !appScreen
        const submitRow = term.buffer.active.baseY + term.buffer.active.cursorY
        const submitLine = isLoneEnter ? getCurrentCommandLine(term) : ''
        // The parsed form of that same line. `splitPromptCommand` alone cannot read a
        // RENDERED prompt (powerlevel10k): its segments share the row with the
        // command and its right prompt follows it, so the whole-row read would make
        // `cd "/opt"` look like `<icons> /opt cd "/opt"` — no `cd`, no `ls`, no
        // colours. `readSubmittedLine` cuts the row at the caret instead.
        const submitParsed = isLoneEnter ? readSubmittedLine(term) : null
        // A shell takes an Enter by moving to the next line, so the caret sitting on
        // the SAME row as the previous Enter means the screen has not repainted since
        // — this submit's own line is nowhere on screen yet, and the row under the
        // caret still holds the command already recorded. Recording it would be wrong
        // twice over: the text is stale, and whatever this Enter's own keystroke put
        // into `typedLineRef` describes that old row, not this command. Record
        // nothing: from here this submit's content genuinely cannot be known.
        const submitEchoed = submitParsed?.command.trim() ?? ''
        const submitTyped = typedLineRef.current.trim()
        // Bare-prompt repeated Enter: while the shell is slow to answer the last
        // empty Enter, every extra `\r` reaches the tty before its next prompt and
        // its echoed newline shows up as a blank row. Coalesce them into the one
        // in-flight submit until the answer prompt is on screen (settleEmptySubmit)
        // or the guard expires.
        const barePromptEnter =
          isLoneEnter &&
          submitParsed !== null &&
          submitParsed.prompt.trim().length > 0 &&
          submitEchoed === '' &&
          submitTyped === ''
        if (barePromptEnter) {
          if (
            emptySubmitPendingRef.current &&
            performance.now() - emptySubmitAtRef.current < EMPTY_SUBMIT_EXPIRE_MS
          ) {
            return
          }
          emptySubmitPendingRef.current = true
          emptySubmitAtRef.current = performance.now()
          emptySubmitRowRef.current = submitRow
        } else {
          emptySubmitPendingRef.current = false
        }
        const staleExtension =
          submitEchoed.length > 0 &&
          submitEchoed === lastSubmitCommandRef.current &&
          submitTyped.length > submitEchoed.length &&
          submitTyped.startsWith(submitEchoed)
        // The next command's first keys can be echoed onto a row the shell has not
        // left yet, and a late repaint re-serializes that merged row on a DIFFERENT
        // line — out of reach of the row guard and invisible to `staleExtension`
        // (the read line no longer equals the previous command). The text itself
        // betrays it: a recorded command with exactly the keys typed since that
        // submit welded to its end (`netstat -tnlp` → `netstat -tnlpnet`) was never
        // composed as one command. `null` typed-since (an in-place edit, a paste)
        // disables the test rather than risk rejecting a real command.
        const typedSince = typedSinceSubmitRef.current
        const welded = (line: string) =>
          typedSince !== null &&
          typedSince.length > 0 &&
          line.length > typedSince.length &&
          recentSubmitCommandsRef.current.some((prev) => line === prev + typedSince)
        const staleWelded = isLoneEnter && (welded(submitTyped) || welded(submitEchoed))
        const staleSubmit =
          isLoneEnter && (lastSubmitRowRef.current === submitRow || staleExtension || staleWelded)
        // Arm on EVERY submitted Enter, whatever the row happens to read. A blank
        // read (right after `clear`, before the repainted prompt) and a paste — whose
        // newlines ride inside one `onData` block, so `isLoneEnter` is false — both
        // used to leave the guard pointing at an older row, which is how the next
        // Enter read the late echo of the line already recorded and saved it again
        // with one character glued on the end.
        lastSubmitRowRef.current = submitRow
        typedSinceSubmitRef.current = ''
        if (shellReadyRef.current && !appScreen && !staleSubmit) {
          commitSubmittedCommands(term, data, currentTabId)
        }
        // A lone Enter submits a single command: detect print-style commands
        // (`cat`/`head`/`tail`) and `ls`-style listings for their respective
        // capture machines. The prompt is captured from the same buffer line so
        // capture can end precisely when the next prompt arrives.
        if (isLoneEnter) {
          const { prompt, command: echoed } = submitParsed ?? splitPromptCommand(submitLine)
          // A RENDERED prompt (powerlevel10k) repaints this very row right after
          // Enter with its transient prompt, so the pre-Enter recolor is lost —
          // queue one repaint for the row once the shell has moved off it.
          if (submitParsed?.rendered && echoed.trim()) {
            submittedRepaintRef.current = {
              row: submitRow,
              at: performance.now(),
              command: echoed.trim(),
            }
          }
          // The buffer is one echo behind whenever the shell has not repainted the
          // input line yet — ConPTY does that a poll later, so `docker ps` can read
          // back as `docker p`, or as a bare prompt with nothing echoed at all.
          // `typedLineRef` carries the same line plus the missing tail; it is only
          // trusted when it simply EXTENDS what the buffer already shows, so a stale
          // projection can never invent characters.
          const typed = typedLineRef.current.trim()
          const command = typed.length > echoed.length && typed.startsWith(echoed) ? typed : echoed
          // A pager prompt (`---- More ----`, `--More--`, `-- MORE --`, `---(more)---`)
          // is device OUTPUT awaiting a keypress, not a submitted command. Skip the
          // command-processing block (cwd tracking / capture machines / echo recolor) so
          // paging through long output isn't mistaken for a command input. This mirrors
          // the guard in `commitSubmittedCommands`; without it a fast Enter on a pager
          // prompt still got classified as a command. The keystroke itself is still
          // forwarded to the device below — only the bookkeeping is skipped.
          if (!isPagerPrompt(command)) {
            // Expect ConPTY's repaint of this line before the shell's output. Set
            // on the Enter itself, not on the parsed command: a fast Enter can
            // beat the poll that drains the typed characters, leaving `command`
            // empty while the echo chunk still carries cursor moves.
            if (isLocal) pendingSubmitEchoRef.current = true
            // Track directory changes (local AND ssh) by following cd/Set-Location.
            // The backend never updates LocalShell.cwd on `cd`, and SSH prompts only
            // show a *relative* cwd, so we keep the real (absolute) cwd here for `ls`
            // link resolution. SSH is seeded from $HOME on the first `cd`.
            if (command) {
              // Feed the pane's command-history dropdown (the pane owns the list,
              // so a float-out / dock-back re-mount keeps it). The same two rules
              // `commitSubmittedCommands` applies decide it: the line must carry a
              // shell prompt, and it must not be a program's own question with the
              // answer on the same row. Without them an output row the user merely
              // stepped on with Enter (`28Z WARN bevy_ecs::...`, `Delete? [Y/n] y`)
              // became a saved command.
              if (prompt && !staleSubmit && !isInteractiveQuestion(prompt + command)) {
                const submitted = command.trim()
                lastSubmitCommandRef.current = submitted
                // Newest first, de-duplicated, bounded: only the recent few can be
                // the prefix a late repaint welds the next keys onto.
                recentSubmitCommandsRef.current = [
                  submitted,
                  ...recentSubmitCommandsRef.current.filter((c) => c !== submitted),
                ].slice(0, 10)
                onCommandSubmittedRef.current?.(command)
              }
              // Session-boundary commands switch the shell context: entering a
              // nested session (docker exec shell / interactive ssh) or leaving
              // one (exit/logout) makes the tracked cwd stale — it describes the
              // OUTER shell, not what's on screen. Drop it so `ls` link bases
              // fall back to the prompt-derived cwd (see startLsCaptureIfMatch).
              if (isNestedSessionEntry(command)) {
                nestedDepthRef.current += 1
                nestedCwdRef.current = null
                // A manually typed `docker exec` shell — remember the container so
                // `ls` click type resolution queries the CONTAINER filesystem (not
                // the host SFTP) and cwd tracking stays container-relative.
                const entered = parseDockerExecContainer(command)
                if (entered) {
                  dockerContainerRef.current = entered
                  // Ask the container shell where it is while nothing is on
                  // screen: its prompt may carry no path (starship), and the
                  // first bare `ls` needs a base + map to be painted by kind.
                  seedInnerCwd()
                }
                cwdRef.current = null
              } else if (isNestedSessionExit(command)) {
                // Leaving a nested session, or exiting a sidebar-opened docker exec
                // shell back to the host — drop the nested state so `ls` link
                // bases fall back to the host cwd again.
                if (nestedDepthRef.current > 0) nestedDepthRef.current -= 1
                nestedCwdRef.current = null
                dockerContainerRef.current = null
                cwdRef.current = null
              }
              const trimmedCmd = command.trim()
              // Follow `mv` inside the host shell so a listing made before the
              // move still opens the file at its new location (B22).
              if (!nestedShellRef.current) {
                const move = parseMvMove(trimmedCmd, cwdRef.current)
                if (move) mvMovesRef.current = [...mvMovesRef.current, move].slice(-20)
              }
              const t0 = trimmedCmd.split(/\s+/)[0]?.toLowerCase() ?? ''
              const isCdCmd = t0 === 'cd' || t0 === 'chdir' || t0 === 'set-location' || t0 === 'sl'
              // Windows drive switch — `D:` on its own (cmd / PowerShell) changes
              // the current drive and is NOT a `cd`, so the branch below never
              // fires and the tracked cwd would stay on the old drive: every `ls`
              // link opened afterwards would resolve against the wrong directory.
              // cmd even keeps a separate cwd per drive, so the resulting directory
              // cannot be derived here. Drop the tracked cwd instead and let the
              // next `ls` take its base from the prompt, which cmd/PowerShell
              // always print accurately (`D:\data>` / `PS D:\data>`).
              const onWindowsPath = /^[A-Za-z]:[\\/]/.test(cwdRef.current ?? '')
              const driveSwitch = isLocal
                ? /^[A-Za-z]:$/i.test(isCdCmd ? (trimmedCmd.split(/\s+/)[1] ?? '') : t0)
                : false
              if (isLocal && onWindowsPath && driveSwitch) {
                queueCwdChange(() => setCwd(null))
              } else if (isCdCmd) {
                // Strip the `--` end-of-options marker and common flags (e.g.
                // `cd -- /path`, `cd -L /path`) so the real target is parsed.
                let cdRaw = trimmedCmd.slice(t0.length).trim()
                cdRaw = cdRaw.replace(/^--\s+/, '').replace(/^-[LP]\s+/, '')
                // cmd's drive-switching form is `cd /d D:\data`: without stripping
                // the `/d` the first token would be `/d` and the target would
                // resolve to a bogus unix-ish `/d`. Only stripped when a Windows
                // absolute path follows, so a real `cd /d` on Unix is untouched.
                if (isLocal) cdRaw = cdRaw.replace(/^\/d\s+(?=[A-Za-z]:[\\/])/i, '')
                const arg = cdRaw.split(/\s+/)[0] ?? ''
                // Context as of the moment the line was submitted: the shell
                // may have entered/left a nested session by the time the queued
                // task runs, and this command belongs to the old context.
                const nestedNow = nestedShellRef.current
                // Queued, not fired in parallel — see queueCwdChange. Resolving
                // a relative target from `cwdRef` while an older `cd` is still
                // awaiting its existence check is what made the tracked cwd
                // stall several directories behind the shell.
                queueCwdChange(async () => {
                  // Docker exec shells: `cd` runs inside the container — the
                  // host-tracked cwd can't describe container paths, so track the
                  // inner shell's cwd separately (seeded by the hidden `pwd` query
                  // on the first listing) and let an unknowable target (`cd ~`,
                  // `cd -`, bare `cd`) drop it so the next listing asks again.
                  if (nestedNow) {
                    const next = resolveCdTarget(arg, nestedCwdRef.current)
                    if (!next) {
                      // `cd ~`, `cd -`, a bare `cd`: unknowable from the line —
                      // drop it so the next listing asks the shell itself.
                      nestedCwdRef.current = null
                      return
                    }
                    // Same rule as the host branch below: a FAILED `cd` leaves the
                    // shell where it was, so the computed path must not be adopted
                    // before the container confirms it exists.
                    try {
                      if (await fsFileExists(lsFsTarget(), next)) {
                        nestedCwdRef.current = next
                        prefetchInnerDirMap(next)
                      }
                    } catch {
                      /* keep the previous inner cwd */
                    }
                    return
                  }
                  // SSH: seed the cwd from the shell's real directory (a hidden
                  // `pwd` query) when we don't yet track an absolute cwd. We never
                  // guess from $HOME, since the dir need not live under it. Inside
                  // a nested session the query would hit the OUTER shell, so skip
                  // it — absolute `cd` targets still resolve, relative ones fall
                  // back to the prompt on the next `ls`.
                  if (!isLocal && cwdRef.current == null && nestedDepthRef.current === 0) {
                    try {
                      const real = await fetchRemoteCwd()
                      if (real && cwdRef.current == null) setCwd(real)
                    } catch {
                      /* keep null; will fall back to the prompt */
                    }
                  }
                  const next = resolveCdTarget(arg, cwdRef.current)
                  if (!next) {
                    // `cd ~`, `cd -`, a bare `cd`: the shell moved somewhere whose
                    // absolute path cannot be derived from the command line. Keep
                    // the previous directory tracked anyway and the next `ls`
                    // lists, colours and resolves against a directory the user has
                    // already left — every entry loses its directory type and every
                    // click opens the same-named entry of the OLD directory. So drop
                    // it: the `ls` capture then asks the shell itself (the hidden
                    // `pwd` query) or falls back to the prompt, both of which are
                    // current. Same treatment as the drive switch above.
                    setCwd(null)
                    return
                  }
                  // Don't trust the computed path — verify the directory actually exists
                  // before updating the tracked cwd. A failed `cd` leaves the shell in
                  // its current directory, so using the bogus target would make all
                  // subsequent `ls` links point to a non-existent base.
                  try {
                    const exists = await fsFileExists(lsFsTarget(), next)
                    if (exists) setCwd(next)
                  } catch {
                    /* fall through: keep old cwd; ls links will use prompt as fallback */
                  }
                })
              }
            }
            // F1: recolor the typed command (and, if the PS1 is uncolored, its
            // trailing symbol) right before the shell processes the Enter. The line
            // is already on screen uncolored; we rewrite it in place.
            // Skip for Telnet/Serial until the shell prompt is detected.
            if (shellReadyRef.current) {
              highlightCurrentCommandLine(term)
            }
            // NOTE: do NOT clearLsLinks() on Enter. A previous `ls` listing stays
            // visible on screen across ordinary commands (Enter, `cd`, `cat`, a
            // new `ls`…) and should remain clickable throughout. The link provider
            // matches the *live* hovered line (column-anchored + name-boundary),
            // so entries can't produce phantom links once their rows scroll off —
            // they simply stop matching. Each entry carries its own baseDir, so a
            // click always resolves against the listing it came from, even after
            // a newer `ls` elsewhere. Links are cleared only on:
            //   `clear` / disconnect / reconnect / AI command / unmount.
            // Clear any stale table capture first so a non-table command (e.g.
            // `echo hi` right after `df`) can't be wrongly colored as a table.
            resetTableCapture()
            // TODO(临时): 暂注释命令输出相关高亮（表格/print），保留输入高亮与 ls/dir。
            // startCaptureIfPrint(command, prompt)          // 命令输出高亮：cat/head/tail
            // Telnet has no SFTP channel, so `ls` entries can't be resolved or
            // opened — skip the clickable-link capture entirely for it.
            if (!isTelnet && !isBmc) startLsCaptureIfMatch(command, prompt) // ls/dir 着色+可点击
            // startTableCaptureIfMatch(command, prompt)     // 命令输出高亮：df/ps/free/netstat/...
          }
        }
      }
      // Mark that we are awaiting this keystroke's echo so the post-echo recolor
      // in writeOutput knows the line is a typed command (not program output).
      // Coloring is done ONLY once the echo is written back (race-free with the
      // async SSH echo — no rAF rewrite that could erase in-flight characters).
      // For Telnet/Serial only start expecting echoes after a real shell prompt
      // has been detected, so login/password prompts are not corrupted.
      if (shellReadyRef.current && !/^[\r\n]+$/.test(data)) {
        expectingEchoRef.current = true
      }
      if (isLocal) {
        // Flush the echo the same way SSH does below. Local output waits for the
        // next 100ms poll otherwise, so ConPTY's repaint of the typed line can
        // land AFTER the Enter that submitted it: the buffer still reads a bare
        // prompt (or a truncated command) at that instant, and what gets recorded
        // in the command history is that stale line — `docker p` for `docker ps`,
        // or nothing at all when nothing had been echoed yet.
        localSendInput(currentTabId, data)
          .then(() => flushPollRef.current())
          .catch((err) => console.error('local_send_input error:', err))
      } else if (isSerial) {
        serialSendInput(currentTabId, data).catch((err) =>
          console.error('serial_send_input error:', err),
        )
      } else if (isTelnet) {
        telnetSendInput(currentTabId, data).catch((err) =>
          console.error('telnet_send_input error:', err),
        )
      } else if (isBmc) {
        bmcSendInput(currentTabId, data).catch((err) => console.error('bmc_send_input error:', err))
      } else {
        sendInput(currentTabId, data)
          .then(() => {
            // Flush the output buffer right away so the remote echo of the
            // keystroke we just sent shows up immediately instead of waiting for
            // the next 100ms poll — otherwise fast typing looks like the echo
            // "doesn't keep up" (echo lagging behind). `flushPollRef` reuses the
            // single-flight poll, so this neither doubles what the interval poll
            // writes later nor races it for chunk order.
            flushPollRef.current()
          })
          .catch((err) => console.error('send_input error:', err))
      }
    })

    // A ghost tail is a fixed overlay placed from the caret at keystroke time. When
    // output moves the text with no keystroke behind it — an accept's own echo, a
    // prompt printed by the shell, anything arriving on a poll — the overlay would
    // stay at its old viewport coordinate and read as a glyph stranded mid-screen.
    // One refresh per parsed write batch is enough: the batch is applied by then.
    const ghostWriteDisposable = term.onWriteParsed(() => ghostWriteRef.current())

    // Focus on click
    const handleClick = () => {
      term.focus()
    }
    containerRef.current.addEventListener('click', handleClick)

    // Right-click context menu for copy/paste/select-all
    const handleContextMenu = (e: MouseEvent) => {
      e.preventDefault()
      e.stopPropagation()
      const term = termRef.current
      setCtxMenu({
        x: e.clientX,
        y: e.clientY,
        pending: term ? (getPendingInputText(term) ?? '') : '',
      })
    }
    containerRef.current.addEventListener('contextmenu', handleContextMenu)

    // Fit + optionally propagate the new size to the shell. When the container
    // is hidden (display:none — e.g. a file editor overlay covers this pane),
    // `fit()` resolves to 0 columns/rows; sending that to ConPTY poisons the
    // local shell's width (SIGWINCH to 0 cols) and the prompt repaints
    // truncated/misaligned after switching back. So only propagate real sizes.
    const maybeFitAndResize = () => {
      if (!isActiveRef.current || !fitRef.current) return
      const container = containerRef.current
      if (!container || container.clientWidth === 0 || container.clientHeight === 0) return
      // `fit()` already reflows and repaints; an extra full-screen `refresh()` here
      // repainted every row on every frame of a split-drag or window resize.
      fitRef.current.fit()
      // B16: only send a resize when the geometry actually changed. Sending the
      // same cols/rows repeatedly makes the remote shell repaint its prompt for
      // nothing, and — worse — re-triggers xterm's scrollback reflow, which can
      // race the shell's own SIGWINCH repaint and corrupt rows (the truncated /
      // duplicated prompt artifacts). A changed-size check collapses these.
      if (
        term.cols > 0 &&
        term.rows > 0 &&
        (term.cols !== lastColsRef.current || term.rows !== lastRowsRef.current)
      ) {
        lastColsRef.current = term.cols
        lastRowsRef.current = term.rows
        sendResize(term)
      }
    }

    // B16: coalesce bursts of resize events (window drag fires ResizeObserver +
    // window.resize many times per frame) into a single fit/sendResize per
    // animation frame. This avoids a pile-up of reflow-vs-SIGWINCH races that
    // leave the terminal misaligned with duplicated/truncated prompt lines.
    let resizeFrameId: number | null = null
    const scheduleFitAndResize = () => {
      if (resizeFrameId != null) return
      resizeFrameId = requestAnimationFrame(() => {
        resizeFrameId = null
        maybeFitAndResize()
      })
    }

    // Window resize
    const handleResize = () => {
      scheduleFitAndResize()
    }
    window.addEventListener('resize', handleResize)

    // Use ResizeObserver to monitor container size changes (more accurate than window resize)
    if (containerRef.current) {
      resizeObserverRef.current = new ResizeObserver(() => {
        scheduleFitAndResize()
      })
      resizeObserverRef.current.observe(containerRef.current)
    }

    // Re-fit once web fonts (Nerd Fonts etc.) finish loading. xterm measures cell
    // metrics at fit() time, so a fit that ran before the font arrived computes
    // wrong cols/rows and the prompt renders truncated until a manual resize.
    if (typeof document !== 'undefined' && document.fonts?.ready) {
      document.fonts.ready.then(() => maybeFitAndResize()).catch(() => {})
    }

    // One poll loop per terminal. A round still awaiting `poll_output` makes the
    // next tick skip instead of firing a second request — two overlapping
    // resolves would interleave chunks into xterm out of order. The skipped tick
    // only sets a flag, so the in-flight round pulls again when it finishes.
    // Cadence: 100 ms for the focused pane, 400 ms for a visible-but-unfocused
    // one, and no timer at all while the owning workspace (or the window) is
    // hidden — coming back kicks one immediate catch-up round.
    const POLL_FAILURES_BEFORE_ALERT = 5
    const pollDelayMs = () => (isFocusedRef.current && isVisibleRef.current ? 100 : 400)
    const stopPolling = () => {
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current)
        pollTimerRef.current = null
      }
    }
    // A session that dies mid-handshake (a BMC that never answers, a rejected
    // RAKP) writes its failure line into the poll buffer and *then* emits
    // `connection-closed`. Stopping the loop right there left that line unread —
    // the pane went blank with no explanation at all. This drains exactly one
    // more round after the close event, ordered through the same single-flight
    // guard as every other round.
    const drainAfterClose = async (): Promise<void> => {
      pollCloseDrainRef.current = false
      try {
        const chunks = await pollOutput(currentTabId)
        for (const chunk of chunks) writeOutput(chunk)
      } catch {
        // The session is gone; there is nothing left to report.
      }
      connectedRef.current = false
      stopPolling()
    }
    const pollOnce = async (): Promise<void> => {
      if (pollInFlightRef.current) {
        pollPendingRef.current = true
        return
      }
      if (document.hidden || !connectedRef.current || !isVisibleRef.current) return
      pollInFlightRef.current = true
      try {
        const chunks = await pollOutput(currentTabId)
        if (chunks.length > 0) {
          for (const chunk of chunks) writeOutput(chunk)
        }
        pollFailuresRef.current = 0
        pollErrorNotifiedRef.current = false
      } catch (err) {
        // Do not swallow polling failures: the tab can still look "connected"
        // while no output ever reaches the screen. Report once per failure
        // streak (a successful round above resets it) so a broken IPC channel
        // surfaces without spamming one toast per tick.
        pollFailuresRef.current += 1
        if (
          pollFailuresRef.current >= POLL_FAILURES_BEFORE_ALERT &&
          !pollErrorNotifiedRef.current
        ) {
          pollErrorNotifiedRef.current = true
          const errMsg = typeof err === 'string' ? err : (err as any)?.message || String(err)
          onNotifyRef.current?.('error', t('terminalOutputSyncFailed', { err: errMsg }))
        }
      } finally {
        pollInFlightRef.current = false
        if (mountedRef.current && pollCloseDrainRef.current) {
          void drainAfterClose()
        } else if (pollPendingRef.current && mountedRef.current) {
          pollPendingRef.current = false
          void pollOnce()
        }
      }
    }
    const schedulePoll = (immediate: boolean) => {
      stopPolling()
      if (!connectedRef.current || document.hidden || !isVisibleRef.current) return
      pollTimerRef.current = setTimeout(
        () => {
          pollTimerRef.current = null
          if (document.hidden || !connectedRef.current || !isVisibleRef.current) return
          void pollOnce().finally(() => {
            if (mountedRef.current) schedulePoll(false)
          })
        },
        immediate ? 0 : pollDelayMs(),
      )
    }
    const startPolling = () => schedulePoll(true)
    // Reconnect paths live in another effect, so they reach the same loop through
    // this ref instead of growing a second interval of their own.
    startPollingRef.current = startPolling
    // A keystroke's echo must show now, but it must not open a second poll: if a
    // round is already in flight, ask that one to pull again the moment it lands.
    flushPollRef.current = () => {
      if (pollInFlightRef.current) {
        pollPendingRef.current = true
        return
      }
      void pollOnce()
    }

    // Stop polling (and mark disconnected) when the backend reports the SSH
    // connection closed, instead of keeping the loop running forever.
    let unlistenClosed: (() => void) | null = null
    listen<{ tabId: number; reason?: string }>('connection-closed', (event) => {
      if (event.payload.tabId !== currentTabId) return
      closedDuringConnectRef.current = true
      // Drain the closing text first (see drainAfterClose). When a round is
      // already in flight it sets the flag and that round's tail does the drain,
      // so two `poll_output` calls can never overlap or reorder chunks.
      pollCloseDrainRef.current = true
      if (pollInFlightRef.current) return
      void drainAfterClose()
    }).then((un) => {
      unlistenClosed = un
    })

    // When the window becomes visible again, drain any output that accumulated
    // while it was hidden in one immediate poll (next tick would otherwise wait
    // for the full interval — this makes it feel instant).
    const handleVisibility = () => {
      if (document.hidden) stopPolling()
      else startPollingRef.current()
    }
    document.addEventListener('visibilitychange', handleVisibility)

    // Wait for container to get actual layout dimensions, fit to get real cols/rows, then connect SSH with those dimensions
    const doConnect = () => {
      const cols = term.cols
      const rows = term.rows
      console.log(`[Terminal] initial fit done: ${cols}x${rows}, starting connect`)
      onSizeChangeRef.current?.(cols, rows)
      // Seed the last-sent geometry so the first ResizeObserver tick after
      // connect doesn't re-send an identical size (which would trigger a
      // spurious SIGWINCH repaint and risk misalignment).
      lastColsRef.current = cols
      lastRowsRef.current = rows
      closedDuringConnectRef.current = false
      // A float window adopts a session the main window already opened (see
      // `attachOnly`): there is nothing to connect — only to size, observe and
      // type into. Connecting again would replace the live session.
      if (attachOnly) {
        connectedRef.current = true
        onStatusChangeRef.current('connected')
        sendResize(term)
        startPolling()
        return
      }
      onStatusChangeRef.current('connecting')
      if (isLocal) {
        openLocalPty(
          currentTabId,
          dockerContainerRef.current,
          kubectlExecRef.current,
          localShellTypeRef.current,
          localCwd,
          localDistroRef.current,
          true,
          cols,
          rows,
        )
          .then(() => {
            if (closedDuringConnectRef.current) return
            connectedRef.current = true
            onStatusChangeRef.current('connected')
            seedInnerCwd()
            // Defer startPolling until after a confirmed-good fit+resize.
            // If we start polling now, the shell may emit its prompt at the
            // initial (possibly undersized) cols/rows, and even a later SIGWINCH
            // cannot fully fix already-rendered content. Waiting for the container
            // to reach its final geometry ensures the first frame of output is
            // rendered at the correct width — matching what the user sees after a
            // manual window resize.
            setTimeout(() => {
              if (!mountedRef.current) return
              if (fitRef.current && term.cols > 0 && term.rows > 0) {
                const prevCols = term.cols
                const prevRows = term.rows
                fitRef.current.fit()
                term.refresh(0, term.rows - 1)
                // Only propagate if geometry actually changed (avoids spurious
                // SIGWINCH when the initial fit was already correct).
                if (term.cols !== prevCols || term.rows !== prevRows) {
                  lastColsRef.current = term.cols
                  lastRowsRef.current = term.rows
                  sendResize(term)
                }
              }
              startPolling()
            }, 400)
          })
          .catch((err) => {
            const errMsg = typeof err === 'string' ? err : (err as any)?.message || String(err)
            // Show the error inside the terminal instead of hiding the pane,
            // so the user can see *why* the local shell failed to start.
            term.write(`\x1b[31m[local shell] failed to start: ${errMsg}\x1b[0m\r\n`)
            onStatusChangeRef.current('error', errMsg)
            console.error('open_local_shell error:', err)
          })
      } else if (isSerial) {
        const sCfg = cfg!
        connectSerial(
          {
            id: sCfg.id,
            name: sCfg.name || sCfg.portName || 'Serial',
            portName: sCfg.portName || '',
            baudRate: sCfg.baudRate ?? 9600,
            dataBits: sCfg.dataBits ?? 8,
            stopBits: sCfg.stopBits ?? 1,
            parity: sCfg.parity || 'none',
            flowControl: sCfg.flowControl || 'none',
            group: sCfg.group,
            workspaceId: sCfg.workspaceId,
          },
          currentTabId,
          cols,
          rows,
        )
          .then(() => {
            if (closedDuringConnectRef.current) return
            connectedRef.current = true
            onStatusChangeRef.current('connected')
            startPolling()
          })
          .catch((err) => {
            const errMsg = typeof err === 'string' ? err : (err as any)?.message || String(err)
            term.write(`\x1b[31m[serial] connect failed: ${errMsg}\x1b[0m\r\n`)
            onStatusChangeRef.current('error', errMsg)
            console.error('connect_serial error:', err)
          })
      } else if (isTelnet) {
        const tCfg = cfg!
        connectTelnet(
          {
            id: tCfg.id,
            name: tCfg.name || `${tCfg.username || ''}@${tCfg.host}`.replace(/^@/, ''),
            host: tCfg.host,
            port: tCfg.port || 23,
            username: tCfg.username || '',
            password: tCfg.password,
            autoLogin: tCfg.autoLogin ?? false,
            group: tCfg.group,
            workspaceId: tCfg.workspaceId,
          },
          currentTabId,
          cols,
          rows,
        )
          .then(() => {
            if (closedDuringConnectRef.current) return
            connectedRef.current = true
            onStatusChangeRef.current('connected')
            startPolling()
          })
          .catch((err) => {
            const errMsg = typeof err === 'string' ? err : (err as any)?.message || String(err)
            term.write(`\x1b[31m[telnet] connect failed: ${errMsg}\x1b[0m\r\n`)
            onStatusChangeRef.current('error', errMsg)
            console.error('connect_telnet error:', err)
          })
      } else if (isBmc) {
        const bCfg = cfg!
        // The RMCP+ handshake runs for seconds and stays completely silent until
        // it either succeeds or fails, so announce the attempt first: an empty
        // terminal must never be the only evidence that a BMC was tried.
        term.write(`\x1b[33m[BMC] connecting ${bCfg.host}:${bCfg.port || 623} ...\x1b[0m\r\n`)
        connectBmc(
          {
            id: bCfg.id,
            name: bCfg.name || `${bCfg.username || ''}@${bCfg.host}`.replace(/^@/, ''),
            host: bCfg.host,
            port: bCfg.port || 623,
            username: bCfg.username || '',
            password: bCfg.password,
            group: bCfg.group,
            workspaceId: bCfg.workspaceId,
          },
          currentTabId,
          cols,
          rows,
        )
          .then(() => {
            if (closedDuringConnectRef.current) return
            connectedRef.current = true
            onStatusChangeRef.current('connected')
            startPolling()
          })
          .catch((err) => {
            const errMsg = typeof err === 'string' ? err : (err as any)?.message || String(err)
            term.write(`\x1b[31m[BMC] connect failed: ${errMsg}\x1b[0m\r\n`)
            onStatusChangeRef.current('error', errMsg)
            console.error('connect_bmc error:', err)
          })
      } else {
        const sshCfg = cfg!
        connect(
          {
            id: sshCfg.id,
            name: sshCfg.name || `${sshCfg.username}@${sshCfg.host}`,
            host: sshCfg.host,
            port: sshCfg.port,
            username: sshCfg.username,
            password: sshCfg.password,
            keyPath: sshCfg.keyPath,
            group: sshCfg.group,
            workspaceId: sshCfg.workspaceId,
          },
          currentTabId,
          cols,
          rows,
          true,
        )
          .then(() => {
            if (closedDuringConnectRef.current) return
            connectedRef.current = true
            onStatusChangeRef.current('connected')
            nestedDepthRef.current = 0 // fresh shell: no nested session carry-over
            mvMovesRef.current = []
            seedInitialRemoteCwd()
            // Same deferred-fit-then-poll rationale as the local shell path:
            // ensure correct geometry before any output is rendered.
            setTimeout(() => {
              if (!mountedRef.current) return
              if (fitRef.current && term.cols > 0 && term.rows > 0) {
                const prevCols = term.cols
                const prevRows = term.rows
                fitRef.current.fit()
                term.refresh(0, term.rows - 1)
                if (term.cols !== prevCols || term.rows !== prevRows) {
                  lastColsRef.current = term.cols
                  lastRowsRef.current = term.rows
                  sendResize(term)
                }
              }
              startPolling()
            }, 400)
          })
          .catch((err) => {
            const errMsg = typeof err === 'string' ? err : (err as any)?.message || String(err)
            onStatusChangeRef.current('error', errMsg)
            console.error('connect error:', err)
          })
      }
    }

    const waitForLayoutAndFit = async () => {
      // Wait for the bundled Nerd Font before measuring cells. If fit() runs
      // with a fallback font, the column width is wrong and the shell prompt is
      // misaligned until the window is manually resized.
      await document.fonts.load('14px "WrolpNerdFont"').catch(() => {
        /* fall back to the current font if the bundled font fails to load */
      })
      const container = containerRef.current
      if (!container) return
      const w = container.clientWidth
      const h = container.clientHeight
      if (w > 0 && h > 0) {
        fitAddon.fit()
        // B3 fix: repaint after fit so a stale trailing row / blinking cursor
        // pinned to the bottom edge is cleared.
        term.refresh(0, term.rows - 1)
        doConnect()
      } else if (layoutWaitFrames.current < 300) {
        // Container still has zero dimensions, keep waiting (capped so a
        // permanently hidden pane can't spin a 60 fps rAF loop forever).
        layoutWaitFrames.current++
        requestAnimationFrame(waitForLayoutAndFit)
      }
    }
    layoutWaitFrames.current = 0
    // Use double rAF to ensure flex layout is complete, then enter polling wait for actual dimensions
    requestAnimationFrame(() => {
      requestAnimationFrame(waitForLayoutAndFit)
    })

    return () => {
      console.log('[Terminal] cleanup, resetting hasRun')
      mountedRef.current = false
      hasRun.current = false
      connectedRef.current = false
      resetCapture()
      resetTableCapture()
      clearAiMarkTimeout()
      aiMarkRef.current = null
      clearAiBadgeTimeout()
      resetLsCapture()
      clearLsLinks()
      lsLinkProviderDisposable.dispose()
      bufferChangeDisposable.dispose()
      tailRoomRenderDisposable.dispose()
      lnResizeDisposable.dispose()
      ghostWriteDisposable.dispose()
      unsubTheme()
      unsubAppearance()
      if (linkTooltipShowTimer.current) clearTimeout(linkTooltipShowTimer.current)
      if (linkTooltipHideTimer.current) clearTimeout(linkTooltipHideTimer.current)
      linkTooltipEntryRef.current = null
      setLinkTooltip(null)
      unlistenAiMark?.()
      unlistenClosed?.()
      document.removeEventListener('visibilitychange', handleVisibility)
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current)
        pollTimerRef.current = null
      }
      containerRef.current?.removeEventListener('click', handleClick)
      containerRef.current?.removeEventListener('contextmenu', handleContextMenu)
      containerRef.current?.removeEventListener('wheel', onTailRoomWheel, { capture: true })
      containerRef.current?.removeEventListener('keydown', onTailRoomKeyDown, { capture: true })
      window.removeEventListener('resize', handleResize)
      resizeObserverRef.current?.disconnect()
      resizeObserverRef.current = null
      // Scrollbar teardown
      const vp = viewportRef.current
      if (vp) {
        vp.removeEventListener('scroll', onViewportScroll)
        vp.removeEventListener('mouseenter', onViewportMouseEnter)
        vp.removeEventListener('mouseleave', onViewportMouseLeave)
        viewportRef.current = null
      }
      if (viewportRO) viewportRO.disconnect()
      scrollThumbDragging.current = false
      if (scrollHideTimer.current) clearTimeout(scrollHideTimer.current)
      // Drop this instance from the active registry if it was the registered
      // one (so a superseding instance isn't blocked by a disposed entry).
      if (activeTerminalByTab.get(currentTabId) === term) {
        activeTerminalByTab.delete(currentTabId)
      }
      if (latestTerminalByTab.get(currentTabId) === term) {
        latestTerminalByTab.delete(currentTabId)
      }
      // Snapshot the full screen (colors + cursor) before tearing down the xterm
      // instance, so the next mount (e.g. float pop-out / dock-back) can replay it
      // and the user keeps their prior output instead of a blank screen.
      try {
        scrollbackCache.set(currentTabId, serializeAddon.serialize())
      } catch {
        // failing to cache must never break teardown
      }
      webglDisposed = true
      try {
        webglAddon?.dispose()
      } catch {
        // failing to tear down the renderer must never break teardown
      }
      term.dispose()
      termRef.current = null
      fitRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoConnect])

  // Load the bundled Nerd Font. If xterm opened with a fallback font, the
  // texture atlas and cell metrics need to be reset once the real font is
  // ready, otherwise icon glyphs render with stale metrics and leave ghosts.
  useEffect(() => {
    document.fonts.load('14px "WrolpNerdFont"').then(
      () => {
        const fit = fitRef.current
        const term = termRef.current
        if (fit && term && term.cols > 0 && term.rows > 0) {
          try {
            // Reset the renderer so the font texture atlas is rebuilt with the
            // newly loaded Nerd Font metrics, then refresh every visible row.
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            ;(term as any)._core?._renderService?.clear()
            fit.fit()
            term.refresh(0, term.rows - 1)
            // Propagate the corrected geometry to the shell too (SIGWINCH),
            // otherwise the shell keeps the pre-font-load size and the prompt
            // stays truncated until a manual resize.
            if (term.cols !== lastColsRef.current || term.rows !== lastRowsRef.current) {
              lastColsRef.current = term.cols
              lastRowsRef.current = term.rows
              sendResize(term)
            }
          } catch {
            /* container may be momentarily 0-sized */
          }
        }
      },
      () => {
        /* font failed to load; terminal stays on fallback, input still works */
      },
    )
  }, [])

  // Reconnect when trigger changes (keep xterm instance alive, preserve history)
  useEffect(() => {
    const trigger = reconnectTrigger ?? 0
    if (trigger === 0 || trigger === reconnectTriggerRef.current) return
    reconnectTriggerRef.current = trigger

    // Stop existing poll timer
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current)
      pollTimerRef.current = null
    }
    // A fresh session must not inherit the previous attempt's in-flight/pending
    // poll state (otherwise the first tick would think a round is still running).
    pollInFlightRef.current = false
    pollPendingRef.current = false
    pollFailuresRef.current = 0
    pollErrorNotifiedRef.current = false

    // A reconnect starts a fresh session — abandon any in-flight highlight capture.
    resetCapture()
    resetTableCapture()
    clearAiMarkTimeout()
    aiMarkRef.current = null
    resetLsCapture()
    clearLsLinks()
    flushHlNow()
    highlighterRef.current?.reset()
    // Reset login-state detection so Telnet/Serial re-enter the login prompt
    // without live coloring until the shell prompt reappears.
    shellReadyRef.current = !isTelnet && !isSerial && !isBmc

    const term = termRef.current
    if (!term) return

    const cfg = connectConfigRef.current
    const currentTabId = tabIdRef.current
    // Local shells and serials: serials still have a connectConfig, but guard anyway.
    if (!cfg && !isLocal && !isSerial) return

    if (isLocal) {
      // A local shell is driven by ConPTY, which repaints the screen with
      // *absolute* cursor positioning relative to its own buffer origin. Any
      // pre-existing content (old session output, a separator line, ...) shifts
      // xterm's rows out of sync and typed input lands above the prompt. Reset
      // to a clean screen so ConPTY's origin matches row 0.
      term.reset()
    } else {
      // Write separator to terminal to mark new session
      term.write('\r\n\x1b[33m══════ Reconnecting ══════\x1b[0m\r\n')
    }

    const doConnect = () => {
      const cols = term.cols
      const rows = term.rows
      console.log(`[Terminal] reconnect: ${cols}x${rows}`)
      onSizeChangeRef.current?.(cols, rows)
      closedDuringConnectRef.current = false
      onStatusChangeRef.current('connecting')

      if (isLocal) {
        openLocalPty(
          currentTabId,
          dockerContainerRef.current,
          kubectlExecRef.current,
          localShellTypeRef.current,
          localCwd,
          localDistroRef.current,
          false,
          term.cols,
          term.rows,
        )
          .then(() => {
            if (closedDuringConnectRef.current) return
            connectedRef.current = true
            onStatusChangeRef.current('connected')
            seedInnerCwd()
            // Defer polling + post-connect fit so geometry is correct before
            // any output is rendered.
            setTimeout(() => {
              if (!mountedRef.current) return
              const fit = fitRef.current
              if (fit && term.cols > 0 && term.rows > 0) {
                const prevCols = term.cols
                const prevRows = term.rows
                fit.fit()
                term.refresh(0, term.rows - 1)
                if (term.cols !== prevCols || term.rows !== prevRows) {
                  lastColsRef.current = term.cols
                  lastRowsRef.current = term.rows
                  sendResize(term)
                }
              }
              startPollingRef.current()
            }, 300)
          })
          .catch((err) => {
            const errMsg = typeof err === 'string' ? err : (err as any)?.message || String(err)
            onStatusChangeRef.current('error', errMsg)
            console.error('local reconnect error:', err)
          })
        return
      }

      if (isSerial) {
        const sCfg = cfg!
        connectSerial(
          {
            id: sCfg.id,
            name: sCfg.name || sCfg.portName || 'Serial',
            portName: sCfg.portName || '',
            baudRate: sCfg.baudRate ?? 9600,
            dataBits: sCfg.dataBits ?? 8,
            stopBits: sCfg.stopBits ?? 1,
            parity: sCfg.parity || 'none',
            flowControl: sCfg.flowControl || 'none',
            group: sCfg.group,
            workspaceId: sCfg.workspaceId,
          },
          currentTabId,
          cols,
          rows,
        )
          .then(() => {
            if (closedDuringConnectRef.current) return
            connectedRef.current = true
            onStatusChangeRef.current('connected')
            setTimeout(() => {
              if (!mountedRef.current) return
              startPollingRef.current()
            }, 300)
          })
          .catch((err) => {
            const errMsg = typeof err === 'string' ? err : (err as any)?.message || String(err)
            term.write(`\x1b[31m[serial] reconnect failed: ${errMsg}\x1b[0m\r\n`)
            onStatusChangeRef.current('error', errMsg)
            console.error('connect_serial error:', err)
          })
        return
      }

      if (isTelnet) {
        const tCfg = cfg!
        connectTelnet(
          {
            id: tCfg.id,
            name: tCfg.name || `${tCfg.username || ''}@${tCfg.host}`.replace(/^@/, ''),
            host: tCfg.host,
            port: tCfg.port || 23,
            username: tCfg.username || '',
            password: tCfg.password,
            autoLogin: tCfg.autoLogin ?? false,
            group: tCfg.group,
            workspaceId: tCfg.workspaceId,
          },
          currentTabId,
          cols,
          rows,
        )
          .then(() => {
            if (closedDuringConnectRef.current) return
            connectedRef.current = true
            onStatusChangeRef.current('connected')
            setTimeout(() => {
              if (!mountedRef.current) return
              startPollingRef.current()
            }, 300)
          })
          .catch((err) => {
            const errMsg = typeof err === 'string' ? err : (err as any)?.message || String(err)
            term.write(`\x1b[31m[telnet] reconnect failed: ${errMsg}\x1b[0m\r\n`)
            onStatusChangeRef.current('error', errMsg)
            console.error('connect_telnet error:', err)
          })
        return
      }

      if (isBmc) {
        const bCfg = cfg!
        term.write(`\x1b[33m[BMC] reconnecting ${bCfg.host}:${bCfg.port || 623} ...\x1b[0m\r\n`)
        connectBmc(
          {
            id: bCfg.id,
            name: bCfg.name || `${bCfg.username || ''}@${bCfg.host}`.replace(/^@/, ''),
            host: bCfg.host,
            port: bCfg.port || 623,
            username: bCfg.username || '',
            password: bCfg.password,
            group: bCfg.group,
            workspaceId: bCfg.workspaceId,
          },
          currentTabId,
          cols,
          rows,
        )
          .then(() => {
            if (closedDuringConnectRef.current) return
            connectedRef.current = true
            onStatusChangeRef.current('connected')
            setTimeout(() => {
              if (!mountedRef.current) return
              startPollingRef.current()
            }, 300)
          })
          .catch((err) => {
            const errMsg = typeof err === 'string' ? err : (err as any)?.message || String(err)
            term.write(`\x1b[31m[BMC] reconnect failed: ${errMsg}\x1b[0m\r\n`)
            onStatusChangeRef.current('error', errMsg)
            console.error('connect_bmc error:', err)
          })
        return
      }

      const sshCfg = cfg!
      connect(
        {
          id: sshCfg.id,
          name: sshCfg.name || `${sshCfg.username}@${sshCfg.host}`,
          host: sshCfg.host,
          port: sshCfg.port,
          username: sshCfg.username,
          password: sshCfg.password,
          keyPath: sshCfg.keyPath,
          group: sshCfg.group,
          workspaceId: sshCfg.workspaceId,
        },
        currentTabId,
        cols,
        rows,
        false,
      )
        .then(() => {
          if (closedDuringConnectRef.current) return
          connectedRef.current = true
          onStatusChangeRef.current('connected')
          nestedDepthRef.current = 0 // fresh shell: no nested session carry-over
          mvMovesRef.current = []
          seedInitialRemoteCwd()
          // Defer polling + post-connect fit so geometry is correct before any
          // output is rendered.
          setTimeout(() => {
            if (!mountedRef.current) return
            const fit = fitRef.current
            if (fit && term.cols > 0 && term.rows > 0) {
              const prevCols = term.cols
              const prevRows = term.rows
              fit.fit()
              term.refresh(0, term.rows - 1)
              if (term.cols !== prevCols || term.rows !== prevRows) {
                lastColsRef.current = term.cols
                lastRowsRef.current = term.rows
                sendResize(term)
              }
            }
            startPollingRef.current()
          }, 300)
        })
        .catch((err) => {
          const errMsg = typeof err === 'string' ? err : (err as any)?.message || String(err)
          onStatusChangeRef.current('error', errMsg)
          console.error('reconnect error:', err)
        })
    }

    // Ensure terminal has dimensions before connecting
    if (term.cols > 0 && term.rows > 0) {
      doConnect()
    } else {
      const waitForLayout = () => {
        if (term.cols > 0 && term.rows > 0) {
          fitRef.current?.fit()
          doConnect()
        } else if (layoutWaitFrames.current < 300) {
          layoutWaitFrames.current++
          requestAnimationFrame(waitForLayout)
        }
      }
      layoutWaitFrames.current = 0
      requestAnimationFrame(waitForLayout)
    }
  }, [reconnectTrigger])

  // Focus when this pane becomes the focused one; explicitly blur when it
  // loses focus. On focus we also register this instance as the active one for
  // its tabId in `activeTerminalByTab`, so input is only ever sent from the
  // live, focused terminal — blocking any stale duplicate (transient
  // double-mount) from re-sending the same keystroke (e.g. "ls" reaching the
  // shell as "lss").
  useEffect(() => {
    const term = termRef.current
    if (isFocused && term) {
      activeTerminalByTab.set(tabIdRef.current, term)
      term.focus()
    } else if (!isFocused && term && document.activeElement === term.textarea) {
      term.blur()
    }
  }, [isFocused])

  // When the shell-view switches back to "terminal" (e.g. user clicks the
  // terminal tab after editing a file), the terminal is already mounted and
  // focused in the pane's sense — isFocused doesn't change.  This effect
  // detects the view change and re-focuses the xterm textarea so the cursor
  // lands in the shell prompt.
  useEffect(() => {
    if (shellView === 'terminal' && connectedRef.current) {
      const term = termRef.current
      if (term) {
        activeTerminalByTab.set(tabIdRef.current, term)
        term.focus()
        // B14: switching back from the file editor can leave the xterm
        // viewport scrolled up (pane re-show resets the scroll position),
        // while the cursor lands at the top and newer output stays out of
        // sight below. Bring the viewport back to the bottom so the prompt /
        // latest output is visible.
        term.scrollToBottom()
      }
      // B14 follow-up: while the editor overlay was shown the terminal column
      // was display:none, and depending on timing the local shell's ConPTY may
      // have received a 0-sized resize (or none at all) — so its width no
      // longer matches xterm and the prompt can repaint truncated. Wait one
      // frame for the layout to settle, then re-align geometry and force a
      // repaint.
      //
      // NOTE: do NOT call t.reset() here. Unlike reconnect, the PTY process is
      // still alive and ConPTY's own buffer still holds all history. reset()
      // only wipes the xterm-side buffer, so after switching back the screen
      // appears cleared (cursor at top-left) and, once the shell repaints at
      // its absolute cursor row, the rows above stay blank. Keeping xterm's
      // buffer intact + refitting + sendResize lets the shell repaint the
      // prompt in place and preserves the scrollback.
      const frame = requestAnimationFrame(() => {
        const t = termRef.current
        if (!t) return
        const container = containerRef.current
        // Still hidden / zero-size: nothing to align yet; ResizeObserver will
        // fire again once the container gets real dimensions.
        if (!container || container.clientWidth === 0 || container.clientHeight === 0) return
        try {
          if (fitRef.current) fitRef.current.fit()
        } catch {
          /* container may be temporarily 0-sized mid-layout */
        }
        if (t.cols > 0 && t.rows > 0) sendResize(t)
        // Force xterm to re-render every visible row from its buffer, repairing
        // any rows that were drawn against stale geometry.
        t.refresh(0, t.rows - 1)
        t.focus()
        t.scrollToBottom()
      })
      return () => cancelAnimationFrame(frame)
    }
  }, [shellView])

  // Tail room: refresh the init-scope sync function's snapshot of the value and
  // re-apply it whenever it changes — the global setting or this pane's override.
  useEffect(() => {
    tailRoomRef.current = tailRoomOn
    tailRoomSyncRef.current()
  }, [tailRoomOn])

  // Line numbers: same as the tail room — refresh the init-scope snapshot of the value
  // and re-apply it whenever the global setting or this pane's override changes.
  useEffect(() => {
    lnRef.current = lineNumbersOn
    lnSyncRef.current()
  }, [lineNumbersOn])

  // The continuation glyph is drawn by `syncGutter`, which lives in the init effect's
  // scope — refresh its snapshot and repaint the labels when the setting changes.
  useEffect(() => {
    lnSymbolRef.current = lnSymbol
    lnSyncRef.current()
  }, [lnSymbol])

  // Close context menu on click anywhere
  useEffect(() => {
    if (!ctxMenu) return
    const close = () => setCtxMenu(null)
    document.addEventListener('click', close)
    return () => document.removeEventListener('click', close)
  }, [ctxMenu])

  // Clipboard actions
  const handleCopy = useCallback(async () => {
    setCtxMenu(null)
    termRef.current?.focus()
    const term = termRef.current
    if (!term) return
    const sel = term.getSelection()
    if (sel) {
      try {
        await navigator.clipboard.writeText(sel)
      } catch {
        // Fallback: execCommand (some WebView2 contexts)
        const ta = document.createElement('textarea')
        ta.value = sel
        document.body.appendChild(ta)
        ta.select()
        document.execCommand('copy')
        document.body.removeChild(ta)
      }
    }
  }, [])

  // ---- multi-line paste guard (B20) ----
  // Pasting is routed through xterm's own input pipeline (`term.paste`) instead
  // of calling `sendInput` directly:
  //   * xterm wraps the text in bracketed-paste markers when the remote app
  //     enabled `CSI ? 2004 h`, so the shell treats it as literal input and only
  //     executes after the user presses Enter (the behaviour we want);
  //   * xterm normalises newlines and fires `onData`, which is the only place
  //     that dispatches to the right backend (SSH / local / serial / telnet).
  //     The previous code sent raw text to the SSH backend for EVERY session
  //     kind, so serial/Telnet pastes never reached their channel.
  const [pasteDialog, setPasteDialog] = useState<{
    /** Sanitised clipboard text (what "execute line by line" sends, and what
     *  the preview shows). */
    text: string
    /** Text as the insert action will type it (line continuation applied). */
    insertText: string
    lineCount: number
    canInsert: boolean
    /** How many lines got a trailing `\` for the insert action. */
    continuationAdded: number
    removedControls: number
    removedSequences: number
  } | null>(null)

  const writePaste = useCallback((text: string) => {
    const term = termRef.current
    if (!term) return
    // Pasted text bypasses `onData`, so what was typed by hand no longer describes
    // the line — retire the welded-row guard rather than judge against a lie.
    typedSinceSubmitRef.current = null
    term.focus()
    term.paste(text)
  }, [])

  // Send bytes straight to the session, bypassing xterm's paste pipeline.
  // Needed by the quoted-insert path: `term.paste()` rewrites every `\r?\n`
  // into `\r`, which would turn the `\x16\n` pairs (Ctrl-V + newline) into
  // `\x16\r` — readline would then insert a literal CR instead of a newline.
  const sendRawToSession = useCallback(
    (data: string) => {
      const id = tabIdRef.current
      if (isLocal) {
        localSendInput(id, data).catch((e) => console.error('local_send_input error:', e))
      } else if (isSerial) {
        serialSendInput(id, data).catch((e) => console.error('serial_send_input error:', e))
      } else if (isTelnet) {
        telnetSendInput(id, data).catch((e) => console.error('telnet_send_input error:', e))
      } else if (isBmc) {
        bmcSendInput(id, data).catch((e) => console.error('bmc_send_input error:', e))
      } else {
        sendInput(id, data).catch((e) => console.error('send_input error:', e))
      }
    },
    [isLocal, isSerial, isTelnet, isBmc],
  )

  const pasteIntoTerminal = useCallback(
    (raw: string) => {
      const term = termRef.current
      if (!term) return
      const san = sanitizePasteText(raw)
      if (!san.text) return
      const sessionKind: SessionKind = isSerial
        ? 'serial'
        : isTelnet
          ? 'telnet'
          : isBmc
            ? 'bmc'
            : isLocal
              ? 'local'
              : 'ssh'
      // NOTE: the public accessor is `term.modes.bracketedPasteMode` (xterm
      // exposes the DEC private modes under `modes`, not directly on Terminal).
      const bracketed = !!term.modes.bracketedPasteMode
      const plan = planPaste({
        text: san.text,
        bracketedPasteMode: bracketed,
        sessionKind,
        localShellType,
        config: loadPasteGuard(),
      })
      switch (plan.action) {
        case 'passthrough':
          // Bracketed paste (or an unguarded single line): the shell inserts the
          // text literally. A POSIX shell additionally gets the `\` line
          // continuation — WSL / Git Bash / SSH all leave the block in the edit
          // buffer, where the newlines would otherwise split into separate
          // commands as soon as the user presses Enter.
          writePaste(plan.insertText)
          // POSIX shells: park the cursor at the end of the inserted block so it
          // is ready for Enter / further typing. A no-op when already there.
          if (isPosixSession(sessionKind, localShellType)) sendRawToSession('\x05')
          break
        case 'execute':
          // Line-by-line by explicit request — never modify the payload.
          writePaste(plan.text)
          break
        case 'insert':
          termRef.current?.focus()
          sendRawToSession(toQuotedInsert(plan.insertText))
          // POSIX shells: the quoted-insert bytes left the cursor at the tail of
          // the block; nudge it to end-of-line explicitly so it holds there
          // regardless of the shell's readline configuration.
          if (isPosixSession(sessionKind, localShellType)) sendRawToSession('\x05')
          break
        case 'drop-serial':
          // Serial consoles have no line editor: a multi-line paste is dropped
          // instead of being turned into a dialog (see the plan's decision 3).
          onNotify?.('error', t('pasteSerialBlocked', { count: pasteLineCount(san.text) }))
          break
        case 'ask':
          setPasteDialog({
            text: plan.text,
            insertText: plan.insertText,
            lineCount: pasteLineCount(san.text),
            canInsert: plan.canInsert,
            continuationAdded: plan.continuationAdded,
            removedControls: san.removedControls,
            removedSequences: san.removedSequences,
          })
          break
      }
    },
    [isLocal, isSerial, isTelnet, localShellType, onNotify, sendRawToSession, t, writePaste],
  )

  // Expose this tab's paste pipeline to external callers (command-list snippets)
  // so a multi-line snippet is inserted exactly like a Ctrl+V paste — with the
  // guard / bracketed-paste / quoted-insert treatment — instead of being written
  // raw via `sendInput` (which would execute each line immediately). Mirrors the
  // `latestTerminalByTab` guard: transient double-mounts don't clobber the live
  // entry (see `unregisterPaste`).
  useEffect(() => {
    registerPaste(tabId, pasteIntoTerminal)
    return () => unregisterPaste(tabId, pasteIntoTerminal)
  }, [pasteIntoTerminal, tabId])

  // Publish this instance's screen serializer: popping the pane out to an OS window
  // has to snapshot the buffer here, before the instance is unmounted (the float
  // window is a different webview and cannot read this one's cache).
  useEffect(() => {
    const fn = () => serializeRef.current?.() ?? ''
    registerSerialize(tabId, fn)
    return () => unregisterSerialize(tabId, fn)
  }, [tabId])

  // Expose the "awaiting input echo" gate so a programmatic send that bypasses
  // `onData` (a snippet appended to a non-empty input line via `sendInput`) is
  // treated like typed input: its echo must NOT be run through the stream
  // highlighter, which would hold the trailing token back (issue #26).
  const markEcho = useCallback(() => {
    expectingEchoRef.current = true
  }, [])
  useEffect(() => {
    registerExpectEcho(tabId, markEcho)
    return () => unregisterExpectEcho(tabId, markEcho)
  }, [markEcho, tabId])

  // Ctrl+V / Shift+Insert land on xterm's hidden textarea and never reach the
  // context-menu handler, so the same guard is applied to the DOM paste event
  // (capture phase = before xterm's own textarea listener). `term.paste()` goes
  // straight to `onData`, so this cannot recurse.
  const pasteIntoTerminalRef = useRef(pasteIntoTerminal)
  pasteIntoTerminalRef.current = pasteIntoTerminal
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const onPaste = (e: ClipboardEvent) => {
      const text = e.clipboardData?.getData('text')
      // Leave non-text pastes (e.g. images) to the default handler.
      if (!text) return
      e.preventDefault()
      e.stopPropagation()
      pasteIntoTerminalRef.current(text)
    }
    el.addEventListener('paste', onPaste, true)
    return () => el.removeEventListener('paste', onPaste, true)
  }, [])

  const handlePaste = useCallback(async () => {
    setCtxMenu(null)
    termRef.current?.focus()
    if (!termRef.current) return
    try {
      const text = await navigator.clipboard.readText()
      if (text) pasteIntoTerminal(text)
    } catch {
      // Clipboard read may be blocked; silently ignore
    }
  }, [pasteIntoTerminal])

  const handleSelectAll = useCallback(() => {
    setCtxMenu(null)
    termRef.current?.focus()
    termRef.current?.selectAll()
  }, [])

  // Clear the screen. For SSH / Telnet / serial this stays purely local:
  // `term.clear()` wipes xterm's buffer (scrollback included) and the peer's line
  // editor redraws *relative* to wherever the cursor now is, so both stay in sync.
  //
  // A local shell is different: its peer is ConPTY, which repaints with ABSOLUTE
  // cursor positioning relative to its own screen buffer (same root cause as the
  // `term.reset()` on reconnect above). A local-only `term.clear()` desyncs the
  // two — ConPTY still believes the prompt sits on the pre-clear row, so its next
  // repaint (a keystroke, Enter, or a prompt refresh) puts cursor and prompt
  // straight back there (BUGS.md B34). So clear *inside* the shell instead: run
  // its native clear command and let ConPTY wipe its own buffer, which returns
  // its origin to row 0. `CSI 3 J` is written locally to drop xterm's scrollback
  // too, keeping the "clear means everything is gone" semantics of `clear()`.
  //
  // Alternate screen (vim / less / top …) has no shell prompt to clear for —
  // injecting a command there would type it into the running program — so fall
  // back to the local wipe.
  const handleClear = useCallback(() => {
    setCtxMenu(null)
    const term = termRef.current
    if (!term) return
    term.focus()
    const atShellPrompt = term.buffer.active.type !== 'alternate'
    if (isLocal && connectedRef.current && atShellPrompt) {
      // `clear` for POSIX local shells (WSL / git-bash / bash / zsh …);
      // `cls` is the cmd / PowerShell builtin.
      const clearCommand = isPosixLocalShell(localShellType) ? 'clear' : 'cls'
      sendRawToSession(`${clearCommand}\r`)
      // Scrollback only — the viewport belongs to the shell's own clear.
      term.write('\x1b[3J')
    } else {
      term.clear()
    }
    flushHlNow()
    highlighterRef.current?.reset()
    clearLsLinks()
    resetLsCapture()
    resetTableCapture()
  }, [isLocal, localShellType, sendRawToSession])

  // Tail room: the terminal's own menu pins the opposite of the current (effective)
  // value; the pane status bar writes the same override through `onSetTailRoom`.
  const handleToggleTailRoom = useCallback(() => {
    setCtxMenu(null)
    onSetTailRoom?.(!tailRoomOn)
  }, [onSetTailRoom, tailRoomOn])

  // Line numbers: the same contract as the tail room — the menu pins the opposite of the
  // current (effective) value, and the pane status bar writes the same override. The
  // menu is what a *floating* window has, since it has no status bar.
  const handleToggleLineNumbers = useCallback(() => {
    setCtxMenu(null)
    onSetLineNumbers?.(!lineNumbersOn)
  }, [onSetLineNumbers, lineNumbersOn])

  // Erase whatever the user has typed on the shell's current input line without
  // submitting it. The shell owns that line, so we drive its line editor:
  // Ctrl+A (start of line) + Ctrl+K (kill to end) — correct even when the caret
  // sits mid-line, and understood by readline (bash/zsh), PSReadLine and Cisco
  // IOS. cmd.exe has no readline-style editor, where Esc clears the line.
  const handleClearInput = useCallback(() => {
    setCtxMenu(null)
    const term = termRef.current
    if (!term) return
    term.focus()
    sendRawToSession(clearLineBytes(cdShellKind()))
  }, [cdShellKind, sendRawToSession])

  // ---- ZMODEM file transfer over the terminal byte stream -------------------
  // Push local preferences (auto-receive + default download folder) to the
  // backend raw-byte tap, and keep them in sync when the settings page changes.
  useEffect(() => {
    const push = () => {
      const p = getModemPrefs()
      modemSetPrefs(p.autoReceive, p.downloadDir).catch(() => {})
    }
    push()
    return subscribeModemPrefs(push)
  }, [])

  const [modemActive, setModemActive] = useState(false)
  useEffect(() => {
    let cancelled = false
    const poll = () => {
      modemStatus(tabId)
        .then((s) => {
          if (!cancelled) setModemActive(s.active)
        })
        .catch(() => {})
    }
    const timer = window.setInterval(poll, 1000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [tabId])

  const handleModemReceive = useCallback(async () => {
    setCtxMenu(null)
    try {
      await modemStartReceive(tabId)
      onNotify?.('info', t('termModemStarted'))
    } catch (e) {
      onNotify?.('error', t('termModemFailed', { err: String(e) }))
    }
  }, [tabId, onNotify, t])

  const handleModemSend = useCallback(async () => {
    setCtxMenu(null)
    try {
      const selected = await openDialog({ multiple: true, title: t('termModemSend') })
      const paths = Array.isArray(selected) ? selected : selected ? [selected] : []
      if (!paths.length) return
      await modemStartSend(tabId, paths, getModemPrefs().sendCommand)
      onNotify?.('info', t('termModemStarted'))
    } catch (e) {
      onNotify?.('error', t('termModemFailed', { err: String(e) }))
    }
  }, [tabId, onNotify, t])

  const handleModemCancel = useCallback(async () => {
    setCtxMenu(null)
    try {
      await modemCancel(tabId)
      onNotify?.('info', t('termModemCanceled'))
    } catch (e) {
      onNotify?.('error', t('termModemFailed', { err: String(e) }))
    }
  }, [tabId, onNotify, t])

  // ---- `cd` directory dropdown (Warp-style) --------------------------------
  // While the input line reads `cd <partial path>`, offer REAL subdirectories of
  // that path (plan: task/plans/cd-directory-dropdown-plan.md). Every action is
  // either a pure helper from `cdSuggest.ts` or a keystroke the user could have
  // typed, so the remote line editor stays authoritative — nothing is written
  // straight into the buffer.

  // Global switch (decision ⑥: ON by default). Telnet has no SFTP channel and
  // serial has no filesystem at all, so they are excluded structurally rather
  // than by a second flag.
  const [cdSuggestGlobal, setCdSuggestGlobal] = useState(
    () => readSetting('terminal.cdSuggest')?.value === true,
  )
  const cdSuggestEnabled = cdSuggestGlobal && !isTelnet && !isSerial && !isBmc
  // Bumped by the init effect once xterm exists, so the key-interceptor effect can
  // re-run and claim the new instance's single key-handler slot.
  const [termCreated, setTermCreated] = useState(0)
  // The panel's source of truth. A ref because `onData` (registered once, inside
  // the init effect) and the key interceptor both read it per keystroke, where
  // React state would still be the value from the previous render.
  const cdRef = useRef<CdSuggestState | null>(null)
  const [cdView, setCdView] = useState<CdSuggestState | null>(null)
  // Keystrokes already sent but not yet echoed into the buffer — what §4.1 uses
  // to judge the line on the very keystroke that completes `cd `.
  const cdLagRef = useRef('')
  // SFTP opens a NEW SSH connection per operation, so listings must never run per
  // keystroke: 120ms debounce on the request, 15s TTL cache on the result.
  const cdCacheRef = useRef(new CdListCache<FileEntry[]>())
  const cdDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Guards against a slow listing landing after the user typed something else.
  const cdTokenRef = useRef(0)
  // xterm allows ONE custom key handler per instance; this router owns that slot
  // for every feature that needs to swallow keys (plan §4.3).
  const cdKeyRouterRef = useRef<KeyInterceptRouter | null>(null)
  // Refs so the once-registered listeners always call the CURRENT closures.
  const cdKeyRef = useRef<(ev: KeyboardEvent) => boolean>(() => false)
  const cdEvalRef = useRef<(data: string) => void>(() => {})
  const cdCloseRef = useRef<() => void>(() => {})
  // Filled in after the ghost closures exist; the key rule below is registered
  // once and asks this ref per keypress.
  const clearInputShortcutRef = useRef<() => boolean>(() => false)

  /** Take the panel down and stop every pending request. */
  const closeCdSuggest = () => {
    if (cdDebounceRef.current) {
      clearTimeout(cdDebounceRef.current)
      cdDebounceRef.current = null
    }
    // Invalidate in-flight listings: their answer describes a line we left.
    cdTokenRef.current += 1
    if (cdRef.current) {
      cdRef.current = null
      setCdView(null)
    }
  }

  /**
   * The cell the caret is standing on — or would stand on `aheadCells` further
   * right — in viewport px, plus how much room is left before the overlay would
   * run past the terminal's right edge. `CdSuggestPanel` ignores both extras; the
   * ghost tail needs them, since it grows to the right from a caret that may
   * already be near the margin.
   *
   * `aheadCells` is what has been sent but not echoed yet. A keystroke reaches
   * `onData` before the shell's answer reaches the buffer, so the caret the buffer
   * reports is still behind the text the user sees coming — anchoring on it
   * directly would paint the first tail character on top of the character they
   * just typed. One cell of the tail over one glyph is exactly what that looked
   * like. Once the echo lands the lag empties, and the anchor converges onto the
   * real caret.
   */
  const caretAnchor = (
    aheadCells = 0,
  ): (CdSuggestAnchor & { maxW: number; cellW: number; row: number }) | null => {
    const term = termRef.current
    if (!term) return null
    const buffer = term.buffer.active
    const col = buffer.cursorX + aheadCells
    // A negative shift is a deletion whose repaint has not landed yet: the caret is
    // still one cell past the text. Below column 0 there is nothing left to hang a
    // tail on, and the wrap arithmetic would read it as a row above.
    if (col < 0) return null
    // Past the last column the line wraps, so the tail belongs on the next row.
    const row = buffer.cursorY + Math.floor(col / term.cols)
    const pos = computeLinkAnchor(term, buffer.baseY + row, col % term.cols)
    if (!pos) return null
    const right = term.element?.getBoundingClientRect().right
    if (right === undefined) return { ...pos, row: buffer.baseY + row, maxW: 0, cellW: 0 }
    const colInRow = col % term.cols
    const colsLeft = Math.max(1, term.cols - colInRow)
    // A rendered prompt (powerlevel10k) keeps its RIGHT prompt on this row; grey
    // text painted over the clock/branch segments reads as garbage. Stop the tail
    // at the first non-blank cell to its right — for an ordinary prompt that cell
    // is the row's end, so the width is unchanged.
    const rowLine = buffer.getLine(buffer.baseY + row)
    let gapCells = colsLeft
    for (let x = colInRow; x < term.cols; x++) {
      if ((rowLine?.getCell(x)?.getChars() ?? '').trim() !== '') {
        gapCells = x - colInRow
        break
      }
    }
    const cellW = (right - pos.x) / colsLeft
    return {
      ...pos,
      row: buffer.baseY + row,
      maxW: Math.max(0, Math.min(right - pos.x - 4, gapCells * cellW)),
      cellW,
    }
  }

  const sameCdItems = (a: readonly CdCandidate[], b: readonly CdCandidate[]) =>
    a.length === b.length && a.every((it, i) => it.name === b[i].name)

  /** Publish a new panel state (or take it down when it cannot be placed). */
  const renderCdSuggest = (
    line: string,
    base: string | null,
    prefix: string,
    items: CdCandidate[],
    omitted: number,
    loading: boolean,
    canceled = false,
  ) => {
    const prev = cdRef.current
    // Plan §2: never show an empty panel — with nothing to offer there is nothing
    // the user can act on. Loading and the timeout cancel notice are the
    // exceptions: they explain why the list is empty.
    if (items.length === 0 && !loading && !canceled) {
      closeCdSuggest()
      return
    }
    const anchor = caretAnchor()
    if (!anchor) {
      closeCdSuggest()
      return
    }
    // Keep the highlight on the same row while the user narrows the filter.
    const keepActive = !!prev && prev.active < items.length && sameCdItems(prev.items, items)
    const next: CdSuggestState = {
      line,
      base,
      prefix,
      items,
      omitted,
      loading,
      canceled,
      anchor,
      // -1, not 0: the panel is an offer, not a decision. A fresh panel (and one
      // whose items no longer line up with the old highlight) starts unselected —
      // a preserved -1 means the user had not picked anything to begin with.
      active: keepActive && prev ? prev.active : -1,
    }
    cdRef.current = next
    setCdView(next)
    // The panel owns the line from here on, so the grey tail standing on it has to
    // go with it. `evaluateGhost` refuses to paint while `cdRef.current` is set, but
    // that only stops it *re-appearing*: a tail painted on an earlier keystroke
    // stayed put, and a pick then types exactly those characters — the overlay ends
    // up struck through the shell's echo of them (user screenshot: `cd prod-k3s` with
    // `-offline-v2.0.0-amd64/` written twice) until some later keystroke retires it.
    // The listing is debounced, so the panel can open with no keystroke following it.
    ghostCloseRef.current()
  }

  /** Send bytes the shell will echo back, without going through `onData`. */
  const injectToInputLine = (bytes: string) => {
    if (!bytes) return
    // Injected bytes never pass through `onData`, so the hand-typed text no longer
    // describes the line — retire the welded-row guard for this line.
    typedSinceSubmitRef.current = null
    // They ARE typed text as the shell sees it, though: carry them in the
    // not-yet-echoed tail so the command history records the accepted line. Left
    // out, the tail stays stale and `unechoedTail` glues its old fragment onto the
    // recorded command (`ls -al`, →, Enter was saved as `ls -alhl`).
    typedLagRef.current = applyKeystroke(typedLagRef.current, bytes) ?? ''
    sendRawToSession(bytes)
    // Bypassing `onData` means the "awaiting echo" gate was never raised; do it
    // explicitly or the stream highlighter holds the echo's tail back (issue #26).
    markInputEcho(tabIdRef.current)
    // Whatever was offered in grey is about to be typed by this injection. Retire
    // it here, at the one choke point every injector goes through: the shell's echo
    // of these very characters would otherwise be painted over by the overlay
    // (grey text struck through itself, user screenshot 2026-11-17). A pick that
    // wants a tail for the rest of the line re-creates it right after — see the
    // `evaluateGhost` at the end of `acceptGhost`, which lands before React paints.
    ghostCloseRef.current()
    termRef.current?.focus()
  }

  const cdTargetKey = () => JSON.stringify(lsFsTarget())

  /**
   * (Re)list `dir` and feed the result into the panel. Cache hits render
   * synchronously — walking the filter must not wait for a round trip; only the
   * request itself is debounced.
   */
  const requestCdListing = (line: string, base: string, prefix: string, force: boolean) => {
    // A fetch timed out a moment ago: hide the dropdown for the cooldown window
    // instead of showing a pick list that would only answer slowly.
    if (completionCooldownRef.current.isActive()) {
      closeCdSuggest()
      return
    }
    const targetKey = cdTargetKey()
    const key = cdCacheKey(targetKey, base)
    const cached = force ? null : cdCacheRef.current.get(key)
    if (cached) {
      const built = buildCdCandidates(base, cached, prefix)
      renderCdSuggest(line, base, prefix, built.items, built.omitted, false)
      return
    }
    const prevItems = cdRef.current?.base === base ? cdRef.current.items : []
    renderCdSuggest(line, base, prefix, prevItems, 0, true)
    if (cdDebounceRef.current) clearTimeout(cdDebounceRef.current)
    const token = ++cdTokenRef.current
    cdDebounceRef.current = setTimeout(() => {
      cdDebounceRef.current = null
      if (completionCooldownRef.current.isActive()) {
        closeCdSuggest()
        return
      }
      withFetchTimeout(fsListFiles(lsFsTarget(), base))
        .then((entries) => {
          if (token !== cdTokenRef.current) return
          cdCacheRef.current.set(key, entries)
          const st = cdRef.current
          if (!st || st.base !== base) return // the user moved on
          const built = buildCdCandidates(base, entries, st.prefix)
          renderCdSuggest(st.line, base, st.prefix, built.items, built.omitted, false)
        })
        .catch((err) => {
          // §P3: a failed listing is silent — the panel simply stays empty rather
          // than nagging about a directory the user may have mistyped anyway.
          // A timeout is the exception: say the fetch was canceled instead of
          // leaving the panel stuck on its loading row, and stop trying for 30s.
          if (token !== cdTokenRef.current) return
          const timedOut = isFetchTimeout(err)
          if (timedOut) markCompletionSlow()
          const st = cdRef.current
          if (!st || st.base !== base) return
          renderCdSuggest(st.line, base, st.prefix, [], 0, false, timedOut)
        })
    }, CD_DEBOUNCE_MS)
  }

  /** Local Windows only: `cd C:` has no directory to list — offer the drives. */
  const requestCdDrives = (line: string, prefix: string) => {
    renderCdSuggest(line, null, prefix, [], 0, true)
    const token = ++cdTokenRef.current
    listLocalDrives()
      .then((drives) => {
        if (token !== cdTokenRef.current) return
        const st = cdRef.current
        if (!st) return
        const built = buildCdCandidates(
          '',
          drives.map((d) => ({ name: d, isDir: true })),
          st.prefix,
        )
        renderCdSuggest(st.line, null, st.prefix, built.items, built.omitted, false)
      })
      .catch(() => {
        /* silent, same reasoning as a failed listing */
      })
  }

  /**
   * Decide what to show for the projected input line. Called on every keystroke
   * (with the drone projected line) and again after accepting a candidate.
   */
  const evaluateCdSuggest = (line: string | null, force = false) => {
    if (!cdSuggestEnabled || line === null) {
      closeCdSuggest()
      return
    }
    const arg = parseCdInput(line)
    if (arg === null) {
      closeCdSuggest()
      return
    }
    const { base, prefix, drives } = splitCdArg(arg, cwdRef.current)
    if (drives) {
      // Only a Windows shell has drives (`cd C:`); a POSIX one cannot use the
      // list, so there is nothing to offer.
      if (!isLocal || cdShellKind() !== 'windows') {
        closeCdSuggest()
        return
      }
      requestCdDrives(line, prefix)
      return
    }
    if (!base) {
      closeCdSuggest()
      return
    }
    const key = cdCacheKey(cdTargetKey(), base)
    const cached = cdCacheRef.current.get(key)
    if (!force && cached) {
      const built = buildCdCandidates(base, cached, prefix)
      renderCdSuggest(line, base, prefix, built.items, built.omitted, false)
      return
    }
    requestCdListing(line, base, prefix, force)
  }

  /**
   * One keystroke arrived. Judge the line the way it will read once the shell
   * echoes this key: buffer text + what we sent but haven't seen echoed + this
   * very keystroke (§4.1). Without the projection the dropdown would open one
   * keystroke late, i.e. `cd ` would need another key before anything appeared.
   */
  const handleCdKeystroke = (data: string) => {
    const term = termRef.current
    // `getInputLineAtCursorEnd` only answers for a live shell input line whose
    // caret sits at its end (program output, pagers and TUIs give null), which
    // is also how §2 keeps the dropdown off full-screen apps.
    const live = term ? (getInputLineAtCursorEnd(term)?.command ?? null) : null
    const projected = projectInputLine(live, cdLagRef.current, data)
    cdLagRef.current = projected.lag
    if (!cdSuggestEnabled) {
      closeCdSuggest()
      return
    }
    evaluateCdSuggest(projected.line)
  }

  const moveCdActive = (delta: number) => {
    const st = cdRef.current
    if (!st || st.items.length === 0) return
    // From "nothing selected", ↓ lands on the first row and ↑ on the last — the
    // two ends a walk would start from. Once something is highlighted it wraps.
    const active =
      st.active < 0
        ? delta > 0
          ? 0
          : st.items.length - 1
        : (st.active + delta + st.items.length) % st.items.length
    const next: CdSuggestState = { ...st, active }
    cdRef.current = next
    setCdView(next)
  }

  /**
   * Complete the highlighted candidate into the input line.
   *  `enter`/`click` — complete and close, WITHOUT submitting (decision ②): the
   *   user's next Enter runs `cd` through the existing cwd tracking.
   *  `drill` — complete and descend one level (decision ③), relisting with a
   *   forced refresh since we are moving into a new directory. `→` holds this now;
   *   it used to be `Tab`, which went back to the shell for good.
   */
  const acceptCdSuggest = (index: number, mode: 'enter' | 'drill' | 'click') => {
    const st = cdRef.current
    if (!st) return
    const item = st.items[index]
    if (!item) return
    // Zero-deletion append whenever possible; otherwise clear the line and write
    // the whole quoted command — `planCdAccept` decides, `cdSuggest.ts` owns the
    // quoting rules shared with the `ls` click-to-open.
    if (item.append === null) {
      injectToInputLine(planCdAccept(item, cdShellKind()))
      // The line is now a complete command, not a prefix we can keep filtering:
      // re-read from the buffer from here on.
      cdLagRef.current = ''
      closeCdSuggest()
      return
    }
    if (mode === 'enter' || mode === 'click') {
      injectToInputLine(item.append)
      cdLagRef.current = applyKeystroke(cdLagRef.current, item.append) ?? ''
      closeCdSuggest()
      return
    }
    const sep = st.base && /^[A-Za-z]:[\\/]/.test(st.base) ? '\\' : '/'
    const drill = `${item.append}${sep}`
    injectToInputLine(drill)
    cdLagRef.current = applyKeystroke(cdLagRef.current, drill) ?? ''
    evaluateCdSuggest(`${st.line}${drill}`, true)
  }

  /** Keys the panel owns while it is open — nothing else is ever swallowed. */
  const interceptCdKey = (ev: KeyboardEvent): boolean => {
    const st = cdRef.current
    if (!st) return false
    if (isDismissKey(ev)) {
      // Swallowed on purpose: a bare Esc reaching readline is a META prefix
      // that would corrupt the next keystroke.
      closeCdSuggest()
      return true
    }
    switch (ev.key) {
      case 'ArrowDown':
        moveCdActive(1)
        return true
      case 'ArrowUp':
        moveCdActive(-1)
        return true
      case 'ArrowRight': {
        // Drill one level — the job `Tab` used to do, on the key that already means
        // "apply what is offered" for the ghost completion (which stands down while
        // this panel owns the line). Only with the caret at the end of the input
        // line: mid-line, `→` has to move the cursor.
        const term = termRef.current
        if (!term || !getInputLineAtCursorEnd(term)) return false
        // Nothing picked ⇒ nothing to drill into; let `→` be the cursor key.
        if (st.active < 0) return false
        acceptCdSuggest(st.active, 'drill')
        return true
      }
      // No `Tab` here: it is the shell's completion key, and readline knows the
      // real filesystem — including the "Display all 162 possibilities? (y or n)"
      // prompt this panel can only imitate worse. Picking a row is `Enter` or a
      // click.
      case 'Enter':
        // Only an explicit pick. While nothing is highlighted (the panel is just
        // showing options) Enter must run the typed `cd <arg>` as written — not
        // grab some row. Close the panel and let the key through.
        if (st.active < 0) {
          closeCdSuggest()
          return false
        }
        acceptCdSuggest(st.active, 'enter')
        return true
      default:
        return false
    }
  }

  // Keep the once-registered listeners pointing at the current closures.
  useEffect(() => {
    cdEvalRef.current = handleCdKeystroke
    cdKeyRef.current = interceptCdKey
    cdCloseRef.current = closeCdSuggest
  })

  // Own xterm's single key-handler slot and register the dropdown's rule on it.
  useEffect(() => {
    const term = termRef.current
    if (!term) return
    const router = cdKeyRouterRef.current ?? new KeyInterceptRouter()
    cdKeyRouterRef.current = router
    router.attach(term)
    const offCd = router.register({
      id: 'cd-suggest',
      handle: (ev) => cdKeyRef.current(ev),
    })
    // Registered second on purpose: rules are asked in order, and a `cd <path>`
    // line belongs to the directory dropdown, not to the completion.
    const offGhost = router.register({
      id: 'ghost-complete',
      handle: (ev) => ghostKeyRef.current(ev),
    })
    const offUsage = router.register({
      id: 'command-usage',
      handle: (ev) => usageKeyRef.current(ev),
    })
    // Scrollback, last in the chain: an overlay that is open gets the key first.
    // Answering it here is what makes a rebind work at all — xterm's own
    // Shift+PageUp handling is compiled in, so the only way to move it onto
    // another combo is to answer the key before xterm does and scroll ourselves.
    const offScroll = router.register({
      id: 'shortcuts',
      handle: (ev) => {
        // Parking in the scrollback has to count as a user scroll, or the tail
        // room snaps straight back to the bottom and the rebind looks broken.
        const mark = () => {
          tailRoomUserScrollAtRef.current = performance.now()
        }
        if (matchShortcut(ev, 'clearInput') && clearInputShortcutRef.current()) {
          return true
        }
        if (matchShortcut(ev, 'scrollPageUp')) {
          mark()
          term.scrollPages(-1)
          return true
        }
        if (matchShortcut(ev, 'scrollPageDown')) {
          mark()
          term.scrollPages(1)
          return true
        }
        if (matchShortcut(ev, 'scrollToTop')) {
          mark()
          term.scrollToTop()
          return true
        }
        if (matchShortcut(ev, 'scrollToBottom')) {
          mark()
          term.scrollToBottom()
          return true
        }
        return false
      },
    })
    return () => {
      offCd()
      offGhost()
      offUsage()
      offScroll()
    }
  }, [termCreated])

  // Scrolling moves the row the panel hangs from; so does a resize, and a click
  // anywhere outside means the user is doing something else. All three close it.
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const close = () => {
      cdCloseRef.current()
      ghostCloseRef.current()
      usageCloseRef.current()
    }
    const onWheel = (e: WheelEvent) => {
      const target = e.target as HTMLElement | null
      // Scrolling the usage card's own `--help` body must not dismiss the card.
      if (target?.closest('.term-usage-card')) return
      close()
    }
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null
      // A click on an overlay's own controls is the point of the overlay, not a
      // dismissal — they stay open under it.
      if (
        target?.closest('.term-cd-suggest') ||
        target?.closest('.term-ghost-suggest') ||
        target?.closest('.term-usage-card')
      )
        return
      close()
    }
    el.addEventListener('wheel', onWheel, { passive: true })
    document.addEventListener('mousedown', onDown, true)
    window.addEventListener('resize', close)
    return () => {
      el.removeEventListener('wheel', onWheel)
      document.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('resize', close)
    }
  }, [])

  // A different session target (reconnect, `docker exec`, WSL switch) invalidates
  // every cached listing — drop them along with the panel.
  useEffect(() => {
    cdCacheRef.current.clear()
    closeCdSuggest()
    closeGhost()
    usageCloseRef.current()
  }, [isLocal, localShellType, dockerContainer, kubectlExec, reconnectTrigger])

  const handleToggleCdSuggest = useCallback(() => {
    setCtxMenu(null)
    // Written straight to the registry (not a per-pane override like the tail
    // room): it is a global preference, and `notify()` refreshes every terminal.
    try {
      applySettingChanges({ 'terminal.cdSuggest': !cdSuggestGlobal }, 'user')
    } catch {
      /* an unknown key must never break the menu */
    }
    termRef.current?.focus()
  }, [cdSuggestGlobal])

  // ---- ghost command completion --------------------------------------------
  // What has been typed stays on the line and the likeliest continuation appears
  // after the caret in grey; → finishes the word at the caret (it never starts a
  // new argument) and End types the rest. `Alt`+`/` opens the alternatives as a
  // list under the caret, where ↑/↓ pick and Enter/click puts the whole command on
  // the line. `Tab` is never taken by this overlay — it stays the shell's own
  // completion, including readline's "Display all N possibilities".
  // Nothing is ever *run*: every accept is bytes the
  // user could have typed themselves, so the shell's line editor stays
  // authoritative (same rule the `cd` dropdown follows).
  //
  // Candidates are this terminal's history, the persisted history and the commands
  // the user added — see `ghostComplete.ts`. The remote `$PATH` index from
  // task/plans/SSH-COMMAND-INDEX-COMPLETION-PLAN.md is not part of it: nothing here
  // executes anything on the far side.
  const [ghostSuggestGlobal, setGhostSuggestGlobal] = useState(
    () => readSetting('terminal.ghostSuggest')?.value === true,
  )
  // Serial consoles have no line editor to complete into. A BMC's SOL session
  // does: it reaches a real shell prompt over the wire, so ghost completion
  // applies there as well (an early-BIOS console simply never projects a line).
  const ghostSuggestEnabled = ghostSuggestGlobal && !isSerial
  // A serial console has no shell line editor to complete into — Telnet does, so it
  // stays eligible (unlike `cd`, which needs a filesystem).
  // What a plain → takes from a multi-word suggestion: the nearest space-separated
  // part (default, so `→ → →` walks `git status -sb`) or the whole tail at once.
  // `End` always takes the other half, so both are reachable either way.
  const [ghostAcceptMode, setGhostAcceptMode] = useState<GhostAcceptMode>(() =>
    readSetting('terminal.ghostAccept')?.value === 'all' ? 'all' : 'word',
  )
  const [usageFetchOn, setUsageFetchOn] = useState(
    () => readSetting('terminal.usageFetch')?.value !== false,
  )
  const usageFetchOnRef = useRef(usageFetchOn)
  usageFetchOnRef.current = usageFetchOn
  // Read by the once-registered key rule, which must not see the mode from the
  // render it was created in.
  const ghostAcceptModeRef = useRef<GhostAcceptMode>(ghostAcceptMode)
  ghostAcceptModeRef.current = ghostAcceptMode
  const ghostRef = useRef<GhostState | null>(null)
  const [ghostView, setGhostView] = useState<GhostState | null>(null)
  /**
   * The input line as the completion last understood it — which is usually one or
   * several characters ahead of the screen, because a keystroke reaches `onData`
   * before its echo comes back and an accept injects bytes without a keystroke at
   * all.
   *
   * This replaces carrying a "not yet echoed" string around: the tail is only ever
   * right if it was never reconciled, and an accept appending its own bytes to it
   * duplicated characters the shell had already shown (`python s` + `sip_…` came
   * back as `python ssip_…`), which matched nothing and dropped the tail. A whole
   * line can be checked against the buffer; a loose tail cannot.
   */
  const ghostLineRef = useRef<string | null>(null)
  /** The buffer row `ghostLineRef` was read on — see `ghostBaseLine`. */
  const ghostRowRef = useRef(-1)
  const ghostEvalRef = useRef<(data: string) => void>(() => {})
  // `Esc` means "not now", and an empty prompt now carries state on its own (so
  // `Alt`+`/` can list from it), a repaint could hand the dismissed list straight
  // back. Any keystroke re-arms it: the next line the user types is a fresh question.
  const ghostDismissedRef = useRef(false)
  // Keeps a standing tail from being left over an unrelated row when output moves
  // the text without a keystroke (see `refreshGhost`).
  const ghostWriteRef = useRef<() => void>(() => {})
  const ghostKeyRef = useRef<(ev: KeyboardEvent) => boolean>(() => false)
  const ghostCloseRef = useRef<() => void>(() => {})
  const ghostTextRef = useRef<HTMLDivElement | null>(null)
  // The pool is app-level state (the snippet/set libraries are not the pane's);
  // read through a ref because `onData` and the key rule are registered once.
  const commandPoolRef = useRef(commandPool)
  commandPoolRef.current = commandPool
  // Built-in pack + history-observed flags, for parameter-level completion (B).
  const commandUsageRef = useRef<UsageBook | undefined>(commandUsage)
  commandUsageRef.current = commandUsage

  // Command usage card (`Alt`+`?`) state. A ref mirrors the React state so the
  // once-registered key rule and async fetch callback never see a stale closure.
  const usageRef = useRef<UsageCardState | null>(null)
  const [usageView, setUsageView] = useState<UsageCardState | null>(null)
  const usageTokenRef = useRef(0)
  const usageKeyRef = useRef<(ev: KeyboardEvent) => boolean>(() => false)
  const usageCloseRef = useRef<() => void>(() => {})

  /** Take the tail and the list down. */
  const closeGhost = () => {
    if (ghostRef.current) {
      ghostRef.current = null
      setGhostView(null)
    }
  }

  /**
   * A completion fetch just timed out: the host (network or system load) is
   * answering slowly, so hide the ghost overlay immediately and keep every
   * completion overlay off for 30s. When echoes stall the grey tail runs ahead
   * of them and reads as laggy text; leaving it hidden is cleaner than
   * repainting it over a late echo.
   */
  const markCompletionSlow = () => {
    completionCooldownRef.current.arm()
    closeGhost()
  }

  /** Take the usage card down and invalidate any in-flight probe/fetch. */
  const closeUsage = () => {
    usageTokenRef.current += 1
    if (usageRef.current) {
      usageRef.current = null
      setUsageView(null)
    }
  }

  /** Explicit `Alt`+`?`: resolve the command on the line, show the card, fetch on demand. */
  const openUsageCard = (): boolean => {
    const term = termRef.current
    if (!term || isApplicationScreen(term)) return false
    const line = getInputTextBeforeCaret(term)
    if (line === null) return false
    const target = resolveUsageTarget(
      line,
      commandUsageRef.current,
      cdShellKind() === 'windows' ? 'windows' : 'posix',
    )
    if (!target) return false
    const anchor = caretAnchor()
    if (!anchor) return false

    closeCdSuggest()
    closeGhost()
    usageTokenRef.current += 1
    const token = usageTokenRef.current
    const canFetch = usageFetchOnRef.current && !isSerial && !isTelnet && !isBmc
    const next: UsageCardState = {
      target,
      result: null,
      loading: canFetch,
      error: null,
      anchor,
    }
    usageRef.current = next
    setUsageView(next)
    if (!canFetch) return true

    // The link timed out recently: don't start another remote probe for 30s.
    if (completionCooldownRef.current.isActive()) {
      const slow: UsageCardState = {
        ...next,
        loading: false,
        error: t('usageCardFetchCanceled'),
      }
      usageRef.current = slow
      setUsageView(slow)
      return true
    }

    const kind = isLocal ? (isWslShell(localShellType) ? 'wsl' : 'local') : 'ssh'
    withFetchTimeout(
      fetchCommandUsage({
        tabId,
        command: target.command,
        subcommand: target.subcommand,
        kind,
        distro: localDistro ?? undefined,
        shell: isLocal ? localShellType : undefined,
        fingerprint: deviceFingerprint,
      }),
    )
      .then((result) => {
        if (usageTokenRef.current !== token || !usageRef.current) return
        const updated: UsageCardState = { ...usageRef.current, loading: false, result, error: null }
        usageRef.current = updated
        setUsageView(updated)
      })
      .catch((err) => {
        if (usageTokenRef.current !== token || !usageRef.current) return
        const timedOut = isFetchTimeout(err)
        if (timedOut) markCompletionSlow()
        const message = timedOut
          ? t('usageCardFetchCanceled')
          : typeof err === 'string'
            ? err
            : String((err as Error)?.message ?? err)
        const updated: UsageCardState = {
          ...usageRef.current,
          loading: false,
          result: null,
          error: message,
        }
        usageRef.current = updated
        setUsageView(updated)
      })
    return true
  }

  /** Clicking a flag chip inserts text at the caret only — never runs anything. */
  const insertUsageText = (text: string) => {
    closeUsage()
    injectToInputLine(text)
    termRef.current?.focus()
  }

  /**
   * The grey tail of the highlighted row — the whole point of the overlay.
   *
   * Never on an empty line: with nothing typed there is no "remainder", the whole
   * command would be the tail, and `→` at a fresh prompt would insert a command the
   * user never asked for. An empty line can still *list* (that is what `Alt`+`/` is
   * for).
   */
  const ghostTail = (st: GhostState) =>
    st.line ? (ghostRemainder(st.line, st.items[st.active]?.command ?? '') ?? '') : ''

  /**
   * One ranked result list for both completion shapes:
   *
   *  - Form A: whole-line candidates from the pool (curated snippets, sets,
   *    built-in usage templates, histories, device index).
   *  - Form B: when the current token is `-`-prefixed and the command/subcommand
   *    context resolves on a POSIX shell, flag candidates projected to complete
   *    lines. They sit in front of A so the grey tail is the minimal single-flag
   *    completion while whole-line templates stay in the list below.
   *
   * Both are deduplicated by the finished line, so a template and flag that
   * complete to the same text never appear twice.
   */
  const matchGhostCandidates = (
    line: string,
    limit: number,
  ): { items: GhostCandidate[]; hidden: number } => {
    const pool = commandPoolRef.current ?? []
    const book = commandUsageRef.current
    const paramItems: GhostCandidate[] = book
      ? matchArgCandidates(line, book, cdShellKind() === 'windows' ? 'windows' : 'posix').map(
          (s) => ({
            command: s.line,
            source: 'param' as const,
            label: '',
            detail: s.detail,
            origin: s.origin,
          }),
        )
      : []
    if (!paramItems.length) return ghostMatches(pool, line, limit)

    // Pull the full ordinary match set (bounded by the widened cap) so the
    // merged hidden count stays honest.
    const normal = ghostMatches(pool, line, GHOST_LIST_ALL_ROWS)
    const merged: GhostCandidate[] = []
    const seen = new Set<string>()
    for (const item of [...paramItems, ...normal.items]) {
      if (seen.has(item.command)) continue
      seen.add(item.command)
      merged.push(item)
    }
    const items = merged.slice(0, limit)
    return {
      items,
      hidden: normal.hidden + Math.max(0, merged.length - items.length),
    }
  }

  /**
   * Re-match the projected input line. Called on every keystroke, so a stale
   * answer can never outlive one key: the list narrows as the user types and
   * disappears the moment nothing matches.
   */
  const evaluateGhost = (line: string | null, aheadCells = 0) => {
    // While the `cd` dropdown owns the line its candidates are the story; two
    // panels hanging off the same caret would both claim ↓/↑.
    // `line === ''` is kept alive on purpose (a fresh prompt is exactly where
    // `Alt`+`/` should list what is available); `null` means "not an input line".
    // Timeout cooldown: hide the ghost overlay too. The grey tail is painted
    // ahead of the caret and only becomes real when the echo lands, so when the
    // host is slow to answer it reads as laggy echo rather than help.
    if (
      !ghostSuggestEnabled ||
      line === null ||
      cdRef.current ||
      completionCooldownRef.current.isActive()
    ) {
      closeGhost()
      return
    }
    const limit = ghostRef.current?.limit ?? GHOST_MAX_ROWS
    const found = matchGhostCandidates(line, limit)
    if (!found.items.length) {
      closeGhost()
      return
    }
    const anchor = caretAnchor(aheadCells)
    if (!anchor) {
      closeGhost()
      return
    }
    const prev = ghostRef.current
    const sameSet =
      !!prev &&
      prev.items.length === found.items.length &&
      prev.items.every((it, i) => it.command === found.items[i].command)
    const next: GhostState = {
      line,
      items: found.items,
      hidden: found.hidden,
      limit,
      anchor,
      row: anchor.row,
      open: !!prev?.open,
      // Hold the highlight while the filter narrows under the same rows; a
      // different set means the user typed past it, so start from the top again.
      active: sameSet && prev ? Math.min(prev.active, found.items.length - 1) : 0,
    }
    ghostRef.current = next
    setGhostView(next)
  }

  /** What the caret's row holds to the left of the caret, or null off an input line. */
  const ghostLive = (): string | null => {
    const term = termRef.current
    return term ? getInputTextBeforeCaret(term) : null
  }

  /**
   * How far right of the caret the tail belongs: how many characters the projected
   * line has that the screen does not show yet. Negative on a deletion whose
   * repaint has not landed — the caret is then one cell too far right, not one too
   * few.
   *
   * Measured off the buffer rather than off any bookkeeping of our own, because
   * ConPTY flushes a row in pieces: the caret the screen reports and the line we
   * believe the user is on are the only two facts, and their difference is exactly
   * what has not landed yet.
   */
  const ghostAheadCells = (line: string, live: string | null): number =>
    live === null ? 0 : line.length - live.length

  /**
   * Re-place or retire the tail after the screen moved under it.
   *
   * The tail is a fixed overlay positioned from the caret at the instant of a
   * keystroke, so anything that moves the text without one leaves it painted over
   * an unrelated row — which is what a lone grey glyph stranded mid-screen looks
   * like. Called once per parsed write batch (every poll, and nothing finer): by
   * then the whole batch is applied, so the caret the buffer reports is final and
   * `ghostLive` answers honestly rather than mid-repaint.
   */
  const refreshGhost = () => {
    const st = ghostRef.current
    const term = termRef.current
    if (!st || !term) return
    const buffer = term.buffer.active
    // The tail belongs to one row of the buffer. Once the caret has left it, the
    // line it was matched against is gone — output scrolled the view, or the shell
    // printed a fresh prompt — and a fixed overlay holding the old coordinate would
    // read as a glyph stranded on an unrelated row.
    if (buffer.baseY + buffer.cursorY !== st.row) {
      closeGhost()
      return
    }
    const live = ghostLive()
    if (live === null) {
      // Content sits right of the caret and it is not the row's right prompt. Two
      // very different states land here:
      //   - the shell itself shows the remainder of the line — zsh-autosuggestions
      //     paints the rest of the history entry in grey after the caret. Our tail
      //     hangs off the same caret, so a state kept here is painted ON TOP of
      //     that text (user screenshot 2026-12-28: a clipped tail and its `Alt+/`
      //     chip inside the grey suggestion), and there is nothing left to offer
      //     while the shell shows it anyway;
      //   - a rewrite of the input row is in flight: the shell moved the caret back
      //     to the row start (`\r`) before repainting the line it still holds. The
      //     tail has to stay there (see the spec 'a write that lands on the same row
      //     cannot retire the tail' — inferring "the line is gone" from the content
      //     is what made completions vanish for a beat).
      // The caret column tells them apart: an autosuggestion leaves the caret where
      // the user's text ends, an in-flight rewrite has it back at column 0.
      if (buffer.cursorX > 0) {
        ghostLineRef.current = null
        ghostRowRef.current = -1
        closeGhost()
      }
      return
    }
    // Nothing is inferred from a content mismatch: on the same row, a write that is
    // still landing (the shell's echo, or our own input recolor rewriting the line
    // in place) can leave the row briefly reading as neither a prefix nor an
    // extension of our line. Retiring the tail there is what made a completion
    // vanish a moment after appearing. Only a keystroke judges the line again.
    if (!st.line.startsWith(live.replace(/\s+$/, ''))) return
    evaluateGhost(st.line, ghostAheadCells(st.line, live))
  }

  /**
   * The line the keystroke edits: our own projection while the screen still agrees
   * with it, the screen as soon as it doesn't. Falling back to the buffer is what
   * keeps a cursor move or an unexpected repaint from being applied on top of a
   * line that no longer exists.
   *
   * A `null` read is the awkward case. It means either "this is not a shell input
   * line" (an application owns the screen) or "the row is half repainted" — ConPTY
   * writes the new text before it moves the caret over it, and in between there is
   * content to the right of the caret. The two are told apart by the row: while the
   * caret is still on the one the projection was made on, the line stands.
   */
  const ghostBaseLine = (live: string | null): string | null => {
    const mine = ghostLineRef.current
    if (live !== null) return mine !== null && mine.startsWith(live) ? mine : live
    const term = termRef.current
    if (mine === null || !term || isApplicationScreen(term)) return null
    const buffer = term.buffer.active
    return buffer.baseY + buffer.cursorY === ghostRowRef.current ? mine : null
  }

  /** One keystroke: judge the line as it will read once the shell echoes it. */
  const handleGhostKeystroke = (data: string) => {
    // Typing is a new question: it lifts an `Esc` dismissal, so a prompt the user
    // cleared with Esc does not stay silent forever.
    ghostDismissedRef.current = false
    // Read up to the caret rather than "the line, if the caret is at its end": a
    // trailing space has to count as typed text, or `git ` — the moment a
    // completion is most useful — would read back as nothing.
    const live = ghostLive()
    // A submitted line is gone, and the buffer still shows it until the next echo
    // lands — so close here rather than projecting onto a line that no longer
    // exists.
    if (/^[\r\n]+$/.test(data)) {
      ghostLineRef.current = null
      ghostRowRef.current = -1
      evaluateGhost(null)
      return
    }
    // ↑/↓ replace the whole line with a command we never saw, and the shell
    // rewrites it on the very row the tail was placed on — so neither of
    // `refreshGhost`'s guards can catch it: the row still matches, and the
    // recalled command is not an extension of what we matched. Worse, the echo
    // has not landed yet, so `applyKeystroke` answers null and the line below
    // falls back to the buffer's stale pre-recall text. Retire the tail now, on
    // the keystroke that asked for the recall; the next one judges the new line.
    if (isHistoryRecall(data)) {
      ghostLineRef.current = null
      ghostRowRef.current = -1
      evaluateGhost(null)
      return
    }
    const base = ghostBaseLine(live)
    const edited = base === null ? null : applyKeystroke(base, data)
    // Keys the shell answers by rewriting the line — `Tab`'s completion (Shift+Tab
    // walks completions backwards) and a bracketed paste — leave nothing the
    // projection can know: the shell types the rest itself. Keeping the tail "for
    // the line now on screen" is what leaves the grey text struck through that
    // answer as its echo lands (user screenshot: `rm -f ` with the very filename
    // the tail offered, completed by Tab and overlapped by the old tail). With a
    // candidate list open the state is kept — the list is an explicit context the
    // user opened, and its rows stay pickable; only the standing tail case is what
    // overlaps. Other in-place edits (`←`, ^A, ^W) still fall back to the buffer
    // below, as they always have.
    const shellAnswers = data === '\t' || data === '\x1b[Z' || /\x1b\[20[01]~/.test(data)
    if (shellAnswers && !ghostRef.current?.open) {
      ghostLineRef.current = null
      ghostRowRef.current = -1
      evaluateGhost(null)
      return
    }
    // `applyKeystroke` answers null for a keystroke that edits in place (a cursor
    // move, ^A, ^W): the screen is the only honest answer then.
    const line = edited ?? live
    ghostLineRef.current = line
    const term = termRef.current
    ghostRowRef.current = term ? term.buffer.active.baseY + term.buffer.active.cursorY : -1
    if (line === null) evaluateGhost(null)
    else evaluateGhost(line, ghostAheadCells(line, live))
  }

  /**
   * Put a candidate on the input line, without running it.
   *
   * `word` types only the nearest space-separated part of the tail, so repeated
   * presses walk a multi-word command; `all` types the whole thing. After a
   * partial accept the tail is recomputed rather than dropped — otherwise the
   * second press would just move the caret and the walk would stop at word two.
   */
  const acceptGhost = (index: number, mode: GhostAcceptMode = 'all') => {
    const st = ghostRef.current
    const item = st?.items[index]
    if (!st || !item) return
    // Where the caret is before the injected bytes reach the screen: the anchor and
    // the tail are both measured against it, so read it once and reuse it.
    const live = ghostLive()
    const bytes = planGhostAccept(st.line, item.command, cdShellKind(), mode)
    injectToInputLine(bytes)
    // What the line now holds: the whole command when it was rewritten (a case
    // mismatch cleared it first), the prefix plus the part typed otherwise —
    // which is the same string either way.
    const taken = ghostRemainder(st.line, item.command) === null ? item.command : st.line + bytes
    // The accept knows the line exactly, so that is what it records — nothing to
    // accumulate and nothing to reconcile later. The row is the one the tail was
    // already placed on.
    ghostLineRef.current = taken
    ghostRowRef.current = st.row
    evaluateGhost(taken, ghostAheadCells(taken, live))
  }

  /** The other half of a press: `word` walks, `all` finishes. */
  const otherGhostMode = (mode: GhostAcceptMode): GhostAcceptMode =>
    mode === 'word' ? 'all' : 'word'

  const moveGhostActive = (delta: number) => {
    const st = ghostRef.current
    if (!st) return
    const next = { ...st, active: Math.min(Math.max(st.active + delta, 0), st.items.length - 1) }
    ghostRef.current = next
    setGhostView(next)
  }

  /**
   * `Alt`+`/`: read the line off the screen right here.
   *
   * Keeping an idle prompt armed from `refreshGhost` cannot work — a prompt that
   * nobody is typing at produces no write, so the state would still not exist when
   * the key arrives. The key handler runs before xterm gets the key, so this is both
   * the only reliable place and the honest one: the screen is asked what is under the
   * caret, at the moment it matters.
   */
  const armGhostForList = (): GhostState | null => {
    const term = termRef.current
    if (!term || !ghostSuggestEnabled || ghostDismissedRef.current || cdRef.current) return null
    if (isApplicationScreen(term)) return null
    evaluateGhost(ghostLive())
    return ghostRef.current
  }

  /**
   * `Alt`+`/`: reveal more. Nothing showing → read the line and open; open → drop
   * the 8-row cap. Answers whether the key was ours.
   *
   * This is the "list everything" gesture, and it is on `Alt`+`/` rather than `Tab`
   * on purpose: `Tab` belongs to the shell. readline / PSReadLine / zsh / fish all
   * complete filenames and their own arguments on it, and a completion that steals
   * that key has replaced one feature with another — the same reasoning behind never
   * taking a bare `↑`. Inserting from the list is `Enter`'s and click's job (and the
   * plain tail is `→` / `End`), so this key only ever *shows*.
   */
  const openGhostList = (): boolean => {
    // Opening the candidate list retires the usage card: one overlay at a time.
    usageCloseRef.current()
    const st = ghostRef.current ?? armGhostForList()
    if (!st) return false
    if (st.open) {
      if (st.limit >= GHOST_LIST_ALL_ROWS) return false
      const found = matchGhostCandidates(st.line, GHOST_LIST_ALL_ROWS)
      if (!found.items.length) return false
      const widened = {
        ...st,
        items: found.items,
        hidden: found.hidden,
        limit: GHOST_LIST_ALL_ROWS,
      }
      ghostRef.current = widened
      setGhostView(widened)
      return true
    }
    const next = { ...st, open: true }
    ghostRef.current = next
    setGhostView(next)
    return true
  }

  /** Keys the completion owns — every one of them only while something is showing. */
  const interceptGhostKey = (ev: KeyboardEvent): boolean => {
    // `Alt`+`/` is asked before the modifier guard: it is the whole point of the
    // alt modifier here, and it never reaches the shell either way. The combo
    // itself comes from the shortcut table (Settings → Shortcuts).
    if (matchShortcut(ev, 'openCompletionList')) return openGhostList()
    // Asked before the modifier guard, because a rebound dismiss key may carry
    // one. Only while the list is on screen: a bare Esc reaching readline is a
    // META prefix, but the completion's *reason* to own the key is to get the
    // panel out of the way — with no panel there is nothing to dismiss, and an
    // empty prompt now carries state (so the completion key can list from it)
    // without that meaning Esc is ours.
    if (ghostRef.current?.open && isDismissKey(ev)) {
      ghostDismissedRef.current = true
      closeGhost()
      return true
    }
    const st = ghostRef.current
    if (!st) return false
    // Once the list is open, its selection keys belong to the list even while
    // `Alt` is still reported — either held through the opening combo or stuck
    // from it. Without this, Enter with `altKey` set fell through to the shell
    // as Alt+Enter and the highlighted row was never inserted.
    const listSelection =
      st.open && (ev.key === 'Enter' || ev.key === 'ArrowUp' || ev.key === 'ArrowDown')
    if (ev.ctrlKey || ev.metaKey || (ev.altKey && !listSelection)) return false
    // No `Tab` in this list at all — not even with a tail standing or the panel
    // open. It is the shell's completion key (readline's "Display all N
    // possibilities" and its filename matching), and a reflexive key must not have
    // its meaning depend on what our overlay happens to be showing. Opening the
    // list is `Alt`+`/`, picking from it is `Enter` or a click, applying the tail is
    // `→` / `End`.
    // What the plain → does; `End` always takes the other half, so both are
    // reachable however the setting is configured.
    const near = ghostAcceptModeRef.current
    switch (ev.key) {
      case 'ArrowRight':
        // Ours because a tail is only ever drawn with the caret at the end of a
        // live input line; anywhere else the key reaches the shell untouched. And
        // a case-different candidate has no tail to show, so it never takes the
        // key either — nothing visible means nothing for the user to expect.
        if (!ghostTail(st)) return false
        // `word` finishes the nearest part of the tail, and a part that starts a
        // new argument travels with the blank before it (ghostWordRemainder) —
        // pressing → must apply what the grey text shows (BUGS.md B84), so the
        // walk is one argument per press. Whatever lands is echoed on the line
        // before Enter, and the accepted bytes are recorded as typed (B83), so
        // no tail can reach the history without having been on the line.
        acceptGhost(st.active, near)
        return true
      case 'End':
        if (!ghostTail(st)) return false
        acceptGhost(st.active, otherGhostMode(near))
        return true
      case 'ArrowDown':
        if (!st.open) return false
        moveGhostActive(1)
        return true
      case 'ArrowUp':
        if (!st.open) return false
        moveGhostActive(-1)
        return true
      case 'Enter':
        // Only a pick from the open list. A grey tail on its own is an offer, not a
        // decision: pressing Enter with just the tail showing must submit what the
        // user typed, not insert the suggestion and swallow the key.
        if (!st.open) return false
        acceptGhost(st.active)
        return true
      default:
        return false
    }
  }

  // Keep the once-registered listeners pointing at the current closures.
  useEffect(() => {
    ghostEvalRef.current = handleGhostKeystroke
    ghostWriteRef.current = refreshGhost
    ghostKeyRef.current = interceptGhostKey
    ghostCloseRef.current = closeGhost
    usageCloseRef.current = closeUsage
    usageKeyRef.current = (ev) => {
      if (matchShortcut(ev, 'showCommandUsage')) {
        if (usageRef.current) {
          closeUsage()
          return true
        }
        return openUsageCard()
      }
      // Enter dismisses the card without submitting the shell line. This also
      // covers the error state (e.g. "no help text available"), where the card
      // has nothing more to offer and the user expects Enter to close it.
      if (usageRef.current && ev.key === 'Enter' && !ev.ctrlKey && !ev.altKey && !ev.metaKey) {
        closeUsage()
        return true
      }
      // Escape only closes when the card is actually open: a bare Esc must stay
      // readline's META prefix otherwise.
      if (usageRef.current && isDismissKey(ev)) {
        closeUsage()
        return true
      }
      return false
    }
    // A shortcut may only take the key when there is real typed input on the
    // shell line: an empty prompt or a full-screen app keeps its own Ctrl+U.
    clearInputShortcutRef.current = () => {
      const term = termRef.current
      if (!term || !getPendingInputText(term)) return false
      closeCdSuggest()
      closeGhost()
      handleClearInput()
      return true
    }
  })

  // The tail element is always mounted (hidden when there is nothing to show) so
  // its font is set once here and re-set when the appearance registry changes,
  // exactly like the gutter's — never per keystroke, since that reads localStorage.
  useEffect(() => {
    applyTerminalFont(ghostTextRef.current)
  }, [])

  const handleToggleGhostSuggest = useCallback(() => {
    setCtxMenu(null)
    try {
      applySettingChanges({ 'terminal.ghostSuggest': !ghostSuggestGlobal }, 'user')
    } catch {
      /* an unknown key must never break the menu */
    }
    termRef.current?.focus()
  }, [ghostSuggestGlobal])

  const handleAskAi = useCallback(() => {
    setCtxMenu(null)
    const term = termRef.current
    if (!term) return
    const sel = term.getSelection()
    if (sel && onAskAi) {
      onAskAi(sel)
    }
  }, [onAskAi])

  const handleAddSnippet = useCallback(() => {
    setCtxMenu(null)
    const term = termRef.current
    if (!term) return
    const sel = term.getSelection()
    if (sel && onAddCommandSnippet) {
      onAddCommandSnippet(sel)
    }
  }, [onAddCommandSnippet])

  // ---- overlay scrollbar thumb drag ----
  const handleThumbMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    // A drag is a scroll gesture: it may move the view out of (or deeper into) the tail
    // room, and the room must not fight it back.
    tailRoomUserScrollAtRef.current = performance.now()
    scrollThumbDragging.current = true
    // Keep the bar wide for the whole gesture even if the pointer strays out of
    // the grab zone — CSS :hover alone would collapse it mid-drag.
    setThumbDragging(true)
    scrollThumbDragY.current = e.clientY
    const vp = viewportRef.current
    if (vp) scrollThumbDragStart.current = vp.scrollTop
    const thumbH = (e.target as HTMLElement).offsetHeight
    const onMove = (ev: MouseEvent) => {
      if (!scrollThumbDragging.current) return
      tailRoomUserScrollAtRef.current = performance.now()
      const vp2 = viewportRef.current
      if (!vp2) return
      const dY = ev.clientY - scrollThumbDragY.current
      const maxS = vp2.scrollHeight - vp2.clientHeight
      const maxT = vp2.clientHeight - thumbH
      const ratio = maxS / Math.max(1, maxT)
      vp2.scrollTop = Math.max(0, Math.min(maxS, scrollThumbDragStart.current + dY * ratio))
      setScrollThumb((p) => ({ ...p, show: true }))
    }
    const onUp = () => {
      scrollThumbDragging.current = false
      setThumbDragging(false)
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
    }
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
  }, [])

  const visibleGhostTail = ghostView && !cdView ? ghostTail(ghostView) : ''
  // The hint only belongs to a grey tail standing on its own; once the list is
  // open the panel footer already names the key.
  //
  // It also needs the tail to have somewhere to be. `maxW` is the run of blanks
  // between the caret and the next content on the row, so with fewer than a couple
  // of cells the tail is clipped to an invisible sliver and the chip would be the
  // only thing painted — on a rendered prompt (powerlevel10k) that puts it inside
  // the status segments, covering their Nerd Font icons. A chip floating over the
  // prompt's own glyphs is worse than none.
  const ghostHintRoom = (ghostView?.anchor.maxW ?? 0) >= (ghostView?.anchor.cellW ?? 0) * 2
  const showGhostListHint = visibleGhostTail !== '' && !ghostView?.open && ghostHintRoom

  return (
    <div
      className="term-scrollbar-wrapper"
      ref={rootRef}
      data-term-line-numbers={lineNumbersOn ? 'on' : 'off'}
    >
      {/* Line-number gutter: a real flex column in front of the terminal, not an
          overlay — it must take width away from it (see `syncGutter`). The rows are
          rendered here; only their text is written by the sync. */}
      <div className="term-ln-gutter" ref={gutterRef} aria-hidden="true">
        <div className="term-ln-rows" ref={gutterRowsRef}>
          {Array.from({ length: lnRows }, (_, r) => (
            <div className="term-ln-row" key={r} />
          ))}
        </div>
      </div>
      <div
        ref={containerRef}
        style={{ flex: '1 1 auto', minWidth: 0, height: '100%', minHeight: 0, overflow: 'hidden' }}
      />
      {/* Overlay custom scrollbar (B13) */}
      {scrollThumb.show && scrollThumb.h > 0 && (
        <div
          className={'term-scrollbar' + (thumbDragging ? ' is-dragging' : '')}
          data-term-scrollbar={tabId}
        >
          <div
            className="term-scrollbar-thumb"
            style={{ top: `${scrollThumb.t}px`, height: `${scrollThumb.h}px` }}
            onMouseDown={handleThumbMouseDown}
          />
        </div>
      )}
      {aiBadge && (
        <div className={`term-ai-status term-ai-status-${aiBadge.state}`} title={aiBadge.command}>
          {aiBadge.state === 'running' && (
            <>
              <span className="term-ai-status-spinner" aria-hidden />
              {t('aiTermRunning')} · {truncateCmd(aiBadge.command)}
            </>
          )}
          {aiBadge.state === 'done' && (
            <>
              ✓ {t('aiTermDone')}
              {aiBadge.elapsedMs !== undefined && (
                <span className="term-ai-status-meta">
                  · {(aiBadge.elapsedMs / 1000).toFixed(1)}
                  {t('aiTermSec')}
                </span>
              )}
              {aiBadge.truncated && (
                <span className="term-ai-status-meta">· {t('aiTermTruncated')}</span>
              )}
              {aiBadge.timedOut && (
                <span className="term-ai-status-meta">· {t('aiTermMayStillRun')}</span>
              )}
            </>
          )}
          {aiBadge.state === 'error' && <>✗ {aiBadge.error || t('aiTermError')}</>}
        </div>
      )}
      {linkTooltip && (
        <div
          className={`term-link-tooltip${linkTooltip.below ? ' below' : ''}`}
          style={{ left: linkTooltip.x, top: linkTooltip.y }}
          onPointerEnter={() => {
            // The card is the click target, so the pointer being on it has to
            // outrank the link's `leave` — which can arrive *after* this, because
            // once the card covers the cursor xterm's screen stops seeing the
            // mousemoves and reports the leave late.
            pointerOnCardRef.current = true
            if (linkTooltipHideTimer.current) {
              clearTimeout(linkTooltipHideTimer.current)
              linkTooltipHideTimer.current = null
            }
          }}
          onPointerLeave={() => {
            pointerOnCardRef.current = false
            hideLinkCard()
          }}
          onClick={(e) => {
            e.stopPropagation()
            const entry = linkTooltip.entry
            hideLinkCard()
            onLsEntryClick(entry)
          }}
        >
          <span className="term-link-tooltip-label">
            {linkTooltip.entry.kind === 'dir' ? t('lsCardEnterFolder') : t('lsCardOpenFile')}
          </span>
          <span className="term-link-tooltip-hint">
            {t('lsCardHint', {
              mod: /mac|iphone|ipad/i.test(navigator.userAgent) ? 'cmd' : 'ctrl',
            })}
          </span>
        </div>
      )}
      {cdView && (
        <CdSuggestPanel
          items={cdView.items}
          activeIndex={cdView.active}
          omitted={cdView.omitted}
          loading={cdView.loading}
          canceled={cdView.canceled}
          anchor={cdView.anchor}
          // ~11 rows: enough for real use, small enough to never swallow the pane.
          maxHeight={260}
          onPick={(i) => acceptCdSuggest(i, 'click')}
          onHover={(i) => {
            const st = cdRef.current
            if (!st || st.active === i) return
            const next = { ...st, active: i }
            cdRef.current = next
            setCdView(next)
          }}
        />
      )}
      {/* The grey tail after the caret, with an `Alt+/` chip right after it so the
          list is discoverable without opening anything. Mounted whether or not
          there is a suggestion, so its font is applied once (see
          `applyTerminalFont`) instead of on the keystroke that first shows one. */}
      <div
        className="term-ghost-row"
        aria-hidden="true"
        style={{
          left: ghostView?.anchor.x ?? 0,
          top: ghostView?.anchor.y ?? 0,
          lineHeight: `${ghostView?.anchor.cellH ?? 0}px`,
          // Never alongside the `cd` panel: the two hang off the same caret, and the
          // panel's pick types exactly the characters a tail would be offering — the
          // overlay would end up painted over the shell's echo of them. The state is
          // retired when the panel takes the line (see `renderCdSuggest`); this is the
          // belt to that brace, so no path can leave grey text on a line the panel
          // owns.
          visibility: ghostView && !cdView ? 'visible' : 'hidden',
        }}
      >
        <div
          className="term-ghost"
          ref={ghostTextRef}
          style={{ maxWidth: ghostView?.anchor.maxW ?? 0 }}
        >
          {visibleGhostTail}
        </div>
        {showGhostListHint && <span className="term-ghost-hint">{ghostListKeys}</span>}
      </div>
      {ghostView?.open && (
        <GhostSuggestPanel
          items={ghostView.items}
          typed={ghostView.line}
          hidden={ghostView.hidden}
          activeIndex={ghostView.active}
          anchor={ghostView.anchor}
          onPick={acceptGhost}
          onHover={(i) => {
            const st = ghostRef.current
            if (!st || st.active === i) return
            const next = { ...st, active: i }
            ghostRef.current = next
            setGhostView(next)
          }}
        />
      )}
      {usageView && (
        <UsageCardPanel
          target={usageView.target}
          result={usageView.result}
          loading={usageView.loading}
          error={usageView.error}
          fetchOn={usageFetchOn}
          anchor={usageView.anchor}
          onInsert={insertUsageText}
          onClose={closeUsage}
        />
      )}
      {ctxMenu && (
        <div
          ref={ctxMenuRef}
          className="context-menu"
          style={{ left: ctxMenu.x, top: ctxMenu.y }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="context-menu-item" onClick={handleCopy}>
            <Icon name="copy" /> {t('copy')}
          </div>
          <div className="context-menu-item" onClick={handlePaste}>
            <Icon name="paste" /> {t('paste')}
          </div>
          <div
            className={'context-menu-item' + (ctxMenu.pending ? '' : ' disabled')}
            onClick={ctxMenu.pending ? handleClearInput : undefined}
            title={`${t('clearInputLine')} (${clearInputKeys})`}
          >
            <Icon name="backspace" /> {t('clearInputLine')}
          </div>
          <div className="context-menu-divider" />
          <div className="context-menu-item" onClick={handleSelectAll}>
            <Icon name="selection" /> {t('selectAll')}
          </div>
          <div className="context-menu-divider" />
          <div className="context-menu-item" onClick={handleClear}>
            <Icon name="eraser" /> {t('clear')}
          </div>
          <div
            className="context-menu-item"
            onClick={handleToggleTailRoom}
            title={t('termTailRoomTitle')}
          >
            <Icon name="panelBottom" /> {t('termTailRoom')} {t(tailRoomOn ? 'on' : 'off')}
          </div>
          <div
            className="context-menu-item"
            onClick={handleToggleLineNumbers}
            title={t('termLineNumbersTitle')}
          >
            <Icon name="hash" /> {t('termLineNumbers')} {t(lineNumbersOn ? 'on' : 'off')}
          </div>
          <div
            className="context-menu-item"
            onClick={handleToggleCdSuggest}
            title={t('termCdSuggestTitle')}
          >
            <Icon name="folder" /> {t('termCdSuggest')} {t(cdSuggestGlobal ? 'on' : 'off')}
          </div>
          <div
            className="context-menu-item"
            onClick={handleToggleGhostSuggest}
            title={t('termGhostSuggestTitle')}
          >
            <Icon name="terminal" /> {t('termGhostSuggest')} {t(ghostSuggestGlobal ? 'on' : 'off')}
          </div>
          <div className="context-menu-divider" />
          {modemActive ? (
            <div className="context-menu-item" onClick={handleModemCancel}>
              <Icon name="x" /> {t('termModemCancel')}
            </div>
          ) : (
            <>
              <div className="context-menu-item" onClick={handleModemReceive}>
                <Icon name="download" /> {t('termModemReceive')}
              </div>
              <div className="context-menu-item" onClick={handleModemSend}>
                <Icon name="upload" /> {t('termModemSend')}
              </div>
            </>
          )}
          <div className="context-menu-divider" />
          <div className="context-menu-item" onClick={handleAskAi}>
            <Icon name="sparkles" /> {t('aiChatAskAi')}
          </div>
          <div className="context-menu-item" onClick={handleAddSnippet}>
            <Icon name="plus" /> {t('addToCommandList')}
          </div>
        </div>
      )}
      {pasteDialog && (
        <PasteConfirmDialog
          lineCount={pasteDialog.lineCount}
          preview={pastePreview(pasteDialog.text)}
          canInsert={pasteDialog.canInsert}
          insertDisabledReason={t('pasteInsertUnavailable')}
          continuationAdded={pasteDialog.continuationAdded}
          filteredControls={pasteDialog.removedControls}
          filteredSequences={pasteDialog.removedSequences}
          onInsert={() => {
            const d = pasteDialog
            setPasteDialog(null)
            termRef.current?.focus()
            sendRawToSession(toQuotedInsert(d.insertText))
            const sk: SessionKind = isSerial
              ? 'serial'
              : isTelnet
                ? 'telnet'
                : isBmc
                  ? 'bmc'
                  : isLocal
                    ? 'local'
                    : 'ssh'
            if (isPosixSession(sk, localShellType)) sendRawToSession('\x05')
          }}
          onExecute={() => {
            const d = pasteDialog
            setPasteDialog(null)
            writePaste(d.text)
          }}
          onCancel={() => setPasteDialog(null)}
        />
      )}
    </div>
  )
}
