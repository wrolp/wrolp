import type { K8sExecTarget, TargetRef } from '../../types'
import type { GhostCandidate } from './ghostComplete'
import type { UsageBook } from './commandUsage'

/** Props for the terminal component, isolated so other modules can reference
 *  the type without importing the whole terminal component. */
export interface TerminalComponentProps {
  tabId: number
  isActive: boolean
  isFocused?: boolean
  /** Whether this terminal's workspace is on screen. A hidden workspace keeps
   *  the component mounted (scrollback survives) but its output poll loop is
   *  stopped; becoming visible again pulls once immediately. Defaults to true. */
  isVisible?: boolean
  /** Current shell view for this tab's pane ("terminal", editor key, docker
   *  log key). When transitioning back to "terminal" (e.g. from file editor),
   *  the terminal is automatically focused. */
  shellView?: string
  reconnectTrigger?: number
  connectConfig?: {
    id: string
    name?: string
    host: string
    port: number
    username: string
    password?: string
    keyPath?: string
    /** Directory the shell starts in after connecting (sent as `cd <dir>`). */
    startupDir?: string
    // Serial-port connection fields (only meaningful when the tab is serial).
    kind?: string
    portName?: string
    baudRate?: number
    dataBits?: number
    stopBits?: number
    parity?: string
    flowControl?: string
    /** Telnet only: opt-in best-effort auto-login. */
    autoLogin?: boolean
    group?: string
    workspaceId?: string
  }
  /** When true, run a local PTY-backed shell instead of an SSH connection. */
  isLocal?: boolean
  /** When true, open a serial (COM port) terminal instead of an SSH connection. */
  isSerial?: boolean
  /** When true, open a Telnet (plain TCP + IAC negotiation) terminal instead of
   *  an SSH connection. */
  isTelnet?: boolean
  /** When true, open a BMC (IPMI 2.0 SOL) terminal instead of an SSH connection. */
  isBmc?: boolean
  /** Container name when this shell was opened as a `docker exec` from the
   *  Docker sidebar. The `docker exec` is sent programmatically (postConnectCmd),
   *  so the Enter-handler nested-session tracking never fires — this flag makes
   *  `ls` link bases come from the container's own prompt instead of the host
   *  cwd (see startLsCaptureIfMatch). Cleared on `exit`. */
  dockerContainer?: string
  /** Local only: the pod this PTY entered with `kubectl exec -it`. Mirrors the
   *  Docker container flag — the exec is spawn-time, not typed into a shell. */
  kubectlExec?: K8sExecTarget
  /** Working directory to start the local shell in (local mode only). */
  localCwd?: string
  /** Shell command to use for the local shell (local mode only). */
  localShellType?: string
  /** WSL only: distribution to launch (empty/absent = system default). */
  localDistro?: string
  autoConnect: boolean
  /**
   * Adopt an existing session instead of opening one.
   *
   * A float window is handed a session the main window already opened. Its
   * `tabId` is live in the backend, so the terminal must mount, fit, tell the PTY
   * the new geometry and start polling — but connecting again would replace the
   * session (and lose whatever the shell was running).
   */
  attachOnly?: boolean
  /** Maximum scrollback lines to retain (default 5000). */
  maxScrollback?: number
  onStatusChange: (
    status: 'connecting' | 'connected' | 'error' | 'disconnected',
    errorMessage?: string,
  ) => void
  /** Tail room (末尾留白) for this terminal: `null`/absent = follow the global setting
   *  (`terminal.tailRoom`). The pane's status bar is the switch, so the value is owned
   *  by the pane and passed down. */
  tailRoomOverride?: boolean | null
  /** Set the tail room from the terminal's own context menu (the status bar has its own
   *  path to the same state). */
  onSetTailRoom?: (on: boolean) => void
  /** Line-number gutter for this terminal: `null`/absent = follow the global setting
   *  (`terminal.lineNumbers`). Like the tail room, the value is owned by the pane and
   *  switched from its status bar. */
  lineNumbersOverride?: boolean | null
  /** Set the line numbers from the terminal's own context menu. */
  onSetLineNumbers?: (on: boolean) => void
  onSizeChange?: (cols: number, rows: number) => void
  /** A command the user submitted (Enter on a non-empty line). The pane owns the
   *  command history it shows in its status-bar dropdown, so this is reported up
   *  rather than kept here — a floating/docked re-mount must not lose it. */
  onCommandSubmitted?: (command: string) => void
  /** Commands the ghost completion may offer: this terminal's history, the
   *  persisted history and the commands the user added, already merged and in
   *  preference order (see `ghostComplete.ts`). Owned by the app because the
   *  snippet/set libraries are app-level state a pane must not re-fetch. */
  commandPool?: GhostCandidate[]
  /** Command/subcommand flag tables (built-in pack + history observations) for
   *  parameter-level completion of the current `-`-prefixed token. */
  commandUsage?: UsageBook
  /** Device fingerprint for the usage card's on-demand probe/cache mapping. */
  deviceFingerprint?: string
  onAskAi?: (selectedText: string) => void
  /** Save the selected text as a command snippet (floating command list). */
  onAddCommandSnippet?: (text: string) => void
  /** Open a file (clicked in `ls` output) in the remote/local editor. */
  onOpenFile?: (target: TargetRef, path: string) => void
  /** Notify the parent of the current working directory (after connect, `cd`, etc.). */
  onCwdChange?: (cwd: string | null) => void
  /** Surface a transient toast in the app shell (e.g. the multi-line paste
   *  guard dropping a paste in a serial session). */
  onNotify?: (kind: 'info' | 'success' | 'error', text: string) => void
}
