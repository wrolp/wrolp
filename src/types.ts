export interface ConnectionConfig {
  id: string
  name: string
  host: string
  port: number
  username: string
  password?: string
  keyPath?: string
  passphrase?: string
  description?: string
  /** Directory the terminal starts in after connecting (also the directory the
   *  file panel opens to). Sent as `cd <dir>` once the shell is ready. */
  startupDir?: string
  group?: string
  /** Workspace this connection belongs to (set by backend on save). */
  workspaceId?: string
  /** Saved SSH tunnel definitions attached to this connection (not started). */
  tunnels?: TunnelConfig[]
  /** Connection kind: "ssh" (default), "serial", "telnet" or "bmc". When not
   *  "ssh", the matching fields below drive the connection instead of SSH. */
  kind?: string
  /** Serial port name (e.g. "COM3" / "/dev/ttyUSB0"). */
  portName?: string
  baudRate?: number
  dataBits?: number
  stopBits?: number
  /** "none" | "odd" | "even" */
  parity?: string
  /** "none" | "software" | "hardware" */
  flowControl?: string
  /** Telnet only: opt-in best-effort auto-login (`login:` / `Password:` prompt
   *  matching). Off unless explicitly enabled — Telnet is plaintext. */
  autoLogin?: boolean
  /** VNC (RFB) authentication mode: "none" | "vnc" | "vencrypt". */
  vncAuthType?: string
  /** VNC/SPICE via tunnel: id of a saved SSH connection that carries the
   *  display traffic inside `direct-tcpip` channels (jump host). */
  vncViaConnectionId?: string
  /** Host to reach from inside the tunnel (default "127.0.0.1" — the display
   *  server usually runs on the jump host itself). */
  vncViaRemoteHost?: string
  /** VNC/SPICE: open the console read-only — keyboard, pointer and paste
   *  actions are dropped in the canvas. */
  vncViewOnly?: boolean
  /** VNC: requested colour depth (32 = BGRA32, 16 = RGB565 to halve the wire
   *  bytes on slow links). */
  vncColorDepth?: number
  /** VNC: ask the server for Continuous Updates (RFB -313). Opt-in because
   *  servers that predate the fence message may drop the connection. */
  vncContinuousUpdates?: boolean
  /** VNC: complete a TLS handshake before the RFB exchange ("VNC over SSL",
   *  e.g. Huawei BMC/KVM consoles). Not the same as VeNCrypt. */
  vncTls?: boolean
  /** SPICE: wrap every channel socket in TLS (point the port at the server's
   *  TLS port). */
  spiceTls?: boolean
  /** SPICE: local directory exposed to the guest as a read-only WebDAV
   *  folder (needs spice-webdavd / the Spice Folder in the guest). */
  spiceSharedFolder?: string
  /** SPICE: image quality / bandwidth trade-off ("quality" = uncompressed,
   *  "balanced" = lossless LZ, "low" = lossy QUIC). Absent = server default. */
  spiceCompression?: string
  /** SPICE: share the host's PC/SC smartcard readers with the guest. */
  spiceSmartcard?: boolean
}

/** SPICE connection parameters sent to `connectSpice`. */
export interface SpiceConfig {
  id: string
  name: string
  host: string
  port: number
  password?: string
  group?: string
  workspaceId?: string
  /** Saved SSH connection id whose tunnel carries every SPICE channel. */
  viaConnectionId?: string
  /** Endpoint as seen from the tunnel's SSH connection (default 127.0.0.1). */
  viaRemoteHost?: string
  /** Wrap each channel socket in TLS before the link handshake. */
  tls?: boolean
  /** Local directory served as a read-only WebDAV folder over the webdav
   *  channel. */
  sharedFolder?: string
  /** Preferred image compression: "quality" | "balanced" | "low". */
  compression?: string
  /** Share the host's PC/SC smartcard readers with the guest. */
  smartcard?: boolean
}

/** A host USB device offered by `spice_usb_list`. */
export interface SpiceUsbDevice {
  bus: number
  address: number
  vendorId: number
  productId: number
  product?: string | null
  manufacturer?: string | null
  serial?: string | null
  /** Windows' own name for a device libusb cannot open to read strings. */
  friendlyName?: string | null
  classCode: number
  subclass: number
  protocol: number
  interfaceClasses?: number[]
  speed: string
}

/** USB redirect status of a SPICE tab. */
export interface SpiceUsbSnapshot {
  available: boolean
  device?: SpiceUsbDevice | null
  error?: string | null
}

/**
 * One frontend input event for a SPICE session.
 *
 * The canvas buffers these for one animation frame and hands the whole batch
 * to `spiceInput` (one IPC per frame instead of one per pointer move), so the
 * order in the array is the order the user produced them.
 */
export type SpiceInputEvent =
  | { kind: 'move'; x: number; y: number }
  | { kind: 'button'; button: number; down: boolean }
  | { kind: 'key'; code: number; down: boolean }
  | { kind: 'text'; text: string }

/** Telnet connection parameters sent to `connectTelnet`. */
export interface TelnetConfig {
  id: string
  name: string
  host: string
  port: number
  username: string
  password?: string
  /** Opt-in best-effort auto-login. */
  autoLogin: boolean
  group?: string
  workspaceId?: string
}

/** BMC (IPMI 2.0 SOL) connection parameters sent to `connectBmc`. */
export interface BmcConfig {
  id: string
  name: string
  host: string
  port: number
  username: string
  password?: string
  group?: string
  workspaceId?: string
}

/** VNC (RFB 3.8) connection parameters sent to `connectVnc`. */
export interface VncConfig {
  id: string
  name: string
  host: string
  port: number
  authType: 'none' | 'vnc' | 'vencrypt' | 'ra2' | 'macos'
  password?: string
  /** RA2 user/password sub-type and the macOS ARD handshake need an account. */
  username?: string
  group?: string
  workspaceId?: string
  /** Saved SSH connection id whose tunnel carries the RFB traffic. */
  viaConnectionId?: string
  /** Endpoint as seen from the tunnel's SSH connection (default 127.0.0.1). */
  viaRemoteHost?: string
  /** Requested pixel depth: 16 = RGB565 (half the wire bytes), 32 = BGRA32. */
  colorDepth?: 16 | 32
  /** Ask the server for Continuous Updates (RFB -313). */
  continuousUpdates?: boolean
  /** Wrap the whole RFB stream in TLS before the version exchange. */
  tls?: boolean
}

/** One decoded frame the VncCanvas consumes from `pollVideo`. */
export interface VncFrame {
  seq: number
  /** Top-left of the transmitted rectangle in framebuffer coordinates. */
  x: number
  y: number
  /** Dimensions of the transmitted rectangle (what `pixelsBase64` holds). */
  width: number
  height: number
  /** Dimensions of the whole framebuffer (the canvas sizes itself to this). */
  frameWidth: number
  frameHeight: number
  /** Base64-encoded RGBA8 pixels (length = width * height * 4 raw bytes). */
  pixelsBase64: string
  /** Present only when the server cursor shape changed since the caller's
   *  last seen sequence. Width/height 0 means "hide the cursor". */
  cursor?: VncCursorFrame
  /** Xinerama screen layout when the server advertises one. */
  screens?: VncScreenRect[]
}

/** One screen from the Xinerama pseudo-encoding, in framebuffer coordinates. */
export interface VncScreenRect {
  x: number
  y: number
  width: number
  height: number
}

/** One VNC cursor shape from the Cursor pseudo-encoding (RFB -239). */
export interface VncCursorFrame {
  seq: number
  hotX: number
  hotY: number
  width: number
  height: number
  /** Base64-encoded RGBA8 pixels (empty for a 0×0 shape). */
  pixelsBase64: string
}

/** A serial (COM) port discovered on the machine, with a device-manager-style
 *  friendly description so the user can pick the right port. */
export interface SerialPortView {
  /** "COM3" / "/dev/ttyUSB0" */
  name: string
  /** Friendly description (manufacturer / product / type) */
  description: string
  /** "usb" | "bluetooth" | "pci" | "unknown" */
  portType?: string
}

/** Serial connection parameters sent to `connectSerial`. */
export interface SerialConfig {
  id: string
  name: string
  portName: string
  baudRate: number
  dataBits: number
  stopBits: number
  /** "none" | "odd" | "even" */
  parity: string
  /** "none" | "software" | "hardware" */
  flowControl: string
  group?: string
  workspaceId?: string
}

/** One probed baud rate returned by `detectSerialBaud`, best-scored first. */
export interface BaudCandidate {
  baudRate: number
  /** 0..1 confidence that this is the device's real rate. */
  score: number
  /** Bytes received during the probe window (0 = the device said nothing). */
  bytes: number
  /** Printable preview of what the device sent (non-printables as '.'). */
  sample: string
}

/** One probed `ip:port` pair returned by `scanNetwork`. */
export interface ScanResult {
  ip: string
  port: number
  /** Whether a TCP connection could be established. */
  open: boolean
  /** Service identified from the first bytes: "ssh" | "telnet" | "vnc" (TCP
   * scan) or "dns" | "ntp" | "snmp" | "tftp" | "mdns" | "ssdp" (UDP scan),
   * else "unknown". */
  service: 'ssh' | 'telnet' | 'vnc' | 'dns' | 'ntp' | 'snmp' | 'tftp' | 'mdns' | 'ssdp' | 'unknown'
  /** First line of the service banner (e.g. "SSH-2.0-OpenSSH_9.6"). */
  banner?: string
  /** Time to establish the TCP connection, in milliseconds. */
  latencyMs?: number
}

/** One probed host returned by `icmpScan`. */
export interface IcmpScanResult {
  ip: string
  /** Whether an echo reply came back within the per-probe timeout. */
  alive: boolean
  /** Echo round-trip time in milliseconds, when the platform reported one. */
  latencyMs?: number
}

/** A saved SSH local-port-forwarding tunnel definition (persisted config). */
export interface TunnelConfig {
  /** Stable id (uuid) used to match a definition to its running tunnel. */
  id: string
  name?: string
  /** Local bind host; defaults to "127.0.0.1". */
  localAddr?: string
  localPort: number
  remoteHost: string
  remotePort: number
}

/** A named workspace grouping connections. */
export interface WorkspaceInfo {
  id: string
  name: string
  createdAt: string
}

export interface SessionSummary {
  id: string
  connectionId: string
  connectionName: string | null
  startedAt: string
  endedAt: string | null
  durationSeconds: number | null
  title: string | null
  eventCount: number
  /** Workspace / group folder breadcrumb (resolved from the events file's
   *  actual location); null for legacy DB-backed sessions. */
  workspaceName: string | null
  groupName: string | null
  /** Absolute path of the recording file when it exists (enables "reveal in
   *  folder"); null when the file is missing or the session is legacy. */
  eventsFile: string | null
}

export interface SessionEventDto {
  seq: number
  timestampMs: number
  direction: 'input' | 'output'
  content: string
}

export interface CommandSetDto {
  id: string
  name: string
  connectionId: string | null
  commands: string[]
  createdAt: string
  updatedAt: string
}

export type CommandParamType = 'text' | 'select'

/** A per-command parameter. `${name}` in the command maps to this definition. */
export interface CommandParam {
  name: string
  type: CommandParamType
  defaultValue: string
  /** `type === 'select'` only: the allowed choices. */
  options: string[]
  description?: string
  /** Checkbox state when the fill dialog opens. `false` => placeholder removed. */
  defaultEnabled: boolean
  /** Non-empty group name: options/params sharing it are mutually exclusive —
   *  checking one in the fill dialog unchecks the others (across options and
   *  params alike). */
  exclusiveGroup?: string
  /** Items switched ON together with this one ("linkage"). Keys are namespaced:
   *  `param:<name>` / `option:<id>`. Directional — pointing at each other makes
   *  a pair; unchecking never cascades back. */
  enables?: string[]
}

/** Value configuration for an option that carries a value. */
export interface CommandOptionValue {
  type: CommandParamType
  options: string[]
  defaultValue: string
}

/**
 * A toggleable literal fragment of a command (`-it`, `--rm`, `--env=${env}`,
 * `-p 8080:80`). Checked = kept in the command; unchecked = the whole fragment
 * is removed. A fragment embedding exactly one `${name}` carries a fillable
 * value, described by `value`.
 */
export interface CommandOption {
  id: string
  /** Exact fragment as it appears in the command text. */
  text: string
  label?: string
  description?: string
  value?: CommandOptionValue
  defaultEnabled: boolean
  /** Non-empty group name: options/params sharing it are mutually exclusive —
   *  checking one in the fill dialog unchecks the others (across options and
   *  params alike). */
  exclusiveGroup?: string
  /** Items switched ON together with this one ("linkage"). Keys are namespaced:
   *  `param:<name>` / `option:<id>`. Directional — pointing at each other makes
   *  a pair; unchecking never cascades back. */
  enables?: string[]
}

/** Single command snippet for the floating command list (sent to the terminal
 *  without executing). */
export interface CommandSnippetDto {
  id: string
  command: string
  alias: string | null
  favorite: boolean
  hidden: boolean
  sortOrder: number
  /** Connection scope; null = general (visible for every connection). */
  connectionId: string | null
  /** User-defined list group label (the "by group" view); null/'' = ungrouped.
   *  Groups have no table of their own — the name set is the labels here plus a
   *  localStorage order list (`wrolp.cmdGroupOrder`). */
  groupName: string | null
  /** Free-form note (may be multi-line): shown in the row's hover tooltip —
   *  alias / command / description, one per line — and matched by the search. */
  description: string | null
  /** Per-command parameters. Empty falls back to the global-variable flow. */
  params: CommandParam[]
  /** Toggleable literal fragments of the command. */
  options: CommandOption[]
  createdAt: string
  updatedAt: string
}

/** One entry of the persisted command history (the terminal pane's 历史
 *  dropdown). Mirrors `db::CommandHistoryDto`, which keeps the newest 1000. */
export interface CommandHistoryEntry {
  command: string
  /** Where it was run: `terminal` / `localShell` / `serial` / `telnet`. */
  tabType: string
  /** Host or local-terminal label; empty when the session has no host. */
  host: string
  usedAtMs: number
  /** How many times this exact command was submitted across sessions. */
  count: number
}

/** One row of the persisted "recently used connections" list behind the welcome
 *  page's host card. Mirrors `db::RecentConnectionDto`. The display fields (name,
 *  address, protocol) come from `ConnectionConfig`, so a renamed host shows its
 *  new details without another read. */
export interface RecentConnectionEntry {
  /** A saved connection's id, or `local:<entryId>` for a local terminal. */
  connectionId: string
  /** Epoch milliseconds of the last connect to this connection. */
  usedAtMs: number
  /** Which list the id resolves against; absent means `connection`. */
  kind?: 'connection' | 'localTerminal'
}

/** One open session in the system tray menu. The menu is native and cannot
 *  read React state, so App pushes this row after every change. */
export interface TrayTabEntry {
  tabId: number
  label: string
  /** Checked in the menu: the session the window is currently showing. */
  active: boolean
}

/** One recently opened row in the system tray menu. `id` is a saved
 *  connection's id, or `local:<entryId>` — the same ids
 *  `listRecentConnections()` returns. */
export interface TrayRecentEntry {
  id: string
  label: string
}

/** Tray menu captions. Translated on this side so the menu follows the app
 *  language (a native menu cannot call `t()` itself). */
export interface TrayMenuLabels {
  show: string
  hide: string
  /** Menu item that hides the tray icon itself (turned back on in Settings). */
  hideTray: string
  quit: string
  sessions: string
  recent: string
  noSessions: string
  noRecent: string
}

/** A single global variable shared by all command-list snippets. Commands
 *  reference it as `${name}`. A non-empty `defaultValue` is substituted
 *  directly at send time; an empty one prompts the user to fill it in. */
export interface GlobalVariable {
  name: string
  defaultValue: string
  description?: string
  createdAt: string
  updatedAt: string
}

export interface AiPromptTemplate {
  id: string
  name: string
  prompt: string
  category: string
  createdAt: string
  updatedAt: string
}

export type AuthType = 'password' | 'key'

/**
 * The device a session reached, as recorded by the backend
 * (`src-tauri/src/host_identity.rs`). Mirrors the `host-identified` event payload.
 *
 * Identity is the machine, not the saved connection: `fingerprint` is the SHA256
 * of the server's host key for SSH, or a `kind:detail` fallback id for the session
 * kinds that have no host key.
 */
export interface DeviceIdentity {
  fingerprint: string
  kind: 'ssh' | 'local' | 'wsl' | 'serial' | 'telnet' | 'bmc' | 'vnc' | 'spice'
  host: string
  port: number
  username: string
  /** First time this device has ever been recorded. */
  isNew: boolean
  /** This connection was previously recorded with a *different* host key. */
  changed: boolean
  /** The key that was on record, when there was one — so a change warning can
   *  show both sides of the comparison. */
  previousFingerprint?: string | null
}

/**
 * One command a device has installed, from the collected index
 * (`src-tauri/src/host_commands.rs`). `sources` is a comma set of `path` /
 * `builtin` / `alias` — a name that is both (shell `cd`, and a `/usr/bin/cd`)
 * arrives as one row with both.
 */
export interface HostCommandDto {
  command: string
  sources: string
}

/** One option extracted from a cached `--help` body (matches `ExtractedFlag`). */
export interface CommandUsageFlag {
  token: string
  description?: string
  takesValue: boolean
  values?: string[]
}

/** A normalized cached `--help` body plus its metadata (`CommandUsageDto`). */
export interface CommandUsageDto {
  hash: string
  command: string
  subcommand: string
  version: string
  synopsis: string
  text: string
  flags: CommandUsageFlag[]
  origin: string
  bytes: number
  fetchedAt: number
  lastUsed: number
}

/** One `(command, subcommand, version)` mapping with its body's parsed flags. */
export interface CommandUsageVersionDto {
  command: string
  subcommand: string
  version: string
  hash: string
  flags: CommandUsageFlag[]
}

/** Payload for `save_command_usage`; the backend normalizes/hashes `rawHelp`. */
export interface SaveCommandUsageInput {
  command: string
  subcommand?: string
  version?: string
  rawHelp: string
  origin?: 'device' | 'local'
  fingerprint?: string
}

export interface TabInfo {
  tabId: number
  connectionId?: string
  connectionName: string
  host: string
  status: 'disconnected' | 'connecting' | 'connected' | 'error' | 'suspect' | 'settings' | 'home'
  errorMessage?: string
  tabType:
    | 'terminal'
    | 'settings'
    | 'dockerLog'
    | 'k8sLog'
    | 'k8sYaml'
    | 'k8sHelmValues'
    | 'k8sHelmHistory'
    | 'localShell'
    | 'serial'
    | 'telnet'
    | 'bmc'
    | 'vnc'
    | 'spice'
    | 'fileEditor'
    | 'home'
  /**
   * Which machine this tab is actually talking to, from the backend's
   * `host-identified` event. Absent until a session has completed a handshake —
   * and absent forever for tabs that never connect (settings, file editors).
   */
  device?: DeviceIdentity
  // When true, this session was created by splitting a tab and is NOT shown as
  // its own entry in the top tab bar — it lives inside its parent workspace's
  // pane layout (see App.tsx `splitTrees`).
  embedded?: boolean
  // dockerLog tab fields
  jumpTabId?: number
  /**
   * Which Docker the log tab reads. Absent means the jump host of `jumpTabId` — the
   * shape every log tab had before the local daemon arrived (P1).
   */
  dockerHost?: DockerHostRef
  containerName?: string
  containerId?: string
  containerImage?: string
  // k8sLog / k8sYaml tab fields
  /**
   * Where kubectl runs for this tab, captured when it opened: the rail's focused
   * host can move to another cluster while the log stream is still reading this one.
   */
  k8sHost?: K8sHostRef
  /** The object the tab was opened for (a pod's logs, a resource's YAML). */
  k8sRef?: K8sTabRef
  /** The Helm release a values / history tab was opened for. */
  k8sHelm?: K8sHelmRef
  // localShell tab fields
  localShellCwd?: string
  localShellType?: string
  // WSL only: the distribution the shell (and its Files panel) targets.
  localShellDistro?: string
  // Id of the sidebar `LocalTerminalEntry` this tab was opened from (so file
  // panel actions can write back to the saved entry). '__default__' for the
  // built-in "open local shell" shortcut, which has no persisted entry.
  localShellEntryId?: string
  // Display name for a local shell tab (from the sidebar Local Terminal entry).
  // Falls back to the cwd when absent.
  localShellName?: string
  // When set, this terminal tab is a shell running inside a Docker container
  // (`docker exec`). The value is the container name.
  dockerContainer?: string
  // When set, this tab is a local PTY running `kubectl exec -it` into a pod.
  // The SSH equivalent is carried by `postConnectCmd` instead.
  kubectlExec?: K8sExecTarget
  // Overrides the tab-bar label for a shell opened for one object (a pod's
  // `kubectl exec`), so it is not numbered like a second tab of the connection.
  commandLabel?: string
  // Command sent automatically each time this tab (re)connects. Used by the
  // docker-shell pane so floating/restoring the pane — which triggers a fresh
  // SSH connect — re-enters the container instead of showing the host shell.
  postConnectCmd?: string
  // fileEditor tab field. Key into App's `editorTabs` list, which holds the file
  // itself (path, content, dirty state). The tab is the *entry in the tab bar*;
  // the EditorTab is what it edits, and closing one closes the other.
  editorKey?: string
}

export interface TerminalOutput {
  tabId: number
  data: string
  title: string
}

export interface TerminalError {
  tabId: number
  error: string
}

export interface FileEntry {
  name: string
  path: string
  isDir: boolean
  size: number
  mode: string
  modified: string
}

/** Summary returned by `download_directory` / `target_download_directory`. */
export interface DirDownloadSummary {
  totalFiles: number
  doneFiles: number
  totalBytes: number
  doneBytes: number
  skipped: number
}

/** Summary returned by `upload_local_dir` / `target_upload_local_dir`. */
export interface DirUploadSummary {
  totalFiles: number
  doneFiles: number
  totalBytes: number
  doneBytes: number
  skipped: number
}

/** An active SSH port-forwarding tunnel (`ssh -L`), carried by a connected tab. */
export interface TunnelInfo {
  id: number
  tabId: number
  connectionId: string | null
  /** Saved tunnel-definition id this tunnel was started from (if any). */
  configId?: string | null
  localAddr: string
  remoteHost: string
  remotePort: number
  name: string | null
  bytes: number
  active: boolean
}

/** Arguments for starting a new tunnel. */
export interface StartTunnelArgs {
  tabId: number
  connectionId?: string | null
  configId?: string
  localAddr?: string
  localPort: number
  remoteHost: string
  remotePort: number
  name?: string
}

export interface FileContent {
  path: string
  content: string
  size: number
  mode: string
  isBinary: boolean
  isTooLarge: boolean
  /** Charset used to decode the file, e.g. "utf-8" or "gbk". */
  encoding: string
  /** True when the file was not valid UTF-8 and must be re-saved with `encoding`. */
  needsEncoding: boolean
  /** For binary files only: raw bytes as Base64 for hex viewing. */
  hexBase64?: string
  /** For image files only: MIME type (e.g. "image/png") for direct preview. */
  imageMime?: string
}

// ===== P6: Jump host / Docker targets =====

/** Credentials for a secondary target (independent of the jump host). */
export interface TargetAuth {
  username: string
  password?: string
  keyPath?: string
  passphrase?: string
}

/**
 * Identifies which remote filesystem a file operation acts upon.
 * Serialized with a `kind` tag to match the Rust `TargetRef` enum.
 */
export type TargetRef =
  | { kind: 'session'; tabId: number }
  | { kind: 'jumpRemote'; jumpTabId: number; host: string; port: number; auth: TargetAuth }
  | { kind: 'docker'; jumpTabId: number; container: string; user?: string }
  | { kind: 'dockerLocal'; container: string; user?: string }
  | { kind: 'dockerSsh'; jumpTabId: number; host: string; port: number; auth: TargetAuth }
  | { kind: 'local'; tabId: number }
  | { kind: 'wsl'; tabId: number; distro?: string }
  | { kind: 'ftp'; tabId: number }
  | {
      kind: 'k8sPod'
      host: K8sHostRef
      context?: string | null
      namespace: string
      pod: string
      container?: string | null
    }

/** A Docker container discovered via `docker ps` on a connected (jump) host. */
export interface ContainerInfo {
  id: string
  name: string
  image: string
  state: string
  status: string
  /** Port mappings parsed from the `docker ps` PORTS column. Unpublished
   *  (exposed-only) entries have `hostPort`/`hostIp` of null. */
  ports: PortMapping[]
}

export interface ImageInfo {
  id: string
  repository: string
  tag: string
  size: string
  created: string
}

/**
 * Where a Docker command runs: a connected jump-host tab, or this machine.
 * Mirrors `DockerHostRef` in `src-tauri/src/docker_host.rs`.
 */
export type DockerHostRef = { kind: 'ssh'; jumpTabId: number } | { kind: 'local' }

/**
 * What `probe_local_docker` learned about this machine. Mirrors `DockerProbe` on the
 * Rust side. The UI labels come from the flags — `message` is the raw CLI diagnostic,
 * shown as detail rather than as the sentence.
 */
export interface DockerProbe {
  installed: boolean
  serverRunning: boolean
  /** Which CLI answered (`"docker"` / `"podman"`); null when neither is on PATH. */
  bin: string | null
  clientVersion: string | null
  serverVersion: string | null
  /** `DOCKER_HOST` as the environment sets it, shown so a custom endpoint is visible. */
  dockerHost: string | null
  message: string
}

/**
 * Where a kubectl command runs: a connected jump-host tab, or this machine.
 * Mirrors `K8sHostRef` in `src-tauri/src/k8s_host.rs`.
 */
export type K8sHostRef = { kind: 'ssh'; jumpTabId: number } | { kind: 'local' }

export interface K8sScope {
  mode: 'resources' | 'helm'
  context: string
  namespace: string
  kind: string
}

/** One kubeconfig context. Mirrors `K8sContext` on the Rust side. */
export interface K8sContext {
  name: string
  cluster: string
  user: string
  /** The context's default namespace, when it sets one. */
  namespace?: string | null
  current: boolean
}

export interface K8sNamespace {
  name: string
  status: string
}

/** Client + server versions from `kubectl version -o json`; either may be null
 *  when kubectl could not reach that side. */
export interface K8sVersionInfo {
  /** kubectl client version; present even when the server is unreachable. */
  clientVersion?: string | null
  /** cluster apiserver version; null when the server cannot be reached. */
  serverVersion?: string | null
}

/** One row in the Kubernetes panel; the shape is shared by every resource kind. */
export interface K8sResource {
  kind: string
  name: string
  namespace: string
  status: string
  /** `ready/total` for pods, workloads and jobs; empty for the rest. */
  ready: string
  restarts: number
  detail: string
  /** Node a pod runs on, shown on its own line; empty for other kinds. */
  node?: string
  containers: string[]
  /** Exposed ports (container ports, or a service's own) for the forward prefill. */
  ports: number[]
  createdAt?: string | null
}

/** What `k8s_list_port_forwards` reports for one live (or just-exited) forward. */
export interface K8sPortForward {
  id: number
  /** Which machine kubectl runs on: this one, or the jump host of `jumpTabId`. */
  hostKind: 'local' | 'ssh'
  jumpTabId: number | null
  context: string | null
  namespace: string
  /** `pod/web-0`, `service/api`, … */
  target: string
  /** Pod-side port or named port. */
  remotePort: string
  /** What to connect to from this machine, e.g. `127.0.0.1:8080`. */
  listenAddr: string
  /** The port number on that address — how a running forward matches its rule. */
  localPort: number
  startedAt: number
  /** False once the process exited; the row stays so `message` remains readable. */
  running: boolean
  /** Last kubectl output lines. */
  message: string
}

/** One drain of a `kubectl logs -f` stream. Mirrors `K8sLogPoll` on the Rust side. */
export interface K8sLogPoll {
  /** Text read since the previous poll, in order. */
  chunks: string[]
  /** True once the stream has ended (pod gone, session dropped, or it was stopped). */
  ended: boolean
}

/** A saved `kubectl port-forward`, reopened in a later session. */
export interface K8sForwardRule {
  id: string
  hostKind: 'local' | 'ssh'
  /** The session a jump-host rule needs; tab ids do not survive a restart. */
  connectionId?: string | null
  connectionName?: string | null
  context?: string | null
  namespace: string
  target: string
  localPort: number
  remotePort: string
  allInterfaces: boolean
}

/** One deployed helm release, as `helm list -o json` reports it. */
export interface HelmRelease {
  name: string
  namespace: string
  /** A string because helm prints it as one. */
  revision: string
  updated: string
  status: string
  chart: string
  appVersion: string
}

/** One revision of a release, from `helm history -o json`. */
export interface HelmRevision {
  revision: number
  updated: string
  status: string
  chart: string
  appVersion: string
  description: string
}

/** Whether the host has helm at all. */
export interface HelmProbe {
  installed: boolean
  version: string | null
  message: string
}

/** What the SSH / local shell needs to enter a pod. */
export interface K8sExecTarget {
  context?: string | null
  namespace: string
  pod: string
  container?: string | null
  /** The shell the probe found in the image; absent means "not probed, use /bin/sh". */
  shell?: string | null
  /** Open an ephemeral `kubectl debug` container instead of exec'ing the image. */
  debug?: boolean
}

/**
 * The Kubernetes object a log / YAML tab was opened for. `tabType` says which of
 * the two the tab shows; this is the identity both need, so re-opening the same
 * object focuses the open tab instead of stacking a second copy.
 */
export interface K8sTabRef {
  context: string
  namespace: string
  kind: string
  name: string
  /** The container a log tab starts on (pods with more than one). */
  container?: string | null
  /** Every container of the pod, for the log tab's own picker. */
  containers?: string[]
}

/** The Helm release a values / history tab belongs to. */
export interface K8sHelmRef {
  context: string
  namespace: string
  release: string
}

/** A recorded local-shell working directory (for the "recent directories" list). */
export interface LocalShellDir {
  path: string
  shell?: string
  lastUsed: number
}

/** SSH keepalive settings: interval in seconds and max unanswered retries. */
export interface KeepaliveConfig {
  interval: number
  max: number
}

/** Effective data directory reported to the Settings page. */
export interface DataRootInfo {
  path: string
  isDefault: boolean
  /** Whether the next data-dir migration also carries `vault.key` along. */
  keyFollows: boolean
}

/** Size / free-space figures of `wrolp.db` (Settings → Database). */
export interface DbStats {
  /** Absolute path of the database file. */
  path: string
  dbBytes: number
  walBytes: number
  pageSize: number
  pageCount: number
  /** Pages held by deleted rows (reusable by SQLite, still occupying disk). */
  freePages: number
  /** Bytes a VACUUM would release right now. */
  reclaimableBytes: number
  /** Total `host_commands` rows — the device command index. */
  hostCommands: number
  /** How many devices that spans (the per-device cap is 5 000). */
  hostCommandDevices: number
  /** On-disk bytes of that table, measured through SQLite's `dbstat`; 0 when the
   *  build lacks the virtual table, which is why the row is hidden at 0. */
  hostCommandBytes: number
  /** Cached normalized `--help` bodies (`command_usage`). */
  commandUsage: number
  /** Version mappings in `command_usage_versions`. */
  commandUsageVersions: number
  /** Version mappings sharing an already-cached body. */
  commandUsageDedupSaved: number
  commandUsageBytes: number
  commandUsageVersionsBytes: number
  /** Device-reported versions (`host_command_versions`). */
  hostCommandVersions: number
  hostCommandVersionsBytes: number
  sessions: number
  /** Rows still in the legacy `session_events` table. */
  legacyEvents: number
  /** PRAGMA auto_vacuum: 0 none, 1 full, 2 incremental. */
  autoVacuum: number
}

/** Result of the manual "shrink now" VACUUM. */
export interface DbVacuumResult {
  beforeBytes: number
  afterBytes: number
  freedBytes: number
}

/** FUT1: result of exporting legacy SQLite sessions into events files. */
export interface LegacyMigrateResult {
  migrated: number
  events: number
  failed: string[]
}

/** FUT2: result of scanning `recordings/` to rebuild the sessions index. */
export interface RescanResult {
  restored: number
  removedEmpty: number
  skipped: number
  failed: string[]
}

/** FUT3: result of exporting a session as asciinema v2. */
export interface CastExportResult {
  path: string
  lines: number
}

export interface LocalTerminalEntry {
  id: string
  name: string
  cwd: string
  shell: string
  /** Optional `/`-separated group path, same hierarchy rules as connections. */
  group?: string
  /** WSL only: distribution name (e.g. "Ubuntu-22.04"); empty = default. */
  distro?: string
  /** Workspace this entry belongs to (assigned by the backend on save; absent
   *  on entries written before local terminals became workspace-scoped, which
   *  resolve to `default`). */
  workspaceId?: string
}

/**
 * Which filesystem the Files panel is currently browsing. Drives the mode
 * switcher (SSH local session / ProxyJump remote / Docker container).
 */
export type FileTargetMode = 'ssh' | 'jump' | 'docker' | 'k8s' | 'local'

/** Human-readable label for a target (used in chips / headers). */
// ===== Host Analysis =====

export interface PackageInfo {
  name: string
  version: string
  description?: string
}

export interface ToolInfo {
  name: string
  path?: string
}

export interface HostAnalysis {
  tabId: number
  os: string
  kernel: string
  arch: string
  hostname: string
  uptime: string
  packageManager: string
  packages: PackageInfo[]
  tools: ToolInfo[]
  analyzedAt: number
}

// ---- Docker analysis types ----

export interface PortMapping {
  containerPort: string
  hostIp?: string | null
  hostPort?: string | null
}

export interface MountInfo {
  source: string
  destination: string
  mode: string
}

export interface EnvEntry {
  key: string
}

export interface ProcessInfo {
  pid: number
  user: string
  cpu: string
  mem: string
  command: string
}

export interface ResourceUsage {
  cpuPercent: string
  memUsage: string
  memLimit: string
  netIO: string
  blockIO: string
  pidCount: string
}

export interface OrchestrationInfo {
  isCompose: boolean
  project?: string
  service?: string
  configFiles?: string
  workingDir?: string
  /** Inferred docker-compose.yml path from labels + mount sources */
  inferredComposeFile?: string
  startCommand?: string
}

export interface DockerAnalysis {
  tabId: number
  containerName: string
  containerId: string
  image: string
  imageTag: string
  state: string
  createdAt: string

  os: string
  kernel: string
  arch: string
  hostname: string

  packageManager: string
  packages: PackageInfo[]
  tools: ToolInfo[]

  ports: PortMapping[]
  mounts: MountInfo[]
  envKeys: EnvEntry[]
  processes: ProcessInfo[]
  resource: ResourceUsage | null
  orchestration: OrchestrationInfo

  analyzedAt: number
}

export function targetLabel(target: TargetRef): string {
  switch (target.kind) {
    case 'session':
      return 'Local session'
    case 'jumpRemote':
      return `${target.host}:${target.port}`
    case 'docker':
      return `docker:${target.container}`
    case 'dockerLocal':
      return `local docker:${target.container}`
    case 'dockerSsh':
      return `docker-ssh:${target.host}:${target.port}`
    case 'local':
      return 'Local machine'
    case 'wsl':
      return target.distro ? `WSL (${target.distro})` : 'WSL'
    case 'ftp':
      return 'FTP'
    case 'k8sPod':
      return target.container ? `pod:${target.pod}:${target.container}` : `pod:${target.pod}`
  }
}

/** Either Docker kind: a container's filesystem, wherever its daemon happens to live. */
export function isDockerTarget(
  target: TargetRef | null | undefined,
): target is Extract<TargetRef, { kind: 'docker' }> | Extract<TargetRef, { kind: 'dockerLocal' }> {
  return target?.kind === 'docker' || target?.kind === 'dockerLocal'
}

/**
 * Which Docker a target's commands go to, or null when it is not a container target.
 * Every call that reaches a container goes through this, so a container can be on the
 * jump host or this machine without the callers branching on the shape.
 */
export function dockerHostOf(target: TargetRef): DockerHostRef | null {
  if (target.kind === 'docker') return { kind: 'ssh', jumpTabId: target.jumpTabId }
  if (target.kind === 'dockerLocal') return { kind: 'local' }
  return null
}

/** The container the inspector's Docker tab is currently showing a report for. */
export interface DockerAnalysisTarget {
  host: DockerHostRef
  container: string
}

// ===== Git panel =====

/**
 * Where a git command runs: a connected jump-host tab, or this machine.
 * Mirrors `GitHostRef` in `src-tauri/src/git_host.rs`.
 */
export type GitHostRef = { kind: 'ssh'; jumpTabId: number } | { kind: 'local' }

/**
 * What `git_probe` learned about the host. `message` is the raw CLI diagnostic
 * (shown as detail); the translated sentence comes from the flags.
 */
export interface GitProbe {
  installed: boolean
  version: string | null
  /** Which executable answered (`git`, or an absolute Windows fallback path). */
  bin: string | null
  message: string
}

export interface GitRepoInfo {
  root: string
  /** A bare repository has no worktree, so the panel offers a terminal instead. */
  bare: boolean
}

/** One working-tree row. `x` / `y` are porcelain letters, passed through verbatim. */
export interface GitStatusEntry {
  path: string
  origPath?: string | null
  x: string
  y: string
  /** `modified` / `untracked` / `conflicted` / `ignored` / `renamed`. */
  kind: string
  staged: boolean
  unstaged: boolean
  conflicted: boolean
}

export interface GitStatus {
  /** `null` means detached HEAD. */
  branch: string | null
  headOid: string | null
  detached: boolean
  /** A fresh `git init`: HEAD names a branch with no commit yet. */
  unborn: boolean
  upstream: string | null
  ahead: number
  behind: number
  entries: GitStatusEntry[]
  truncated: boolean
}

export interface GitDiff {
  text: string
  truncated: boolean
  binary: boolean
}

export interface GitCommit {
  oid: string
  shortOid: string
  authorName: string
  authorEmail: string
  /** Unix seconds. */
  timestamp: number
  parents: string[]
  refs: string[]
  subject: string
}

export interface GitLogPage {
  commits: GitCommit[]
  hasMore: boolean
}

export interface GitCommitFile {
  path: string
  /** `--name-status` letter (`M`, `A`, `D`, `R100`…). */
  status: string
}

/** The staged changes, packaged by the backend for the commit-message prompt. */
export interface GitStagedContext {
  /** `git diff --cached --stat` — file list with +/- counts. */
  stat: string
  /** `git diff --cached`, clipped to the prompt budget. */
  patch: string
  /** Whether `patch` stops before the end of the change. */
  truncated: boolean
}

export interface GitBranch {
  /** `main` or `origin/main` (refs prefix stripped). */
  name: string
  fullName: string
  oid: string
  shortOid: string
  upstream: string | null
  current: boolean
  remote: boolean
  date: number
  subject: string
}

export interface GitRemote {
  name: string
  /** Credentials are stripped backend-side before this reaches the UI. */
  fetchUrl: string
  pushUrl: string
}

export interface GitCommitResult {
  oid: string
  summary: string
}

export interface GitNetworkResult {
  stdout: string
  stderr: string
}

/** One blame row: who last touched a line, and the line itself. */
export interface GitBlameLine {
  line: number
  oid: string
  shortOid: string
  author: string
  timestamp: number
  summary: string
  text: string
}

/** One `git stash` entry; `index` addresses it as `stash@{index}`. */
export interface GitStash {
  index: number
  oid: string
  timestamp: number
  message: string
}

/** The three index stages of one unmerged path; `null` = that stage is absent. */
export interface GitConflictStages {
  base: string | null
  ours: string | null
  theirs: string | null
  binary: boolean
  truncated: boolean
}

/** Unmerged paths plus the operation whose markers are live, if any. */
export interface GitConflicts {
  inProgress: 'merge' | 'rebase' | 'cherry-pick' | 'revert' | null
  paths: string[]
}

/** One tick of a fetch / pull / push, broadcast as `git-progress`. */
export interface GitProgressEvent {
  opId: string
  phase: 'receiving' | 'resolving' | 'compressing' | 'writing' | 'remote' | 'done' | 'cancelled'
  received: number
  total: number
  percent: number | null
  text: string
}

// ===== Floating (pop-out) panes =====

/** What kind of content a floating pane hosts. */
export type FloatingKind = 'terminal' | 'editor' | 'dockerLog'

/**
 * A pane that has been "popped out". Two flavours share this record so the pane
 * can be restored the same way:
 *
 *   * `os: true` — a real OS window (`float-*`) owns the session; nothing is drawn
 *     in the main window, and the entry exists only to restore the leaf/shell view
 *     when that window closes;
 *   * `os` absent — the older in-window overlay (editor, docker log), drawn as a
 *     draggable box inside this window.
 */
export interface FloatingItem {
  floatId: string
  kind: FloatingKind
  /** Terminal session tabId (terminal / dockerLog / the editor's host session). */
  tabId: number
  /** For `editor`: the EditorTab.key being floated. */
  editorKey?: string
  /** For `dockerLog`: the dockerLog tabId (== tabId here). */
  dockerLogTabId?: number
  title: string
  x: number
  y: number
  w: number
  h: number
  z: number
  /** Rendered by a separate OS window instead of an overlay in this one. */
  os?: boolean
}

// ===== App Version =====

export interface AppVersion {
  version: string
  gitHash: string
  gitBranch: string
  buildTime: string
  gitCommit: string
  gitDirty: boolean
  repoUrl: string
}

// ===== AI Chat =====

/** A single AI provider endpoint configuration ("profile"). */
export interface AiEndpointProfile {
  /** Stable unique id (UUID) referencing this profile. */
  id: string
  /** User-facing label shown in the settings profile list. */
  name: string
  /** API endpoint base URL (e.g. "https://api.openai.com/v1"). */
  endpoint: string
  /** AES-GCM encrypted API key blob, or empty if no key set. */
  apiKeyEnc: string
  /** Model name (e.g. "gpt-4o"). */
  model: string
  /** Tool call response format expected from this endpoint: "nested" (standard
   *  OpenAI `tool_calls[].function.{name,arguments}`) or "flat" (`tool_calls[]`
   *  items carrying `name`/`arguments` directly). Defaults to "nested". */
  toolCallFormat: 'flat' | 'nested'
  /** System prompt for the AI assistant. */
  systemPrompt: string
}

/** Container holding all saved endpoint profiles plus the active one. */
export interface AiConfig {
  profiles: AiEndpointProfile[]
  /** Id of the active profile. Falls back to the first profile if invalid. */
  activeId: string
  /** Default AI chat mode when a chat is opened: "chat" (plain text only, no
   *  tools), "command" (full access, all commands allowed), or "read_only"
   *  (inspection commands only). Configurable in the global AI settings; the
   *  per-chat panel can change it. */
  defaultMode: 'chat' | 'command' | 'read_only'
  /** When true, `run_command` types the command into the tab's live terminal
   *  (visible on screen + saved in the session recording) instead of running it
   *  silently on a separate channel. Automatically falls back to the silent
   *  path when the tab has no live shell. */
  runInTerminal: boolean
  /** Maximum number of agent-loop rounds (one assistant turn + its tool calls)
   *  for a single AI run. Guards against runaway loops. Optional — defaults to
   *  12 on the backend when absent. */
  maxAgentRounds?: number
}

export interface AiMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content?: string
  toolCalls?: AiToolCall[]
  toolCallId?: string
  name?: string
  images?: string[]
}

export interface AiToolCall {
  id: string
  name: string
  arguments: string
}

export type ToolCallStatus =
  | 'pending'
  | 'executing'
  | 'done'
  | 'error'
  | 'denied'
  | 'needs-confirmation'

export interface ToolCallEvent {
  id: string
  name: string
  arguments: string
  status: ToolCallStatus
  result?: string
  error?: string
}

export type AiFlowPhase =
  | 'request'
  | 'response'
  | 'tools'
  | 'confirmation'
  | 'resume'
  | 'completed'
  | 'error'
  | 'cancelled'

export interface AiFlowToolCall {
  name: string
  arguments: string
}

export interface AiFlowEventDetail {
  model?: string
  messages?: number
  tools?: string[]
  format?: string
  maxTokens?: number
  temperature?: number
  calls?: AiFlowToolCall[]
  approved?: boolean
}

export interface AiFlowEvent {
  seq: number
  round: number
  phase: AiFlowPhase
  elapsedMs: number
  /** Real request/tool facts for this stage; absent when nothing to expand. */
  detail?: AiFlowEventDetail
}

export interface AiRunTrace {
  profileName: string
  model: string
  tabId: number | null
  events: AiFlowEvent[]
  status: 'running' | 'waiting' | 'completed' | 'error' | 'cancelled'
}

export type AiPollResult = [string, boolean, string | null, ToolCallEvent[], AiFlowEvent[]]

export interface AiChatChunk {
  newText: string
  done: boolean
  error: string | null
}

// ===== AI conversation persistence =====

/** The durable subset of a chat message persisted to disk. Transient fields
 *  (`flow`, `error`) are deliberately left out — they are rebuilt on restore. */
export interface AiStoredMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  images?: string[]
  toolCalls?: ToolCallEvent[]
}

/** Index row for one saved AI conversation (no messages — those live in the
 *  NDJSON file). Mirrors the backend `db::AiSessionSummary`. */
export interface AiSessionSummary {
  id: string
  title: string
  tabId: number | null
  connectionId: string | null
  connectionName: string | null
  workspaceId: string | null
  profileId: string | null
  model: string | null
  mode: string
  toolCallFormat: 'flat' | 'nested'
  pinned: boolean
  messageCount: number
  sessionFile: string | null
  createdAt: string
  updatedAt: string
}

/** A loaded conversation: the index fields plus the visible messages. */
export interface AiSession {
  id: string
  title: string
  connectionId: string | null
  connectionName: string | null
  workspaceId: string | null
  profileId: string | null
  model: string | null
  mode: string
  toolCallFormat: 'flat' | 'nested'
  pinned: boolean
  messageCount: number
  createdAt: string
  updatedAt: string
  messages: AiStoredMessage[]
}

/** Payload sent to `save_ai_session`. */
export interface AiSessionSave {
  id: string
  title: string
  tabId: number | null
  connectionId: string | null
  connectionName: string | null
  workspaceId: string | null
  profileId: string | null
  model: string | null
  mode: string
  toolCallFormat: 'flat' | 'nested'
  pinned: boolean
  messages: AiStoredMessage[]
  createdAt: string | null
}

/** Result of a `rebuild_ai_sessions` index scan. */
export interface AiSessionRebuildSummary {
  restored: number
  updated: number
  failed: number
}

/**
 * Boundary marker emitted by `run_command_on_terminal` so the frontend can
 * colorize the AI-issued command line (`begin`) and its output (until `end`)
 * differently from user-typed text, and show an execution-status badge
 * (running → done / error). `seq` pairs begin/end per tab. `elapsedMs` is set
 * on `end`; `error` is set on `error` marks (rejected/typing-failure paths).
 */
export interface AiTermMark {
  tabId: number
  kind: 'ssh' | 'local'
  command: string
  mark: 'begin' | 'end' | 'error'
  seq: number
  timedOut: boolean
  truncated: boolean
  elapsedMs?: number
  error?: string | null
}

// ===== Customizable workspace layout =====

export type DockSide = 'left' | 'right'
export type DockPos = 'bottom' | 'right'

/**
 * Which tool the inspector column shows. `analysis` and `docker` read out the
 * *focused* target and `ai` answers about it; `network` is the one column-wide
 * tool that is not about any target — it moved here from a modal because the
 * scan outlives the dialog and the terminal should stay usable underneath. The
 * width is user-resizable state, so it deliberately lives here rather than in
 * `$dims`, which only holds the fixed chrome bands.
 */
export type InspectorTab = 'analysis' | 'docker' | 'ai' | 'network'

/**
 * One nav section's persisted state. It used to carry a `collapsed` flag and a
 * pixel `height` because every section shared the column and each needed its own
 * fold switch; the activity rail mounts one section at a time, so nothing here
 * has to be remembered except whether it is shown at all.
 */
export interface SectionLayout {
  visible: boolean
}

/**
 * The drawer's expanded height before the user drags it, matching the static
 * draft's compact `--wl-drawer-h`. It is the *default* of user state, not a
 * chrome band, so it is a constant here rather than a `$dims` entry — the two
 * fixed bands next to it (`h-tabbar`, `h-statusbar`) never move because a mouse
 * dragged them.
 */
export const DEFAULT_DRAWER_HEIGHT = 224

export interface WorkspaceLayout {
  sidebar: {
    visible: boolean
    side: DockSide
    width: number
    sections: {
      connections: SectionLayout
      files: SectionLayout
      docker: SectionLayout
    }
  }
  bottomPanel: {
    /** Whether the drawer exists at all — its collapsed header strip included. */
    shown: boolean
    /** Whether the drawer is expanded past its header strip. */
    visible: boolean
    pos: DockPos
    size: number
  }
  /**
   * Which edge the docked column hugs. Whether it is *floating* is deliberately
   * not here: float geometry is transient state like every other popped-out pane,
   * and restoring "floating" without a remembered position would reopen the panel
   * at a default spot rather than where the user left it.
   */
  inspector: {
    visible: boolean
    width: number
    tab: InspectorTab
    side: DockSide
  }
}

export const defaultLayout: WorkspaceLayout = {
  sidebar: {
    visible: true,
    side: 'left',
    // 264 is v8's `--wl-sidebar-w` (the mode panel the activity rail drives).
    // v5 was 250; the +14 goes to the panel head and the filter row, and
    // `DENSITY_WIDTHS.compact` moves with it so the density knob's
    // "never dragged" test still recognises the default.
    width: 264,
    sections: {
      // Every section is on; whether it *renders* still depends on the panel
      // itself having something to show (`showFilePanel`, `dockerHost`), and the
      // rail decides which one owns the column.
      connections: { visible: true },
      files: { visible: true },
      docker: { visible: true },
    },
  },
  bottomPanel: {
    // The strip is part of the shell by default; the status bar's toggle is what
    // takes it (and the room it costs) away.
    shown: true,
    visible: false,
    pos: 'bottom',
    size: DEFAULT_DRAWER_HEIGHT,
  },
  // Closed by default: the inspector is a read-out about a target, and a fresh
  // window has none. It opens on demand — from the tab bar, `Ctrl+Alt+I`, or by
  // asking for a container analysis.
  inspector: {
    visible: false,
    width: 308,
    tab: 'analysis',
    side: 'right',
  },
}

/**
 * Deep-merge a saved (possibly partial / older) layout onto the current default.
 * New fields introduced by updates keep the default value; existing values win.
 */
export function mergeLayout(base: WorkspaceLayout, override: unknown): WorkspaceLayout {
  const deepMerge = <T>(b: T, o: unknown): T => {
    if (o === null || o === undefined || typeof o !== 'object' || Array.isArray(o)) {
      return (o as T) ?? b
    }
    if (typeof b !== 'object' || Array.isArray(b) || b === null) return o as T
    const result: Record<string, unknown> = { ...(b as Record<string, unknown>) }
    for (const key of Object.keys(o as Record<string, unknown>)) {
      const bv = result[key]
      const ov = (o as Record<string, unknown>)[key]
      if (
        bv &&
        typeof bv === 'object' &&
        !Array.isArray(bv) &&
        ov &&
        typeof ov === 'object' &&
        !Array.isArray(ov)
      ) {
        result[key] = deepMerge(bv, ov)
      } else if (ov !== undefined) {
        result[key] = ov
      }
    }
    return result as T
  }
  return deepMerge(base, override)
}

// ===== In-app file servers / TFTP transfers (tools) =====

/** Shared config for starting the built-in FTP server. */
export interface FtpServerArgs {
  rootDir: string
  port: number
  readOnly: boolean
  anonymous: boolean
  username?: string
  password?: string
}

/** Shared config for starting the built-in HTTP(S) file server. */
export interface HttpServerArgs {
  rootDir: string
  port: number
  readOnly: boolean
  requireAuth: boolean
  token?: string
  enableTls: boolean
  certPath?: string
  keyPath?: string
  /** Upload cap in bytes. */
  maxUploadSize?: number
}

/** Shared config for starting the built-in TFTP server. */
export interface TftpServerArgs {
  bindIp?: string
  port: number
  rootDir: string
}

/** Paths returned by `http_generate_cert`. */
export interface HttpGenCertResult {
  certPath: string
  keyPath: string
}

/** Status snapshot returned by the *_server_status commands. */
export interface AppServerStatus {
  running: boolean
  kind: string
  port: number
  startedAtMs: number
}

/** Direction of a TFTP transfer from the client's point of view. */
export type TftpDirection = 'upload' | 'download'

/** Arguments for starting a single TFTP client transfer. */
export interface TftpStartArgs {
  serverHost: string
  serverPort?: number
  remoteName: string
  localPath: string
  direction: TftpDirection
}

/** One TFTP transfer row (client or server) shown in the tools panel. */
export interface TftpRow {
  id: number
  /** "client" | "server" */
  kind: string
  /** Remote file name */
  name: string
  /** Remote peer (ip:port) */
  peer: string
  /** "send" | "recv" for server rows, "upload" | "download" for client rows */
  direction: string
  transferred: number
  total: number
  status: 'running' | 'done' | 'error' | 'canceled' | string
  message: string
  startedMs: number
  localPath: string
}

/** Arguments for connecting an FTP client session (target kind "ftp"). */
export interface FtpConnectArgs {
  host: string
  port?: number
  username: string
  password?: string
  /** "none" | "explicit" | "implicit" */
  encryption?: 'none' | 'explicit' | 'implicit'
  tabId: number
  skipVerify?: boolean
}

/** Result of a successful `connect_ftp` call. */
export interface FtpConnectResult {
  status: string
  tabId: number
}
