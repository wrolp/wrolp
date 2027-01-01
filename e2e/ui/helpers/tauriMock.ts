import type { Page } from '@playwright/test'
import type {
  CommandHistoryEntry,
  CommandSetDto,
  GitBranch,
  GitCommit,
  GitRemote,
  GitStatus,
  GitStatusEntry,
  HostCommandDto,
  CommandUsageDto,
  CommandUsageVersionDto,
  ImageInfo,
  RecentConnectionEntry,
  TunnelConfig,
} from '../../../src/types'

/**
 * Minimal shape of a `ConnectionConfig` as far as the UI renders it
 * (host/port/name/group). The full type lives in src/types.ts.
 */
export interface MockConnection {
  id: string
  name: string
  host: string
  port: number
  username?: string
  group?: string
  description?: string
  /** 'serial' / 'telnet' open the matching terminal kind instead of SSH. */
  kind?: string
  /** Serial only: COM port name (shown as the tab host). */
  portName?: string
  baudRate?: number
  /** Saved tunnel definitions rendered as tree children (`.conn-tunnel`). */
  tunnels?: TunnelConfig[]
  /** VNC: read-only console. */
  vncViewOnly?: boolean
  /** SPICE: preferred image compression, forwarded to `connect_spice`. */
  spiceCompression?: 'quality' | 'balanced' | 'low'
}

export interface TauriMockOptions {
  /** Initial connection list returned by `list_connections`. */
  connections?: MockConnection[]
  /** Initial declared group paths returned by `list_groups` (empty groups etc.). */
  groups?: string[]
  /**
   * Chunks fed to `poll_output`, drained one array per call (each element is a
   * single poll response: an array of output chunks). Once drained, subsequent
   * calls return `[]` — so the terminal receives its prompt/output once.
   */
  pollOutputChunks?: string[][]
  /** Value returned by `list_command_snippets` (defaults to `[]`). */
  commandSnippets?: unknown[]
  /** Value returned by `list_workspaces`. */
  workspaces?: { workspaces: unknown[]; activeWorkspaceId: string }
  /**
   * When set, every `poll_video` call resolves with a frame of this size and
   * an increasing seq — enough to drive the remote-display canvas's
   * first-frame path (frameMeta / overlay / pointer mapping). The first
   * frame is the whole surface in grey; `pollVideoDeltas` then drives the
   * partial-update path.
   */
  pollVideo?: { width: number; height: number }
  /** Xinerama screens returned with every `poll_video` response. */
  vncScreens?: Array<{ x: number; y: number; width: number; height: number }>
  /**
   * Partial updates returned after the first full frame: each is a flat
   * coloured rectangle, painted by the canvas at its own offset. Drained in
   * order; once empty `poll_video` returns null.
   */
  pollVideoDeltas?: Array<{
    x: number
    y: number
    w: number
    h: number
    rgba: [number, number, number, number]
  }>
  /**
   * SPICE pointer for the overlay canvas: a flat-coloured shape at (x, y).
   * `poll_spice_frame` carries it in the same binary response as the frame,
   * so the overlay has no poll of its own.
   */
  pollCursor?: {
    x: number
    y: number
    w: number
    h: number
    rgba: [number, number, number, number]
  }
  /**
   * Text returned by `read_clipboard_text` — the host clipboard the canvas
   * pastes from (it reads it in Rust because the WebView API is gated).
   */
  clipboardText?: string
  /** Value returned by `load_window_config`. */
  windowConfig?: Record<string, unknown>
  /** Raw JSON string returned by `load_layout`. */
  layout?: string
  /**
   * Value returned by `load_ai_config`. When omitted the mock returns `{}`, which
   * the app treats as "no AI configured" — so the docked AI pane never opens.
   * Provide a full `AiConfig` (with at least one profile) to exercise the AI dock.
   */
  aiConfig?: Record<string, unknown>
  /** Seeded rows for the stateful prompt-template store (see `save_ai_prompt_template`). */
  aiPromptTemplates?: Array<Record<string, unknown>>
  /**
   * Rows returned by `list_ai_sessions` (the Conversations panel). Omitted —
   * the default — is an empty list; the component maps over the answer, so the
   * `default: return null` fallthrough would throw.
   */
  aiSessions?: unknown[]
  /** Value returned by `list_files` (the file panel's directory listing). */
  fileEntries?: unknown[]
  /**
   * Per-directory `list_files` listings keyed by the exact requested path
   * (falls back to `fileEntries`). Needed to expand a subdirectory in the file
   * tree — and therefore to tell a partial refresh (one listing) from a full
   * tree refresh (one listing per expanded directory, BUGS.md B36).
   */
  filesByDir?: Record<string, unknown[]>
  /** Value returned by `read_file_content` (opening a file in the editor). */
  fileContent?: Record<string, unknown>
  /**
   * When set, `write_file_content` / `target_write_file` reject with this message
   * — the way a permission-denied save behaves (the editor must keep the text on
   * screen and offer the copy / switch-user escape hatches).
   */
  saveFileError?: string
  /**
   * When set, `sudo_write_file` rejects with this message — lets a spec check
   * that a wrong sudo password shows the reason without losing the text.
   */
  sudoWriteError?: string
  /**
   * The path an OS file picker answers with (`plugin:dialog|open` / `|save`).
   * Omitted means the user hit Cancel, which is what the dialog-driven flows
   * (download, upload a folder) then refuse to start — a spec that wants one has
   * to name the path here.
   */
  dialogPath?: string
  /** Value returned by `list_docker_containers` (the sidebar Docker section). */
  dockerContainers?: unknown[]
  /** Rows returned by `list_command_history` (the pane's 历史 dropdown). */
  commandHistory?: CommandHistoryEntry[]
  /**
   * Rows returned by `list_recent_connections` (the welcome page's host card).
   * Omitted — the default — is the honest answer for a fresh install, which is
   * what puts the card into its saved-hosts fallback.
   */
  recentConnections?: RecentConnectionEntry[]
  /** Rows returned by `list_host_commands` (the device command index). */
  hostCommands?: HostCommandDto[]
  /** Version mappings returned by `list_command_usage` (cached `--help` flags). */
  commandUsage?: CommandUsageVersionDto[]
  /** Body returned by `fetch_command_usage` (the usage card's explicit probe). */
  commandUsageDetail?: CommandUsageDto
  /** What `collect_host_commands` reports back as the indexed count. */
  hostCommandCount?: number
  /** Rows returned by `list_command_sets` (a command set's commands are also ghost
   *  completion candidates, so a spec that cares about the pool states them). */
  commandSets?: CommandSetDto[]
  /**
   * Shape returned by `probe_local_docker`. Omitted, the mock reports "no Docker on this
   * machine at all", which keeps the 「本机 Docker」 group hidden — specs that do not care
   * about it are unaffected.
   */
  localDockerProbe?: {
    installed: boolean
    serverRunning: boolean
    bin?: string | null
    clientVersion?: string | null
    serverVersion?: string | null
    dockerHost?: string | null
    message?: string
  }
  /** Containers listed for the **local** host (falls back to `dockerContainers`). */
  localDockerContainers?: unknown[]
  dockerImages?: ImageInfo[]
  localDockerImages?: ImageInfo[]
  /**
   * Answer for a **refresh** probe (`{ refresh: true }`, i.e. the retry row). Lets a spec
   * play "the user started Docker Desktop since the app booted".
   */
  localDockerProbeAfterRefresh?: TauriMockOptions['localDockerProbe']
  /** Value returned by `analyze_docker_container` (the Analyze Container report). */
  dockerAnalysis?: Record<string, unknown>
  /** Raw string returned by `docker_container_logs` (ANSI escapes included). */
  dockerLogs?: string
  /**
   * Per-container `docker_container_logs` payloads keyed by container **name**
   * (falls back to `dockerLogs`). Two containers need two different payloads to
   * assert that two log tabs really show their own container's output
   * (BUGS.md B35).
   */
  dockerLogsByContainer?: Record<string, string>
  /** kubeconfig contexts returned by `k8s_list_contexts` (defaults to `[]`). */
  k8sContexts?: unknown[]
  /** Namespaces returned by `k8s_list_namespaces` (defaults to `[]`). */
  k8sNamespaces?: unknown[]
  /** Resource rows keyed by kind (`pods`, `deployments`, …). */
  k8sResources?: Record<string, unknown[]>
  /** Version info returned by `k8s_server_version` (defaults to a reachable cluster). */
  k8sVersion?: { clientVersion?: string | null; serverVersion?: string | null } | null
  /** YAML returned by `k8s_resource_yaml`. */
  k8sYaml?: string
  /** Log text returned by `k8s_pod_logs`. */
  k8sLogs?: string
  /**
   * Answer to `k8s_pod_shell`: the shell the probe finds, or `null` for an image
   * with none (the UI then offers `kubectl debug`). Defaults to `/bin/sh`.
   */
  k8sPodShell?: string | null
  /** Scripted `poll_k8s_logs` answers, drained one array per poll. */
  k8sLogChunks?: string[][]
  /** Saved forward rules returned by `list_k8s_forward_rules`. */
  k8sForwardRules?: unknown[]
  /** Answer to `helm_probe`; omitted means "no helm here". */
  helmProbe?: { installed: boolean; version?: string | null; message?: string }
  /** Rows returned by `helm_list_releases`. */
  helmReleases?: unknown[]
  /** Rows returned by `helm_release_history`. */
  helmHistory?: unknown[]
  /** Rows returned by `helm_release_values`. */
  helmValues?: string
  /** Rows returned by `list_sessions` (the Sessions rail mode). */
  sessions?: unknown[]
  /** Rows returned by `k8s_list_port_forwards` (defaults to `[]`). */
  k8sPortForwards?: unknown[]
  /**
   * Value returned by `get_local_terminals` (the sidebar's saved local-terminal
   * entries). The section also renders an always-present "open default local
   * shell" row, so a test that needs a *specific* shell type (e.g. a POSIX one,
   * to get `clear` instead of `cls`) must provide an entry here.
   */
  localTerminals?: unknown[]
  /** Initial declared local-terminal group paths returned by `list_local_terminal_groups`. */
  localTerminalGroups?: string[]
  /** Per-workspace local-terminal groups keyed by workspace id. */
  localTerminalGroupsByWorkspace?: Record<string, string[]>
  /**
   * Per-workspace answers for `get_local_terminals`, keyed by workspace id. Used
   * to prove the sidebar follows a workspace switch; falls back to
   * `localTerminals` for the active workspace when it has no entry here.
   */
  localTerminalsByWorkspace?: Record<string, unknown[]>
  /** Physical-adapter IPv4 addresses returned by `local_ip_addresses`. */
  localIpAddresses?: string[]
  /** Extra virtual-adapter IPs returned when `includeVirtual` is true. */
  virtualIpAddresses?: string[]
  /**
   * Rows `scan_network` resolves with. The mock also streams them exactly the
   * way the backend does — one `scan-start` carrying `{ total }`, then batched
   * `scan-progress` events whose payload is an array of rows (the real scanner
   * coalesces ~100 ms of probes per event) — so the panel's event path is what
   * the test sees, not a convenience return value.
   */
  scanResults?: unknown[]
  /**
   * Rows `icmp_scan` resolves with; streamed like `scanResults`, but through
   * the sweep's own `icmp-scan-start` / `icmp-scan-progress` events.
   */
  icmpScanResults?: unknown[]
  /**
   * Keep `icmp_scan` pending until `resolvePendingCall()` is called, mirroring
   * `scanHold` for the ping sweep.
   */
  icmpScanHold?: boolean
  /**
   * Rows `udp_scan` resolves with; streamed through `udp-scan-start` /
   * `udp-scan-progress`.
   */
  udpScanResults?: unknown[]
  /** Keep `udp_scan` pending until `resolvePendingCall()` is called. */
  udpScanHold?: boolean
  /**
   * Report the backend's "no echo" verdict in the SPICE frame header, so a test
   * can see the canvas badge without a guest that stops repainting.
   */
  noEcho?: boolean
  /** SPICE display heads, shipped with `poll_spice_frame` when present. */
  spiceScreens?: { x: number; y: number; width: number; height: number }[]
  /** SPICE USB redirection: whether the usbredir channel exists. */
  spiceUsbAvailable?: boolean
  /** Devices returned by `spice_usb_list`. */
  spiceUsbDevices?: Array<Record<string, unknown>>
  /** Lines returned by `spice_diag_lines` (shown under the no-echo badge). */
  spiceDiagLines?: string[]
  /**
   * Keep `scan_network` pending until `resolvePendingCall()` is called. Without
   * this the scan is over before the test can look, and nothing covers the UI
   * while it runs (progress read-out, the panel surviving a tab switch).
   */
  scanHold?: boolean
  /**
   * Keep `download_file` pending until `resolvePendingCall()` is called, so the
   * transfer has a real in-flight phase — a download that finishes in a microtask
   * cannot be told apart from one that never started.
   */
  holdDownload?: boolean
  /**
   * Same for `upload_file` / `target_upload_file`: the row has to stay `active`
   * long enough for a spec to feed it `transfer-progress` events.
   */
  holdUpload?: boolean
  /** Fail the first N upload_file/target_upload_file calls (retry/resume tests). */
  uploadFailTimes?: number
  /** Fail the first N download_file/target_download_file calls. */
  downloadFailTimes?: number
  /**
   * Answer to `git_probe`. Omitted means "git is installed", which is the state a
   * spec needs to reach the repository picker; `{ installed: false }` renders the
   * "no git on this host" panel instead.
   */
  gitProbe?: {
    installed: boolean
    version?: string | null
    bin?: string | null
    message?: string
  }
  /**
   * Answer to `git_repo_info` / `git_init`. Omitted echoes the requested path as a
   * non-bare root — what opening any ordinary folder looks like.
   */
  gitRepoInfo?: { root: string; bare: boolean }
  /**
   * Keep `git_clone` pending (after one `git-progress` tick) until the test
   * finishes it with `resolvePendingCall()`. `git_cancel` then rejects it with
   * `git_cancelled:…`, the way the real command does — that is what makes the
   * picker's in-flight progress row and its Cancel button observable at all.
   */
  gitCloneHold?: boolean
  /**
   * Answer to `git_staged_context` — the summary and patch the AI commit-message
   * button forwards into its prompt. A spec asserts on what the model was shown
   * through the recorded `ai_chat` arguments.
   */
  gitStagedContext?: { stat?: string; patch?: string; truncated?: boolean }
  /** Answer to `ai_chat`: the draft message the Git panel puts in the textarea. */
  aiChatReply?: string
  /** Reject `ai_chat` with this message, to cover the "AI failed" path. */
  aiChatError?: string
  /**
   * Context a float window finds when it boots (`float_context_take`), standing in
   * for what the main window leaves behind: tab title, shell kind and the
   * connection fields its Reconnect needs.
   */
  floatContext?: Record<string, unknown>
  /** Paths `git_repo_info` refuses with `git_not_repo:` (the picker's error row). */
  gitNotRepoPaths?: string[]
  /**
   * The working tree the status answer starts from. `git_stage` / `git_unstage` /
   * `git_discard` / `git_commit` mutate this store, so a spec watches sections move
   * instead of replaying one canned status per call.
   */
  gitStatus?: Partial<GitStatus>
  /** Branch rows returned by `git_branches` (defaults to `[]`). */
  gitBranches?: GitBranch[]
  /** Remotes returned by `git_remotes` (defaults to `[]`). */
  gitRemotes?: GitRemote[]
  /** Conflict answer for `git_conflicts` (defaults to none in progress). */
  gitConflicts?: { inProgress: string | null; paths: string[] }
  /** Stage texts for `git_conflict_file` (defaults to all three absent). */
  gitConflictStages?: {
    base: string | null
    ours: string | null
    theirs: string | null
    binary: boolean
    truncated: boolean
  }
  /** Stash rows for `git_stash_list` (the store mutates on push / pop / drop). */
  gitStashes?: { index: number; oid: string; timestamp: number; message: string }[]
  /** Repository roots returned by `git_scan_repos` (defaults to `[]`). */
  gitScanRepos?: string[]
  /** Blame rows returned by `git_blame` (defaults to `[]`). */
  gitBlameLines?: {
    line: number
    oid: string
    shortOid: string
    author: string
    timestamp: number
    summary: string
    text: string
  }[]
  /** Commit rows returned by `git_log`, paged by `limit` / `skip`. */
  gitCommits?: GitCommit[]
  /** Files for `git_commit_files`, either per-oid or a blanket default. */
  gitCommitFilesByOid?: Record<string, { path: string; status: string }[]>
  gitCommitFiles?: { path: string; status: string }[]
  /** Whether a log page reports more history than it returned. */
  gitHasMoreLog?: boolean
  /** Unified diff text returned by `git_diff`. */
  gitDiff?: string
  gitDiffBinary?: boolean
  gitDiffTruncated?: boolean
  /** What `git_commit` reports back (the success toast's oid + summary). */
  gitCommitResult?: { oid: string; summary: string }
  /** What a fetch / pull / push resolves with. */
  gitNetworkResult?: { stdout: string; stderr: string }
  /**
   * Commands that reject instead of resolving, mapped to the error text the
   * backend would have produced. A string rejects every call; an array drains
   * one message per call, so a spec can fail only the first attempt and let the
   * user's retry succeed.
   */
  failCommands?: Record<string, string | string[]>
  /**
   * Commands delayed by this many milliseconds before their normal body runs.
   * Lets a spec observe an in-flight state (e.g. a "connecting" indicator) that
   * an instant mock would skip past.
   */
  delayCommands?: Record<string, number>
  /**
   * Per-path latency for `list_files` / `target_list_files`, keyed by the exact
   * `args.path`. Lets a spec make an older navigation finish after a newer one.
   */
  delayListByPath?: Record<string, number>
}

/**
 * Inject a fake Tauri backend into the page before any app code runs.
 *
 * The frontend talks to Rust exclusively through `window.__TAURI_INTERNALS__.invoke`
 * (wrapped by `@tauri-apps/api`). This helper stubs that object plus the event
 * plugin internals, and keeps an in-memory connection list so CRUD flows
 * (save -> refresh) behave like the real backend.
 *
 * The mock is serialized into `addInitScript`, so `options` must be JSON-safe.
 */
export async function installTauriMock(page: Page, options: TauriMockOptions = {}) {
  await page.addInitScript((opts) => {
    const callbacks = new Map<number, (payload: unknown) => void>()
    const listeners = new Map<string, Array<(event: { id: number; payload: unknown }) => void>>()
    const dockerImagesByHost = new Map<string, ImageInfo[]>()
    let counter = 1

    // Stateful connection store so save -> refresh reflects new entries.
    const conns: MockConnection[] = (opts.connections ?? []).map((c) => ({ ...c }))
    // Declared group paths (ordered): empty groups and the independent sibling
    // order. `create_group` / `reorder_groups` / rename / delete keep it in step
    // with the Rust side's `groups` list.
    const groupPaths: string[] = [...(opts.groups ?? [])]
    // Group paths follow the same canonical form as the Rust side: `/` separates
    // levels, `\/` is a literal slash inside a name (kept escaped), every
    // segment is trimmed and empty segments vanish.
    const normalizeGroup = (raw: unknown): string | undefined => {
      const text = typeof raw === 'string' ? raw : ''
      const segments: string[] = []
      let cur = ''
      for (let i = 0; i < text.length; i++) {
        const ch = text[i]
        if (ch === '\\' && (text[i + 1] === '/' || text[i + 1] === '\\')) {
          cur += ch + text[i + 1]
          i++
          continue
        }
        if (ch === '/') {
          segments.push(cur)
          cur = ''
          continue
        }
        cur += ch
      }
      segments.push(cur)
      const kept = segments.map((s) => s.trim()).filter(Boolean)
      return kept.length > 0 ? kept.join('/') : undefined
    }
    // Parent of a canonical path, ignoring escaped `\/` inside a name (a naive
    // lastIndexOf('/') would find the escaped slash). Mirrors `groupParentPath`.
    const groupParent = (path: string): string => {
      let last = -1
      for (let i = 0; i < path.length; i++) {
        if (path[i] === '\\') {
          i++
          continue
        }
        if (path[i] === '/') last = i
      }
      return last < 0 ? '' : path.slice(0, last)
    }
    // Stateful local-terminal store: the section duplicates by writing the whole
    // list and re-reading it, so the mock has to answer with what was written.
    const localTerminals: unknown[] = [...(opts.localTerminals ?? [])]
    // Per-workspace declared local-terminal groups (ordered), mirroring the Rust
    // `local_terminal_groups` store.
    const initialWorkspace = opts.workspaces?.activeWorkspaceId ?? 'default'
    const localGroupsByWorkspace: Record<string, string[]> = {}
    if (opts.localTerminalGroupsByWorkspace) {
      for (const [ws, list] of Object.entries(opts.localTerminalGroupsByWorkspace)) {
        localGroupsByWorkspace[ws] = [...list]
      }
    } else {
      localGroupsByWorkspace[initialWorkspace] = [...(opts.localTerminalGroups ?? [])]
    }
    const localGroupsFor = (ws: string): string[] => {
      if (!localGroupsByWorkspace[ws]) localGroupsByWorkspace[ws] = []
      return localGroupsByWorkspace[ws]
    }
    const localEntriesFor = (ws: string): unknown[] => {
      const seeded = opts.localTerminalsByWorkspace?.[ws]
      return seeded ? seeded : localTerminals
    }
    // Stateful recency rows: the welcome card's forget button removes one, and a
    // later `list_recent_connections` (a remount) must not bring it back.
    const recentRows: RecentConnectionEntry[] = (opts.recentConnections ?? []).map((r) => ({
      ...r,
    }))
    // Which workspace the backend is currently on. `switch_workspace` moves it,
    // and `get_local_terminals` answers from `localTerminalsByWorkspace` so a spec
    // can see the sidebar follow the switch.
    let activeWorkspace = opts.workspaces?.activeWorkspaceId ?? 'default'
    let httpRunning: { port: number; kind: string } | null = null
    // Stateful command-snippet store so the editor's save -> reload works.
    const snippets: Array<Record<string, unknown>> = (opts.commandSnippets ?? []).map((s) => ({
      ...(s as Record<string, unknown>),
    }))
    // Stateful saved-forward list, so save -> re-read reflects the new rule the way
    // the JSON file does in the real backend.
    const k8sRules: Array<Record<string, unknown>> = (opts.k8sForwardRules ?? []).map((r) => ({
      ...(r as Record<string, unknown>),
    }))
    const pollChunks: string[][] = (opts.pollOutputChunks ?? []).map((c) => [...c])
    // Scripted `poll_k8s_logs` answers, drained one array per poll. Once they run out
    // the stream reports `ended`, which is how a viewer sees a pod's logs stop.
    const k8sLogChunks: string[][] = (opts.k8sLogChunks ?? []).map((c) => [...c])
    // Git: one stateful working tree per page. Stage / unstage / discard / commit
    // rewrite `gitEntries`, and a commit prepends to `gitCommits`, so the panel's
    // sections really move instead of the mock replaying a canned status.
    const gitBase: GitStatus = {
      branch: 'main',
      headOid: '0123456789abcdef0123456789abcdef01234567',
      detached: false,
      unborn: false,
      upstream: 'origin/main',
      ahead: 0,
      behind: 0,
      entries: [],
      truncated: false,
      ...(opts.gitStatus ?? {}),
    }
    const gitEntries: GitStatusEntry[] = (opts.gitStatus?.entries ?? []).map((e) => ({ ...e }))
    let gitCommits: GitCommit[] = (opts.gitCommits ?? []).map((c) => ({ ...c }))
    let gitStashes = (opts.gitStashes ?? []).map((s) => ({ ...s }))
    // Stateful running-tunnel list: `start_tunnel` / `stop_tunnel` mutate it, so
    // the `.conn-tunnel` row really toggles its `active` class after a re-read.
    let tunnelRows: Array<Record<string, unknown>> = []
    let nextTunnelId = 1
    const gitStatusNow = (): GitStatus => ({
      ...gitBase,
      entries: gitEntries.map((e) => ({ ...e })),
    })
    // Stateful device-command index, so `clear_host_commands` -> re-read really
    // does come back empty rather than replaying the seeded rows.
    let hostIndex: Array<Record<string, unknown>> = (opts.hostCommands ?? []).map((r) => ({
      ...r,
    }))
    let commandUsageCleared = false
    // Stateful prompt-template store: the AI panel re-reads it after every save,
    // so a rename that only writes back the same rows would not be visible.
    const promptTemplates: Array<Record<string, unknown>> = (opts.aiPromptTemplates ?? []).map(
      (r) => ({ ...r }),
    )
    // Every invoke is recorded here so tests can assert backend interactions
    // (e.g. "connect was called", "poll_output stopped after connection-closed").
    const invoked: Array<{ cmd: string; args: Record<string, unknown> }> = []
    // Frame seq for the `pollVideo` option, and the queued partial updates.
    // `pollVideoGen` bumps on every connect_* so a reconnect gets a fresh
    // full frame, like the real backend's new session.
    let pollVideoSeq = 0
    let pollVideoGen = 0
    let pollVideoServedGen = -1
    const pollVideoDeltas = (opts.pollVideoDeltas ?? []).map((d) => ({ ...d }))

    const rgbaBytes = (w: number, h: number, fill: [number, number, number, number]) => {
      const rgba = new Uint8Array(w * h * 4)
      for (let i = 0; i < rgba.length; i += 4) {
        rgba[i] = fill[0]
        rgba[i + 1] = fill[1]
        rgba[i + 2] = fill[2]
        rgba[i + 3] = fill[3]
      }
      return rgba
    }
    /**
     * The next scripted framebuffer update, shared by `poll_video` (VNC,
     * base64 JSON) and `poll_spice_frame` (SPICE, binary blob) so both kinds
     * see the same first-frame / delta sequence. `null` once drained.
     */
    const nextVideoUpdate = () => {
      const f = opts.pollVideo
      if (!f) return null
      if (pollVideoServedGen !== pollVideoGen) {
        // First update of a session: the whole surface, opaque grey.
        pollVideoServedGen = pollVideoGen
        pollVideoSeq += 1
        return {
          seq: pollVideoSeq,
          x: 0,
          y: 0,
          width: f.width,
          height: f.height,
          frameWidth: f.width,
          frameHeight: f.height,
          rgba: rgbaBytes(f.width, f.height, [0x20, 0x20, 0x20, 0xff]),
        }
      }
      const d = pollVideoDeltas.shift()
      if (!d) return null
      pollVideoSeq += 1
      return {
        seq: pollVideoSeq,
        x: d.x,
        y: d.y,
        width: d.w,
        height: d.h,
        frameWidth: f.width,
        frameHeight: f.height,
        rgba: rgbaBytes(d.w, d.h, d.rgba),
      }
    }
    /**
     * One `poll_spice_frame` response: the 92-byte header documented in
     * `commands/spice.rs`, then frame pixels, then pointer-shape pixels. The
     * pointer is always included (shape each poll) so a spec sees the overlay
     * without having to model the backend's change tracking.
     */
    const packSpiceBlob = (
      u: ReturnType<typeof nextVideoUpdate>,
      cursor: {
        x: number
        y: number
        w: number
        h: number
        rgba: [number, number, number, number]
      } | null,
    ) => {
      const frameLen = u ? u.rgba.length : 0
      const cursorLen = cursor ? cursor.w * cursor.h * 4 : 0
      const screens = opts.spiceScreens ?? []
      const screensLen = screens.length ? 4 + screens.length * 16 : 0
      const buf = new ArrayBuffer(92 + frameLen + cursorLen + screensLen)
      const view = new DataView(buf)
      view.setUint32(0, 0x46505357, true) // "WSPF"
      view.setUint32(4, 1, true)
      view.setBigUint64(8, BigInt(u ? u.seq : 0), true)
      view.setUint32(16, u ? u.x : 0, true)
      view.setUint32(20, u ? u.y : 0, true)
      view.setUint32(24, u ? u.width : 0, true)
      view.setUint32(28, u ? u.height : 0, true)
      view.setUint32(32, u ? u.frameWidth : 0, true)
      view.setUint32(36, u ? u.frameHeight : 0, true)
      view.setUint32(40, frameLen, true)
      // bit 3 = guest has a VDagent, bit 4 = "key sent, nothing painted for
      // 2 s", bit 5 = head layout follows the pixels
      view.setUint32(
        44,
        (u ? 1 : 0) |
          (cursor ? 2 : 0) |
          (cursorLen ? 4 : 0) |
          (opts.noEcho ? 16 : 0) |
          (screens.length ? 32 : 0),
        true,
      )
      view.setBigUint64(48, BigInt(cursor ? 1 : 0), true)
      view.setBigUint64(56, BigInt(cursor ? 1 : 0), true)
      view.setInt32(64, cursor ? cursor.x : 0, true)
      view.setInt32(68, cursor ? cursor.y : 0, true)
      view.setUint32(72, cursor ? cursor.w : 0, true)
      view.setUint32(76, cursor ? cursor.h : 0, true)
      view.setInt32(80, 0, true) // hot spot
      view.setInt32(84, 0, true)
      view.setUint32(88, cursorLen, true)
      if (u) new Uint8Array(buf, 92, frameLen).set(u.rgba)
      if (cursor)
        new Uint8Array(buf, 92 + frameLen, cursorLen).set(
          rgbaBytes(cursor.w, cursor.h, cursor.rgba),
        )
      if (screens.length) {
        let o = 92 + frameLen + cursorLen
        view.setUint32(o, screens.length, true)
        o += 4
        for (const s of screens) {
          for (const n of [s.x, s.y, s.width, s.height]) {
            view.setUint32(o, n, true)
            o += 4
          }
        }
      }
      return buf
    }
    // Commands that can take arbitrarily long (the subnet scan) hold their
    // resolution here so a test can look at the UI while they are still running.
    let finishPendingCall: (() => void) | null = null
    let remainingUploadFailures = opts.uploadFailTimes ?? 0
    let remainingDownloadFailures = opts.downloadFailTimes ?? 0
    // Hand-over buffers for float windows (`float_scrollback_put` / `take` and
    // `float_context_put` / `take`), keyed by session tabId.
    const floatScrollback = new Map<number, string>()
    const floatContexts = new Map<number, string>()
    // A `git_clone` held by `gitCloneHold`, plus the way to settle it: `git_cancel`
    // rejects it (the real command stops the transfer), `resolvePendingCall` lets
    // it succeed.
    let heldClone: {
      opId: string
      result: { root: string; bare: boolean }
      resolve: (value: unknown) => void
      reject: (reason: unknown) => void
    } | null = null

    /** Deliver an event to every `plugin:event|listen` handler for `event`. */
    const emit = (event: string, payload?: unknown) => {
      for (const cb of listeners.get(event) ?? []) {
        cb({ id: counter++, payload })
      }
    }

    const internals: Record<string, unknown> = {
      metadata: { currentWindow: { label: 'main' } },
      transformCallback: (cb: (payload: unknown) => void, _once = false) => {
        const id = counter++
        callbacks.set(id, cb)
        return id
      },
      unregisterCallback: (id: number) => {
        callbacks.delete(id)
      },
      convertFileSrc: (p: string) => p,
      async invoke(cmd: string, args: Record<string, unknown> = {}) {
        invoked.push({ cmd, args })
        // Failure / latency injection, before any handler runs. The message
        // shape matches what a real `#[tauri::command]` Err would serialise to.
        const failure = opts.failCommands?.[cmd]
        if (failure !== undefined) {
          const message = Array.isArray(failure) ? failure.shift() : failure
          if (message !== undefined) throw message
        }
        const pathDelay =
          cmd === 'list_files' || cmd === 'target_list_files'
            ? opts.delayListByPath?.[String(args.path ?? '')]
            : undefined
        const delay = opts.delayCommands?.[cmd] ?? pathDelay
        if (delay) await new Promise<void>((resolve) => setTimeout(resolve, delay))
        if (cmd === 'plugin:event|listen') {
          const cb = callbacks.get(args.handler as number)
          if (cb) {
            const list = listeners.get(args.event as string) ?? []
            list.push(cb as (event: { id: number; payload: unknown }) => void)
            listeners.set(args.event as string, list)
          }
          return counter++ // event id
        }
        if (cmd === 'plugin:event|unlisten') return null
        if (cmd.startsWith('plugin:window|')) {
          switch (cmd) {
            case 'plugin:window|outer_position':
            case 'plugin:window|inner_position':
              return { x: 0, y: 0 }
            case 'plugin:window|outer_size':
            case 'plugin:window|inner_size':
              return { width: 1440, height: 900 }
            case 'plugin:window|scale_factor':
              return 1
            case 'plugin:window|is_maximized':
            case 'plugin:window|is_minimized':
            case 'plugin:window|is_focused':
            case 'plugin:window|is_fullscreen':
              return false
            default:
              // set_*, on_*, start_dragging... — no return value needed.
              return null
          }
        }
        if (cmd.startsWith('plugin:updater|')) return null
        if (cmd === 'plugin:dialog|') return null
        if (cmd === 'plugin:dialog|open' || cmd === 'plugin:dialog|save') {
          return opts.dialogPath ?? null
        }

        switch (cmd) {
          case 'connect_vnc':
          case 'connect_spice': {
            // A new session starts with a full frame again (see poll_video).
            pollVideoGen += 1
            return null
          }
          case 'poll_video': {
            const u = nextVideoUpdate()
            if (!u) return null
            return {
              seq: u.seq,
              x: u.x,
              y: u.y,
              width: u.width,
              height: u.height,
              frameWidth: u.frameWidth,
              frameHeight: u.frameHeight,
              pixelsBase64: (() => {
                let bin = ''
                for (const b of u.rgba) bin += String.fromCharCode(b)
                return btoa(bin)
              })(),
              ...(opts.vncScreens ? { screens: opts.vncScreens } : {}),
            }
          }
          // Frame and pointer in one binary response (see commands/spice.rs).
          case 'poll_spice_frame': {
            const c = opts.pollCursor
            return packSpiceBlob(nextVideoUpdate(), c ?? null)
          }
          case 'spice_usb_list':
            return opts.spiceUsbDevices ?? []
          case 'spice_usb_state':
            return opts.spiceUsbAvailable === true
              ? { available: true, device: null, error: null }
              : { available: false, device: null, error: null }
          case 'spice_usb_attach':
          case 'spice_usb_detach':
            return null
          case 'read_clipboard_text':
            return opts.clipboardText ?? 'host clipboard text'
          case 'spice_diag_lines':
            return opts.spiceDiagLines ?? []
          case 'poll_output': {
            const batch = pollChunks.shift()
            return batch ?? []
          }
          case 'list_connections':
            return JSON.stringify(conns)
          case 'save_connection': {
            const c = args.config as MockConnection
            c.group = normalizeGroup(c.group)
            const i = conns.findIndex((x) => x.id === c.id)
            if (i >= 0) conns[i] = c
            else conns.push(c)
            return null
          }
          case 'scan_network': {
            const rows = (opts.scanResults ?? []) as Array<Record<string, unknown>>
            // Streamed before the promise settles, like the real scan: the panel
            // builds its rows from these events, not from the return value.
            emit('scan-start', { total: rows.length })
            for (const row of rows) emit('scan-progress', [row])
            if (!opts.scanHold) return rows
            return new Promise<Record<string, unknown>[]>((resolve) => {
              finishPendingCall = () => resolve(rows)
            })
          }
          case 'icmp_scan': {
            const rows = (opts.icmpScanResults ?? []) as Array<Record<string, unknown>>
            emit('icmp-scan-start', { total: rows.length })
            for (const row of rows) emit('icmp-scan-progress', [row])
            if (!opts.icmpScanHold) return rows
            return new Promise<Record<string, unknown>[]>((resolve) => {
              finishPendingCall = () => resolve(rows)
            })
          }
          case 'udp_scan': {
            const rows = (opts.udpScanResults ?? []) as Array<Record<string, unknown>>
            emit('udp-scan-start', { total: rows.length })
            for (const row of rows) emit('udp-scan-progress', [row])
            if (!opts.udpScanHold) return rows
            return new Promise<Record<string, unknown>[]>((resolve) => {
              finishPendingCall = () => resolve(rows)
            })
          }
          case 'delete_connection': {
            const id = args.id as string
            const i = conns.findIndex((x) => x.id === id)
            if (i >= 0) conns.splice(i, 1)
            return true
          }
          // Group rename rewrites the whole subtree in the active workspace's
          // store, so the sidebar's next `list_connections` shows the new
          // headers (the real backend does the same). A destination owned by
          // another group rejects like the Rust command.
          case 'rename_group': {
            const oldPath = normalizeGroup(args.oldName)
            const newPath = normalizeGroup(args.newName)
            if (!oldPath || !newPath) return false
            if (oldPath === newPath) return false
            const oldPrefix = `${oldPath}/`
            const newPrefix = `${newPath}/`
            const conflict =
              conns.some((c) => {
                const g = normalizeGroup(c.group)
                if (!g) return false
                if (g === oldPath || g.startsWith(oldPrefix)) return false
                return g === newPath || g.startsWith(newPrefix)
              }) ||
              groupPaths.some(
                (p) =>
                  p !== oldPath &&
                  !p.startsWith(oldPrefix) &&
                  (p === newPath || p.startsWith(newPrefix)),
              )
            if (conflict) throw 'group_path_exists'
            let any = false
            for (const c of conns) {
              const g = normalizeGroup(c.group)
              if (!g) continue
              if (g === oldPath) {
                c.group = newPath
                any = true
              } else if (g.startsWith(oldPrefix)) {
                c.group = `${newPath}${g.slice(oldPath.length)}`
                any = true
              }
            }
            for (let i = 0; i < groupPaths.length; i++) {
              if (groupPaths[i] === oldPath) {
                groupPaths[i] = newPath
                any = true
              } else if (groupPaths[i].startsWith(oldPrefix)) {
                groupPaths[i] = `${newPath}${groupPaths[i].slice(oldPath.length)}`
                any = true
              }
            }
            return any
          }
          // Deleting a group subtree moves its connections up one level.
          case 'delete_group': {
            const deleted = normalizeGroup(args.groupName)
            if (!deleted) return false
            const parent = groupParent(deleted)
            const prefix = `${deleted}/`
            let any = false
            for (const c of conns) {
              const g = normalizeGroup(c.group)
              if (!g) continue
              if (g === deleted) {
                c.group = parent || undefined
                any = true
              } else if (g.startsWith(prefix)) {
                const suffix = g.slice(prefix.length)
                c.group = parent ? `${parent}/${suffix}` : suffix
                any = true
              }
            }
            // Declared groups follow the same remap; the deleted path itself drops.
            for (let i = 0; i < groupPaths.length; i++) {
              if (groupPaths[i].startsWith(prefix)) {
                const suffix = groupPaths[i].slice(prefix.length)
                groupPaths[i] = parent ? `${parent}/${suffix}` : suffix
                any = true
              }
            }
            const before = groupPaths.length
            for (let i = groupPaths.length - 1; i >= 0; i--) {
              if (groupPaths[i] === deleted) groupPaths.splice(i, 1)
            }
            if (groupPaths.length < before) any = true
            return any
          }
          // Declared groups: ordered paths, including empty ones.
          case 'list_groups':
            return [...groupPaths]
          case 'create_group': {
            const path = normalizeGroup(args.path)
            if (!path) throw 'group_path_empty'
            const prefix = `${path}/`
            const taken =
              groupPaths.some((p) => p === path || p.startsWith(prefix)) ||
              conns.some((c) => {
                const g = normalizeGroup(c.group)
                return !!g && (g === path || g.startsWith(prefix))
              })
            if (taken) throw 'group_path_exists'
            groupPaths.push(path)
            return true
          }
          case 'reorder_groups': {
            const seen = new Set<string>()
            const next: string[] = []
            for (const raw of (args.orderedPaths as string[] | undefined) ?? []) {
              const p = normalizeGroup(raw)
              if (!p || seen.has(p)) continue
              seen.add(p)
              next.push(p)
            }
            groupPaths.splice(0, groupPaths.length, ...next)
            return true
          }
          // Reorder + group updates: requested ids first, the rest keep their
          // relative order behind them (same as `reorder_connections`).
          case 'reorder_connections': {
            const ordered = (args.orderedIds as string[] | undefined) ?? []
            const updates = args.groupUpdates as Record<string, string> | undefined
            if (updates) {
              for (const c of conns) {
                if (Object.prototype.hasOwnProperty.call(updates, c.id)) {
                  c.group = normalizeGroup(updates[c.id])
                }
              }
            }
            const matched = ordered
              .map((id) => conns.find((c) => c.id === id))
              .filter((c): c is MockConnection => !!c)
            const matchedIds = new Set(matched.map((c) => c.id))
            const unmatched = conns.filter((c) => !matchedIds.has(c.id))
            conns.splice(0, conns.length, ...matched, ...unmatched)
            return true
          }
          case 'list_workspaces':
            return JSON.stringify(
              opts.workspaces ?? { workspaces: [], activeWorkspaceId: 'default' },
            )
          // Everything below returns the raw value (no JSON.stringify) — most
          // commands.ts wrappers use the invoke result directly.
          case 'load_window_config':
            return opts.windowConfig ?? {}
          case 'load_layout':
            return opts.layout ?? '{}'
          case 'get_keepalive':
            return { interval: 30, max: 3 }
          case 'get_app_version':
            return {
              version: '0.0.8',
              gitHash: 'mock',
              gitBranch: 'main',
              buildTime: '2026-08-28',
              gitCommit: 'mock',
            }
          case 'load_ai_config':
            return opts.aiConfig ?? {}
          case 'list_ai_sessions':
            return opts.aiSessions ?? []
          case 'switch_workspace':
            activeWorkspace = String(args.workspaceId)
            return true
          case 'get_local_terminals':
            // A real invoke deserializes a fresh array. Returning the store's own
            // array would alias whatever React state received it, so a later
            // re-read would hand back the same reference and `setState` would
            // bail out — the list would only repaint on some other state change.
            return [...localEntriesFor(activeWorkspace)]
          case 'save_local_terminals': {
            const entries = ((args.entries ?? []) as Array<Record<string, unknown>>).map((e) => {
              const group = normalizeGroup(e.group)
              return group ? { ...e, group } : { ...e, group: undefined }
            })
            if (opts.localTerminalsByWorkspace) {
              opts.localTerminalsByWorkspace[activeWorkspace] = entries
            } else {
              localTerminals.splice(0, localTerminals.length, ...entries)
            }
            return null
          }
          case 'list_local_terminal_groups':
            return [...localGroupsFor(activeWorkspace)]
          case 'create_local_terminal_group': {
            const path = normalizeGroup(args.path)
            if (!path) throw 'group_path_empty'
            const prefix = `${path}/`
            const list = localGroupsFor(activeWorkspace)
            const entries = localEntriesFor(activeWorkspace) as Array<Record<string, unknown>>
            const taken =
              list.some((p) => p === path || p.startsWith(prefix)) ||
              entries.some((entry) => {
                const g = normalizeGroup(entry.group)
                return !!g && (g === path || g.startsWith(prefix))
              })
            if (taken) throw 'group_path_exists'
            list.push(path)
            return true
          }
          case 'reorder_local_terminal_groups': {
            const seen = new Set<string>()
            const next: string[] = []
            for (const raw of (args.orderedPaths as string[] | undefined) ?? []) {
              const p = normalizeGroup(raw)
              if (!p || seen.has(p)) continue
              seen.add(p)
              next.push(p)
            }
            localGroupsFor(activeWorkspace).splice(0, Infinity, ...next)
            return true
          }
          case 'rename_local_terminal_group': {
            const oldPath = normalizeGroup(args.oldName)
            const newPath = normalizeGroup(args.newName)
            if (!oldPath || !newPath) return false
            if (oldPath === newPath) return false
            const oldPrefix = `${oldPath}/`
            const newPrefix = `${newPath}/`
            const list = localGroupsFor(activeWorkspace)
            const entries = localEntriesFor(activeWorkspace) as Array<Record<string, unknown>>
            const conflict =
              entries.some((entry) => {
                const g = normalizeGroup(entry.group)
                if (!g) return false
                if (g === oldPath || g.startsWith(oldPrefix)) return false
                return g === newPath || g.startsWith(newPrefix)
              }) ||
              list.some(
                (p) =>
                  p !== oldPath &&
                  !p.startsWith(oldPrefix) &&
                  (p === newPath || p.startsWith(newPrefix)),
              )
            if (conflict) throw 'group_path_exists'
            let any = false
            for (const entry of entries) {
              const g = normalizeGroup(entry.group)
              if (!g) continue
              if (g === oldPath) {
                entry.group = newPath
                any = true
              } else if (g.startsWith(oldPrefix)) {
                entry.group = `${newPath}${g.slice(oldPath.length)}`
                any = true
              }
            }
            for (let i = 0; i < list.length; i++) {
              if (list[i] === oldPath) {
                list[i] = newPath
                any = true
              } else if (list[i].startsWith(oldPrefix)) {
                list[i] = `${newPath}${list[i].slice(oldPath.length)}`
                any = true
              }
            }
            return any
          }
          case 'delete_local_terminal_group': {
            const deleted = normalizeGroup(args.groupName)
            if (!deleted) return false
            const parent = groupParent(deleted)
            const prefix = `${deleted}/`
            const list = localGroupsFor(activeWorkspace)
            const entries = localEntriesFor(activeWorkspace) as Array<Record<string, unknown>>
            let any = false
            for (const entry of entries) {
              const g = normalizeGroup(entry.group)
              if (!g) continue
              if (g === deleted) {
                entry.group = parent || undefined
                any = true
              } else if (g.startsWith(prefix)) {
                const suffix = g.slice(prefix.length)
                entry.group = parent ? `${parent}/${suffix}` : suffix
                any = true
              }
            }
            for (let i = 0; i < list.length; i++) {
              if (list[i].startsWith(prefix)) {
                const suffix = list[i].slice(prefix.length)
                list[i] = parent ? `${parent}/${suffix}` : suffix
                any = true
              }
            }
            const before = list.length
            for (let i = list.length - 1; i >= 0; i--) {
              if (list[i] === deleted) list.splice(i, 1)
            }
            if (list.length < before) any = true
            return any
          }
          case 'get_local_shell_dirs':
          case 'list_local_drives':
          case 'list_global_variables':
          case 'list_hidden_builtin_templates':
          case 'list_ai_models':
            return []
          // The AI prompt templates live in the stateful store above, so the
          // manager's save / delete / group-rename change what the next read
          // returns instead of replaying the seeded rows.
          case 'list_ai_prompt_templates':
            return promptTemplates.map((r) => ({ ...r }))
          case 'save_ai_prompt_template': {
            const tpl = args.template as Record<string, unknown>
            const i = promptTemplates.findIndex((r) => r.id === tpl.id)
            if (i >= 0) promptTemplates[i] = tpl
            else promptTemplates.push(tpl)
            return String(tpl.id ?? '')
          }
          case 'delete_ai_prompt_template': {
            const id = String(args.id)
            for (let i = promptTemplates.length - 1; i >= 0; i--) {
              if (promptTemplates[i].id === id) promptTemplates.splice(i, 1)
            }
            return null
          }
          // The recorder's session list (the Sessions rail mode).
          case 'list_sessions':
            return opts.sessions ?? []
          // The persisted command history. The backend answers newest-first with
          // the newest 300, so a spec that cares about order supplies its own rows.
          case 'list_command_history':
            return opts.commandHistory ?? []
          // Saved tunnels are started/stopped from the sidebar tree; the stateful
          // list is what makes the row flip to `active` after a successful start.
          case 'list_tunnels':
            return tunnelRows.map((r) => ({ ...r }))
          case 'start_tunnel': {
            // `startTunnel` wraps its payload as `{ args }` (commands.ts), so the
            // fields sit one level down rather than at the top.
            const t = (args.args ?? {}) as Record<string, unknown>
            const row = {
              id: nextTunnelId++,
              tabId: t.tabId ?? 0,
              connectionId: t.connectionId ?? '',
              configId: t.configId ?? '',
              localAddr: t.localAddr ?? '127.0.0.1',
              localPort: t.localPort ?? 0,
              remoteHost: t.remoteHost ?? '',
              remotePort: t.remotePort ?? 0,
              name: t.name,
              bytes: 0,
              active: true,
            }
            tunnelRows = [...tunnelRows, row]
            return row.id
          }
          case 'stop_tunnel': {
            const id = Number(args.id)
            tunnelRows = tunnelRows.filter((r) => r.id !== id)
            return null
          }
          case 'record_command_history':
            return null
          // Forgetting one entry. The spec asserts the row is gone from the UI, so
          // the answer only has to be the honest shape.
          case 'delete_command_history':
            return true
          // The welcome page's recency list. `[]` is the real answer for a fresh
          // install, so specs that do not opt in land on the card's fallback
          // rather than on an empty card. It needs a case at all: the component
          // maps over the answer, and the `default: return null` below would throw.
          case 'list_recent_connections':
            return recentRows.map((r) => ({ ...r }))
          // Forget one recency row (a connection id, or `local:<entryId>`). The
          // connection / saved terminal itself is untouched, like the backend.
          case 'forget_recent_entry': {
            const id = String(args.recentId ?? '')
            const i = recentRows.findIndex((r) => r.connectionId === id)
            if (i >= 0) recentRows.splice(i, 1)
            return i >= 0
          }
          // Fired from the connect transition; a spec asserts it was called (and
          // with what) through `invokedCalls()`.
          case 'record_connection_used':
            return true
          // The same write for a local shell — a spec asserts it was called with
          // the entry id (or `__default__` for the built-in shortcut).
          case 'record_local_terminal_used':
            return true
          // The device command index, from the stateful store above: `[]` is the
          // honest answer for a device nobody has collected yet, and clearing empties
          // it for good rather than replaying the seeded rows.
          case 'list_host_commands':
            return hostIndex
          case 'list_command_usage':
            return commandUsageCleared ? [] : (opts.commandUsage ?? [])
          case 'clear_command_usage': {
            const count = commandUsageCleared ? 0 : (opts.commandUsage?.length ?? 0)
            commandUsageCleared = true
            return count
          }
          case 'fetch_command_usage': {
            const input = (args.input ?? {}) as Record<string, unknown>
            const command = typeof input.command === 'string' ? input.command : 'git'
            const subcommand = typeof input.subcommand === 'string' ? input.subcommand : ''
            return (
              opts.commandUsageDetail ?? {
                hash: 'mock-help',
                command,
                subcommand,
                version: '2.39.5',
                synopsis: `Usage: ${command} [options]`,
                text: `Usage: ${command} [options]\n\n  --amend   Amend the previous commit`,
                flags: [
                  { token: '--amend', description: 'Amend the previous commit', takesValue: false },
                ],
                origin: 'device',
                bytes: 64,
                fetchedAt: 1,
                lastUsed: 1,
              }
            )
          }
          case 'collect_host_commands':
            return opts.hostCommandCount ?? hostIndex.length
          case 'clear_host_commands': {
            const removed = hostIndex.length
            hostIndex = []
            return removed
          }
          // Command sets, as the ghost completion sees them. `[]` is the real
          // answer for a fresh install, so specs that do not opt in are unaffected.
          case 'list_command_sets':
            return opts.commandSets ?? []
          // The transfer rows of the net tools. A `null` here used to be fine
          // because the panel only rendered inside a modal no spec opened; as a
          // rail mode it is reachable, and the panels read `rows.length` — so
          // the mock has to answer with the empty list the real one does.
          case 'tftp_rows':
            return []
          case 'probe_local_docker': {
            // Default: nothing installed, so the 「本机 Docker」 group stays hidden in
            // every spec that does not opt in. `refresh` (the retry row) can answer
            // differently — that is how a spec plays "the daemon came up since we asked".
            const p =
              (args.refresh ? opts.localDockerProbeAfterRefresh : undefined) ??
              opts.localDockerProbe
            if (!p) {
              return {
                installed: false,
                serverRunning: false,
                bin: null,
                clientVersion: null,
                serverVersion: null,
                dockerHost: null,
                message: 'no docker or podman CLI found on PATH',
              }
            }
            return {
              installed: p.installed,
              serverRunning: p.serverRunning,
              bin: p.bin ?? 'docker',
              clientVersion: p.clientVersion ?? null,
              serverVersion: p.serverVersion ?? null,
              dockerHost: p.dockerHost ?? null,
              message: p.message ?? '',
            }
          }
          case 'list_docker_containers': {
            const host = args.host as { kind?: string } | undefined
            if (host?.kind === 'local') {
              return opts.localDockerContainers ?? opts.dockerContainers ?? []
            }
            return opts.dockerContainers ?? []
          }
          case 'list_docker_images': {
            const host = args.host as { kind?: string; jumpTabId?: number }
            const key = host.kind === 'local' ? 'local' : `ssh:${host.jumpTabId}`
            if (!dockerImagesByHost.has(key)) {
              dockerImagesByHost.set(key, [
                ...(host.kind === 'local'
                  ? (opts.localDockerImages ?? opts.dockerImages ?? [])
                  : (opts.dockerImages ?? [])),
              ])
            }
            return dockerImagesByHost.get(key)
          }
          case 'remove_docker_image': {
            const host = args.host as { kind?: string; jumpTabId?: number }
            const key = host.kind === 'local' ? 'local' : `ssh:${host.jumpTabId}`
            dockerImagesByHost.set(
              key,
              (dockerImagesByHost.get(key) ?? []).filter((image) => {
                const ref =
                  image.repository !== '<none>' && image.tag !== '<none>'
                    ? `${image.repository}:${image.tag}`
                    : image.id
                return ref !== args.imageRef
              }),
            )
            return null
          }
          // The lifecycle verbs answer "ok" — a spec asserts what was *sent* through
          // `invokedCalls()`, which is the part that changed in P1 (a `DockerHostRef`
          // instead of a jump tab id). Before this they fell through to `default: null`,
          // which worked by accident and could not tell a typo'd command name from a real
          // one.
          case 'restart_docker_container':
          case 'stop_docker_container':
          case 'start_docker_container':
          case 'remove_docker_container':
            return null
          case 'stop_docker_logs_stream':
            return true
          case 'analyze_docker_container':
            return opts.dockerAnalysis ?? null
          case 'docker_container_logs': {
            const byName = opts.dockerLogsByContainer
            const name = String(args.containerName ?? '')
            return byName?.[name] ?? opts.dockerLogs ?? ''
          }
          // Kubernetes panel. Every answer is a plain value, like the commands.ts
          // wrappers expect; the mutating calls return what the UI only toasts.
          case 'k8s_list_contexts':
            return opts.k8sContexts ?? []
          case 'k8s_list_namespaces':
            return opts.k8sNamespaces ?? []
          case 'k8s_list_resources':
            return (opts.k8sResources ?? {})[String(args.kind ?? '')] ?? []
          case 'k8s_server_version':
            return opts.k8sVersion ?? { clientVersion: 'v1.31.0', serverVersion: 'v1.31.0' }
          case 'k8s_resource_yaml':
            return opts.k8sYaml ?? ''
          case 'k8s_pod_logs':
            return opts.k8sLogs ?? ''
          case 'k8s_delete_resource':
            return null
          case 'k8s_scale_resource':
            return ''
          case 'k8s_restart_workload':
          case 'k8s_stop_workload':
          case 'k8s_start_workload':
            return ''
          case 'k8s_apply_yaml':
            return 'mock applied'
          case 'k8s_pod_shell':
            return opts.k8sPodShell === undefined ? '/bin/sh' : opts.k8sPodShell
          case 'k8s_pod_exec_command':
            return `kubectl -n ${String(args.namespace)} exec -it ${String(args.pod)} -- ${String(args.shell ?? '/bin/sh')}`
          case 'k8s_pod_debug_command':
            return `kubectl -n ${String(args.namespace)} debug -it ${String(args.pod)} --image busybox:1.36 -- sh`
          case 'k8s_list_port_forwards':
            return opts.k8sPortForwards ?? []
          case 'k8s_port_forward_start':
            return 1
          case 'k8s_stop_port_forward':
            return null
          // The live log stream: an id, scripted drains, and a stop that answers
          // whether the stream was still there.
          case 'k8s_logs_stream_start':
            return 'mock-k8s-log'
          case 'poll_k8s_logs': {
            const next = k8sLogChunks.shift()
            return { chunks: next ?? [], ended: next === undefined }
          }
          case 'stop_k8s_logs_stream':
            return true
          // Saved forward rules, from the stateful list above: fresh copies each read
          // so the panel's state cannot alias the store.
          case 'list_k8s_forward_rules':
            return k8sRules.map((r) => ({ ...r }))
          case 'save_k8s_forward_rule': {
            const rule = args.rule as Record<string, unknown>
            const i = k8sRules.findIndex((r) => r.id === rule.id)
            if (i >= 0) k8sRules[i] = rule
            else k8sRules.push(rule)
            return k8sRules.map((r) => ({ ...r }))
          }
          case 'delete_k8s_forward_rule': {
            const id = String(args.id)
            for (let i = k8sRules.length - 1; i >= 0; i--) {
              if (k8sRules[i].id === id) k8sRules.splice(i, 1)
            }
            return k8sRules.map((r) => ({ ...r }))
          }
          // Helm. The verbs answer with the strings helm prints, since the panel
          // shows them; the reads replay what the spec scripted.
          case 'helm_probe':
            return (
              opts.helmProbe ?? {
                installed: false,
                version: null,
                message: 'helm: command not found',
              }
            )
          case 'helm_list_releases':
            return opts.helmReleases ?? []
          case 'helm_release_history':
            return opts.helmHistory ?? []
          case 'helm_release_values':
            return opts.helmValues ?? ''
          case 'helm_rollback':
            return 'Rollback was successful'
          case 'helm_uninstall':
            return 'release uninstalled'
          case 'helm_upgrade_install':
            return 'Release "web" has been upgraded.'
          case 'open_local_kubectl_shell':
          case 'open_local_kubectl_debug_shell':
            return null
          // Follow mode (the viewer's default) streams instead of fetching; the
          // stream command/ids are unused by tests that turn Follow off, but a
          // defined `poll_docker_logs` keeps the poll loop from throwing.
          case 'docker_logs_stream_start':
            return 'mock-stream'
          case 'poll_docker_logs':
            return []
          case 'list_command_snippets':
            // Fresh objects per call: the real IPC serialises its response, while
            // handing back the live store array would alias the app's state — a
            // later `save_command_snippet` mutates an array the component already
            // holds, React sees the identical reference and skips the re-render,
            // so the UI silently keeps showing pre-save data.
            //
            // Same ORDER BY as `db.rs::list_command_snippets`: favourite first,
            // then the hand-picked order, then most-recently-updated. Without it
            // a spec would pass on seed order while the real app sorts differently.
            return snippets
              .map((s) => ({ ...s }))
              .sort((a, b) => {
                const af = a.favorite ? 1 : 0
                const bf = b.favorite ? 1 : 0
                if (af !== bf) return bf - af
                const ao = Number(a.sortOrder ?? 0)
                const bo = Number(b.sortOrder ?? 0)
                if (ao !== bo) return ao - bo
                return String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? ''))
              })
          case 'save_command_snippet': {
            const snippet = args.snippet as Record<string, unknown>
            const id = snippet.id as string
            const i = snippets.findIndex((x) => x.id === id)
            if (i >= 0) snippets[i] = snippet
            else snippets.push(snippet)
            return id
          }
          case 'delete_command_snippet': {
            const id = args.id as string
            const i = snippets.findIndex((x) => x.id === id)
            if (i >= 0) snippets.splice(i, 1)
            return null
          }
          case 'reorder_command_snippets': {
            // Mirrors `db.rs::reorder_command_snippets`: index * 1024, only the
            // listed ids, unknown ids ignored.
            const ids = (args.orderedIds ?? []) as string[]
            let changed = 0
            ids.forEach((id, i) => {
              const target = snippets.find((s) => s.id === id)
              if (target) {
                target.sortOrder = i * 1024
                changed += 1
              }
            })
            return changed
          }
          case 'reset_command_snippet_order': {
            // Mirrors `db.rs::reset_command_snippet_order`: sort_order back to 0,
            // updatedAt untouched so the default order is restored, not frozen.
            const ids = (args.ids ?? []) as string[]
            let changed = 0
            ids.forEach((id) => {
              const target = snippets.find((s) => s.id === id)
              if (target) {
                target.sortOrder = 0
                changed += 1
              }
            })
            return changed
          }
          // `target_*` is the dispatch path for every non-session target (jump remote,
          // container on the jump host, container on this machine, …); it answers the same
          // way as the tab-based `list_files`.
          case 'list_files':
          case 'target_list_files':
            return opts.filesByDir?.[String(args.path)] ?? opts.fileEntries ?? []
          // The terminal's `cd` handler verifies a computed cwd before tracking
          // it. Exists = the mock has a listing for it, or it is a listed entry.
          case 'file_exists':
          case 'target_file_exists': {
            const path = String(args.path ?? '')
            if (opts.filesByDir && path in opts.filesByDir) return true
            const inFiles = (entries: unknown[] | undefined) =>
              (entries ?? []).some((e) => (e as { path?: string }).path === path)
            if (inFiles(opts.fileEntries)) return true
            for (const entries of Object.values(opts.filesByDir ?? {})) {
              if (inFiles(entries)) return true
            }
            return false
          }
          case 'download_file':
          case 'target_download_file':
            if (remainingDownloadFailures > 0) {
              remainingDownloadFailures -= 1
              throw new Error('simulated download failure')
            }
            if (!opts.holdDownload) return true
            return new Promise<boolean>((resolve) => {
              finishPendingCall = () => resolve(true)
            })
          case 'upload_file':
          case 'target_upload_file':
            if (remainingUploadFailures > 0) {
              remainingUploadFailures -= 1
              throw new Error('simulated upload failure')
            }
            if (!opts.holdUpload) return true
            return new Promise<boolean>((resolve) => {
              finishPendingCall = () => resolve(true)
            })
          // Same content read, addressed through a non-session target (the local
          // pane of the dual-pane view opens files this way).
          case 'read_file_content':
          case 'target_read_file':
            return opts.fileContent ?? null
          // Save (both the session path and the dispatched target path). A
          // permission-denied write is the case the editor's save banner exists
          // for, so a spec can make it reject on purpose.
          case 'write_file_content':
          case 'target_write_file':
            if (opts.saveFileError) throw new Error(opts.saveFileError)
            return true
          case 'chmod_file':
          case 'target_chmod_file':
            return true
          case 'sudo_write_file':
            if (opts.sudoWriteError) throw new Error(opts.sudoWriteError)
            return true
          case 'get_recording_enabled':
            return true
          case 'set_recording_enabled':
            return args.enabled
          case 'get_auto_record':
            return true
          case 'get_data_root':
            return { path: 'C:\\e2e\\data', isDefault: true }
          case 'set_data_root':
            return {
              path: typeof args.path === 'string' ? args.path : 'C:\\e2e\\data',
              isDefault: false,
            }
          case 'get_db_stats':
            return {
              path: 'C:\\e2e\\data\\wrolp.db',
              dbBytes: 65536,
              walBytes: 0,
              pageSize: 4096,
              pageCount: 16,
              freePages: 0,
              reclaimableBytes: 0,
              sessions: 0,
              legacyEvents: 0,
              autoVacuum: 2,
              // The device index reads from the same stateful store as
              // `list_host_commands`, so a spec that clears it sees the number drop.
              hostCommands: hostIndex.length,
              hostCommandDevices: hostIndex.length > 0 ? 1 : 0,
              hostCommandBytes: hostIndex.length * 128,
              commandUsage: commandUsageCleared ? 0 : (opts.commandUsage?.length ?? 0),
              commandUsageVersions: commandUsageCleared ? 0 : (opts.commandUsage?.length ?? 0),
              commandUsageDedupSaved: 0,
              commandUsageBytes: commandUsageCleared ? 0 : (opts.commandUsage?.length ?? 0) * 256,
              commandUsageVersionsBytes: commandUsageCleared
                ? 0
                : (opts.commandUsage?.length ?? 0) * 64,
              hostCommandVersions: commandUsageCleared ? 0 : (opts.commandUsage?.length ?? 0),
              hostCommandVersionsBytes: 0,
            }
          case 'vacuum_database':
            return { beforeBytes: 65536, afterBytes: 65536, freedBytes: 0 }
          // ===== Git =====
          // Every answer is a plain value (the wrappers in commands.ts use the
          // invoke result directly). The status verbs return the mutated working
          // tree, which is how the panel repaints after each action.
          case 'git_probe': {
            const p = opts.gitProbe
            if (!p) return { installed: true, version: '2.47.0', bin: 'git', message: '' }
            return {
              installed: p.installed,
              version: p.version ?? null,
              bin: p.bin ?? null,
              message: p.message ?? '',
            }
          }
          case 'git_repo_info': {
            const path = String(args.path ?? '')
            if ((opts.gitNotRepoPaths ?? []).includes(path)) {
              throw `git_not_repo: not a git repository: ${path}`
            }
            return opts.gitRepoInfo ?? { root: path, bare: false }
          }
          case 'git_init':
            return opts.gitRepoInfo ?? { root: String(args.path ?? ''), bare: false }
          case 'git_status':
            return gitStatusNow()
          case 'git_stage': {
            const paths = (args.paths ?? []) as string[]
            for (const e of gitEntries) {
              if (!paths.includes(e.path)) continue
              e.staged = true
              e.unstaged = false
              e.x = e.kind === 'untracked' ? 'A' : 'M'
              e.y = '.'
              if (e.kind === 'untracked') e.kind = 'added'
            }
            return gitStatusNow()
          }
          case 'git_unstage': {
            const paths = (args.paths ?? []) as string[]
            for (const e of gitEntries) {
              if (!paths.includes(e.path)) continue
              e.staged = false
              e.unstaged = true
              e.x = '.'
              e.y = e.kind === 'added' ? 'A' : 'M'
              if (e.kind === 'added') e.kind = 'modified'
            }
            return gitStatusNow()
          }
          case 'git_discard': {
            const paths = (args.paths ?? []) as string[]
            for (let i = gitEntries.length - 1; i >= 0; i--) {
              if (paths.includes(gitEntries[i].path)) gitEntries.splice(i, 1)
            }
            return gitStatusNow()
          }
          case 'git_commit': {
            const summary = String(args.message ?? '').trim()
            const result = opts.gitCommitResult ?? {
              oid: 'd1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0',
              summary,
            }
            // Staged work becomes a commit: a row that also had worktree edits
            // stays in the list as unstaged (a `MM` row), everything else is done.
            for (let i = gitEntries.length - 1; i >= 0; i--) {
              const e = gitEntries[i]
              if (!e.staged) continue
              if (e.unstaged) {
                e.staged = false
                e.x = '.'
                e.y = e.kind === 'added' ? 'A' : 'M'
              } else {
                gitEntries.splice(i, 1)
              }
            }
            gitCommits = [
              {
                oid: result.oid,
                shortOid: result.oid.slice(0, 7),
                authorName: 'E2E',
                authorEmail: 'e2e@example.com',
                timestamp: 1760000000,
                parents: [],
                refs: ['HEAD -> main'],
                subject: result.summary,
              },
              ...gitCommits,
            ]
            return result
          }
          case 'git_log': {
            const limit = Number(args.limit ?? 20)
            const skip = Number(args.skip ?? 0)
            return {
              commits: gitCommits.slice(skip, skip + limit),
              hasMore: opts.gitHasMoreLog ?? skip + limit < gitCommits.length,
            }
          }
          case 'git_diff':
            return {
              text: opts.gitDiff ?? '',
              truncated: opts.gitDiffTruncated ?? false,
              binary: opts.gitDiffBinary ?? false,
            }
          case 'git_commit_files':
            return opts.gitCommitFilesByOid?.[String(args.oid ?? '')] ?? opts.gitCommitFiles ?? []
          case 'git_branches':
            return opts.gitBranches ?? []
          case 'git_remotes':
            return opts.gitRemotes ?? []
          case 'git_branch_create':
          case 'git_branch_switch':
          case 'git_abort':
          case 'git_resolve':
            return gitStatusNow()
          case 'git_conflicts':
            return opts.gitConflicts ?? { inProgress: null, paths: [] }
          case 'git_conflict_file':
            return (
              opts.gitConflictStages ?? {
                base: null,
                ours: null,
                theirs: null,
                binary: false,
                truncated: false,
              }
            )
          case 'git_blame':
            return opts.gitBlameLines ?? []
          case 'git_scan_repos':
            return opts.gitScanRepos ?? []
          case 'git_local_ignore': {
            // Ignored paths leave the working tree, like the real command does.
            const paths = (args.paths ?? []) as string[]
            for (let i = gitEntries.length - 1; i >= 0; i--) {
              if (paths.includes(gitEntries[i].path)) gitEntries.splice(i, 1)
            }
            return null
          }
          case 'git_stash_list':
            return gitStashes.map((s) => ({ ...s }))
          case 'git_stash_push': {
            const message = String(args.message ?? 'WIP on main')
            gitStashes = [
              { index: 0, oid: 'f'.repeat(40), timestamp: 1760000000, message },
              ...gitStashes,
            ]
            return gitStashes.map((s) => ({ ...s }))
          }
          case 'git_stash_entry': {
            const index = Number(args.index ?? -1)
            const action = String(args.action ?? '')
            if (action === 'drop' || action === 'pop') {
              gitStashes = gitStashes.filter((s) => s.index !== index)
            }
            return gitStashes.map((s) => ({ ...s }))
          }
          case 'git_remote_add':
          case 'git_remote_remove':
            return opts.gitRemotes ?? []
          case 'git_clone': {
            const result = { root: String(args.dest ?? ''), bare: false }
            if (!opts.gitCloneHold) return result
            const opId = String(args.opId ?? '')
            // One tick, so the picker's progress row has a percentage to show.
            emit('git-progress', {
              opId,
              phase: 'remote',
              received: 0,
              total: 0,
              percent: 42,
              text: 'Receiving objects',
            })
            return new Promise<unknown>((resolve, reject) => {
              heldClone = { opId, result, resolve, reject }
            })
          }
          case 'git_branch_delete':
            return opts.gitBranches ?? []
          case 'git_fetch':
          case 'git_pull':
          case 'git_push': {
            // One progress tick before the promise settles, so a listener that
            // filters by opId has something to filter.
            const opId = String(args.opId ?? '')
            emit('git-progress', {
              opId,
              phase: 'remote',
              received: 0,
              total: 0,
              percent: 50,
              text: 'mock transfer',
            })
            return opts.gitNetworkResult ?? { stdout: '', stderr: '' }
          }
          // ===== Float windows =====
          // The real commands create/destroy native windows, which a browser test
          // cannot show. What it *can* verify is the contract: the hand-over
          // buffer round-trips, and the main window lets go of / takes back the
          // session around those calls.
          case 'open_float_window':
          case 'close_float_window':
            return null
          case 'float_scrollback_put': {
            floatScrollback.set(Number(args.tabId), String(args.data ?? ''))
            return null
          }
          case 'float_scrollback_take': {
            const id = Number(args.tabId)
            const data = floatScrollback.get(id) ?? null
            floatScrollback.delete(id)
            return data
          }
          case 'float_context_put': {
            floatContexts.set(Number(args.tabId), String(args.data ?? ''))
            return null
          }
          case 'float_context_take': {
            const id = Number(args.tabId)
            const stored = floatContexts.get(id)
            floatContexts.delete(id)
            if (stored) return stored
            return opts.floatContext ? JSON.stringify(opts.floatContext) : null
          }
          case 'git_staged_context': {
            const ctx = opts.gitStagedContext ?? {}
            return {
              stat: ctx.stat ?? '',
              patch: ctx.patch ?? '',
              truncated: ctx.truncated ?? false,
            }
          }
          case 'ai_chat': {
            if (opts.aiChatError) throw opts.aiChatError
            return opts.aiChatReply ?? ''
          }
          case 'git_cancel': {
            const opId = String(args.opId ?? '')
            if (heldClone?.opId === opId) {
              const held = heldClone
              heldClone = null
              // The real command kills git and reports `git_cancelled:`.
              held.reject('git_cancelled:cancelled by the user')
            }
            return null
          }
          case 'local_ip_addresses':
            return [
              ...(opts.localIpAddresses ?? []),
              ...(args.includeVirtual ? (opts.virtualIpAddresses ?? []) : []),
            ]
          case 'http_server_status':
            return httpRunning
              ? { running: true, kind: httpRunning.kind, port: httpRunning.port, startedAtMs: 1 }
              : { running: false, kind: 'http', port: 8080, startedAtMs: 0 }
          case 'start_http_server': {
            const a = (args.args ?? {}) as Record<string, unknown>
            httpRunning = {
              port: Number(a.port ?? 8080),
              kind: a.enableTls ? 'https' : 'http',
            }
            return { running: true, kind: httpRunning.kind, port: httpRunning.port, startedAtMs: 1 }
          }
          case 'stop_http_server':
            httpRunning = null
            return null
          default:
            return null
        }
      },
    }

    // Tauri's event helpers also reach into the event-plugin internals.
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      value: internals,
      configurable: true,
      writable: true,
    })
    Object.defineProperty(window, '__TAURI_EVENT_PLUGIN_INTERNALS__', {
      value: { unregisterListener: () => {} },
      configurable: true,
      writable: true,
    })
    // Test hook: read which commands the app invoked (in order).
    Object.defineProperty(window, '__TAURI_INVOKED__', {
      value: invoked,
      configurable: true,
      writable: true,
    })
    // Test hook: emit a backend event from the test via page.evaluate.
    Object.defineProperty(window, '__TAURI_EMIT__', {
      value: emit,
      configurable: true,
      writable: true,
    })
    // Test hook: let a held command (`scanHold` / `holdDownload`) return, so the
    // test decides when that work is over rather than racing it.
    Object.defineProperty(window, '__TAURI_FINISH_CALL__', {
      value: () => {
        if (heldClone) {
          const held = heldClone
          heldClone = null
          held.resolve(held.result)
          return
        }
        const finish = finishPendingCall
        finishPendingCall = null
        if (finish) finish()
      },
      configurable: true,
      writable: true,
    })
  }, options)
}

/** Release the command the mock is holding (see `scanHold` / `holdDownload`). */
export async function resolvePendingCall(page: Page) {
  await page.evaluate(() =>
    (
      window as unknown as {
        __TAURI_FINISH_CALL__: () => void
      }
    ).__TAURI_FINISH_CALL__(),
  )
}

/** Emit a Tauri event from a test (drives `listen` handlers in the app). */
export async function emitTauriEvent(page: Page, event: string, payload?: unknown) {
  await page.evaluate(
    ([e, p]) =>
      (window as unknown as { __TAURI_EMIT__: (ev: string, pl?: unknown) => void }).__TAURI_EMIT__(
        e,
        p,
      ),
    [event, payload] as const,
  )
}

/** Read the list of commands the app has invoked so far (via the mock). */
export async function invokedCommands(page: Page): Promise<string[]> {
  return (await invokedCalls(page)).map((c) => c.cmd)
}

/** Read the invoked commands AND their arguments (for payload assertions). */
export async function invokedCalls(
  page: Page,
): Promise<Array<{ cmd: string; args: Record<string, unknown> }>> {
  return await page.evaluate(() => [
    ...((
      window as unknown as {
        __TAURI_INVOKED__: Array<{ cmd: string; args: Record<string, unknown> }>
      }
    ).__TAURI_INVOKED__ ?? []),
  ])
}

/** Dispatch a clipboard `paste` event into the terminal's hidden textarea, so
 *  the same path as a real Ctrl+V is exercised. */
export async function pasteIntoTerminal(page: Page, text: string) {
  await page.evaluate((value) => {
    const ta = document.querySelector('.xterm-helper-textarea')
    if (!ta) throw new Error('.xterm-helper-textarea not found')
    const dt = new DataTransfer()
    dt.setData('text/plain', value)
    ta.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }),
    )
  }, text)
}
