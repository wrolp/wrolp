import { invoke } from '@tauri-apps/api/core'
import { readSetting } from './lib/appSettings'
import type {
  ConnectionConfig,
  FileEntry,
  SessionSummary,
  SessionEventDto,
  SpiceInputEvent,
  SpiceUsbDevice,
  SpiceUsbSnapshot,
  CommandSetDto,
  CommandSnippetDto,
  CommandHistoryEntry,
  RecentConnectionEntry,
  TrayTabEntry,
  TrayRecentEntry,
  TrayMenuLabels,
  HostCommandDto,
  CommandUsageDto,
  CommandUsageVersionDto,
  SaveCommandUsageInput,
  GlobalVariable,
  AiPromptTemplate,
  FileContent,
  TargetRef,
  SerialPortView,
  SerialConfig,
  BaudCandidate,
  TelnetConfig,
  BmcConfig,
  SpiceConfig,
  VncConfig,
  VncFrame,
  ContainerInfo,
  ImageInfo,
  DockerHostRef,
  DockerProbe,
  K8sHostRef,
  K8sContext,
  K8sNamespace,
  K8sResource,
  K8sPortForward,
  K8sForwardRule,
  K8sVersionInfo,
  K8sLogPoll,
  HelmRelease,
  HelmRevision,
  HelmProbe,
  K8sExecTarget,
  AiPollResult,
  AiEndpointProfile,
  LocalShellDir,
  LocalTerminalEntry,
  WorkspaceInfo,
  DirDownloadSummary,
  DirUploadSummary,
  TunnelInfo,
  StartTunnelArgs,
  TunnelConfig,
  KeepaliveConfig,
  DataRootInfo,
  DbStats,
  DbVacuumResult,
  LegacyMigrateResult,
  RescanResult,
  CastExportResult,
  ScanResult,
  IcmpScanResult,
  FtpServerArgs,
  HttpServerArgs,
  HttpGenCertResult,
  TftpServerArgs,
  TftpStartArgs,
  TftpRow,
  AppServerStatus,
  FtpConnectArgs,
  FtpConnectResult,
  GitHostRef,
  GitProbe,
  GitRepoInfo,
  GitStatus,
  GitDiff,
  GitLogPage,
  GitCommitFile,
  GitStagedContext,
  GitBranch,
  GitRemote,
  GitCommitResult,
  GitConflicts,
  GitConflictStages,
  GitBlameLine,
  GitStash,
  GitNetworkResult,
} from './types'

// ==================== In-app network file tools ====================

// ---- FTP client sessions ----
export async function connectFtp(args: FtpConnectArgs): Promise<FtpConnectResult> {
  return invoke('connect_ftp', { args })
}
export async function disconnectFtp(tabId: number): Promise<void> {
  await invoke('disconnect_ftp', { tabId })
}

// ---- Built-in FTP server ----
export async function ftpServerStatus(): Promise<AppServerStatus> {
  return invoke('ftp_server_status')
}
export async function startFtpServer(cfg: FtpServerArgs): Promise<AppServerStatus> {
  return invoke('start_ftp_server', { args: cfg })
}
export async function stopFtpServer(): Promise<void> {
  await invoke('stop_ftp_server')
}

// ---- Built-in HTTP(S) file server ----
export async function httpServerStatus(): Promise<AppServerStatus> {
  return invoke('http_server_status')
}
export async function startHttpServer(cfg: HttpServerArgs): Promise<AppServerStatus> {
  return invoke('start_http_server', { args: cfg })
}
export async function stopHttpServer(): Promise<void> {
  await invoke('stop_http_server')
}
/** Generate a self-signed PEM certificate/key for HTTPS mode. */
export async function httpGenerateCert(): Promise<HttpGenCertResult> {
  return invoke('http_generate_cert')
}
/** Local IPv4 addresses (virtual adapters excluded unless includeVirtual is true). */
export async function localIpAddresses(includeVirtual = false): Promise<string[]> {
  return invoke('local_ip_addresses', { includeVirtual })
}

// ---- Built-in TFTP server ----
export async function tftpServerStatus(): Promise<AppServerStatus> {
  return invoke('tftp_server_status')
}
export async function startTftpServer(cfg: TftpServerArgs): Promise<AppServerStatus> {
  return invoke('start_tftp_server', { args: cfg })
}
export async function stopTftpServer(): Promise<void> {
  await invoke('stop_tftp_server')
}

// ---- TFTP client transfers ----
export async function tftpStart(args: TftpStartArgs): Promise<TftpRow> {
  return invoke('tftp_start', { args })
}
export async function tftpCancel(rowId: number): Promise<void> {
  await invoke('tftp_cancel', { rowId })
}
export async function tftpRows(kind?: 'client' | 'server'): Promise<TftpRow[]> {
  return invoke('tftp_rows', { kind: kind ?? null })
}
export async function tftpClearRows(kind?: 'client' | 'server'): Promise<void> {
  await invoke('tftp_clear_rows', { kind: kind ?? null })
}

export async function listConnections(): Promise<ConnectionConfig[]> {
  const result = await invoke<string>('list_connections')
  return JSON.parse(result)
}

export async function saveConnection(config: ConnectionConfig): Promise<void> {
  await invoke('save_connection', { config })
}

/**
 * Probe a target for open SSH / Telnet services. The target takes one spec per
 * line or comma-separated (CIDR / single IP / last-octet range). Results are
 * also streamed as `scan-start` / batched `scan-progress` Tauri events while
 * the scan runs; this promise resolves with the full list.
 */
export async function scanNetwork(args: {
  target: string
  ports?: number[]
  timeoutMs?: number
  concurrency?: number
}): Promise<ScanResult[]> {
  const request: Record<string, unknown> = { target: args.target }
  if (args.ports && args.ports.length > 0) request.ports = args.ports
  if (args.timeoutMs !== undefined) request.timeoutMs = args.timeoutMs
  if (args.concurrency !== undefined) request.concurrency = args.concurrency
  return await invoke<ScanResult[]>('scan_network', { request })
}

/**
 * UDP port scan: which of the target's ports answer a protocol-shaped probe
 * (DNS / NTP / SNMP / TFTP / mDNS / SSDP, or a plain newline for echo-style
 * services). The target takes one spec per line or comma-separated. Results
 * are also streamed as `udp-scan-start` / batched `udp-scan-progress` Tauri
 * events while the scan runs; this promise resolves with the full list.
 */
export async function udpScan(args: {
  target: string
  ports?: number[]
  timeoutMs?: number
  concurrency?: number
}): Promise<ScanResult[]> {
  const request: Record<string, unknown> = { target: args.target }
  if (args.ports && args.ports.length > 0) request.ports = args.ports
  if (args.timeoutMs !== undefined) request.timeoutMs = args.timeoutMs
  if (args.concurrency !== undefined) request.concurrency = args.concurrency
  return await invoke<ScanResult[]>('udp_scan', { request })
}

/**
 * ICMP ping sweep of a target (IPv4; one spec per line or comma-separated —
 * CIDR / single IP / last-octet range): which hosts answer an echo request.
 * Results are also streamed as `icmp-scan-start` / batched `icmp-scan-progress`
 * Tauri events while the sweep runs; this promise resolves with the full list.
 */
export async function icmpScan(args: {
  target: string
  timeoutMs?: number
  concurrency?: number
}): Promise<IcmpScanResult[]> {
  const request: Record<string, unknown> = { target: args.target }
  if (args.timeoutMs !== undefined) request.timeoutMs = args.timeoutMs
  if (args.concurrency !== undefined) request.concurrency = args.concurrency
  return await invoke<IcmpScanResult[]>('icmp_scan', { request })
}

export async function deleteConnection(id: string): Promise<boolean> {
  return await invoke<boolean>('delete_connection', { id })
}

/**
 * Remember that a saved connection was just opened, so the welcome page's
 * "Recent hosts" card can order by real usage instead of sidebar order.
 * `false` when the connection is no longer saved — nothing left to reconnect to.
 */
export async function recordConnectionUsed(connectionId: string): Promise<boolean> {
  return await invoke<boolean>('record_connection_used', { connectionId })
}

/**
 * Remember that a LOCAL terminal was just opened, so the welcome page's
 * "Recent hosts" card can offer it beside the hosts. `entryId` is a saved
 * `LocalTerminalEntry` id, or `__default__` for the built-in "open local shell"
 * row. `false` when that entry is no longer saved.
 */
export async function recordLocalTerminalUsed(entryId: string): Promise<boolean> {
  return await invoke<boolean>('record_local_terminal_used', { entryId })
}

/**
 * The active workspace's recently used connections, newest first. Ids and
 * timestamps only — join against `listConnections()` for the display fields.
 * Connections deleted since, or moved to another workspace, are already filtered
 * out by the backend.
 */
export async function listRecentConnections(limit?: number): Promise<RecentConnectionEntry[]> {
  return await invoke<RecentConnectionEntry[]>('list_recent_connections', { limit })
}

/** Forget one welcome-page recency row (`connectionId`, or `local:<entryId>`). */
export async function forgetRecentEntry(recentId: string): Promise<boolean> {
  return await invoke<boolean>('forget_recent_entry', { recentId })
}

/**
 * Replace the system tray menu: window actions, the open sessions and the
 * recently opened items. The menu is native, so it cannot read React state —
 * App.tsx pushes both lists (labels included, translated on this side) after
 * every change, and the backend only reports clicks back via `tray-action`.
 */
export async function syncTrayMenu(
  tabs: TrayTabEntry[],
  recents: TrayRecentEntry[],
  labels: TrayMenuLabels,
): Promise<void> {
  await invoke('sync_tray_menu', { tabs, recents, labels })
}

/**
 * End the app for real. The window's close button only hides it, so quitting
 * is a deliberate call — and only after the user confirms the tray's Quit.
 */
export async function quitApp(): Promise<void> {
  await invoke('quit_app')
}

/**
 * Tell the backend what the window's close button should do. `true` hides to
 * the tray (the default), `false` quits. The setting lives in localStorage,
 * which Rust cannot read, so App.tsx pushes it here on mount and on change —
 * the CloseRequested handler reads AppState at click time.
 */
export async function setCloseToTray(closeToTray: boolean): Promise<void> {
  await invoke('set_close_to_tray', { closeToTray })
}

/**
 * Show or hide the tray icon — the `ui.showTray` setting (default on). Pushed
 * on mount and on change like the close behaviour above. While the icon is
 * hidden the close button quits instead of hiding, since a hidden window with
 * no icon has no way back.
 */
export async function setTrayVisible(visible: boolean): Promise<void> {
  await invoke('set_tray_visible', { visible })
}

/**
 * Turn clipboard sync for the remote consoles on or off — the
 * `security.consoleClipboardSync` setting (default on, one switch for VNC and
 * SPICE). Pushed on mount and on change like the tray settings above; running
 * console sessions read the flag live, so a toggle needs no reconnect.
 */
export async function setConsoleClipboardSync(enabled: boolean): Promise<void> {
  await invoke('set_console_clipboard_sync', { enabled })
}

/**
 * One direction of the console clipboard switch: `in` gates remote → host
 * writes, `out` gates host → remote pushes. Both remain under the master
 * switch above; running sessions read them live.
 */
export async function setConsoleClipboardDirection(
  direction: 'in' | 'out',
  enabled: boolean,
): Promise<void> {
  await invoke('set_console_clipboard_direction', { direction, enabled })
}

export async function reorderConnections(
  orderedIds: string[],
  groupUpdates?: Record<string, string>,
): Promise<boolean> {
  return await invoke<boolean>('reorder_connections', {
    orderedIds,
    groupUpdates: groupUpdates ?? null,
  })
}

export async function renameGroup(oldName: string, newName: string): Promise<boolean> {
  return await invoke<boolean>('rename_group', { oldName, newName })
}

export async function deleteGroup(groupName: string): Promise<boolean> {
  return await invoke<boolean>('delete_group', { groupName })
}

/** The active workspace's explicitly declared group paths, in list order (also
 *  the sibling display order). Empty groups exist only in this list. */
export async function listGroups(): Promise<string[]> {
  return await invoke<string[]>('list_groups')
}

/** Declare an (initially empty) group. Rejects with `group_path_exists` when
 *  the path is already a group (declared or implied by a connection). */
export async function createGroup(path: string): Promise<boolean> {
  return await invoke<boolean>('create_group', { path })
}

/** Replace the active workspace's declared group list with this order — what a
 *  sibling reorder drag sends so group order is independent of connections. */
export async function reorderGroups(orderedPaths: string[]): Promise<boolean> {
  return await invoke<boolean>('reorder_groups', { orderedPaths })
}

// ===== Workspace management =====

export async function listWorkspaces(): Promise<{
  workspaces: WorkspaceInfo[]
  activeWorkspaceId: string
}> {
  const result = await invoke<string>('list_workspaces')
  return JSON.parse(result)
}

export async function createWorkspace(name: string): Promise<string> {
  return await invoke<string>('create_workspace', { name })
}

export async function deleteWorkspace(workspaceId: string): Promise<boolean> {
  return await invoke<boolean>('delete_workspace', { workspaceId })
}

export async function renameWorkspace(workspaceId: string, name: string): Promise<boolean> {
  return await invoke<boolean>('rename_workspace', { workspaceId, name })
}

export async function switchWorkspace(workspaceId: string): Promise<boolean> {
  return await invoke<boolean>('switch_workspace', { workspaceId })
}

export async function connect(
  config: ConnectionConfig,
  tabId: number,
  cols: number,
  rows: number,
  reuseExisting: boolean = true,
): Promise<{ status: string }> {
  // Read here rather than at the two call sites: strict host key checking is a
  // property of *connecting*, and a reconnect path that forgot to pass it would
  // silently connect without the guard the user turned on.
  const strictHostKey = readSetting('security.strictHostKey')?.value === true
  return await invoke<{ status: string }>('connect', {
    config,
    tabId,
    cols,
    rows,
    reuseExisting,
    strictHostKey,
  })
}

export async function disconnect(tabId: number): Promise<boolean> {
  return await invoke<boolean>('disconnect', { tabId })
}

/** Tear down a PTY-backed session (SSH, serial or telnet).
 *  The backend `disconnect` command handles every session kind; local shells
 *  must use `localClose` instead. Kept as a named wrapper so callers that close
 *  a tab do not reach for `invoke` directly. */
export async function disconnectSession(tabId: number): Promise<boolean> {
  return disconnect(tabId)
}

export async function sendInput(tabId: number, data: string): Promise<boolean> {
  return await invoke<boolean>('send_input', { tabId, data })
}

/** Enumerate serial (COM) ports available on the machine. */
export async function listSerialPorts(): Promise<SerialPortView[]> {
  return await invoke<SerialPortView[]>('list_serial_ports')
}

/** Open a serial port terminal. */
export async function connectSerial(
  config: SerialConfig,
  tabId: number,
  cols: number,
  rows: number,
): Promise<{ status: string }> {
  return await invoke<{ status: string }>('connect_serial', { cfg: config, tabId, cols, rows })
}

/** Send raw bytes to an open serial port. */
export async function serialSendInput(tabId: number, data: string): Promise<boolean> {
  return await invoke<boolean>('serial_send_input', { tabId, data })
}

/**
 * Best-effort auto-detect a serial device's baud rate.
 *
 * There is no way to read the peer's real rate (UART has no clock line and no
 * negotiation), so the backend brute-forces the common rates, listens on each
 * one (nudging with `\r\n` when the device stays silent) and scores how much
 * the received bytes look like terminal text. Results are sorted best-first;
 * a top score near 0 means nothing usable was detected.
 *
 * The port must not be open elsewhere while this runs.
 */
export async function detectSerialBaud(args: {
  portName: string
  dataBits: number
  stopBits: number
  parity: string
  flowControl: string
  probeMs?: number
  sendProbeNewline?: boolean
}): Promise<BaudCandidate[]> {
  return await invoke<BaudCandidate[]>('detect_serial_baud', {
    portName: args.portName,
    dataBits: args.dataBits,
    stopBits: args.stopBits,
    parity: args.parity,
    flowControl: args.flowControl,
    probeMs: args.probeMs ?? 700,
    sendProbeNewline: args.sendProbeNewline ?? true,
  })
}

/** Open a Telnet session (plain TCP + IAC negotiation). */
export async function connectTelnet(
  config: TelnetConfig,
  tabId: number,
  cols: number,
  rows: number,
): Promise<{ status: string; tabId: number }> {
  return await invoke<{ status: string; tabId: number }>('connect_telnet', {
    cfg: config,
    tabId,
    cols,
    rows,
  })
}

/** Send keystrokes to a Telnet session (IAC-escaped, CR → CRLF).
 *  Resize needs no dedicated call: `resizeTerminal` routes to the NAWS
 *  subnegotiation server-side for telnet sessions. */
export async function telnetSendInput(tabId: number, data: string): Promise<boolean> {
  return await invoke<boolean>('telnet_send_input', { tabId, data })
}

/** Open a BMC (IPMI 2.0 SOL) session over UDP 623. */
export async function connectBmc(
  config: BmcConfig,
  tabId: number,
  cols: number,
  rows: number,
): Promise<{ status: string; tabId: number }> {
  return await invoke<{ status: string; tabId: number }>('connect_bmc', {
    cfg: config,
    tabId,
    cols,
    rows,
  })
}

/** Send keystrokes to a BMC SOL session (SOL-framed by the backend). */
export async function bmcSendInput(tabId: number, data: string): Promise<boolean> {
  return await invoke<boolean>('bmc_send_input', { tabId, data })
}

/** Open a VNC (RFB 3.8) remote display session. */
export async function connectVnc(
  cfg: VncConfig,
  tabId: number,
): Promise<{ status: string; tabId: number }> {
  return await invoke<{ status: string; tabId: number }>('connect_vnc', { cfg, tabId })
}

/** Send a VNC KeyEvent (keysym + up/down flag). */
export async function vncSendKey(tabId: number, keysym: number, down: boolean): Promise<boolean> {
  return await invoke<boolean>('vnc_send_key', { tabId, keysym, down })
}

/** Send a VNC PointerEvent (x, y in server native pixels, button_mask bitfield). */
export async function vncSendPointer(
  tabId: number,
  x: number,
  y: number,
  buttonMask: number,
): Promise<boolean> {
  return await invoke<boolean>('vnc_send_pointer', { tabId, x, y, buttonMask })
}

/** Poll the newest decoded VNC frame for a tab. Returns null if nothing fresh
 *  since `lastSeenSeq`. */
export async function pollVideo(
  tabId: number,
  lastSeenSeq: number,
  lastCursorSeq = 0,
): Promise<VncFrame | null> {
  return await invoke<VncFrame | null>('poll_video', { tabId, lastSeenSeq, lastCursorSeq })
}

/** Shutdown a VNC session from the frontend (closes socket + cleans up state). */
export async function closeVnc(tabId: number): Promise<void> {
  await invoke<void>('close_vnc', { tabId })
}

/**
 * Focus one Xinerama screen of a VNC session (`index = null` = whole desktop).
 * The screen list arrives in `pollVideo`'s `screens` field.
 */
export async function vncSelectScreen(tabId: number, index: number | null): Promise<void> {
  await invoke<void>('vnc_select_screen', { tabId, index })
}

/** Open a SPICE remote display session (QEMU / libvirt VM console). */
export async function connectSpice(
  cfg: SpiceConfig,
  tabId: number,
): Promise<{ status: string; tabId: number }> {
  return await invoke<{ status: string; tabId: number }>('connect_spice', { cfg, tabId })
}

/**
 * Apply one frame's worth of input events, in order.
 *
 * Pointer motion is the hot path, so the canvas buffers it for an animation
 * frame and sends the batch once. Keys and buttons are rare enough to go out
 * immediately, and still reuse this command.
 */
export async function spiceInput(tabId: number, events: SpiceInputEvent[]): Promise<boolean> {
  return await invoke<boolean>('spice_input', { tabId, events })
}

/**
 * Read the host clipboard from Rust.
 *
 * `navigator.clipboard.readText()` is permission-gated and WebView2 can deny it
 * without showing anything, which made "paste into the VM" fail silently. This
 * path has no such gate; callers fall back to the WebView API on non-Windows.
 */
export async function readClipboardText(): Promise<string> {
  return await invoke<string>('read_clipboard_text')
}

/** Paste text into a SPICE guest — via VDagent clipboard when available, typed as keys otherwise. */
export async function spicePasteText(tabId: number, text: string): Promise<boolean> {
  return await invoke<boolean>('spice_paste_text', { tabId, text })
}

/** Save a console screenshot PNG (base64 body, target chosen by the dialog). */
export async function saveConsoleScreenshot(path: string, pngBase64: string): Promise<void> {
  await invoke('save_console_screenshot', { path, pngBase64 })
}

/** SPICE connection diagnostics for the canvas's "connecting" hint. */
export async function spiceDiagLines(tabId: number): Promise<string[]> {
  return await invoke<string[]>('spice_diag_lines', { tabId })
}

/** Host USB devices available for SPICE USB redirection. */
export async function spiceUsbList(): Promise<SpiceUsbDevice[]> {
  return await invoke<SpiceUsbDevice[]>('spice_usb_list')
}

/** Which host device is currently redirected into this SPICE tab. */
export async function spiceUsbState(tabId: number): Promise<SpiceUsbSnapshot> {
  return await invoke<SpiceUsbSnapshot>('spice_usb_state', { tabId })
}

/** Redirect the host device at this usb bus/address into the VM. */
export async function spiceUsbAttach(tabId: number, bus: number, address: number): Promise<void> {
  await invoke('spice_usb_attach', { tabId, bus, address })
}

/** Stop redirecting the current USB device and hand it back to the host. */
export async function spiceUsbDetach(tabId: number): Promise<void> {
  await invoke('spice_usb_detach', { tabId })
}

/**
 * One SPICE frame update *and* the pointer state, as a single binary response.
 *
 * Replaces the old `pollVideo` + `pollCursor` pair: the canvas needs both
 * inside one animation frame, and two sequential IPC round trips per frame
 * capped responsiveness. The layout is documented next to the command in
 * `commands/spice.rs` (92-byte header, then frame pixels, then cursor pixels).
 */
export async function pollSpiceFrame(
  tabId: number,
  lastSeq: number,
  lastShapeSeq: number,
  lastPosSeq: number,
): Promise<ArrayBuffer | null> {
  return await invoke<ArrayBuffer | null>('poll_spice_frame', {
    tabId,
    lastSeq,
    lastShapeSeq,
    lastPosSeq,
  })
}

/** Shutdown a SPICE session from the frontend. */
export async function closeSpice(tabId: number): Promise<void> {
  await invoke<void>('close_spice', { tabId })
}

export async function resizeTerminal(tabId: number, cols: number, rows: number): Promise<boolean> {
  return await invoke<boolean>('resize_terminal', { tabId, cols, rows })
}

/// Poll for new data in SSH output buffer
export async function pollOutput(tabId: number): Promise<string[]> {
  return await invoke<string[]>('poll_output', { tabId })
}

/// Open a local shell (PTY-backed local process) for a tab.
/// `cols`/`rows` set the initial PTY size so the shell lays out correctly
/// (avoids input landing on the wrong line when the default 80x24 is used).
export async function openLocalShell(
  tabId: number,
  shell?: string,
  cwd?: string,
  reuseExisting: boolean = true,
  cols?: number,
  rows?: number,
  distro?: string,
): Promise<void> {
  return await invoke('open_local_shell', {
    tabId,
    shell: shell ?? null,
    distro: distro ?? null,
    cwd: cwd ?? null,
    reuseExisting,
    cols: cols ?? 0,
    rows: rows ?? 0,
  })
}

/// Open a PTY running `docker exec -it <container>` on this machine, so a local
/// container's shell is a real terminal rather than a command typed into another
/// session. Registers as an ordinary local shell, so input / resize / close reuse the
/// local-terminal commands.
export async function openLocalDockerShell(
  tabId: number,
  container: string,
  reuseExisting: boolean = true,
  cols?: number,
  rows?: number,
): Promise<void> {
  return await invoke('open_local_docker_shell', {
    tabId,
    container,
    reuseExisting,
    cols: cols ?? 0,
    rows: rows ?? 0,
  })
}

/// Get saved local terminal entries.
export async function getLocalTerminals(): Promise<LocalTerminalEntry[]> {
  return await invoke<LocalTerminalEntry[]>('get_local_terminals')
}

/// Replace the saved local terminal entries.
export async function saveLocalTerminals(entries: LocalTerminalEntry[]): Promise<void> {
  await invoke('save_local_terminals', { entries })
}

/// Declared local-terminal group paths for the active workspace, in list order.
export async function listLocalTerminalGroups(): Promise<string[]> {
  return await invoke<string[]>('list_local_terminal_groups')
}

export async function createLocalTerminalGroup(path: string): Promise<boolean> {
  return await invoke<boolean>('create_local_terminal_group', { path })
}

export async function reorderLocalTerminalGroups(orderedPaths: string[]): Promise<boolean> {
  return await invoke<boolean>('reorder_local_terminal_groups', { orderedPaths })
}

export async function renameLocalTerminalGroup(oldName: string, newName: string): Promise<boolean> {
  return await invoke<boolean>('rename_local_terminal_group', { oldName, newName })
}

export async function deleteLocalTerminalGroup(groupName: string): Promise<boolean> {
  return await invoke<boolean>('delete_local_terminal_group', { groupName })
}

/// Send input to a local shell.
export async function localSendInput(tabId: number, data: string): Promise<boolean> {
  return await invoke<boolean>('local_send_input', { tabId, data })
}

/// Resize a local shell PTY.
export async function localResize(tabId: number, cols: number, rows: number): Promise<boolean> {
  return await invoke<boolean>('local_resize', { tabId, cols, rows })
}

/// Close a local shell; returns the last known working directory.
export async function localClose(tabId: number): Promise<string | null> {
  return await invoke<string | null>('local_close', { tabId })
}

/// Get the recorded working-directory history for local shells.
export async function getLocalShellDirs(): Promise<LocalShellDir[]> {
  return await invoke<LocalShellDir[]>('get_local_shell_dirs')
}

/// Remove a single entry (or all) from the local-shell directory history.
export async function clearLocalShellDirs(path?: string): Promise<void> {
  return await invoke('clear_local_shell_dirs', { path: path ?? null })
}

/// List installed WSL distributions (empty when WSL is unavailable).
export async function listWslDistros(): Promise<string[]> {
  return await invoke<string[]>('list_wsl_distros')
}

// ===== File Operations =====

export async function listFiles(tabId: number, path: string): Promise<FileEntry[]> {
  return await invoke<FileEntry[]>('list_files', { tabId, path })
}

export async function downloadFile(
  tabId: number,
  remotePath: string,
  localPath: string,
): Promise<boolean> {
  return await invoke<boolean>('download_file', { tabId, remotePath, localPath })
}

export async function uploadFile(
  tabId: number,
  localPath: string,
  remotePath: string,
): Promise<boolean> {
  return await invoke<boolean>('upload_file', { tabId, localPath, remotePath })
}

/// Upload file as raw bytes (for HTML5 drag-drop where we have file data, not paths)
export async function uploadFileBytes(
  tabId: number,
  remotePath: string,
  fileData: number[],
): Promise<boolean> {
  return await invoke<boolean>('upload_file_bytes', { tabId, remotePath, fileData })
}

export async function fileExists(tabId: number, path: string): Promise<boolean> {
  return await invoke<boolean>('file_exists', { tabId, path })
}

export async function createDirectory(tabId: number, path: string): Promise<boolean> {
  return await invoke<boolean>('create_directory', { tabId, path })
}

export async function renameFile(
  tabId: number,
  oldPath: string,
  newPath: string,
): Promise<boolean> {
  return await invoke<boolean>('rename_file', { tabId, oldPath, newPath })
}

export async function deleteFile(tabId: number, path: string, isDir: boolean): Promise<boolean> {
  return await invoke<boolean>('delete_file', { tabId, path, isDir })
}

// ===== Window Config =====

export interface WindowConfig {
  x: number
  y: number
  width: number
  height: number
  maximized: boolean
  opacity: number
  aiInputHeight: number
  collapsedGroups?: string[]
  autoRecordSessions?: boolean
}

export async function saveWindowConfig(config: WindowConfig): Promise<void> {
  await invoke('save_window_config', { config })
}

export async function loadWindowConfig(): Promise<WindowConfig> {
  return await invoke<WindowConfig>('load_window_config')
}

export async function getAutoRecord(): Promise<boolean> {
  return await invoke<boolean>('get_auto_record')
}

export async function setAutoRecord(enabled: boolean): Promise<void> {
  await invoke<void>('set_auto_record', { enabled })
}

export async function getKeepalive(): Promise<KeepaliveConfig> {
  return await invoke<KeepaliveConfig>('get_keepalive')
}

export async function setKeepalive(interval: number, max: number): Promise<void> {
  await invoke<void>('set_keepalive', { interval, max })
}

/** Current effective data directory. */
export async function getDataRoot(): Promise<DataRootInfo> {
  return await invoke<DataRootInfo>('get_data_root')
}

/** Configure a custom data directory, or reset to default when `path` is null. */
export async function setDataRoot(path: string | null): Promise<DataRootInfo> {
  return await invoke<DataRootInfo>('set_data_root', { path })
}

/** Size / free-space figures of `wrolp.db` (Settings → Database). */
export async function getDbStats(): Promise<DbStats> {
  return await invoke<DbStats>('get_db_stats')
}

/** Rewrite `wrolp.db` to release every free page (VACUUM). */
export async function vacuumDatabase(): Promise<DbVacuumResult> {
  return await invoke<DbVacuumResult>('vacuum_database')
}

/** FUT4: whether the next data-dir migration also carries `vault.key` along. */
export async function getKeyFollowOption(): Promise<boolean> {
  return await invoke<boolean>('get_key_follow_option')
}

/** FUT4: opt into / out of "vault.key follows the data dir". */
export async function setKeyFollowOption(enabled: boolean): Promise<boolean> {
  return await invoke<boolean>('set_key_follow_option', { enabled })
}

export async function setRecordingEnabled(tabId: number, enabled: boolean): Promise<boolean> {
  return await invoke<boolean>('set_recording_enabled', { tabId, enabled })
}

export async function getRecordingEnabled(tabId: number): Promise<boolean> {
  return await invoke<boolean>('get_recording_enabled', { tabId })
}

// ===== Workspace layout =====

export async function loadLayout(): Promise<string> {
  return await invoke<string>('load_layout')
}

export async function saveLayout(layout: string): Promise<void> {
  await invoke('save_layout', { layout })
}

// ===== ZMODEM File Transfer =====

export interface ModemStatus {
  active: boolean
  filename: string | null
  transferred: number
  total: number
  completed: string[]
  error: string | null
}

export async function modemSetPrefs(
  autoReceive: boolean,
  downloadDir?: string | null,
): Promise<void> {
  await invoke('modem_set_prefs', { autoReceive, downloadDir: downloadDir ?? null })
}

export async function modemStartReceive(tabId: number): Promise<ModemStatus> {
  return await invoke<ModemStatus>('modem_start_receive', { tabId })
}

export async function modemStartSend(
  tabId: number,
  paths: string[],
  remoteCommand?: string | null,
): Promise<ModemStatus> {
  return await invoke<ModemStatus>('modem_start_send', {
    tabId,
    paths,
    remoteCommand: remoteCommand ?? null,
  })
}

export async function modemCancel(tabId: number): Promise<ModemStatus> {
  return await invoke<ModemStatus>('modem_cancel', { tabId })
}

export async function modemStatus(tabId: number): Promise<ModemStatus> {
  return await invoke<ModemStatus>('modem_status', { tabId })
}

// ===== Transfer Control =====

export async function pauseTransfer(tabId: number, transferId?: string): Promise<void> {
  await invoke('pause_transfer', { tabId, transferId: transferId ?? null })
}

export async function resumeTransfer(tabId: number, transferId?: string): Promise<void> {
  await invoke('resume_transfer', { tabId, transferId: transferId ?? null })
}

export async function cancelTransfer(tabId: number): Promise<void> {
  await invoke('cancel_transfer', { tabId })
}

// ===== SFTP User Switching =====

/**
 * Operate SFTP as another user. `oneShot` grants exactly one operation (the
 * editor's "save as another user" banner); otherwise the identity stays until it
 * has been idle for a while, and either way it is reverted explicitly.
 */
export async function switchSftpUser(
  tabId: number,
  username: string,
  password: string,
  oneShot = false,
): Promise<void> {
  await invoke('switch_sftp_user', { tabId, username, password, oneShot })
}

export async function revertSftpUser(tabId: number): Promise<void> {
  await invoke('revert_sftp_user', { tabId })
}

export async function getSftpUser(tabId: number): Promise<string | null> {
  return await invoke<string | null>('get_sftp_user', { tabId })
}

// ===== SFTP ↔ Shell Sync =====

/// Poll the remote working directory via a dedicated exec channel.
export async function pollWorkingDir(tabId: number): Promise<string | null> {
  return await invoke<string | null>('poll_working_dir', { tabId })
}

// ===== Session Recording =====

export async function listSessions(
  connectionId?: string,
  limit?: number,
): Promise<SessionSummary[]> {
  return await invoke<SessionSummary[]>('list_sessions', { connectionId, limit })
}

export async function getSessionEvents(sessionId: string): Promise<SessionEventDto[]> {
  return await invoke<SessionEventDto[]>('get_session_events', { sessionId })
}

export async function deleteSession(sessionId: string): Promise<void> {
  await invoke<void>('delete_session', { sessionId })
}

export async function deleteAllSessions(): Promise<void> {
  await invoke<void>('delete_all_sessions')
}

export async function renameSession(sessionId: string, title: string): Promise<void> {
  await invoke<void>('rename_session', { sessionId, title })
}

export async function extractCommands(sessionId: string): Promise<string[]> {
  return await invoke<string[]>('extract_commands', { sessionId })
}

/** Show/select the session's recording file in the OS file manager. */
export async function revealSessionFile(sessionId: string): Promise<void> {
  await invoke<void>('reveal_session_file', { sessionId })
}

/** FUT1: one-click export of legacy SQLite-backed session events into files. */
export async function exportLegacySessions(): Promise<LegacyMigrateResult> {
  return await invoke<LegacyMigrateResult>('export_legacy_sessions')
}

/** FUT2: scan `recordings/` and rebuild session rows for orphan files. */
export async function rescanRecordingFiles(): Promise<RescanResult> {
  return await invoke<RescanResult>('rescan_recording_files')
}

/** FUT3: export a session as an asciinema v2 `.cast` file. */
export async function exportSessionCast(
  sessionId: string,
  targetPath: string,
): Promise<CastExportResult> {
  return await invoke<CastExportResult>('export_session_cast', { sessionId, targetPath })
}

export async function commitCommand(tabId: number, command: string): Promise<boolean> {
  return await invoke<boolean>('commit_command', { tabId, command })
}

/** Add a submitted command to the persisted (cross-tab) history. Re-running it
 *  moves it to the top and increments its run count; the backend keeps the newest 1000. */
export async function recordCommandHistory(
  command: string,
  tabType?: string,
  host?: string,
): Promise<void> {
  await invoke('record_command_history', { command, tabType, host })
}

/** The persisted history, newest first. */
export async function listCommandHistory(limit?: number): Promise<CommandHistoryEntry[]> {
  return await invoke<CommandHistoryEntry[]>('list_command_history', { limit })
}

/** Forget one command from the persisted history. `true` when a row was removed. */
export async function deleteCommandHistory(command: string): Promise<boolean> {
  return await invoke<boolean>('delete_command_history', { command })
}

/**
 * Cache one command's raw `--help` output. The backend normalizes, hashes,
 * extracts flags and maps the version; callers never normalize locally.
 */
export async function saveCommandUsage(input: SaveCommandUsageInput): Promise<CommandUsageDto> {
  return await invoke<CommandUsageDto>('save_command_usage', { input })
}

/** Read one cached `(command, subcommand, version)` usage body (null = miss). */
export async function getCommandUsage(args: {
  command: string
  subcommand?: string
  version?: string
}): Promise<CommandUsageDto | null> {
  return await invoke<CommandUsageDto | null>('get_command_usage', {
    command: args.command,
    subcommand: args.subcommand ?? null,
    version: args.version ?? null,
  })
}

/** Every known version mapping plus parsed flags; loaded once into memory. */
export async function listCommandUsage(): Promise<CommandUsageVersionDto[]> {
  return await invoke<CommandUsageVersionDto[]>('list_command_usage')
}

/** Forget one command's usage (`command`) or the whole library (omitted). */
export async function clearCommandUsage(command?: string): Promise<number> {
  return await invoke<number>('clear_command_usage', { command: command ?? null })
}

/** Explicit probe/fetch for the usage card: hits by version reuse the cache. */
export async function fetchCommandUsage(input: {
  tabId: number
  command: string
  subcommand?: string
  kind?: string
  distro?: string
  /** Local shell spec (cmd.exe / pwsh / bash), used for cmd `/?` help probes. */
  shell?: string
  fingerprint?: string
  origin?: 'device' | 'local'
}): Promise<CommandUsageDto> {
  return await invoke<CommandUsageDto>('fetch_command_usage', {
    input: {
      tabId: input.tabId,
      command: input.command,
      subcommand: input.subcommand ?? '',
      kind: input.kind ?? null,
      distro: input.distro ?? null,
      shell: input.shell ?? null,
      fingerprint: input.fingerprint ?? null,
      origin: input.origin ?? null,
    },
  })
}

/**
 * Collect the command index for the device behind one terminal, replacing what it
 * had. Returns the number of commands indexed. `kind` / `distro` come from the tab
 * (`device.kind`, `localShellDistro`): only WSL and a native local shell need them,
 * and getting them wrong would index the wrong machine.
 */
export async function collectHostCommands(args: {
  tabId: number
  fingerprint: string
  kind: string
  distro?: string
}): Promise<number> {
  return await invoke<number>('collect_host_commands', {
    tabId: args.tabId,
    fingerprint: args.fingerprint,
    kind: args.kind,
    distro: args.distro ?? null,
  })
}

/** A device's indexed commands, or empty when it was never collected. */
export async function listHostCommands(fingerprint: string): Promise<HostCommandDto[]> {
  return await invoke<HostCommandDto[]>('list_host_commands', { fingerprint })
}

/**
 * Forget a device's command index. The device row itself stays — its fingerprint is
 * what the status chip and the connection history read — and automatic collection is
 * held off afterwards, so reconnecting does not silently relearn it. Returns the
 * number of rows removed.
 */
export async function clearHostCommands(fingerprint: string): Promise<number> {
  return await invoke<number>('clear_host_commands', { fingerprint })
}

export async function readFileContent(
  tabId: number,
  path: string,
  options?: { maxSize?: number; encoding?: string },
): Promise<FileContent> {
  return await invoke<FileContent>('read_file_content', {
    tabId,
    path,
    maxSize: options?.maxSize,
    encoding: options?.encoding,
  })
}

export async function writeFileContent(
  tabId: number,
  path: string,
  content: string,
  encoding?: string,
): Promise<boolean> {
  return await invoke<boolean>('write_file_content', { tabId, path, content, encoding })
}

/**
 * Save a file the logged-in user cannot write by copying it into place with
 * `sudo`. The password is only sent over the SSH exec channel's stdin.
 */
export async function sudoWriteFile(
  tabId: number,
  path: string,
  content: string,
  password: string,
  encoding?: string,
): Promise<boolean> {
  return await invoke<boolean>('sudo_write_file', {
    tabId,
    path,
    content,
    password,
    encoding,
  })
}

// ===== Command Sets =====

export async function listCommandSets(connectionId?: string): Promise<CommandSetDto[]> {
  return await invoke<CommandSetDto[]>('list_command_sets', { connectionId })
}

export async function saveCommandSet(cmdSet: CommandSetDto): Promise<string> {
  return await invoke<string>('save_command_set', { cmdSet })
}

export async function deleteCommandSet(id: string): Promise<void> {
  await invoke<void>('delete_command_set', { id })
}

// ===== Command Snippets (floating command list) =====

export async function listCommandSnippets(): Promise<CommandSnippetDto[]> {
  return await invoke<CommandSnippetDto[]>('list_command_snippets')
}

export async function saveCommandSnippet(snippet: CommandSnippetDto): Promise<string> {
  return await invoke<string>('save_command_snippet', { snippet })
}

export async function deleteCommandSnippet(id: string): Promise<void> {
  await invoke<void>('delete_command_snippet', { id })
}

/** Rewrite `sort_order` for one group in a single call (drag-and-drop). */
export async function reorderCommandSnippets(orderedIds: string[]): Promise<number> {
  return await invoke<number>('reorder_command_snippets', { orderedIds })
}

/** Clear the hand-picked order of a group (back to the default sorting). */
export async function resetCommandSnippetOrder(ids: string[]): Promise<number> {
  return await invoke<number>('reset_command_snippet_order', { ids })
}

// ===== Global Variables (shared by command snippets) =====

export async function listGlobalVariables(): Promise<GlobalVariable[]> {
  return await invoke<GlobalVariable[]>('list_global_variables')
}

export async function saveGlobalVariable(v: GlobalVariable): Promise<string> {
  return await invoke<string>('save_global_variable', { var: v })
}

export async function deleteGlobalVariable(name: string): Promise<void> {
  await invoke<void>('delete_global_variable', { name })
}

// ===== SSH Tunnels (local port forwarding) =====

export async function listTunnels(): Promise<TunnelInfo[]> {
  return await invoke<TunnelInfo[]>('list_tunnels')
}

export async function startTunnel(args: StartTunnelArgs): Promise<number> {
  return await invoke<number>('start_tunnel', { args })
}

export async function stopTunnel(id: number): Promise<void> {
  await invoke<void>('stop_tunnel', { id })
}

/** Save a tunnel *definition* under a connection (persisted, not started). */
export async function addTunnel(connectionId: string, config: TunnelConfig): Promise<void> {
  await invoke<void>('add_tunnel', { connectionId, config })
}

/** Update a saved tunnel definition on a connection (persisted, not restarted). */
export async function updateTunnel(
  connectionId: string,
  tunnelId: string,
  config: TunnelConfig,
): Promise<void> {
  await invoke<void>('update_tunnel', { connectionId, tunnelId, config })
}

/** Remove a saved tunnel definition (also stops it if currently running). */
export async function removeTunnel(connectionId: string, tunnelId: string): Promise<void> {
  await invoke<void>('remove_tunnel', { connectionId, tunnelId })
}

// ===== AI Prompt Templates =====

export async function listAiPromptTemplates(): Promise<AiPromptTemplate[]> {
  return await invoke<AiPromptTemplate[]>('list_ai_prompt_templates')
}

export async function saveAiPromptTemplate(tpl: AiPromptTemplate): Promise<string> {
  return await invoke<string>('save_ai_prompt_template', { template: tpl })
}

export async function deleteAiPromptTemplate(id: string): Promise<void> {
  await invoke<void>('delete_ai_prompt_template', { id })
}

export async function listHiddenBuiltinTemplates(): Promise<string[]> {
  return await invoke<string[]>('list_hidden_builtin_templates')
}

export async function hideBuiltinTemplate(key: string): Promise<void> {
  await invoke<void>('hide_builtin_template', { key })
}

export async function restoreBuiltinTemplate(key: string): Promise<void> {
  await invoke<void>('restore_builtin_template', { key })
}

// ===== P6: Target-based file operations (jump host / Docker) =====

export async function listDockerContainers(host: DockerHostRef): Promise<ContainerInfo[]> {
  return await invoke<ContainerInfo[]>('list_docker_containers', { host })
}

export async function listDockerImages(host: DockerHostRef): Promise<ImageInfo[]> {
  return await invoke<ImageInfo[]>('list_docker_images', { host })
}

export async function removeDockerImage(host: DockerHostRef, imageRef: string): Promise<void> {
  return await invoke('remove_docker_image', { host, imageRef })
}

/**
 * Save one image as a tar on this machine (`docker save`, streamed straight to
 * `targetPath`). A jump-host daemon streams over SSH, so the file is always
 * local whichever host answers.
 */
export async function exportDockerImage(
  host: DockerHostRef,
  imageRef: string,
  targetPath: string,
): Promise<void> {
  return await invoke('export_docker_image', { host, imageRef, targetPath })
}

/**
 * Write the tar on the daemon host itself (`docker save -o <path>`). Nothing is
 * transferred, so this is the fast path when the image may stay on the server.
 */
export async function exportDockerImageToHost(
  host: DockerHostRef,
  imageRef: string,
  targetPath: string,
): Promise<void> {
  return await invoke('export_docker_image_to_host', { host, imageRef, targetPath })
}

/**
 * Ask this machine whether it has a Docker CLI and a reachable daemon. `refresh` drops
 * the backend cache — the sidebar's retry affordance after Docker Desktop was started.
 */
export async function probeLocalDocker(refresh = false): Promise<DockerProbe> {
  return await invoke<DockerProbe>('probe_local_docker', { refresh })
}

function isSession(t: TargetRef): t is { kind: 'session'; tabId: number } {
  return t.kind === 'session'
}

/**
 * Filesystem dispatch: `session` targets reuse the optimized tab-based commands
 * (preserving transfer progress / pause / switched-user behaviour); every other
 * target routes to the `target_*` commands which operate via RemoteFs.
 */
export async function fsListFiles(target: TargetRef, path: string): Promise<FileEntry[]> {
  return isSession(target)
    ? listFiles(target.tabId, path)
    : invoke<FileEntry[]>('target_list_files', { target, path })
}

export async function fsDownloadFile(
  target: TargetRef,
  remotePath: string,
  localPath: string,
): Promise<boolean> {
  return isSession(target)
    ? downloadFile(target.tabId, remotePath, localPath)
    : invoke<boolean>('target_download_file', { target, remotePath, localPath })
}

export async function fsDownloadDirectory(
  target: TargetRef,
  remoteDir: string,
  localDir: string,
): Promise<DirDownloadSummary> {
  return isSession(target)
    ? invoke<DirDownloadSummary>('download_directory', { tabId: target.tabId, remoteDir, localDir })
    : invoke<DirDownloadSummary>('target_download_directory', { target, remoteDir, localDir })
}

export async function fsUploadFile(
  target: TargetRef,
  localPath: string,
  remotePath: string,
): Promise<boolean> {
  return isSession(target)
    ? uploadFile(target.tabId, localPath, remotePath)
    : invoke<boolean>('target_upload_file', { target, localPath, remotePath })
}

/// Upload a local directory (or single file) into a remote directory. The Rust
/// side scans the local tree once with walkdir and streams every file over a
/// shared SFTP connection — no per-chunk IPC from the frontend.
export async function fsUploadLocalDir(
  target: TargetRef,
  localDir: string,
  remoteDir: string,
): Promise<DirUploadSummary> {
  return isSession(target)
    ? invoke<DirUploadSummary>('upload_local_dir', {
        tabId: target.tabId,
        localDir,
        remoteDir,
      })
    : invoke<DirUploadSummary>('target_upload_local_dir', { target, localDir, remoteDir })
}

export async function fsUploadFileBytes(
  target: TargetRef,
  remotePath: string,
  fileData: number[],
): Promise<boolean> {
  return isSession(target)
    ? uploadFileBytes(target.tabId, remotePath, fileData)
    : invoke<boolean>('target_upload_file_bytes', { target, remotePath, fileData })
}

/**
 * Returns the list of local file paths copied to the system clipboard
 * (Windows: files copied with Ctrl+C in Explorer). Used by the file panel's
 * "Paste" context-menu action.
 */
export async function getClipboardFiles(): Promise<string[]> {
  return invoke<string[]>('get_clipboard_files')
}

/**
 * Returns local drive letters ("C:/", "D:/", ...) for the file panel's
 * location dropdown when browsing the local machine (Windows only).
 */
export async function listLocalDrives(): Promise<string[]> {
  return invoke<string[]>('list_local_drives')
}

export async function fsFileExists(target: TargetRef, path: string): Promise<boolean> {
  return isSession(target)
    ? fileExists(target.tabId, path)
    : invoke<boolean>('target_file_exists', { target, path })
}

export async function fsCreateDirectory(target: TargetRef, path: string): Promise<boolean> {
  return isSession(target)
    ? createDirectory(target.tabId, path)
    : invoke<boolean>('target_create_directory', { target, path })
}

export async function fsRenameFile(
  target: TargetRef,
  oldPath: string,
  newPath: string,
): Promise<boolean> {
  return isSession(target)
    ? renameFile(target.tabId, oldPath, newPath)
    : invoke<boolean>('target_rename_file', { target, oldPath, newPath })
}

export async function fsChmod(target: TargetRef, path: string, mode: number): Promise<boolean> {
  return isSession(target)
    ? invoke<boolean>('chmod_file', { tabId: target.tabId, path, mode })
    : invoke<boolean>('target_chmod_file', { target, path, mode })
}

export async function fsDeleteFile(
  target: TargetRef,
  path: string,
  isDir: boolean,
): Promise<boolean> {
  return isSession(target)
    ? deleteFile(target.tabId, path, isDir)
    : invoke<boolean>('target_delete_file', { target, path, isDir })
}

/** Remote-internal copy: copy `src` (file or dir) into `destDir` on the same target.
 *  `destName` is the final basename; if it clashes with an existing entry the
 *  backend refuses to overwrite (so the caller can prompt the user to rename). */
export async function fsCopy(
  target: TargetRef,
  src: string,
  destDir: string,
  destName?: string,
): Promise<void> {
  return invoke<void>('target_copy_file', {
    target,
    src,
    destDir,
    destName: destName ?? null,
  })
}

/** Whether a file/folder exists at `path` on the target (remote-internal). */
export async function fsPathExists(target: TargetRef, path: string): Promise<boolean> {
  return fsFileExists(target, path)
}

export async function fsReadFileContent(
  target: TargetRef,
  path: string,
  options?: { maxSize?: number; encoding?: string },
): Promise<FileContent> {
  return isSession(target)
    ? readFileContent(target.tabId, path, options)
    : invoke<FileContent>('target_read_file', {
        target,
        path,
        maxSize: options?.maxSize,
        encoding: options?.encoding,
      })
}

// ===== App Version =====

export async function getAppVersion(): Promise<import('./types').AppVersion> {
  return await invoke<import('./types').AppVersion>('get_app_version')
}

// ===== Config Directory =====

/** Opens the app config directory in the system file manager. */
export async function openConfigDir(): Promise<void> {
  return await invoke<void>('open_config_dir')
}

// ===== Host Analysis =====

export async function analyzeHost(tabId: number): Promise<import('./types').HostAnalysis> {
  return await invoke<import('./types').HostAnalysis>('analyze_host', { tabId })
}

export async function commandHelp(tabId: number, command: string): Promise<string> {
  return await invoke<string>('command_help', { tabId, command })
}

export async function analyzeDockerContainer(
  host: DockerHostRef,
  containerName: string,
): Promise<import('./types').DockerAnalysis> {
  return await invoke<import('./types').DockerAnalysis>('analyze_docker_container', {
    host,
    containerName,
  })
}

export async function dockerContainerLogs(
  host: DockerHostRef,
  containerName: string,
  tailLines?: number,
): Promise<string> {
  return await invoke<string>('docker_container_logs', { host, containerName, tailLines })
}

/** Restart a Docker container, on the jump host or this machine. */
export async function restartDockerContainer(
  host: DockerHostRef,
  containerName: string,
): Promise<void> {
  return await invoke('restart_docker_container', { host, containerName })
}

/** Stop a running Docker container. */
export async function stopDockerContainer(
  host: DockerHostRef,
  containerName: string,
): Promise<void> {
  return await invoke('stop_docker_container', { host, containerName })
}

/** Start a stopped Docker container. */
export async function startDockerContainer(
  host: DockerHostRef,
  containerName: string,
): Promise<void> {
  return await invoke('start_docker_container', { host, containerName })
}

/** Remove a stopped Docker container. */
export async function removeDockerContainer(
  host: DockerHostRef,
  containerName: string,
): Promise<void> {
  return await invoke('remove_docker_container', { host, containerName })
}

export async function dockerLogsStreamStart(
  host: DockerHostRef,
  containerName: string,
  tailLines?: number,
): Promise<string> {
  return await invoke<string>('docker_logs_stream_start', { host, containerName, tailLines })
}

export async function pollDockerLogs(streamId: string): Promise<string[]> {
  return await invoke<string[]>('poll_docker_logs', { streamId })
}

export async function stopDockerLogsStream(streamId: string): Promise<boolean> {
  return await invoke<boolean>('stop_docker_logs_stream', { streamId })
}

export async function fsWriteFileContent(
  target: TargetRef,
  path: string,
  content: string,
  encoding?: string,
): Promise<boolean> {
  return isSession(target)
    ? writeFileContent(target.tabId, path, content, encoding)
    : invoke<boolean>('target_write_file', { target, path, content, encoding })
}

// ===== AI Chat =====

import type { AiConfig, AiMessage } from './types'

export async function loadAiConfig(): Promise<AiConfig> {
  return await invoke<AiConfig>('load_ai_config')
}

export async function saveAiConfig(config: AiConfig): Promise<void> {
  await invoke('save_ai_config', { config })
}

export async function encryptApiKey(key: string): Promise<string> {
  return await invoke<string>('encrypt_api_key', { key })
}

export async function decryptApiKey(encrypted: string): Promise<string> {
  return await invoke<string>('decrypt_api_key', { encrypted })
}

export async function listAiModels(apiKeyEnc: string, endpoint: string): Promise<string[]> {
  return await invoke<string[]>('list_ai_models', { apiKeyEnc, endpoint })
}

export async function aiChat(messages: AiMessage[]): Promise<string> {
  return await invoke<string>('ai_chat', { messages })
}

export async function startAiChatStream(messages: AiMessage[]): Promise<string> {
  return await invoke<string>('start_ai_chat_stream', { messages })
}

export async function pollAiChunks(chatId: string): Promise<AiPollResult | null> {
  return await invoke<AiPollResult | null>('poll_ai_chunks', { chatId })
}

export async function cancelAiChat(chatId: string): Promise<void> {
  return await invoke<void>('cancel_ai_chat', { chatId })
}

export async function startAiAgent(
  messages: AiMessage[],
  /** The shell tab this conversation is bound to; `null` for the global chat,
   *  which the backend then keeps away from every shell tool. */
  tabId?: number | null,
  profile?: AiEndpointProfile,
  aiMode?: string,
  maxAgentRounds?: number,
  toolCallFormat?: 'flat' | 'nested',
): Promise<string> {
  return await invoke<string>('start_ai_agent', {
    messages,
    tabId: tabId ?? null,
    profile: profile ?? null,
    aiMode: aiMode ?? 'command',
    maxAgentRounds: maxAgentRounds ?? 12,
    toolCallFormat: toolCallFormat ?? null,
  })
}

export async function confirmAiTool(
  chatId: string,
  approved: boolean,
  aiMode?: string,
  maxAgentRounds?: number,
): Promise<void> {
  return await invoke<void>('confirm_ai_tool', {
    chatId,
    approved,
    aiMode: aiMode ?? 'command',
    maxAgentRounds: maxAgentRounds ?? 12,
  })
}

/**
 * Resolve a pending frontend UI-tool request (the AI appearance/settings bridge).
 * `result` must be a JSON string; the Rust side drops unknown/late ids silently.
 */
export async function aiUiToolResult(id: number, result: string): Promise<void> {
  return await invoke<void>('ai_ui_tool_result', { id, result })
}

// ===== AI conversation persistence =====

import type { AiSession, AiSessionRebuildSummary, AiSessionSave, AiSessionSummary } from './types'

export async function listAiSessions(connectionId?: string | null): Promise<AiSessionSummary[]> {
  return await invoke<AiSessionSummary[]>('list_ai_sessions', {
    connectionId: connectionId ?? null,
  })
}

export async function loadAiSession(id: string): Promise<AiSession | null> {
  return await invoke<AiSession | null>('load_ai_session', { id })
}

export async function saveAiSession(session: AiSessionSave): Promise<AiSessionSummary> {
  return await invoke<AiSessionSummary>('save_ai_session', { session })
}

export async function deleteAiSession(id: string): Promise<boolean> {
  return await invoke<boolean>('delete_ai_session', { id })
}

export async function renameAiSession(id: string, title: string): Promise<boolean> {
  return await invoke<boolean>('rename_ai_session', { id, title })
}

export async function pinAiSession(id: string, pinned: boolean): Promise<boolean> {
  return await invoke<boolean>('pin_ai_session', { id, pinned })
}

export async function writeTextFile(path: string, content: string): Promise<void> {
  return await invoke<void>('write_text_file', { path, content })
}

export async function rebuildAiSessions(): Promise<AiSessionRebuildSummary> {
  return await invoke<AiSessionRebuildSummary>('rebuild_ai_sessions')
}

// ===== Kubernetes panel =====

/** kubeconfig contexts on the selected host, current one flagged. */
export async function k8sListContexts(host: K8sHostRef): Promise<K8sContext[]> {
  return await invoke<K8sContext[]>('k8s_list_contexts', { host })
}

export async function k8sListNamespaces(
  host: K8sHostRef,
  context?: string | null,
): Promise<K8sNamespace[]> {
  return await invoke<K8sNamespace[]>('k8s_list_namespaces', { host, context: context ?? null })
}

/** `namespace` of `null` / `'*'` means all namespaces (`kubectl -A`). */
export async function k8sListResources(
  host: K8sHostRef,
  context: string | null | undefined,
  namespace: string | null | undefined,
  kind: string,
): Promise<K8sResource[]> {
  return await invoke<K8sResource[]>('k8s_list_resources', {
    host,
    context: context ?? null,
    namespace: namespace ?? null,
    kind,
  })
}

/** Client + server versions for the selected context (`kubectl version -o json`). */
export async function k8sServerVersion(
  host: K8sHostRef,
  context?: string | null,
): Promise<K8sVersionInfo> {
  return await invoke<K8sVersionInfo>('k8s_server_version', { host, context: context ?? null })
}

export async function k8sResourceYaml(
  host: K8sHostRef,
  context: string | null | undefined,
  namespace: string | null | undefined,
  kind: string,
  name: string,
): Promise<string> {
  return await invoke<string>('k8s_resource_yaml', {
    host,
    context: context ?? null,
    namespace: namespace ?? null,
    kind,
    name,
  })
}

export async function k8sPodLogs(
  host: K8sHostRef,
  context: string | null | undefined,
  namespace: string | null | undefined,
  pod: string,
  container?: string | null,
  tailLines?: number,
): Promise<string> {
  return await invoke<string>('k8s_pod_logs', {
    host,
    context: context ?? null,
    namespace: namespace ?? null,
    pod,
    container: container ?? null,
    tailLines,
  })
}

export async function k8sDeleteResource(
  host: K8sHostRef,
  context: string | null | undefined,
  namespace: string | null | undefined,
  kind: string,
  name: string,
): Promise<void> {
  return await invoke('k8s_delete_resource', {
    host,
    context: context ?? null,
    namespace: namespace ?? null,
    kind,
    name,
  })
}

export async function k8sScaleResource(
  host: K8sHostRef,
  context: string | null | undefined,
  namespace: string | null | undefined,
  kind: string,
  name: string,
  replicas: number,
): Promise<string> {
  return await invoke<string>('k8s_scale_resource', {
    host,
    context: context ?? null,
    namespace: namespace ?? null,
    kind,
    name,
    replicas,
  })
}

export async function k8sRestartWorkload(
  host: K8sHostRef,
  context: string | null | undefined,
  namespace: string | null | undefined,
  kind: string,
  name: string,
): Promise<string> {
  return await invoke<string>('k8s_restart_workload', {
    host,
    context: context ?? null,
    namespace: namespace ?? null,
    kind,
    name,
  })
}

export async function k8sStopWorkload(
  host: K8sHostRef,
  context: string | null | undefined,
  namespace: string | null | undefined,
  kind: string,
  name: string,
): Promise<string> {
  return await invoke<string>('k8s_stop_workload', {
    host,
    context: context ?? null,
    namespace: namespace ?? null,
    kind,
    name,
  })
}

export async function k8sStartWorkload(
  host: K8sHostRef,
  context: string | null | undefined,
  namespace: string | null | undefined,
  kind: string,
  name: string,
): Promise<string> {
  return await invoke<string>('k8s_start_workload', {
    host,
    context: context ?? null,
    namespace: namespace ?? null,
    kind,
    name,
  })
}

export async function k8sApplyYaml(
  host: K8sHostRef,
  context: string | null | undefined,
  namespace: string | null | undefined,
  yaml: string,
): Promise<string> {
  return await invoke<string>('k8s_apply_yaml', {
    host,
    context: context ?? null,
    namespace: namespace ?? null,
    yaml,
  })
}

/**
 * The first shell the pod's image actually has (`/bin/sh`, then bash and its usual
 * paths). `null` means the image has none — distroless / scratch — and only
 * `kubectl debug` can open a prompt; `kubectl`-level failures reject instead.
 */
export async function k8sPodShell(host: K8sHostRef, exec: K8sExecTarget): Promise<string | null> {
  return await invoke<string | null>('k8s_pod_shell', {
    host,
    context: exec.context ?? null,
    namespace: exec.namespace,
    pod: exec.pod,
    container: exec.container ?? null,
  })
}

/** The line an SSH pane types to enter a pod's shell (`postConnectCmd`). */
export async function k8sPodExecCommand(
  exec: K8sExecTarget,
  shell?: string | null,
): Promise<string> {
  return await invoke<string>('k8s_pod_exec_command', {
    context: exec.context ?? null,
    namespace: exec.namespace,
    pod: exec.pod,
    container: exec.container ?? null,
    shell: shell ?? exec.shell ?? null,
  })
}

/** The line an SSH pane types to attach an ephemeral `kubectl debug` container. */
export async function k8sPodDebugCommand(exec: K8sExecTarget): Promise<string> {
  return await invoke<string>('k8s_pod_debug_command', {
    context: exec.context ?? null,
    namespace: exec.namespace,
    pod: exec.pod,
    container: exec.container ?? null,
  })
}

/** Start a local PTY running `kubectl exec -it` into the pod (local host only). */
export async function openLocalKubectlShell(
  tabId: number,
  exec: K8sExecTarget,
  reuseExisting: boolean = true,
  cols?: number,
  rows?: number,
): Promise<void> {
  return await invoke('open_local_kubectl_shell', {
    tabId,
    context: exec.context ?? null,
    namespace: exec.namespace,
    pod: exec.pod,
    container: exec.container ?? null,
    shell: exec.shell ?? null,
    reuseExisting,
    cols: cols ?? 0,
    rows: rows ?? 0,
  })
}

/** Start a local PTY running `kubectl debug -it` into an ephemeral container. */
export async function openLocalKubectlDebugShell(
  tabId: number,
  exec: K8sExecTarget,
  reuseExisting: boolean = true,
  cols?: number,
  rows?: number,
): Promise<void> {
  return await invoke('open_local_kubectl_debug_shell', {
    tabId,
    context: exec.context ?? null,
    namespace: exec.namespace,
    pod: exec.pod,
    container: exec.container ?? null,
    reuseExisting,
    cols: cols ?? 0,
    rows: rows ?? 0,
  })
}

/**
 * Start `kubectl port-forward <target> <localPort>:<remotePort>`. A jump-host forward
 * is two hops: kubectl binds the port there and an SSH tunnel carries it here, so the
 * same port number means the same thing on both ends.
 */
export async function k8sPortForwardStart(
  host: K8sHostRef,
  context: string | null,
  namespace: string,
  target: string,
  localPort: number,
  remotePort: string,
  allInterfaces: boolean,
): Promise<number> {
  return await invoke<number>('k8s_port_forward_start', {
    host,
    context,
    namespace,
    target,
    localPort,
    remotePort,
    allInterfaces,
  })
}

/** Every forward started this session, running or recently exited. */
export async function k8sListPortForwards(): Promise<K8sPortForward[]> {
  return await invoke<K8sPortForward[]>('k8s_list_port_forwards')
}

/** Stop a forward (and its tunnel), or drop a row whose process already exited. */
export async function k8sStopPortForward(id: number): Promise<void> {
  return await invoke('k8s_stop_port_forward', { id })
}

/**
 * Open a live `kubectl logs -f`. The viewer drains it with `pollK8sLogs`, the same
 * read-don't-stream arrangement as the Docker log viewer and the terminal.
 */
export async function k8sLogsStreamStart(
  host: K8sHostRef,
  context: string | null,
  namespace: string | null,
  pod: string,
  container?: string | null,
  tailLines?: number,
): Promise<string> {
  return await invoke<string>('k8s_logs_stream_start', {
    host,
    context,
    namespace: namespace ?? null,
    pod,
    container: container ?? null,
    tailLines,
  })
}

export async function pollK8sLogs(streamId: string): Promise<K8sLogPoll> {
  return await invoke<K8sLogPoll>('poll_k8s_logs', { streamId })
}

export async function stopK8sLogsStream(streamId: string): Promise<boolean> {
  return await invoke<boolean>('stop_k8s_logs_stream', { streamId })
}

/** Saved port-forward rules, kept in the data directory across sessions. */
export async function k8sListForwardRules(): Promise<K8sForwardRule[]> {
  return await invoke<K8sForwardRule[]>('list_k8s_forward_rules')
}

/** Add or replace one rule; the answer is the new list, so no re-read is needed. */
export async function k8sSaveForwardRule(rule: K8sForwardRule): Promise<K8sForwardRule[]> {
  return await invoke<K8sForwardRule[]>('save_k8s_forward_rule', { rule })
}

export async function k8sDeleteForwardRule(id: string): Promise<K8sForwardRule[]> {
  return await invoke<K8sForwardRule[]>('delete_k8s_forward_rule', { id })
}

// ===== Helm =====

/** Whether this host has helm, so the panel can say that instead of a CLI error. */
export async function helmProbe(host: K8sHostRef): Promise<HelmProbe> {
  return await invoke<HelmProbe>('helm_probe', { host })
}

/** Releases in one namespace, or across all of them when `namespace` is `'*'`. */
export async function helmListReleases(
  host: K8sHostRef,
  context: string | null,
  namespace: string | null,
): Promise<HelmRelease[]> {
  return await invoke<HelmRelease[]>('helm_list_releases', {
    host,
    context,
    namespace: namespace && namespace !== '*' ? namespace : null,
  })
}

/** The values a release was installed with; `all` includes the chart's defaults. */
export async function helmReleaseValues(
  host: K8sHostRef,
  context: string | null,
  namespace: string | null,
  release: string,
  all: boolean,
): Promise<string> {
  return await invoke<string>('helm_release_values', {
    host,
    context,
    namespace,
    release,
    all,
  })
}

export async function helmReleaseHistory(
  host: K8sHostRef,
  context: string | null,
  namespace: string | null,
  release: string,
): Promise<HelmRevision[]> {
  return await invoke<HelmRevision[]>('helm_release_history', { host, context, namespace, release })
}

export async function helmRollback(
  host: K8sHostRef,
  context: string | null,
  namespace: string | null,
  release: string,
  revision?: number | null,
): Promise<string> {
  return await invoke<string>('helm_rollback', { host, context, namespace, release, revision })
}

export async function helmUninstall(
  host: K8sHostRef,
  context: string | null,
  namespace: string | null,
  release: string,
): Promise<string> {
  return await invoke<string>('helm_uninstall', { host, context, namespace, release })
}

/** `helm upgrade --install`: the one verb that both installs and upgrades. */
export async function helmUpgradeInstall(
  host: K8sHostRef,
  context: string | null,
  namespace: string,
  args: {
    release: string
    chart: string
    version?: string | null
    values?: string | null
    wait?: boolean
    createNamespace?: boolean
  },
): Promise<string> {
  return await invoke<string>('helm_upgrade_install', {
    host,
    context,
    namespace,
    release: args.release,
    chart: args.chart,
    version: args.version ?? null,
    values: args.values ?? null,
    wait: args.wait ?? false,
    createNamespace: args.createNamespace ?? false,
  })
}

// ===== Git panel =====

/** Whether the host has git. Never throws: "not installed" is a reported state. */
export async function gitProbe(host: GitHostRef, bin: string | null): Promise<GitProbe> {
  return await invoke<GitProbe>('git_probe', { host, bin })
}

/** `rev-parse` in `path`; a folder that is not a repository rejects with `git_not_repo`. */
export async function gitRepoInfo(host: GitHostRef, path: string): Promise<GitRepoInfo> {
  return await invoke<GitRepoInfo>('git_repo_info', { host, path })
}

export async function gitStatus(host: GitHostRef, root: string): Promise<GitStatus> {
  return await invoke<GitStatus>('git_status', { host, root })
}

/** `scope` is `unstaged` / `staged` / `commit`; `path` of null means the whole diff. */
export async function gitDiff(
  host: GitHostRef,
  root: string,
  path: string | null,
  scope: 'unstaged' | 'staged' | 'commit',
  oid?: string | null,
): Promise<GitDiff> {
  return await invoke<GitDiff>('git_diff', {
    host,
    root,
    path,
    scope,
    oid: oid ?? null,
  })
}

export async function gitLog(
  host: GitHostRef,
  root: string,
  limit: number,
  skip: number,
): Promise<GitLogPage> {
  return await invoke<GitLogPage>('git_log', { host, root, limit, skip })
}

export async function gitCommitFiles(
  host: GitHostRef,
  root: string,
  oid: string,
): Promise<GitCommitFile[]> {
  return await invoke<GitCommitFile[]>('git_commit_files', { host, root, oid })
}

export async function gitBranches(host: GitHostRef, root: string): Promise<GitBranch[]> {
  return await invoke<GitBranch[]>('git_branches', { host, root })
}

export async function gitRemotes(host: GitHostRef, root: string): Promise<GitRemote[]> {
  return await invoke<GitRemote[]>('git_remotes', { host, root })
}

export async function gitStage(
  host: GitHostRef,
  root: string,
  paths: string[],
): Promise<GitStatus> {
  return await invoke<GitStatus>('git_stage', { host, root, paths })
}

export async function gitUnstage(
  host: GitHostRef,
  root: string,
  paths: string[],
): Promise<GitStatus> {
  return await invoke<GitStatus>('git_unstage', { host, root, paths })
}

/** Discard tracked (restore) and untracked (clean -f) paths; the fresh status comes back. */
export async function gitDiscard(
  host: GitHostRef,
  root: string,
  paths: string[],
): Promise<GitStatus> {
  return await invoke<GitStatus>('git_discard', { host, root, paths })
}

export async function gitCommit(
  host: GitHostRef,
  root: string,
  message: string,
  amend: boolean,
): Promise<GitCommitResult> {
  return await invoke<GitCommitResult>('git_commit', { host, root, message, amend })
}

export async function gitBranchCreate(
  host: GitHostRef,
  root: string,
  name: string,
  startPoint: string | null,
  checkout: boolean,
): Promise<GitStatus> {
  return await invoke<GitStatus>('git_branch_create', {
    host,
    root,
    name,
    startPoint,
    checkout,
  })
}

export async function gitBranchSwitch(
  host: GitHostRef,
  root: string,
  name: string,
): Promise<GitStatus> {
  return await invoke<GitStatus>('git_branch_switch', { host, root, name })
}

export async function gitBranchDelete(
  host: GitHostRef,
  root: string,
  name: string,
  force: boolean,
): Promise<GitBranch[]> {
  return await invoke<GitBranch[]>('git_branch_delete', { host, root, name, force })
}

/** Abort an in-progress `merge` / `rebase` / `cherry-pick` / `revert`. */
export async function gitAbort(
  host: GitHostRef,
  root: string,
  operation: 'merge' | 'rebase' | 'cherry-pick' | 'revert',
): Promise<GitStatus> {
  return await invoke<GitStatus>('git_abort', { host, root, operation })
}

export async function gitInit(host: GitHostRef, path: string): Promise<GitRepoInfo> {
  return await invoke<GitRepoInfo>('git_init', { host, path })
}

/** Progress arrives as `git-progress` events filtered by `opId`. */
export async function gitFetch(
  host: GitHostRef,
  root: string,
  remote: string | null,
  opId: string,
): Promise<GitNetworkResult> {
  return await invoke<GitNetworkResult>('git_fetch', { host, root, remote, opId })
}

/** Fixed `--ff-only`; a divergence rejects with `git_not_fast_forward`. */
export async function gitPull(
  host: GitHostRef,
  root: string,
  remote: string | null,
  branch: string | null,
  opId: string,
): Promise<GitNetworkResult> {
  return await invoke<GitNetworkResult>('git_pull', { host, root, remote, branch, opId })
}

/** `force` maps to `--force-with-lease`; the panel always confirms it first. */
export async function gitPush(
  host: GitHostRef,
  root: string,
  remote: string | null,
  branch: string | null,
  force: boolean,
  opId: string,
): Promise<GitNetworkResult> {
  return await invoke<GitNetworkResult>('git_push', {
    host,
    root,
    remote,
    branch,
    force,
    opId,
  })
}

/** Repositories found under `path` (depth- and time-limited, P3). */
export async function gitScanRepos(
  host: GitHostRef,
  path: string,
  depth: number,
): Promise<string[]> {
  return await invoke<string[]>('git_scan_repos', { host, path, depth })
}

/** Append paths to `.git/info/exclude` (local ignore, never the tracked `.gitignore`). */
export async function gitLocalIgnore(
  host: GitHostRef,
  root: string,
  paths: string[],
): Promise<void> {
  await invoke('git_local_ignore', { host, root, paths })
}

/**
 * The staged summary and patch, for the AI commit-message prompt.
 *
 * The backend does not talk to a model here: the panel sends this to `aiChat`, so
 * the feature uses whatever endpoint the user already configured.
 */
export async function gitStagedContext(host: GitHostRef, root: string): Promise<GitStagedContext> {
  return await invoke<GitStagedContext>('git_staged_context', { host, root })
}

export async function gitBlame(
  host: GitHostRef,
  root: string,
  path: string,
  oid: string | null,
): Promise<GitBlameLine[]> {
  return await invoke<GitBlameLine[]>('git_blame', { host, root, path, oid })
}

export async function gitCancel(opId: string): Promise<void> {
  await invoke('git_cancel', { opId })
}

/** Unmerged paths plus the in-progress operation, if any. */
export async function gitConflicts(host: GitHostRef, root: string): Promise<GitConflicts> {
  return await invoke<GitConflicts>('git_conflicts', { host, root })
}

/** The base / ours / theirs text of one unmerged path (merge view). */
export async function gitConflictFile(
  host: GitHostRef,
  root: string,
  path: string,
): Promise<GitConflictStages> {
  return await invoke<GitConflictStages>('git_conflict_file', { host, root, path })
}

/** `ours` / `theirs` take that side; `resolved` re-adds after a manual edit. */
export async function gitResolve(
  host: GitHostRef,
  root: string,
  path: string,
  resolution: 'ours' | 'theirs' | 'resolved',
): Promise<GitStatus> {
  return await invoke<GitStatus>('git_resolve', { host, root, path, resolution })
}

export async function gitRemoteAdd(
  host: GitHostRef,
  root: string,
  name: string,
  url: string,
): Promise<GitRemote[]> {
  return await invoke<GitRemote[]>('git_remote_add', { host, root, name, url })
}

export async function gitRemoteRemove(
  host: GitHostRef,
  root: string,
  name: string,
): Promise<GitRemote[]> {
  return await invoke<GitRemote[]>('git_remote_remove', { host, root, name })
}

export async function gitStashList(host: GitHostRef, root: string): Promise<GitStash[]> {
  return await invoke<GitStash[]>('git_stash_list', { host, root })
}

export async function gitStashPush(
  host: GitHostRef,
  root: string,
  message: string | null,
  includeUntracked: boolean,
): Promise<GitStash[]> {
  return await invoke<GitStash[]>('git_stash_push', {
    host,
    root,
    message,
    includeUntracked,
  })
}

/** `pop` applies + drops, `apply` keeps the entry, `drop` discards it. */
export async function gitStashEntry(
  host: GitHostRef,
  root: string,
  index: number,
  action: 'pop' | 'apply' | 'drop',
): Promise<GitStash[]> {
  return await invoke<GitStash[]>('git_stash_entry', { host, root, index, action })
}

/** Clone with `--progress`; the returned info opens the new repository. */
export async function gitClone(
  host: GitHostRef,
  url: string,
  dest: string,
  opId: string,
): Promise<GitRepoInfo> {
  return await invoke<GitRepoInfo>('git_clone', { host, url, dest, opId })
}
