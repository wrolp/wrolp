import React, {
  useState,
  useEffect,
  useCallback,
  useRef,
  useLayoutEffect,
  useImperativeHandle,
  useMemo,
  forwardRef,
  Fragment,
  type ReactNode,
} from 'react'
import { listen } from '@tauri-apps/api/event'
import type { FileEntry, TargetRef, FileTargetMode, ContainerInfo } from '../types'
import { targetLabel, isDockerTarget, dockerHostOf } from '../types'
import {
  fsListFiles,
  fsUploadFile,
  fsUploadLocalDir,
  getClipboardFiles,
  listLocalDrives,
  fsDownloadFile,
  fsDownloadDirectory,
  fsDeleteFile,
  fsCreateDirectory,
  fsRenameFile,
  fsWriteFileContent,
  fsCopy,
  fsPathExists,
  fsChmod,
  pauseTransfer,
  resumeTransfer,
  cancelTransfer,
  switchSftpUser,
  revertSftpUser,
  getSftpUser,
  sendInput,
  listDockerContainers,
} from '../commands'
import { open, save } from '@tauri-apps/plugin-dialog'
import { useCustomScrollbar } from '../hooks/useCustomScrollbar'
import { formatSize } from '../lib/format'
import {
  useTransferRows,
  useUpdateTransferRows,
  useTransferClock,
  dismissTransferRows,
  formatDuration,
  transferElapsedMs,
  transferEtaMs,
  type TransferRow,
} from '../lib/transferQueue'
import { retryTransferRow } from '../lib/transferRetry'
import { Icon } from './Icon'
import { FsErrorCard } from './FsErrorCard'
import { ConfirmDialog } from './ConfirmDialog'
import { EllipsisLine } from './EllipsisLine'
import { isTransientFsError } from '../lib/fsError'
import {
  formatFileDate,
  formatFileDateFull,
  formatFilePermissions,
  parseFileModified,
  parseFilePermissionBits,
} from '../lib/fileDate'
import {
  loadFileSort,
  saveFileSort,
  sortFileNodes,
  type FileSortKey,
  type FileSortState,
} from '../lib/fileSort'
import { loadFileViewPrefs, saveFileViewPrefs, type FileViewPrefs } from '../lib/fileView'
import { useI18n } from '../i18n'

/** How many file transfers run at once for a multi-file upload batch. */
const UPLOAD_CONCURRENCY = 8

/** How long a finished transfer row stays visible before it is dropped. */
const TRANSFER_DISMISS_MS = 5000

/** A row is "live" while it is running or waiting to run. Only these must stay
 *  visible; everything else is a finished row on its way out of the list. */
const isLiveTransfer = (r: TransferRow) => r.status === 'active' || r.status === 'queued'

/**
 * Run `worker` over `items` with at most `limit` tasks in flight at once.
 * Workers pull from a shared index, so a slow file doesn't stall the batch.
 */
async function runConcurrent<T>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return
  let next = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++
      if (i >= items.length) return
      await worker(items[i], i)
    }
  })
  await Promise.all(runners)
}

/* ---------- types ---------- */

interface TreeNode {
  name: string
  path: string
  isDir: boolean
  size: number
  mode: string
  modified: string
  expanded: boolean
  loaded: boolean
  loading: boolean
  children?: TreeNode[]
}

interface FilePanelProps {
  tabId: number
  isConnected: boolean
  /**
   * Whether a live session tab backs the panel. Without one the SSH chip would
   * clear the target to a session that does not exist and the ProxyJump form would
   * name a jump tab of 0, so only Docker remains offered — which is exactly the
   * mode that needs no session for a local container.
   */
  hasSession?: boolean
  defaultPath?: string
  syncEnabled?: boolean
  /**
   * Current working directory of the associated terminal tab, reported by the
   * Terminal component. When provided, shell-sync follows this real (interactive)
   * directory instead of `pollWorkingDir`, which only returns the login/$HOME dir.
   */
  remoteCwd?: string | null
  onToggleSync?: () => void
  /**
   * Called when the user sets the current browsed directory as the SSH
   * connection's startup directory (main session target only). Receives the
   * normalized absolute path ('.' means home).
   */
  onSetStartupDir?: (dir: string) => void
  onEditFile?: (target: TargetRef, path: string) => void
  /** Label of the currently connected server (host:port), shown in the header. */
  serverLabel?: string
  /** Username the current file target authenticates as, shown in the toolbar. */
  currentUser?: string | null
  /**
   * Which remote filesystem this panel operates on. Defaults to the tab's main
   * session (`{ kind: 'session', tabId }`). Non-session targets disable
   * session-only features (shell sync, SFTP user switch, transfer pause).
   */
  targetRef?: TargetRef
  /**
   * Active filesystem mode for the switcher (`ssh` = local session,
   * `jump` = ProxyJump remote, `docker` = container). When `jump`/`docker` is
   * selected but no matching `targetRef` is set, the panel shows a picker/form.
   */
  fileMode?: FileTargetMode
  onFileModeChange?: (mode: FileTargetMode) => void
  /** Set the active filesystem target (e.g. a selected container or jump host). */
  onSelectTarget?: (target: TargetRef | null) => void
  /**
   * Reports the panel's browse state outward. The dual-pane view is two of these
   * panels and its seam buttons can only work if each side says where it is and
   * what it has selected — neither can reach into the other.
   */
  onBrowseChange?: (state: FilePanelBrowseState) => void
  /**
   * Whether this panel renders its own inline transfer list. The dual-pane view
   * turns it off: the drawer's queue tab is where a transfer is reviewed there,
   * and two copies of the same rows would only fight for height.
   */
  showTransfers?: boolean
}

/** What a panel reports through `onBrowseChange`. */
export interface FilePanelBrowseState {
  /** Directory currently listed. */
  path: string
  selected: { path: string; name: string; isDir: boolean }[]
}

export interface FileTreeHandle {
  refresh: () => void
  /** Reload a single directory's listing (partial refresh), preserving the
   *  expansion state of subdirectories still present. */
  refreshDirectory: (path: string) => void
  /** Partial refresh of the directory holding `filePath` — used after the
   *  editor saved a file, so one save never re-lists the whole tree. */
  refreshForFile: (filePath: string) => void
}

/* ---------- helpers ---------- */

function getParentDir(p: string): string {
  const trimmed = p.replace(/\/+$/, '')
  // Windows drive root like "C:" or "C:/" has no parent — return itself.
  if (/^[A-Za-z]:$/.test(trimmed)) return trimmed + '/'
  const i = trimmed.lastIndexOf('/')
  if (i <= 0) return '/'
  return trimmed.slice(0, i + 1)
}

function join(p: string, name: string): string {
  const base = p.endsWith('/') ? p : p + '/'
  return base + name
}

// Build a copy name for index `n`: "report.txt" -> "report copy.txt" (n=1) or
// "report copy 2.txt" (n=2+), preserving the extension. Mirrors the backend
// `with_copy_suffix` helper (n=1) and its ` copy N` uniquifier.
function copyNameWithIndex(name: string, n: number): string {
  const idx = name.lastIndexOf('.')
  const suffix = n > 1 ? ` copy ${n}` : ' copy'
  if (idx > 0) {
    return `${name.slice(0, idx)}${suffix}${name.slice(idx)}`
  }
  return `${name}${suffix}`
}

// First suggested copy name (index 1).
function withCopySuffix(name: string): string {
  return copyNameWithIndex(name, 1)
}

// Whether `path` is the root itself or a descendant of `root`.
// A root of '.' (home) or '/' is treated as unrestricted.
function isWithinRoot(path: string, root: string): boolean {
  if (root === '.' || root === '/') return true
  const r = root.endsWith('/') ? root : root + '/'
  const p = path.endsWith('/') && path !== '/' ? path.slice(0, -1) + '/' : path + '/'
  return p === r || p.startsWith(r)
}

// Normalize: drop a single trailing slash (keep '/' itself and drive roots
// like "C:/" — "C:" alone is not an absolute path on Windows).
function normalizePath(p: string): string {
  if (p === '/' || p === '.') return p
  if (/^[A-Za-z]:\/$/.test(p)) return p
  return p.endsWith('/') ? p.slice(0, -1) : p
}

// The directory the listing really shows: `.`/`` are only resolved to home by
// the backend, so recover the absolute parent from the first absolute entry.
function resolveListedDir(currentPath: string, tree: TreeNode[]): string {
  const norm = normalizePath(currentPath)
  if (norm.startsWith('/') || /^[A-Za-z]:\//.test(norm)) return norm
  const first = tree.find((n) => n.path.includes('/'))
  return first ? normalizePath(getParentDir(first.path)) : norm
}

const INTERNAL_DRAG_MIME = 'application/x-wrolp-file'

let nameMeasureCanvas: HTMLCanvasElement | null = null
const nameWidthCache = new Map<string, number>()

function treeNameFontSpec(): string {
  const root = getComputedStyle(document.documentElement)
  const fsUi = parseFloat(root.getPropertyValue('--fs-ui').trim())
  const size = (Number.isFinite(fsUi) ? fsUi : 12.5) - 0.5
  const family = getComputedStyle(document.body).fontFamily || 'sans-serif'
  return `${size}px ${family}`
}

// Natural width of a name in the row font, so metadata yields space before the
// filename ellipsizes. Small cushion absorbs subpixel/kerning differences.
function measureTreeNameWidth(name: string, font: string): number {
  if (!name) return 0
  const key = `${font}|${name}`
  const hit = nameWidthCache.get(key)
  if (hit != null) return hit
  if (!nameMeasureCanvas) nameMeasureCanvas = document.createElement('canvas')
  const ctx = nameMeasureCanvas.getContext('2d')
  let width = name.length * 6
  if (ctx) {
    ctx.font = font
    width = Math.ceil(ctx.measureText(name).width)
  }
  const value = width + 2
  if (nameWidthCache.size > 2000) nameWidthCache.clear()
  nameWidthCache.set(key, value)
  return value
}

function pathKey(p: string): string {
  const n = normalizePath(p)
  return /^[A-Za-z]:\//.test(n) ? n.toLowerCase() : n
}

function isSelfOrDescendant(path: string, dir: string): boolean {
  const p = pathKey(path)
  const d = pathKey(dir)
  if (p === d) return true
  return p.startsWith(d.endsWith('/') ? d : d + '/')
}

// A node can be moved into `destDir` only when it actually changes parent and
// the destination is not the node itself or one of its descendants.
function moveBlockReason(node: TreeNode, destDir: string): 'same-parent' | 'into-self' | null {
  const dest = pathKey(destDir)
  if (dest === pathKey(getParentDir(node.path))) return 'same-parent'
  if (isSelfOrDescendant(dest, node.path)) return 'into-self'
  return null
}

// If both a folder and one of its descendants are selected, moving the folder
// already carries the descendant; keep only the outermost selected nodes.
function topLevelSelection(nodes: TreeNode[]): TreeNode[] {
  const dirs = nodes.filter((n) => n.isDir)
  return nodes.filter(
    (n) => !dirs.some((d) => d.path !== n.path && isSelfOrDescendant(n.path, d.path)),
  )
}

function hasInternalDragType(e: React.DragEvent): boolean {
  const types = e.dataTransfer?.types
  return types ? Array.from(types).includes(INTERNAL_DRAG_MIME) : false
}

// True when `dir` is the directory the *top-level* listing was read from.
//
// The panel may be rooted at a relative path (`.` = home, or a subdirectory)
// while the backend hands back absolute child paths, so comparing against
// `currentPath` alone is not enough: with `currentPath === '.'` a file's
// absolute parent (e.g. `/home/root`) is not a tree node and never equals
// `'.'`. Deriving the listing root from a child's parent covers that case, so
// a partial refresh still replaces the visible listing instead of falling back
// to a full tree reload.
function isListingRoot(tree: TreeNode[], dir: string): boolean {
  return tree.some((n) => normalizePath(getParentDir(n.path)) === dir)
}

function toNode(e: FileEntry): TreeNode {
  return {
    name: e.name,
    path: e.path,
    isDir: e.isDir,
    size: e.size,
    mode: e.mode,
    modified: e.modified,
    expanded: false,
    loaded: false,
    loading: false,
  }
}

function updateNode(
  nodes: TreeNode[],
  path: string,
  updater: (n: TreeNode) => TreeNode,
): TreeNode[] {
  return nodes.map((n) => {
    if (n.path === path) return updater(n)
    if (n.children) return { ...n, children: updateNode(n.children, path, updater) }
    return n
  })
}

function findNode(nodes: TreeNode[], path: string): TreeNode | null {
  for (const n of nodes) {
    if (n.path === path) return n
    if (n.children) {
      const hit = findNode(n.children, path)
      if (hit) return hit
    }
  }
  return null
}

// Replace one level of a directory listing with freshly fetched nodes (`next`),
// but for directories still present keep the old node's expansion / loaded /
// children state — so a partial refresh never collapses the user's expanded
// subtree. Entries that no longer exist in `next` are dropped.
function mergePreservingExpansion(prev: TreeNode[], next: TreeNode[]): TreeNode[] {
  const prevMap = new Map(prev.map((n) => [n.path, n]))
  return next.map((n) => {
    const old = prevMap.get(n.path)
    if (old && old.isDir) {
      return {
        ...n,
        expanded: old.expanded,
        loaded: old.loaded,
        loading: false,
        children: old.children,
      }
    }
    return n
  })
}

/* ---------- component ---------- */

// Per-target browse state, kept at module scope (NOT inside the component):
// the Files panel is unmounted whenever the focused tab isn't connected
// (App.tsx `showFilePanel = filesTab?.status === 'connected'`), so a component-
// level ref would be wiped on every tab switch and the directory the user left
// would be lost. Module-level persistence survives remounts.
const filePanelBrowseCache: Record<string, { currentPath: string; rootPath: string }> = {}

// Last non-session filesystem target (docker container / jump remote) selected
// per tab, kept at module scope so it survives the panel's unmount on tab
// switches. Without it, docker → ssh → docker would drop the target and show
// the container picker instead of the container's file list.
const lastNonSessionTarget: Record<number, TargetRef> = {}

export const FilePanel = forwardRef<FileTreeHandle, FilePanelProps>(function FilePanel(
  {
    tabId,
    isConnected,
    hasSession = true,
    defaultPath = '.',
    syncEnabled = false,
    onToggleSync,
    remoteCwd = null,
    onSetStartupDir,
    onEditFile,
    targetRef,
    fileMode = 'ssh',
    onFileModeChange,
    onSelectTarget,
    serverLabel,
    currentUser = null,
    onBrowseChange,
    showTransfers = true,
  },
  ref,
) {
  const { t } = useI18n()
  // The remote filesystem this panel operates on (defaults to the tab session).
  // Memoized by its serialized form so callbacks/effects get a stable identity.
  const targetKey = JSON.stringify(targetRef ?? { kind: 'session' as const, tabId })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const target: TargetRef = useMemo(() => JSON.parse(targetKey) as TargetRef, [targetKey])
  // Session-only tab id (null for jump/docker targets) — gates shell sync, SFTP
  // user switching and transfer pause, which only apply to the main connection.
  const sessionTabId = target.kind === 'session' ? target.tabId : null
  // Tracks the last target the connect-load effect ran for, so we only restore a
  // previously browsed (cached) path when the target actually switches — not on
  // every `cd` in the same session (where we want to follow the shell instead).
  const lastConnectTargetRef = useRef<string | null>(null)
  // Target that has completed its initial directory load. Gates shell-following:
  // after the first load, a terminal `cd` only moves the panel when shell-sync is
  // on (handled by the sync effect below), never unconditionally.
  const targetInitRef = useRef<string | null>(null)
  // Monotonic generation for directory listings. Older responses are ignored
  // after navigation or a target switch so they cannot overwrite the view.
  const listingEpochRef = useRef(0)

  // Keep the per-tab "last non-session target" in sync with the active target
  // (set via the container picker, the jump form, or App's docker-shell focus
  // sync), so re-entering docker/jump mode can restore the previously browsed
  // filesystem instead of dropping back to the picker/form.
  useEffect(() => {
    if (
      isDockerTarget(target) ||
      target.kind === 'jumpRemote' ||
      target.kind === 'dockerSsh' ||
      target.kind === 'k8sPod'
    ) {
      lastNonSessionTarget[tabId] = target
    }
  }, [target, tabId])

  // Jump (ProxyJump remote) connection form state. Shown when the `jump` mode is
  // active but no jump target has been selected yet.
  const [jumpHost, setJumpHost] = useState('')
  const [jumpPort, setJumpPort] = useState(22)
  const [jumpUser, setJumpUser] = useState('')
  const [jumpAuthType, setJumpAuthType] = useState<'password' | 'key'>('password')
  const [jumpPassword, setJumpPassword] = useState('')
  const [jumpKeyPath, setJumpKeyPath] = useState('')
  const [jumpPassphrase, setJumpPassphrase] = useState('')
  const [jumpConnecting, setJumpConnecting] = useState(false)
  const [jumpError, setJumpError] = useState('')

  // Docker container picker state. Shown when the `docker` mode is active but no
  // container has been selected yet.
  const [dockerContainers, setDockerContainers] = useState<ContainerInfo[]>([])
  const [dockerLoading, setDockerLoading] = useState(false)
  const [dockerError, setDockerError] = useState('')

  const loadDockerContainers = useCallback(async () => {
    setDockerLoading(true)
    setDockerError('')
    try {
      // The picker lists containers on the same Docker the panel is already looking at,
      // so switching containers within a mode never crosses jump/local boundaries.
      const host = dockerHostOf(target) ?? { kind: 'ssh' as const, jumpTabId: tabId }
      setDockerContainers(await listDockerContainers(host))
    } catch (e) {
      setDockerError(String(e))
      setDockerContainers([])
    } finally {
      setDockerLoading(false)
    }
  }, [tabId, target])

  // Decide what the body should render given the active mode and current target.
  const showJumpForm =
    fileMode === 'jump' && target.kind !== 'jumpRemote' && target.kind !== 'dockerSsh'
  const showDockerPicker = fileMode === 'docker' && !isDockerTarget(target)
  const showTree = !showJumpForm && !showDockerPicker

  const handleModeClick = (mode: FileTargetMode) => {
    if (mode === fileMode) {
      // Clicking the active mode clears the current target (and forgets it),
      // returning to the picker/form so a different remote/container can be chosen.
      delete lastNonSessionTarget[tabId]
      onSelectTarget?.(null)
      return
    }
    const remembered = lastNonSessionTarget[tabId]
    if (mode === 'docker') {
      loadDockerContainers()
      // Re-enter the previously browsed container filesystem (if any) instead of
      // dumping the user back on the container picker.
      if (remembered && isDockerTarget(remembered)) onSelectTarget?.(remembered)
    } else if (mode === 'jump') {
      // Same for the ProxyJump remote: restore the last jump target if there is one.
      if (remembered && (remembered.kind === 'jumpRemote' || remembered.kind === 'dockerSsh')) {
        onSelectTarget?.(remembered)
      }
    } else if (mode === 'ssh') {
      // Switching to SSH always shows the local session, so drop any non-session
      // target that may still be set.
      onSelectTarget?.(null)
    }
    onFileModeChange?.(mode)
  }

  const handleConnectJump = () => {
    if (!jumpHost.trim() || !jumpUser.trim()) {
      setJumpError('Host and username are required')
      return
    }
    const auth = {
      username: jumpUser.trim(),
      password: jumpAuthType === 'password' ? jumpPassword : undefined,
      keyPath: jumpAuthType === 'key' ? jumpKeyPath.trim() : undefined,
      passphrase: jumpAuthType === 'key' ? jumpPassphrase : undefined,
    }
    setJumpConnecting(false)
    setJumpError('')
    onSelectTarget?.({
      kind: 'jumpRemote',
      jumpTabId: tabId,
      host: jumpHost.trim(),
      port: Number(jumpPort) || 22,
      auth,
    })
  }

  const handlePickContainer = (c: ContainerInfo) => {
    // Stay on whichever Docker the panel is already pointed at — picking a container
    // from the local list must not silently retarget the jump host (or vice versa).
    const host = dockerHostOf(target)
    onSelectTarget?.(
      host?.kind === 'local'
        ? { kind: 'dockerLocal', container: c.name }
        : { kind: 'docker', jumpTabId: host?.jumpTabId ?? tabId, container: c.name },
    )
  }

  const [currentPath, setCurrentPath] = useState(defaultPath)
  const [rootPath, setRootPath] = useState(defaultPath)
  // Path typed into the path bar that lies outside the root; the dialog asks
  // whether switching roots is intended.
  const [outsideRootPrompt, setOutsideRootPrompt] = useState<string | null>(null)
  const [tree, setTree] = useState<TreeNode[]>([])
  const [fileSort, setFileSort] = useState<FileSortState>(() => loadFileSort())
  const [fileViewPrefs, setFileViewPrefs] = useState<FileViewPrefs>(() => loadFileViewPrefs())
  const [sortOpen, setSortOpen] = useState(false)
  const [sortPos, setSortPos] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const sortBtnRef = useRef<HTMLButtonElement>(null)
  const [panelWidth, setPanelWidth] = useState(0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  // First load of a target: retries stay silent behind a "Loading…" placeholder, so
  // a session that is still opening never flashes an error between attempts.
  const [booting, setBooting] = useState(false)
  // Source node of the in-progress remote-internal copy (set by the "Copy"
  // context-menu action). Consumed by "Paste" to copy it into the target dir.
  const [copiedNode, setCopiedNode] = useState<TreeNode | null>(null)
  // Local toast shown near the panel title bar (not the global app toast).
  const [fileToast, setFileToast] = useState<{
    kind: 'info' | 'success' | 'error'
    text: string
  } | null>(null)

  useEffect(() => {
    if (!fileToast) return
    const id = setTimeout(() => setFileToast(null), 3000)
    return () => clearTimeout(id)
  }, [fileToast])
  // New-file / new-folder custom dialog state (replaces the native window.prompt).
  const [createModal, setCreateModal] = useState<{
    baseDir: string
    kind: 'file' | 'folder'
  } | null>(null)
  const [createValue, setCreateValue] = useState('')
  const [createError, setCreateError] = useState('')
  // Guards the browse-state write against target switches: on the render right
  // after `targetKey` changes, `currentPath` is still the PREVIOUS target's
  // value (the reset effect below sets it later), so writing it would corrupt
  // the new target's cached path. We remember the last target and skip that
  // one write; the follow-up render (after the reset applied) persists correctly.
  const lastTargetKeyRef = useRef(targetKey)
  // Local drive letters (Windows) offered by the location dropdown, plus the
  // current selection of that dropdown (reset after each jump).
  const [drives, setDrives] = useState<string[]>([])
  const [jumpOpen, setJumpOpen] = useState(false)
  const [jumpPos, setJumpPos] = useState<{ x: number; y: number } | null>(null)
  const jumpBtnRef = useRef<HTMLButtonElement>(null)
  const [selPaths, setSelPaths] = useState<Set<string>>(new Set())
  const [contextMenu, setContextMenu] = useState<{
    x: number
    y: number
    node: TreeNode | null
  } | null>(null)
  // Custom rename / delete dialogs (replaces the native browser prompt/confirm
  // which looks out of place in the WebView and can be blocked).
  const [renameTarget, setRenameTarget] = useState<TreeNode | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [permTarget, setPermTarget] = useState<TreeNode | null>(null)
  const [permBits, setPermBits] = useState(0)
  const [permOctal, setPermOctal] = useState('644')
  const [permError, setPermError] = useState('')
  const [permSaving, setPermSaving] = useState(false)
  // One entry per selected node: the context menu's single "Delete" pushes the
  // right-clicked node, "Delete N items" pushes the whole multi-selection.
  const [deleteTargets, setDeleteTargets] = useState<TreeNode[]>([])
  // Copy/rename prompt: shown when a remote-internal paste lands on a name
  // that already exists in the destination folder. Stores the pending copy so
  // the user can pick a new name instead of silently auto-suffixing.
  const [copyRename, setCopyRename] = useState<{
    srcPath: string
    baseDir: string
    defaultName: string
  } | null>(null)
  const [copyRenameValue, setCopyRenameValue] = useState('')
  const [copyRenameError, setCopyRenameError] = useState('')
  const [dragOver, setDragOver] = useState(false)
  // Directory row currently under a dragged item (highlight + drop target).
  const [dropTargetPath, setDropTargetPath] = useState<string | null>(null)
  // Tree rows being dragged within this panel (moved on drop).
  const [draggingPaths, setDraggingPaths] = useState<Set<string>>(new Set())
  const internalDragRef = useRef<TreeNode[] | null>(null)
  const dragGhostRef = useRef<HTMLDivElement | null>(null)
  // Per-file transfer rows shown in the bottom progress panel. Both upload and
  // download batches populate this list so the user sees one row per file
  // (filename + progress bar + speed) instead of a single shared progress bar.
  // The rows are the app-wide queue (v8-P4): the drawer's transfer tab reads the
  // same list, so closing this panel no longer discards what is in flight.
  const transferRows = useTransferRows()
  const transferNow = useTransferClock(transferRows)
  const setTransferRows = useUpdateTransferRows()
  // Keys of rows the user cancelled. The sequential transfer loops consult it
  // to skip cancelled queued files and to mark an aborted in-flight file as
  // 'cancelled' instead of 'error'.
  const cancelledKeysRef = useRef<Set<string>>(new Set())
  // Height of the transfer list panel; user can drag the handle on its top edge.
  const [transfersPanelHeight, setTransfersPanelHeight] = useState(140)
  const panelRef = useRef<HTMLDivElement>(null)
  const contextMenuRef = useRef<HTMLDivElement>(null)
  const [contextMenuStyle, setContextMenuStyle] = useState<React.CSSProperties>({})

  // The date column is shown only when a row still has room for a readable
  // filename after the fixed metadata columns; resizing the sidebar re-evaluates.
  useEffect(() => {
    const el = panelRef.current
    if (!el) return
    const update = () => setPanelWidth(el.getBoundingClientRect().width)
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // Close the sort menu on outside click / Escape.
  useEffect(() => {
    if (!sortOpen) return
    const close = () => setSortOpen(false)
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSortOpen(false)
    }
    document.addEventListener('click', close)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('click', close)
      document.removeEventListener('keydown', onKey)
    }
  }, [sortOpen])

  const sortedTree = useMemo(() => sortFileNodes(tree, fileSort), [tree, fileSort])

  const updateFileSort = (next: FileSortState) => {
    setFileSort(next)
    saveFileSort(next)
  }

  const updateFileViewPrefs = (next: FileViewPrefs) => {
    setFileViewPrefs(next)
    saveFileViewPrefs(next)
  }

  const toggleSortMenu = () => {
    if (!sortOpen) {
      const rect = sortBtnRef.current?.getBoundingClientRect()
      if (rect) {
        setSortPos({
          x: Math.max(8, Math.min(window.innerWidth - 180, rect.right - 170)),
          y: rect.bottom + 4,
        })
      }
    }
    setSortOpen((v) => !v)
  }

  const sortKeyLabel = (key: FileSortKey) =>
    key === 'name' ? t('fileSortName') : key === 'size' ? t('fileSortSize') : t('fileSortModified')
  const [sftpUser, setSftpUser] = useState<string | null>(null)
  const [showSwitchUser, setShowSwitchUser] = useState(false)
  const [switchUsername, setSwitchUsername] = useState('')
  const [switchPassword, setSwitchPassword] = useState('')
  const [editingPath, setEditingPath] = useState(false)
  const [editPathValue, setEditPathValue] = useState('')

  /* ---- outward browse state ---- */
  // Held in a ref: the callback is an inline arrow at the call site, and an
  // effect keyed on it would re-report on every render of the parent — which, in
  // the dual-pane view, is the parent this reports to.
  const onBrowseChangeRef = useRef(onBrowseChange)
  onBrowseChangeRef.current = onBrowseChange
  useEffect(() => {
    const report = onBrowseChangeRef.current
    if (!report) return
    // A local panel opened at "" only ever knows the empty string — the backend
    // resolves it to the user's home — but a transfer needs a real directory to
    // write into. Every listing of "" comes back with absolute child paths, so
    // the parent of the first one *is* that directory. Reported outward only:
    // the panel keeps displaying (and navigating from) the path it was given.
    let path = currentPath
    if (path.length === 0) {
      const first = sortedTree.find((n) => n.path.includes('/'))
      if (first) path = getParentDir(first.path)
    }
    const selected = [...selPaths].map((p) => {
      const node = findNode(sortedTree, p)
      return {
        path: p,
        name: node?.name ?? p.split('/').filter(Boolean).pop() ?? p,
        isDir: node?.isDir ?? false,
      }
    })
    report({ path, selected })
  }, [currentPath, selPaths, sortedTree])

  /* ---- sync ---- */
  const syncRef = useRef(syncEnabled)
  syncRef.current = syncEnabled
  const rootPathRef = useRef(rootPath)
  rootPathRef.current = rootPath
  const lastPolledPath = useRef<string | null>(null)

  const cdToTerminal = useCallback(
    async (path: string) => {
      if (!syncRef.current || sessionTabId == null) return
      const cmd = path === '.' ? 'cd\n' : `cd "${path}"\n`
      try {
        await sendInput(sessionTabId, cmd)
      } catch {
        /* ignore */
      }
    },
    [sessionTabId],
  )

  /* ---- tree load ---- */
  const loadRootDir = useCallback(
    async (path: string, sendCd = false, opts?: { silent?: boolean }): Promise<string | null> => {
      const silent = opts?.silent === true
      const epoch = ++listingEpochRef.current
      // A silent attempt is part of the first-load retry window: publishing `loading`
      // and then the failure on every round is what made the panel blink.
      if (!silent) {
        setLoading(true)
        setError('')
      }
      try {
        const result = await fsListFiles(target, path)
        if (epoch !== listingEpochRef.current) return null
        setTree(result.map(toNode))
        setCurrentPath(path)
        setError('')
        if (sendCd) cdToTerminal(path)
        return null
      } catch (e) {
        if (epoch !== listingEpochRef.current) return null
        const message = String(e)
        if (!silent) setError(message)
        return message
      } finally {
        if (!silent && epoch === listingEpochRef.current) setLoading(false)
      }
    },
    [target, cdToTerminal],
  )

  // Refresh: re-load root + re-load any previously expanded directories
  const refresh = useCallback(async () => {
    const epoch = ++listingEpochRef.current
    setLoading(true)
    setError('')
    const reloadDir = async (
      path: string,
      prevMap?: Map<string, TreeNode>,
    ): Promise<TreeNode[]> => {
      const result = await fsListFiles(target, path)
      const nodes: TreeNode[] = result.map(toNode)
      if (prevMap) {
        for (const n of nodes) {
          const old = prevMap.get(n.path)
          // Only re-expand directories the user had expanded; keep collapsed
          // ones collapsed (and don't re-load their children).
          if (old && old.isDir && old.expanded && old.loaded) {
            n.expanded = true
            n.loaded = true
            const childMap = new Map<string, TreeNode>()
            for (const c of old.children ?? []) childMap.set(c.path, c)
            n.children = await reloadDir(n.path, childMap)
          }
        }
      }
      return nodes
    }
    try {
      const prevMap = new Map<string, TreeNode>()
      for (const n of tree) prevMap.set(n.path, n)
      const newTree = await reloadDir(currentPath, prevMap)
      if (epoch !== listingEpochRef.current) return
      setTree(newTree)
    } catch (e) {
      if (epoch !== listingEpochRef.current) return
      setError(String(e))
    } finally {
      if (epoch === listingEpochRef.current) setLoading(false)
    }
  }, [target, currentPath, tree])

  // Partial refresh: reload a single directory's listing instead of the whole
  // tree. When `path` is the currently browsed directory the root listing is
  // replaced; any other directory is located in the tree (if it's visible) and
  // its children are replaced. mergePreservingExpansion keeps the expansion /
  // loaded / children state of subdirectories still present, so a write
  // operation never collapses the user's expanded subtree. Directories not
  // currently in the visible tree are skipped — they'll be fetched fresh when
  // expanded.
  const reloadDirectory = useCallback(
    async (path: string) => {
      const epoch = listingEpochRef.current
      try {
        const result = await fsListFiles(target, path)
        if (epoch !== listingEpochRef.current) return
        const fresh = result.map(toNode)
        const norm = normalizePath(path)
        const node = findNode(tree, norm)
        // A visible node wins over the listing-root test: a directory that is
        // itself rendered must have *its* children swapped, never the root.
        if (norm === normalizePath(currentPath) || (!node && isListingRoot(tree, norm))) {
          // Top-level listing: merge, preserving expansion of surviving dirs.
          setTree((t) => mergePreservingExpansion(t, fresh))
        } else if (node && node.isDir) {
          // The directory is visible in the tree: swap only its children.
          // `getParentDir` returns a trailing slash (`/a/b/`) while tree node
          // paths never carry one, so match against the normalized path —
          // otherwise deletes/renames deep inside an expanded subtree would
          // silently fail to refresh the listing.
          setTree((t) =>
            updateNode(t, norm, (n) => ({
              ...n,
              loaded: true,
              loading: false,
              children: mergePreservingExpansion(n.children ?? [], fresh),
            })),
          )
        } else {
          // The target directory isn't in the visible tree (e.g. the panel
          // is rooted at a path whose absolute form was never rendered, or the
          // directory was never expanded). Fall back to a full refresh so the
          // change still shows up.
          await refresh()
        }
      } catch (e) {
        if (epoch !== listingEpochRef.current) return
        setError(String(e))
      }
    },
    [target, currentPath, tree, refresh],
  )

  // Refresh the listing that holds `filePath` — the editor's save path. Kept
  // separate from `refreshDirectory` so callers outside the panel never have to
  // duplicate `getParentDir`'s edge cases (Windows drive roots, multi-level
  // `/`, trailing slashes).
  const refreshForFile = useCallback(
    (filePath: string) => {
      void reloadDirectory(getParentDir(filePath))
    },
    [reloadDirectory],
  )

  useImperativeHandle(ref, () => ({ refresh, refreshDirectory: reloadDirectory, refreshForFile }), [
    refresh,
    reloadDirectory,
    refreshForFile,
  ])

  // Load the local drive list once for the location dropdown (Windows only;
  // returns empty on other platforms).
  useEffect(() => {
    let active = true
    listLocalDrives()
      .then((d) => {
        if (active) setDrives(d)
      })
      .catch(() => {
        if (active) setDrives([])
      })
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    listingEpochRef.current += 1
    if (isConnected) {
      // Restore the directory the user left when they last browsed this
      // filesystem (targetKey) so switching to another terminal and back does
      // not reset the file list. BUT only when the *target* actually switches —
      // on a `cd` in the same session we keep following the shell via
      // `remoteCwd` (the Terminal-reported real working directory), which is far
      // more accurate than the backend's `$HOME` fallback. A fresh/unvisited
      // target (no cache) also uses `remoteCwd` when available.
      const targetChanged = lastConnectTargetRef.current !== targetKey
      lastConnectTargetRef.current = targetKey
      // Same target, already initialized: following the shell's `cd` is the
      // shell-sync effect's job (gated on syncEnabled). Return here so a
      // terminal `cd` with sync disabled leaves the panel completely untouched —
      // neither the browsed path nor the listing is yanked.
      if (!targetChanged && targetInitRef.current === targetKey) return
      const cached = filePanelBrowseCache[targetKey]
      // Docker container filesystems uniformly open at the root "/" — the
      // shell-reported cwd (remoteCwd) describes the container shell's working
      // directory, and a cached browse path from an earlier visit is not
      // restored either; the container's file list always starts at "/".
      const startPath = isDockerTarget(target)
        ? '/'
        : targetChanged && cached
          ? cached.currentPath
          : (remoteCwd ?? defaultPath)
      const startRoot =
        isDockerTarget(target) || target.kind === 'k8sPod'
          ? '/'
          : targetChanged && cached
            ? cached.rootPath
            : (remoteCwd ?? defaultPath)
      setCurrentPath(startPath)
      setRootPath(startRoot)
      // Non-session targets (jump/docker) can be addressed through a freshly
      // opened SSH session whose handle is not ready yet; retry the first list
      // until it succeeds so the panel fills in instead of showing an error.
      let cancelled = false
      let attempt = 0
      let timer: ReturnType<typeof setTimeout> | undefined
      setBooting(true)
      const attemptLoad = async () => {
        if (cancelled) return
        // Silent inside the window: the retry decides what to publish, once.
        const failure = await loadRootDir(startPath, false, { silent: true })
        if (cancelled) return
        if (failure == null) {
          targetInitRef.current = targetKey
          setBooting(false)
          return
        }
        // Only "the session is not up yet" can heal by waiting — a missing shell, a
        // denied path or a vanished container is final. Retrying those every 250ms
        // is what made the panel blink.
        if (attempt < 5 && isTransientFsError(failure)) {
          const delay = Math.min(2000, 250 * 2 ** attempt)
          attempt++
          timer = setTimeout(attemptLoad, delay)
          return
        }
        setBooting(false)
        setError(failure)
      }
      attemptLoad()
      if (sessionTabId != null) {
        getSftpUser(sessionTabId)
          .then(setSftpUser)
          .catch(() => {})
      }
      return () => {
        cancelled = true
        if (timer) clearTimeout(timer)
      }
    }
    // Disconnected: no retry window is open, so the placeholder must not stay.
    setBooting(false)
  }, [isConnected, sessionTabId, targetKey, defaultPath, remoteCwd])

  // Persist the browse state per target so switching back restores it. Runs
  // whenever the user navigates (currentPath/rootPath change). On the render
  // right after a target switch, currentPath is still the PREVIOUS target's
  // value — skip that write (guard below) so the new target's cached path is
  // never seeded with a stale path from the old target.
  useEffect(() => {
    if (!isConnected) return
    if (lastTargetKeyRef.current !== targetKey) {
      lastTargetKeyRef.current = targetKey
      return
    }
    filePanelBrowseCache[targetKey] = { currentPath, rootPath }
  }, [isConnected, currentPath, rootPath, targetKey])

  // Shell → FilePanel sync (main session only). Follow the real working
  // directory reported by the Terminal (`remoteCwd`, which tracks `cd` in the
  // interactive shell). We deliberately do NOT fall back to `poll_working_dir`:
  // that command opens a fresh exec channel whose `pwd` returns the login/$HOME
  // directory, which is wrong as soon as the shell has `cd`'d anywhere else.
  useEffect(() => {
    if (!syncEnabled || !isConnected || sessionTabId == null) return
    let active = true
    const poll = async () => {
      if (!active || document.hidden) return
      try {
        const remotePath = remoteCwd
        if (!active || !remotePath) return
        if (remotePath !== lastPolledPath.current) {
          lastPolledPath.current = remotePath
          // Always follow the shell's real cwd. The `lastPolledPath` check above
          // already prevents redundant reloads when the directory is unchanged,
          // so there's no need to gate on `isWithinRoot` — that guard would leave
          // the panel stuck at an ancestor (e.g. `$HOME`) after the shell `cd`s
          // into a sibling/descendant directory, breaking click resolution.
          loadRootDir(remotePath, false)
        }
      } catch {
        /* ignore */
      }
    }
    poll()
    const interval = setInterval(poll, 5000)
    // Resume promptly when the panel/window becomes visible again.
    const onVisible = () => {
      if (!document.hidden && active) void poll()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      active = false
      clearInterval(interval)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [syncEnabled, isConnected, sessionTabId, loadRootDir, remoteCwd])

  // Transfer progress is applied by the app-wide queue (src/lib/transferQueue.ts):
  // the rows outlived this panel in v8-P4, so the listener had to as well.

  // Close context menu
  useEffect(() => {
    if (!contextMenu) return
    const handler = () => setContextMenu(null)
    document.addEventListener('click', handler)
    return () => document.removeEventListener('click', handler)
  }, [contextMenu])

  // Close the location dropdown on outside click / Escape.
  useEffect(() => {
    if (!jumpOpen) return
    const onDocClick = () => setJumpOpen(false)
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setJumpOpen(false)
    }
    document.addEventListener('click', onDocClick)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('click', onDocClick)
      document.removeEventListener('keydown', onKey)
    }
  }, [jumpOpen])

  useLayoutEffect(() => {
    if (!contextMenu || !contextMenuRef.current) return
    const menu = contextMenuRef.current
    const rect = menu.getBoundingClientRect()
    const overflowY = contextMenu.y + rect.height - window.innerHeight
    const overflowX = contextMenu.x + rect.width - window.innerWidth
    setContextMenuStyle({
      left: overflowX > 0 ? contextMenu.x - overflowX - 4 : contextMenu.x,
      top: overflowY > 0 ? contextMenu.y - rect.height : contextMenu.y,
    })
  }, [contextMenu])

  /* ---- tree actions ---- */

  const toggleDir = useCallback(
    async (node: TreeNode) => {
      if (node.expanded) {
        setTree((t) => updateNode(t, node.path, (n) => ({ ...n, expanded: false })))
      } else {
        if (!node.loaded) {
          const epoch = listingEpochRef.current
          setTree((t) => updateNode(t, node.path, (n) => ({ ...n, loading: true })))
          try {
            const result = await fsListFiles(target, node.path)
            if (epoch !== listingEpochRef.current) return
            setTree((t) =>
              updateNode(t, node.path, (n) => ({
                ...n,
                expanded: true,
                loaded: true,
                loading: false,
                children: result.map(toNode),
              })),
            )
          } catch {
            if (epoch !== listingEpochRef.current) return
            setTree((t) => updateNode(t, node.path, (n) => ({ ...n, loading: false })))
          }
        } else {
          setTree((t) => updateNode(t, node.path, (n) => ({ ...n, expanded: true })))
        }
      }
    },
    [target],
  )

  /* ---- transfer list helpers ---- */
  /**
   * Append new transfer rows while keeping in-flight ones. Rows whose key
   * already exists are replaced (avoids duplicate React keys).
   */
  const mergeRows = (prev: TransferRow[], next: TransferRow[]): TransferRow[] => {
    const nextKeys = new Set(next.map((r) => r.key))
    // A fresh batch supersedes any previous cancel state for those keys.
    for (const k of nextKeys) cancelledKeysRef.current.delete(k)
    return [...prev.filter((r) => !nextKeys.has(r.key)), ...next]
  }

  /* ---- upload ---- */
  const uploadFiles = useCallback(
    async (paths: string[], baseDir?: string) => {
      setError('')
      // `baseDir` is the directory the files should be uploaded into; when
      // omitted the currently browsed directory is used.
      const targetDir = baseDir && baseDir.length > 0 ? baseDir : currentPath
      const rows: TransferRow[] = paths.map((localPath) => {
        // Key by the normalized full local path so same-named files from
        // different folders each get their own row (React keys must be unique).
        const normalizedPath = localPath.replace(/\\/g, '/')
        const fileName = normalizedPath.split('/').pop() || 'uploaded_file'
        return {
          key: `upload:${normalizedPath}`,
          filename: fileName,
          op: 'upload',
          status: 'queued',
          transferred: 0,
          total: 0,
          speed: '',
          tabId: sessionTabId ?? undefined,
          ownerTabId: tabId,
          retry: {
            kind: 'upload-file',
            target,
            localPath,
            remotePath: join(targetDir, fileName),
          },
        }
      })
      setTransferRows((prev) => mergeRows(prev, rows))
      // Each file opens its own SFTP session on the backend; uploading several
      // in parallel lets the SSH handshakes overlap and keeps the pipe full.
      let firstError: string | null = null
      await runConcurrent(paths, UPLOAD_CONCURRENCY, async (localPath, i) => {
        // Skip files the user cancelled while they were still queued.
        if (cancelledKeysRef.current.has(rows[i].key)) return
        const fileName = rows[i].filename
        const remotePath = join(targetDir, fileName)
        setTransferRows((prev) =>
          prev.map((r) => (r.key === rows[i].key ? { ...r, status: 'active' } : r)),
        )
        try {
          await fsUploadFile(target, localPath, remotePath)
          setTransferRows((prev) =>
            prev.map((r) =>
              r.key === rows[i].key ? { ...r, status: 'done', transferred: r.total } : r,
            ),
          )
        } catch (e) {
          const cancelled = cancelledKeysRef.current.has(rows[i].key)
          setTransferRows((prev) =>
            prev.map((r) =>
              r.key === rows[i].key
                ? {
                    ...r,
                    status: cancelled ? 'cancelled' : 'error',
                    error: cancelled ? undefined : String(e),
                  }
                : r,
            ),
          )
          if (!cancelled && !firstError) firstError = `Upload ${fileName} failed: ${e}`
        }
      })
      if (firstError) setError(firstError)
      reloadDirectory(targetDir)
    },
    [target, currentPath, reloadDirectory],
  )

  /**
   * Upload one or more local files/folders (real filesystem paths from the
   * native picker, clipboard paste, or Tauri drag-drop) into `baseDir` (or the
   * currently browsed directory). Each path gets ONE aggregate progress row
   * and is uploaded by the Rust backend, which walks directories once with
   * walkdir and streams every file over a shared SFTP connection — no
   * per-chunk IPC.
   */
  const uploadLocalPaths = useCallback(
    async (localPaths: string[], baseDir?: string) => {
      setError('')
      const targetDir = baseDir && baseDir.length > 0 ? baseDir : currentPath
      const rows: TransferRow[] = localPaths.map((localPath) => {
        const normalizedPath = localPath.replace(/\\/g, '/')
        const name = normalizedPath.split('/').pop() || 'upload'
        return {
          key: `upload-dir:${normalizedPath}`,
          filename: name + '/',
          op: 'upload',
          status: 'queued',
          transferred: 0,
          total: 0,
          speed: '',
          tabId: sessionTabId ?? undefined,
          ownerTabId: tabId,
          retry: { kind: 'upload-dir', target, localPath, remoteDir: targetDir },
        }
      })
      setTransferRows((prev) => mergeRows(prev, rows))
      let firstError: string | null = null
      await runConcurrent(localPaths, UPLOAD_CONCURRENCY, async (localPath, i) => {
        const key = rows[i].key
        if (cancelledKeysRef.current.has(key)) return
        setTransferRows((prev) => prev.map((r) => (r.key === key ? { ...r, status: 'active' } : r)))
        try {
          const summary = await fsUploadLocalDir(target, localPath, targetDir)
          setTransferRows((prev) =>
            prev.map((r) =>
              r.key === key
                ? {
                    ...r,
                    status: 'done',
                    transferred: summary.doneBytes,
                    total: summary.totalBytes,
                  }
                : r,
            ),
          )
        } catch (e) {
          const cancelled = cancelledKeysRef.current.has(key)
          setTransferRows((prev) =>
            prev.map((r) =>
              r.key === key
                ? {
                    ...r,
                    status: cancelled ? 'cancelled' : 'error',
                    error: cancelled ? undefined : String(e),
                  }
                : r,
            ),
          )
          if (!cancelled && !firstError) firstError = `Upload ${rows[i].filename} failed: ${e}`
        }
      })
      if (firstError) setError(firstError)
      reloadDirectory(targetDir)
    },
    [target, currentPath, reloadDirectory],
  )

  // Drag-drop: `dragDropEnabled: false` keeps WebView2's external drops enabled,
  // so the panel receives normal HTML5 drag events (used for the cursor and the
  // target-folder highlight). On drop we deliberately do NOT call preventDefault
  // on the drop event, so the browser's default action (navigate to the dropped
  // file/folder) fires `NavigationStarting`/`NewWindowRequested` in Rust, which
  // cancels it and emits `native-drag-drop` carrying the REAL local path — the
  // frontend then uploads it via `uploadLocalPaths` (Rust walkdir, one aggregate
  // progress row per item, exactly like the Upload folder button).
  const pendingDropRef = useRef<{ x: number; y: number } | null>(null)
  const rowAt = (el: Element | null): string | null =>
    el?.closest?.('[data-dir-path]')?.getAttribute('data-dir-path') ?? null

  // Resolve where an internal drag would land: a directory row, or the blank
  // area of the list (the browsed directory). File rows, self/descendant drops
  // and selections already inside the destination return null so the drop is
  // refused.
  const resolveMoveTarget = (
    el: Element | null,
    srcs: TreeNode[],
  ): { dir: string; rowPath: string | null; moves: TreeNode[] } | null => {
    const dirPath = rowAt(el)
    let dir: string
    let rowPath: string | null = null
    if (dirPath) {
      dir = dirPath
      rowPath = dirPath
    } else if (el?.closest?.('.tree-row')) {
      return null
    } else if (el?.closest?.('.file-list')) {
      dir = resolveListedDir(currentPath, tree)
    } else {
      return null
    }
    const moves: TreeNode[] = []
    for (const src of srcs) {
      const blocked = moveBlockReason(src, dir)
      if (blocked === 'into-self') return null
      if (blocked === 'same-parent') continue
      moves.push(src)
    }
    return moves.length > 0 ? { dir, rowPath, moves } : null
  }

  const moveNodes = async (nodes: TreeNode[], destDir: string) => {
    const dest = normalizePath(destDir)
    const items = nodes.map((node) => ({ node, destPath: join(dest, node.name) }))
    const seen = new Set<string>()
    for (const item of items) {
      const key = pathKey(item.destPath)
      if (seen.has(key)) {
        const msg = t('fileMoveConflict', { name: item.node.name })
        setError(msg)
        setFileToast({ kind: 'error', text: msg })
        return
      }
      seen.add(key)
      try {
        if (await fsPathExists(target, item.destPath)) {
          const msg = t('fileMoveConflict', { name: item.node.name })
          setError(msg)
          setFileToast({ kind: 'error', text: msg })
          return
        }
      } catch {
        // Existence probe failed; let the backend reject a real clash.
      }
    }

    const moved: typeof items = []
    let firstError = ''
    for (const item of items) {
      try {
        await fsRenameFile(target, item.node.path, item.destPath)
        moved.push(item)
      } catch (e) {
        if (!firstError) firstError = String(e)
      }
    }
    if (moved.length === 0) {
      if (firstError) {
        setError(firstError)
        setFileToast({ kind: 'error', text: firstError })
      }
      return
    }

    setSelPaths((prev) => {
      const next = new Set(prev)
      for (const item of moved) {
        for (const p of [...next]) {
          if (isSelfOrDescendant(p, item.node.path)) next.delete(p)
        }
      }
      return next
    })
    if (copiedNode && moved.some((it) => isSelfOrDescendant(copiedNode.path, it.node.path))) {
      setCopiedNode(null)
    }
    const dirs = new Set<string>([dest])
    for (const item of moved) dirs.add(normalizePath(getParentDir(item.node.path)))
    if (firstError) {
      setError(firstError)
      setFileToast({ kind: 'error', text: firstError })
    } else {
      setError('')
      setFileToast({
        kind: 'success',
        text:
          moved.length === 1
            ? t('fileMovedTo', { name: moved[0].node.name, dest })
            : t('fileMovedCount', { count: moved.length, dest }),
      })
    }
    for (const dir of dirs) void reloadDirectory(dir)
  }

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault()
    const el = document.elementFromPoint(e.clientX, e.clientY)
    const inPanel = panelRef.current?.contains(el) ?? false
    const src = internalDragRef.current
    if (src) {
      const hit = inPanel ? resolveMoveTarget(el, src) : null
      setDragOver(hit != null)
      setDropTargetPath(hit?.rowPath ?? null)
      if (e.dataTransfer) e.dataTransfer.dropEffect = hit ? 'move' : 'none'
      return
    }
    if (hasInternalDragType(e)) {
      // An internal drag from another file panel: not a move within this one.
      setDragOver(false)
      setDropTargetPath(null)
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'none'
      return
    }
    setDragOver(inPanel)
    setDropTargetPath(inPanel ? rowAt(el) : null)
  }

  // Clear the drag highlight (panel box + folder drop-target). Safe to call
  // from any drag-related event; idempotent.
  const clearDragHighlight = useCallback(() => {
    setDragOver(false)
    setDropTargetPath(null)
  }, [])

  const clearDragGhost = useCallback(() => {
    dragGhostRef.current?.remove()
    dragGhostRef.current = null
  }, [])

  const handleDragLeave = (e: React.DragEvent) => {
    // On leaving the panel for a sibling element, relatedTarget is that
    // element; when the drag leaves the window entirely, relatedTarget is null.
    // Only keep the highlight while the pointer is genuinely still inside.
    const rel = e.relatedTarget as Node | null
    if (rel === null || !panelRef.current?.contains(rel)) {
      setDragOver(false)
      setDropTargetPath(null)
    }
  }

  const handleDrop = (e: React.DragEvent) => {
    const src = internalDragRef.current
    if (src || hasInternalDragType(e)) {
      e.preventDefault()
      e.stopPropagation()
      if (src) {
        const el = document.elementFromPoint(e.clientX, e.clientY)
        const inPanel = panelRef.current?.contains(el) ?? false
        const hit = inPanel ? resolveMoveTarget(el, src) : null
        if (hit) void moveNodes(hit.moves, hit.dir)
      }
      internalDragRef.current = null
      setDraggingPaths(new Set())
      clearDragGhost()
      clearDragHighlight()
      return
    }
    // Record the drop position for the async Rust event. Do NOT preventDefault:
    // the browser's default action navigates to the dropped file, which is how
    // Rust recovers the real local path. Clear the highlight immediately — the
    // actual upload is triggered asynchronously by the `native-drag-drop` event.
    const el = document.elementFromPoint(e.clientX, e.clientY)
    pendingDropRef.current = panelRef.current?.contains(el) ? { x: e.clientX, y: e.clientY } : null
    clearDragHighlight()
  }

  useEffect(() => {
    let disposed = false
    let unlisten: (() => void) | null = null

    // Safety net: whenever a drag operation ends anywhere in the document
    // (dropped, cancelled, or released outside the panel), clear the highlight.
    // This covers native OS drags whose `dragend`/`dragleave` never reach the
    // panel element.
    const onDragEnd = () => {
      internalDragRef.current = null
      setDraggingPaths(new Set())
      clearDragGhost()
      clearDragHighlight()
    }
    document.addEventListener('dragend', onDragEnd)
    document.addEventListener('drop', onDragEnd)

    listen<{ type: string; paths: string[] }>('native-drag-drop', (event) => {
      const payload = event.payload
      console.log('[native-drag-drop]', payload.type, payload.paths)
      if (payload.type !== 'drop' || !payload.paths || payload.paths.length === 0) return
      // Only upload if the drop was over the panel (position recorded in the
      // HTML5 drop handler); drops elsewhere are ignored.
      const pos = pendingDropRef.current
      pendingDropRef.current = null
      if (!pos) return
      const baseDir = rowAt(document.elementFromPoint(pos.x, pos.y)) ?? undefined
      uploadLocalPaths(payload.paths, baseDir)
      clearDragHighlight()
    }).then((fn) => {
      if (disposed) fn()
      else unlisten = fn
    })
    return () => {
      disposed = true
      document.removeEventListener('dragend', onDragEnd)
      document.removeEventListener('drop', onDragEnd)
      unlisten?.()
    }
  }, [uploadLocalPaths, clearDragHighlight, clearDragGhost])

  const handleUpload = async () => {
    setContextMenu(null)
    try {
      const selected = await open({ multiple: true, title: t('selectUploadFiles') })
      if (!selected) return
      const paths = Array.isArray(selected) ? selected : [selected]
      if (paths.length > 0) await uploadFiles(paths)
    } catch (e) {
      setError(String(e))
    }
  }

  /** Pick a local folder and upload its whole tree (walkdir scan on the Rust side). */
  const handleUploadFolder = async () => {
    setContextMenu(null)
    try {
      const folder = await open({ directory: true, title: t('selectUploadFolder') })
      if (!folder) return
      await uploadLocalPaths([folder])
    } catch (e) {
      setError(String(e))
    }
  }

  /**
   * Perform the actual remote-internal copy once a final name is decided.
   */
  const doRemoteCopy = async (srcPath: string, baseDir: string, destName: string) => {
    try {
      await fsCopy(target, srcPath, baseDir, destName)
      setCopiedNode(null)
      setCopyRename(null)
      setFileToast({ kind: 'success', text: `Copied to ${join(baseDir, destName)}` })
      reloadDirectory(baseDir)
    } catch (e) {
      setError(String(e))
      setFileToast({ kind: 'error', text: String(e) })
    }
  }

  /**
   * Remote-internal paste: copy the currently `copiedNode` (set by the "Copy"
   * action) into `node`'s directory, or the browsed directory when pasting on a
   * file / blank area. If the destination already contains an item with the
   * same name, a rename prompt is shown instead of silently auto-suffixing.
   */
  const handleRemotePaste = async (node: TreeNode | null) => {
    if (!copiedNode) return
    const baseDir = node && node.isDir ? node.path : currentPath
    const src = copiedNode
    const srcName = src.path.split('/').pop() || src.name || 'copy'
    const dest = join(baseDir, srcName)

    let exists = false
    try {
      exists = await fsPathExists(target, dest)
    } catch {
      exists = false
    }
    if (exists) {
      // Find a guaranteed-free default name ("report copy.txt", then
      // "report copy 2.txt", ...) so the first "Copy" click always works even
      // when the suggested name itself already exists in the destination.
      let n = 1
      let candidate = copyNameWithIndex(srcName, n)
      try {
        while (await fsPathExists(target, join(baseDir, candidate))) {
          n += 1
          candidate = copyNameWithIndex(srcName, n)
        }
      } catch {
        candidate = withCopySuffix(srcName)
      }
      setCopyRename({ srcPath: src.path, baseDir, defaultName: candidate })
      setCopyRenameValue(candidate)
      setCopyRenameError('')
      setContextMenu(null)
      return
    }
    await doRemoteCopy(src.path, baseDir, srcName)
  }

  /**
   * Confirm the copy-rename prompt: validate the entered name and, if it still
   * clashes, keep the dialog open with an error; otherwise perform the copy.
   */
  const confirmCopyRename = async () => {
    if (!copyRename) return
    const name = copyRenameValue.trim()
    if (!name) {
      setCopyRenameError('Please enter a name')
      return
    }
    const dest = join(copyRename.baseDir, name)
    try {
      const exists = await fsPathExists(target, dest)
      if (exists) {
        setCopyRenameError(`'${name}' already exists`)
        return
      }
    } catch {
      // If the existence check fails, proceed and let the backend reject.
    }
    await doRemoteCopy(copyRename.srcPath, copyRename.baseDir, name)
  }

  /**
   * "Paste" context-menu action. If a remote node was copied via the "Copy"
   * action, this performs a remote-internal copy into the target directory.
   * Otherwise it uploads the files currently in the system clipboard
   * (Windows Explorer Ctrl+C). A right-click on a directory targets that
   * directory; a right-click on a file or blank area targets the browsed dir.
   */
  const handlePaste = async (node: TreeNode | null) => {
    setContextMenu(null)
    if (copiedNode) {
      await handleRemotePaste(node)
      return
    }
    let paths: string[]
    try {
      paths = await getClipboardFiles()
    } catch (e) {
      setError(String(e))
      return
    }
    if (!paths || paths.length === 0) {
      setError('Clipboard contains no files. Copy files in Explorer first (Ctrl+C).')
      return
    }
    // Right-clicking a directory pastes into it; right-clicking a non-directory
    // (file or blank area) pastes into the currently browsed directory.
    const baseDir = node && node.isDir ? node.path : currentPath
    await uploadFiles(paths, baseDir)
  }

  /* ---- context-menu actions ---- */

  // All selected nodes, in tree order (directories included).
  const selectedNodes = useMemo(() => {
    const out: TreeNode[] = []
    const collect = (ns: TreeNode[]) => {
      for (const n of ns) {
        if (selPaths.has(n.path)) out.push(n)
        if (n.children) collect(n.children)
      }
    }
    collect(sortedTree)
    return out
  }, [selPaths, sortedTree])

  // All selected non-directory nodes (used for multi-file download).
  const selectedFiles = useMemo(() => selectedNodes.filter((n) => !n.isDir), [selectedNodes])

  const resolveBaseDir = (baseNode: TreeNode | null): string => {
    if (baseNode) return baseNode.isDir ? baseNode.path : getParentDir(baseNode.path)
    return currentPath
  }

  const newFile = (baseNode: TreeNode | null) => {
    setContextMenu(null)
    setCreateModal({ baseDir: resolveBaseDir(baseNode), kind: 'file' })
    setCreateValue('')
    setCreateError('')
  }

  const newFolder = (baseNode: TreeNode | null) => {
    setContextMenu(null)
    setCreateModal({ baseDir: resolveBaseDir(baseNode), kind: 'folder' })
    setCreateValue('')
    setCreateError('')
  }

  /**
   * Confirm the New File / New Folder dialog: validate the name, refuse to
   * overwrite an existing entry, then create it.
   */
  const confirmCreate = async () => {
    if (!createModal) return
    const name = createValue.trim()
    if (!name) {
      setCreateError('Please enter a name')
      return
    }
    const dest = join(createModal.baseDir, name)
    try {
      if (await fsPathExists(target, dest)) {
        setCreateError(`'${name}' already exists`)
        return
      }
    } catch {
      // If the existence check fails, proceed and let the backend reject.
    }
    try {
      if (createModal.kind === 'folder') {
        await fsCreateDirectory(target, dest)
      } else {
        await fsWriteFileContent(target, dest, '', 'utf-8')
      }
      setCreateModal(null)
      reloadDirectory(createModal.baseDir)
      setFileToast({
        kind: 'success',
        text: `${createModal.kind === 'folder' ? 'Folder' : 'File'} created: ${dest}`,
      })
    } catch (e) {
      setError(String(e))
      setCreateError(String(e))
    }
  }

  const handleRename = (node: TreeNode) => {
    setContextMenu(null)
    setRenameValue(node.name)
    setRenameTarget(node)
  }

  const formatPermOctal = (bits: number): string => {
    const value = bits & 0o7777
    const octal = value.toString(8)
    return value & 0o7000 ? octal.padStart(4, '0') : octal.padStart(3, '0')
  }

  const openPermissions = (node: TreeNode) => {
    setContextMenu(null)
    const bits = parseFilePermissionBits(node.mode) ?? (node.isDir ? 0o755 : 0o644)
    setPermTarget(node)
    setPermBits(bits)
    setPermOctal(formatPermOctal(bits))
    setPermError('')
  }

  const togglePermissionBit = (bit: number) => {
    const next = permBits ^ bit
    setPermBits(next)
    setPermOctal(formatPermOctal(next))
    setPermError('')
  }

  const confirmPermissions = async () => {
    if (!permTarget) return
    const value = permOctal.trim()
    if (!/^[0-7]{3,4}$/.test(value) || parseInt(value, 8) > 0o7777) {
      setPermError(t('filePermOctalInvalid'))
      return
    }
    const node = permTarget
    setPermSaving(true)
    try {
      await fsChmod(target, node.path, parseInt(value, 8))
      setPermTarget(null)
      setError('')
      setFileToast({ kind: 'success', text: t('filePermissionsUpdated', { name: node.name }) })
      reloadDirectory(getParentDir(node.path))
    } catch (e) {
      setPermError(String(e))
    } finally {
      setPermSaving(false)
    }
  }

  const confirmRename = async () => {
    if (!renameTarget) return
    const newName = renameValue.trim()
    const node = renameTarget
    setRenameTarget(null)
    if (!newName || newName === node.name) return
    // A rename is scoped to the current directory: reject path separators and
    // `..` so a crafted name can't move the entry out of its parent (which
    // would also produce a malformed concatenated path downstream).
    if (/[/\\]/.test(newName) || newName === '..' || newName.startsWith('../')) {
      setError('Invalid name: cannot contain path separators or ".."')
      return
    }
    const parent = getParentDir(node.path)
    try {
      await fsRenameFile(target, node.path, join(parent, newName))
      reloadDirectory(parent)
    } catch (e) {
      setError(String(e))
    }
  }

  const handleDelete = (node: TreeNode) => {
    setContextMenu(null)
    setDeleteTargets([node])
  }

  const handleDeleteSelected = () => {
    setContextMenu(null)
    setDeleteTargets(selectedNodes)
  }

  const confirmDelete = async () => {
    if (deleteTargets.length === 0) return
    // A selected directory already takes its selected descendants with it, so
    // drop those to avoid a second delete (which would fail after the first).
    const targets = deleteTargets.filter(
      (n) =>
        !deleteTargets.some(
          (o) =>
            o !== n && o.isDir && n.path.startsWith(o.path.endsWith('/') ? o.path : o.path + '/'),
        ),
    )
    setDeleteTargets([])
    const parents = new Set<string>()
    let firstError = ''
    // Only the main session streams `transfer-progress` delete events, so the
    // per-directory progress row is offered there only.
    const showDirProgress = sessionTabId != null
    for (const node of targets) {
      const parent = getParentDir(node.path)
      if (node.isDir && showDirProgress) {
        const key = `delete:${node.path}`
        setTransferRows((prev) =>
          mergeRows(prev, [
            {
              key,
              filename: node.name + '/',
              op: 'delete',
              status: 'active',
              transferred: 0,
              total: 0,
              speed: '',
              tabId: sessionTabId ?? undefined,
              ownerTabId: tabId,
            },
          ]),
        )
        try {
          await fsDeleteFile(target, node.path, true)
          setTransferRows((prev) => prev.map((r) => (r.key === key ? { ...r, status: 'done' } : r)))
        } catch (e) {
          const cancelled = cancelledKeysRef.current.has(key)
          setTransferRows((prev) =>
            prev.map((r) =>
              r.key === key
                ? {
                    ...r,
                    status: cancelled ? 'cancelled' : 'error',
                    error: cancelled ? undefined : String(e),
                  }
                : r,
            ),
          )
          if (!cancelled && !firstError) firstError = String(e)
        }
      } else {
        try {
          await fsDeleteFile(target, node.path, node.isDir)
        } catch (e) {
          if (!firstError) firstError = String(e)
        }
      }
      parents.add(parent)
    }
    parents.forEach((p) => void reloadDirectory(p))
    setSelPaths((prev) => {
      const next = new Set(prev)
      targets.forEach((n) => next.delete(n.path))
      return next
    })
    if (firstError) setError(firstError)
  }

  const handleDownload = async (node: TreeNode) => {
    setContextMenu(null)
    if (node.isDir) {
      // Recursive directory download: pick a local target folder, then stream
      // the whole tree into it (backend walks once, emits per-file progress).
      try {
        const folder = await open({
          directory: true,
          title: t('selectDownloadFolder'),
          defaultPath: node.name,
        })
        if (!folder) return
        setTransferRows((prev) =>
          mergeRows(prev, [
            {
              key: `directory:${node.path}`,
              filename: node.name + '/',
              op: 'directory',
              status: 'queued',
              transferred: 0,
              total: 0,
              speed: '',
              tabId: sessionTabId ?? undefined,
              ownerTabId: tabId,
              retry: {
                kind: 'download-dir',
                target,
                remoteDir: node.path,
                localDir: folder as string,
              },
            },
          ]),
        )
        try {
          const summary = await fsDownloadDirectory(target, node.path, folder as string)
          setTransferRows((prev) =>
            prev.map((r) =>
              r.key === `directory:${node.path}`
                ? {
                    ...r,
                    status: 'done',
                    transferred: summary.doneBytes,
                    total: summary.totalBytes,
                  }
                : r,
            ),
          )
        } catch (e) {
          const key = `directory:${node.path}`
          const cancelled = cancelledKeysRef.current.has(key)
          setTransferRows((prev) =>
            prev.map((r) =>
              r.key === key
                ? {
                    ...r,
                    status: cancelled ? 'cancelled' : 'error',
                    error: cancelled ? undefined : String(e),
                  }
                : r,
            ),
          )
          if (!cancelled) setError(String(e))
        }
      } catch (e) {
        setError(String(e))
      }
      return
    }
    try {
      const filePath = await save({ title: t('saveFileAs'), defaultPath: node.name })
      if (filePath) {
        setTransferRows((prev) =>
          mergeRows(prev, [
            {
              key: `download:${node.path}`,
              filename: node.name,
              op: 'download',
              status: 'queued',
              transferred: 0,
              total: 0,
              speed: '',
              tabId: sessionTabId ?? undefined,
              ownerTabId: tabId,
              retry: {
                kind: 'download-file',
                target,
                remotePath: node.path,
                localPath: filePath as string,
              },
            },
          ]),
        )
        try {
          await fsDownloadFile(target, node.path, filePath as string)
          setTransferRows((prev) =>
            prev.map((r) =>
              r.key === `download:${node.path}`
                ? { ...r, status: 'done', transferred: r.total }
                : r,
            ),
          )
        } catch (e) {
          const key = `download:${node.path}`
          const cancelled = cancelledKeysRef.current.has(key)
          setTransferRows((prev) =>
            prev.map((r) =>
              r.key === key
                ? {
                    ...r,
                    status: cancelled ? 'cancelled' : 'error',
                    error: cancelled ? undefined : String(e),
                  }
                : r,
            ),
          )
          if (!cancelled) setError(String(e))
        }
      }
    } catch (e) {
      setError(String(e))
    }
  }

  /** Download several files (from multi-select) into a chosen local folder. */
  const downloadFiles = async (files: TreeNode[]) => {
    setContextMenu(null)
    const targets = files.filter((n) => !n.isDir)
    if (targets.length === 0) {
      setError('Downloading directories is not supported yet')
      return
    }
    let folder: string | null = null
    if (targets.length === 1) {
      const filePath = await save({ title: t('saveFileAs'), defaultPath: targets[0].name })
      if (!filePath) return
      await downloadFilesInto([{ file: targets[0], localPath: filePath as string }])
      return
    }
    // Reuses the directory-download key rather than adding a near-duplicate: the
    // two paths ask the user for the same thing — which local folder to put files in.
    folder = await open({ directory: true, title: t('selectDownloadFolder') })
    if (!folder) return
    const sep = (folder as string).includes('\\') ? '\\' : '/'
    await downloadFilesInto(
      targets.map((n) => ({
        file: n,
        localPath: `${(folder as string).replace(/[\\/]+$/, '')}${sep}${n.name}`,
      })),
    )
  }

  const downloadFilesInto = async (items: { file: TreeNode; localPath: string }[]) => {
    setError('')
    const rows: TransferRow[] = items.map(({ file, localPath }) => ({
      // Key by the remote path so same-named files from different directories
      // each get their own row.
      key: `download:${file.path}`,
      filename: file.name,
      op: 'download',
      status: 'queued',
      transferred: 0,
      total: 0,
      speed: '',
      tabId: sessionTabId ?? undefined,
      ownerTabId: tabId,
      retry: { kind: 'download-file', target, remotePath: file.path, localPath },
    }))
    setTransferRows((prev) => mergeRows(prev, rows))
    for (let i = 0; i < items.length; i++) {
      const { file, localPath } = items[i]
      // Skip files the user cancelled while they were still queued.
      if (cancelledKeysRef.current.has(rows[i].key)) continue
      setTransferRows((prev) =>
        prev.map((r) => (r.key === rows[i].key ? { ...r, status: 'active' } : r)),
      )
      try {
        await fsDownloadFile(target, file.path, localPath)
        setTransferRows((prev) =>
          prev.map((r) =>
            r.key === rows[i].key ? { ...r, status: 'done', transferred: r.total } : r,
          ),
        )
      } catch (e) {
        const cancelled = cancelledKeysRef.current.has(rows[i].key)
        setTransferRows((prev) =>
          prev.map((r) =>
            r.key === rows[i].key
              ? {
                  ...r,
                  status: cancelled ? 'cancelled' : 'error',
                  error: cancelled ? undefined : String(e),
                }
              : r,
          ),
        )
        if (cancelled) continue
        setError(`Download ${file.name} failed: ${e}`)
      }
    }
  }

  const handleEdit = (node: TreeNode) => {
    setContextMenu(null)
    onEditFile?.(target, node.path)
  }

  /* ---- SFTP user (main session only) ---- */
  const handleSwitchUser = async () => {
    if (sessionTabId == null) return
    const name = switchUsername.trim()
    const pw = switchPassword
    if (!name || !pw) {
      setError('Username and password are required')
      return
    }
    try {
      await switchSftpUser(sessionTabId, name, pw)
      setSftpUser(name)
      setShowSwitchUser(false)
      setSwitchUsername('')
      setSwitchPassword('')
      setError('')
    } catch (e) {
      setError(String(e))
    }
  }
  const handleRevertUser = async () => {
    if (sessionTabId == null) return
    try {
      await revertSftpUser(sessionTabId)
      setSftpUser(null)
      setError('')
    } catch (e) {
      setError(String(e))
    }
  }

  // The backend drops a borrowed SFTP identity once it has been idle long
  // enough, but that check only runs on the next operation. Re-read the cheap
  // status so the header chip disappears on its own instead of claiming an
  // identity that is no longer used.
  useEffect(() => {
    if (sftpUser == null || sessionTabId == null) return
    const timer = window.setInterval(() => {
      getSftpUser(sessionTabId)
        .then(setSftpUser)
        .catch(() => {})
    }, 60_000)
    return () => window.clearInterval(timer)
  }, [sftpUser, sessionTabId])

  /* ---- header actions ---- */

  // The directory actually on screen, which is not always what `currentPath`
  // says. A session panel opens at "." and a local panel at "" — the backend
  // resolves either to the user's home — yet every entry it lists comes back
  // ABSOLUTE, so the parent of the first one IS that directory. Recovering it is
  // what gives "up" a parent to offer: without it the panel opens on a path with
  // no recoverable ancestry and the button is grey from the very first frame.
  // `onBrowseChange` above already does this to name a transfer destination.
  const browsePath = resolveListedDir(currentPath, tree)

  // Where "up" leads, or `null` when there is nowhere to go — a filesystem root:
  // "/", home ("." — the shell resolves it) and a Windows drive root, whose parent
  // is itself. Derived rather than computed inside the handler so the button is
  // dimmed for exactly the reasons it does nothing.
  //
  // The panel's own root is deliberately NOT one of them. It used to be, which
  // made this button permanently grey in the state the panel opens in (the root
  // listing) and after every "Set as root" / home — it read as broken rather than
  // as a boundary. `rootPath` keeps its own meaning: the "set as root" action, and
  // the confirmation the path bar asks before *typing* a path outside it.
  const upTarget = (() => {
    if (!browsePath) return null
    if (browsePath === '/' || browsePath === '.') return null
    const parent = normalizePath(getParentDir(browsePath))
    // `getParentDir` returns a drive root unchanged, so this also covers "C:/".
    return parent === browsePath ? null : parent
  })()

  const navigateUp = () => {
    if (!upTarget) return
    loadRootDir(upTarget, true)
  }
  const setRoot = (path: string) => {
    const p = normalizePath(path)
    setRootPath(p)
    loadRootDir(p, true)
  }
  const goHome = () => {
    setRootPath('.')
    loadRootDir('.', true)
  }

  const startEditPath = () => {
    setEditPathValue(currentPath === '.' ? '' : currentPath)
    setEditingPath(true)
  }
  const commitEditPath = () => {
    setEditingPath(false)
    const trimmed = editPathValue.trim()
    if (!trimmed) return
    const norm = normalizePath(trimmed)
    if (norm === (currentPath === '.' ? '' : currentPath)) return
    if (isWithinRoot(norm, rootPath)) {
      loadRootDir(norm, true)
    } else {
      setOutsideRootPrompt(norm)
    }
  }
  const cancelEditPath = () => setEditingPath(false)
  const handlePathKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') commitEditPath()
    else if (e.key === 'Escape') cancelEditPath()
  }

  /** Header button: pause/resume every pausable transfer this panel shows.
      Row-level buttons (below) target one file via its backend transfer id. */
  const togglePause = async () => {
    if (sessionTabId == null) return
    const live = transferRows.filter(
      (r) => r.ownerTabId === tabId && isLiveTransfer(r) && r.transferId != null,
    )
    if (live.length === 0) return
    const next = !live.every((r) => r.paused)
    const keys = new Set(live.map((r) => r.key))
    setTransferRows((prev) => prev.map((r) => (keys.has(r.key) ? { ...r, paused: next } : r)))
    try {
      if (next) await pauseTransfer(sessionTabId)
      else await resumeTransfer(sessionTabId)
    } catch {
      setTransferRows((prev) => prev.map((r) => (keys.has(r.key) ? { ...r, paused: !next } : r)))
    }
  }

  /** Pause/resume one file. The row carries the control id from its progress
      ticks; the flag is on the row so the drawer shows the same state. */
  const togglePauseRow = async (row: TransferRow) => {
    if (row.tabId == null || row.transferId == null) return
    const next = !row.paused
    setTransferRows((prev) => prev.map((r) => (r.key === row.key ? { ...r, paused: next } : r)))
    try {
      if (next) await pauseTransfer(row.tabId, row.transferId)
      else await resumeTransfer(row.tabId, row.transferId)
    } catch {
      setTransferRows((prev) => prev.map((r) => (r.key === row.key ? { ...r, paused: !next } : r)))
    }
  }

  /** Cancel a transfer row: abort the in-flight transfer in the backend (if
      this is the active row) and stop any queued loop from starting it. */
  const cancelTransferRow = async (row: TransferRow) => {
    cancelledKeysRef.current.add(row.key)
    if (row.status === 'active' && sessionTabId != null) {
      // The backend aborts every in-flight transfer for the tab, so mark the
      // other active rows as cancelled too — otherwise they'd surface as
      // spurious errors.
      for (const r of transferRows) {
        if (r.status === 'active') cancelledKeysRef.current.add(r.key)
      }
      try {
        await cancelTransfer(sessionTabId)
      } catch {
        /* ignore — the loop will mark the row as cancelled/error itself */
      }
    }
    setTransferRows((prev) =>
      prev.map((r) =>
        r.key === row.key || (row.status === 'active' && r.status === 'active')
          ? { ...r, status: 'cancelled', speed: '' }
          : r,
      ),
    )
  }

  /* ---- scrollbar ---- */
  const {
    listRef: fileListRef,
    thumbHeight: fileThumbHeight,
    thumbTop: fileThumbTop,
    showThumb: fileShowThumb,
    onScroll: onFileScroll,
    onThumbMouseDown: onFileThumbMouseDown,
    onMouseEnter: onFileMouseEnter,
    onMouseLeave: onFileMouseLeave,
  } = useCustomScrollbar()
  // Second instance for the transfer list body (internal scrollbar).
  const {
    listRef: transfersListRef,
    thumbHeight: transfersThumbHeight,
    thumbTop: transfersThumbTop,
    showThumb: transfersShowThumb,
    onScroll: onTransfersScroll,
    onThumbMouseDown: onTransfersThumbMouseDown,
    onMouseEnter: onTransfersMouseEnter,
    onMouseLeave: onTransfersMouseLeave,
  } = useCustomScrollbar()

  /* ---- transfers list: auto-close ---- */
  // A finished row is only clutter: it steals height from the file tree and has
  // nothing left to watch. Each row is therefore dropped from the *panel* (not
  // from the app-wide queue) a few seconds after it settles, whether or not other
  // transfers are still running. The drawer's transfer tab still holds the rows
  // for review (v8-P4). Hovering postpones the drop so nothing vanishes mid-read;
  // a new transfer with the same key re-shows its row.
  //
  // Timing is per row: a single shared timer used to restart whenever *any* row
  // changed, so a busy sibling's progress ticks kept pushing finished rows' drop
  // back until the whole batch ended ("删除完成后要等全部结束才一起消失").
  const [transfersHovered, setTransfersHovered] = useState(false)
  const dismissTimersRef = useRef<Map<string, number>>(new Map())
  const settledAtRef = useRef<Map<string, number>>(new Map())
  // Only the rows this panel started. The queue itself is app-wide so the
  // drawer can show every tab's transfers, and a row's `tabId` addresses the
  // backend (a jump/docker target reports under its jump tab, or none), so the
  // owning tab is stamped separately at creation. Without this scoping, opening
  // a new connection replayed the previous connection's "Transfers complete".
  // `dismissed` lives on the row itself, so a panel that remounts (reconnect,
  // target switch) still knows what it has already shown.
  const panelTransferRows = transferRows.filter((r) => r.ownerTabId === tabId)
  // Live rows on top, settled ones at the bottom: a row that finishes visually
  // moves down instead of holding the position it had while running. The sort is
  // stable, so each group keeps its queue (creation) order.
  const visibleTransferRows = panelTransferRows
    .filter((r) => isLiveTransfer(r) || !r.dismissed)
    .sort((a, b) => Number(isLiveTransfer(b)) - Number(isLiveTransfer(a)))
  // Rows the header pause button can act on: live transfers with a backend
  // control id (target-based transfers never get one).
  const livePausable = visibleTransferRows.filter((r) => isLiveTransfer(r) && r.transferId != null)
  const allPaused = livePausable.length > 0 && livePausable.every((r) => r.paused)
  useEffect(() => {
    const timers = dismissTimersRef.current
    // Failed/cancelled rows are actionable (retry/resume), so they stay in the
    // panel until the user retries them or clears the queue from the drawer.
    const settled = transferRows.filter(
      (r) => r.ownerTabId === tabId && r.status === 'done' && !r.dismissed,
    )
    const settledKeys = new Set(settled.map((r) => r.key))
    // Cancel timers for rows that were removed, restarted, already dropped, or
    // are being held by hover — those start a fresh delay when they settle again.
    for (const key of [...timers.keys()]) {
      if (transfersHovered || !settledKeys.has(key)) {
        window.clearTimeout(timers.get(key))
        timers.delete(key)
        settledAtRef.current.delete(key)
      }
    }
    if (transfersHovered) return
    const now = Date.now()
    for (const r of settled) {
      if (timers.has(r.key)) continue
      const settledAt = settledAtRef.current.get(r.key) ?? now
      settledAtRef.current.set(r.key, settledAt)
      const delay = Math.max(0, settledAt + TRANSFER_DISMISS_MS - now)
      timers.set(
        r.key,
        window.setTimeout(() => {
          timers.delete(r.key)
          settledAtRef.current.delete(r.key)
          dismissTransferRows([r.key])
        }, delay),
      )
    }
  }, [transferRows, transfersHovered, tabId])
  // Target switches and reconnects unmount this panel; pending timers must not
  // fire into a queue that no panel is watching anymore.
  useEffect(() => {
    const timers = dismissTimersRef.current
    const settledAt = settledAtRef.current
    return () => {
      for (const t of timers.values()) window.clearTimeout(t)
      timers.clear()
      settledAt.clear()
    }
  }, [])
  // A retried transfer re-runs from the app-wide queue (possibly from the
  // drawer with this panel unmounted); refresh the listing it can affect.
  useEffect(() => {
    const onFinished = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          ownerTabId?: number
          target?: TargetRef
          ok?: boolean
        }>
      ).detail
      if (!detail?.ok || detail.ownerTabId !== tabId) return
      if (detail.target && JSON.stringify(detail.target) !== targetKey) return
      void reloadDirectory(currentPath)
    }
    window.addEventListener('wrolp-transfer-finished', onFinished)
    return () => window.removeEventListener('wrolp-transfer-finished', onFinished)
  }, [tabId, targetKey, currentPath, reloadDirectory])

  /* ---- transfers panel drag-to-resize ---- */
  const transfersDragRef = useRef<{ startY: number; startH: number } | null>(null)
  const onTransfersDragStart = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    transfersDragRef.current = { startY: e.clientY, startH: transfersPanelHeight }
    const onMove = (ev: MouseEvent) => {
      const drag = transfersDragRef.current
      if (!drag) return
      // Dragging up (negative delta) grows the panel; clamp to a sane range.
      const h = Math.max(48, Math.min(320, drag.startH + (drag.startY - ev.clientY)))
      setTransfersPanelHeight(h)
    }
    const onUp = () => {
      transfersDragRef.current = null
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
    }
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
  }

  /* ---- node click ---- */
  // Anchor for Shift+click range selection (last clicked / selected path).
  const lastClickedRef = useRef<string | null>(null)
  const handleNodeClick = (node: TreeNode, e: React.MouseEvent) => {
    const modified = e.ctrlKey || e.metaKey || e.shiftKey
    // A double-click also fires `click` twice. The second click must not toggle
    // a folder shut again (or re-select a file) just before `dblclick` opens it.
    // Modified clicks are never part of that gesture, so they always count —
    // the OS may report a rapid second click as detail > 1 even when it lands
    // on another row, which must not swallow Ctrl/Shift selection.
    if (!modified && e.detail > 1) return
    if (modified) {
      if (e.shiftKey) {
        // Extend from the last plain/Ctrl-clicked row (the anchor) to this one.
        // The anchor stays put across repeated Shift+clicks, so a later one can
        // shrink or flip the range instead of only ever growing it.
        const all: string[] = []
        const collect = (ns: TreeNode[]) => {
          for (const n of ns) {
            all.push(n.path)
            if (n.expanded && n.children) collect(n.children)
          }
        }
        collect(tree)
        const anchor = lastClickedRef.current
        const i1 = anchor ? all.indexOf(anchor) : -1
        const i2 = all.indexOf(node.path)
        if (i1 >= 0 && i2 >= 0) {
          const [a, b] = i1 < i2 ? [i1, i2] : [i2, i1]
          setSelPaths(new Set(all.slice(a, b + 1)))
          return
        }
        // No usable anchor (nothing clicked yet, or the anchor sits in a folder
        // that has since collapsed): select just this row, as Explorer does.
      }
      setSelPaths((prev) => {
        const next = new Set(prev)
        if (next.has(node.path)) next.delete(node.path)
        else next.add(node.path)
        return next
      })
      lastClickedRef.current = node.path
      return
    }
    setSelPaths(new Set([node.path]))
    lastClickedRef.current = node.path
    if (node.isDir) toggleDir(node)
  }

  // Single click only selects; a file opens in the editor on double-click so a
  // stray click (e.g. while range-selecting) cannot launch an editor tab.
  const handleNodeDoubleClick = (node: TreeNode, e: React.MouseEvent) => {
    if (node.isDir || e.ctrlKey || e.metaKey || e.shiftKey) return
    setSelPaths(new Set([node.path]))
    lastClickedRef.current = node.path
    onEditFile?.(target, node.path)
  }

  /* ---- recursive render ---- */
  // Only Linux/Unix targets expose real permission bits: the local Windows
  // target reports placeholders and FTP listings carry none.
  const canEditPermissions = target.kind !== 'local' && target.kind !== 'ftp'
  const showPermissions = fileViewPrefs.showPermissions && canEditPermissions
  const SIZE_COL_W = 44
  const META_COL_W = 68
  const META_MIN_W = 34
  const COL_GAP = 6
  const treeNameFont = typeof document !== 'undefined' ? treeNameFontSpec() : '12px sans-serif'

  const visibleRows = useMemo(() => {
    const out: Array<{ node: TreeNode; depth: number; padLeft: number; nameW: number }> = []
    const walk = (nodes: TreeNode[], depth: number) => {
      for (const node of nodes) {
        const padLeft = 8 + depth * 14
        out.push({ node, depth, padLeft, nameW: measureTreeNameWidth(node.name, treeNameFont) })
        if (node.expanded && node.children) walk(node.children, depth + 1)
      }
    }
    walk(sortedTree, 0)
    return out
  }, [sortedTree, treeNameFont])

  // Keep the longest visible name (plus its indentation) whole, then divide the
  // remaining width into aligned columns. Permissions and date are one visual
  // pair: both truncate to the same width, and both disappear together when even
  // their minimum width no longer fits.
  const maxNameNeed = visibleRows.reduce(
    (max, r) => Math.max(max, r.padLeft + 12 + 18 + COL_GAP + r.nameW),
    8 + 12 + 18 + COL_GAP + 64,
  )
  let colSpare = panelWidth - maxNameNeed
  const hasFiles = visibleRows.some((r) => !r.node.isDir)
  const showSizeCol = hasFiles && colSpare >= SIZE_COL_W + COL_GAP
  if (showSizeCol) colSpare -= SIZE_COL_W + COL_GAP
  const dateEligible = fileViewPrefs.showDate
  const permEligible = showPermissions
  let permColW = 0
  let dateColW = 0
  if (permEligible && dateEligible) {
    const w = Math.min(META_COL_W, Math.floor((colSpare - 2 * COL_GAP) / 2))
    if (w >= META_MIN_W) {
      permColW = w
      dateColW = w
    }
  } else if (dateEligible) {
    const w = Math.min(META_COL_W, colSpare - COL_GAP)
    if (w >= META_MIN_W) dateColW = w
  } else if (permEligible) {
    const w = Math.min(META_COL_W, colSpare - COL_GAP)
    if (w >= META_MIN_W) permColW = w
  }
  const showPermCol = permColW > 0
  const showDateCol = dateColW > 0

  const renderNodes = (nodes: TreeNode[], depth: number): ReactNode[] => {
    return nodes.map((node) => {
      const padLeft = 8 + depth * 14
      const perm = showPermissions ? formatFilePermissions(node.mode, node.isDir) : null
      const modifiedMs = parseFileModified(node.modified)
      const childCounts =
        node.isDir && node.children
          ? `${t('dirCount', { n: node.children.filter((c) => c.isDir).length })} · ${t('fileCount', { n: node.children.filter((c) => !c.isDir).length })}`
          : ''
      const rowTitle = childCounts ? `${node.path}\n${childCounts}` : node.path
      return (
        <div key={node.path}>
          <div
            className={`tree-row ${selPaths.has(node.path) ? 'selected' : ''} ${node.isDir ? 'dir' : 'file'} ${dropTargetPath === node.path ? 'drop-target' : ''} ${copiedNode && copiedNode.path === node.path ? 'copied' : ''} ${draggingPaths.has(node.path) ? 'dragging' : ''}`}
            style={{ paddingLeft: padLeft }}
            draggable
            onDragStart={(e) => {
              const selected = selPaths.has(node.path)
              const sources = topLevelSelection(selected ? selectedNodes : [node])
              if (!selected) {
                setSelPaths(new Set([node.path]))
                lastClickedRef.current = node.path
              }
              internalDragRef.current = sources
              setDraggingPaths(new Set(sources.map((n) => n.path)))
              e.dataTransfer.effectAllowed = 'move'
              const paths = sources.map((n) => n.path).join('\n')
              e.dataTransfer.setData(INTERNAL_DRAG_MIME, paths)
              e.dataTransfer.setData('text/plain', paths)

              clearDragGhost()
              const ghost = document.createElement('div')
              ghost.className = 'file-drag-ghost'
              const nameEl = document.createElement('span')
              nameEl.className = 'file-drag-ghost-name'
              nameEl.textContent = sources[0]?.name ?? node.name
              ghost.appendChild(nameEl)
              if (sources.length > 1) {
                const countEl = document.createElement('span')
                countEl.className = 'file-drag-ghost-count'
                countEl.textContent = `+${sources.length - 1}`
                ghost.appendChild(countEl)
              }
              document.body.appendChild(ghost)
              dragGhostRef.current = ghost
              e.dataTransfer.setDragImage(ghost, 14, 14)
            }}
            onDragEnd={() => {
              internalDragRef.current = null
              setDraggingPaths(new Set())
              clearDragGhost()
              clearDragHighlight()
            }}
            onClick={(e) => handleNodeClick(node, e)}
            onDoubleClick={(e) => handleNodeDoubleClick(node, e)}
            onContextMenu={(e) => {
              e.preventDefault()
              e.stopPropagation()
              // Right-click on a node: select it (if not already selected) so
              // "Download N files" always targets the right-clicked item too.
              setSelPaths((prev) => (prev.has(node.path) ? prev : new Set([node.path])))
              setContextMenu({ x: e.clientX, y: e.clientY, node })
            }}
            // Drop-target resolution lives in the panel's native dragover/drop
            // listeners (React synthetic events never reach here because the
            // native listener stops propagation). Only the data attribute is used.
            data-dir-path={node.isDir ? node.path : undefined}
            title={rowTitle}
          >
            <span className="tree-icon">
              {node.isDir ? (
                <Icon name={node.expanded ? 'folderOpen' : 'folder'} />
              ) : (
                <Icon name="file" />
              )}
            </span>
            <span className="tree-name">{node.name}</span>
            {copiedNode && copiedNode.path === node.path && (
              <span className="tree-copied-badge" title="Copied — ready to paste">
                copied
              </span>
            )}
            {showSizeCol && (
              <span className="tree-size" style={{ width: SIZE_COL_W }}>
                {node.isDir ? '' : formatSize(node.size)}
              </span>
            )}
            {showPermCol && (
              <span
                className="tree-perm"
                style={{ width: permColW }}
                title={perm ? t('filePermissions') : undefined}
              >
                {perm ?? ''}
              </span>
            )}
            {showDateCol && (
              <span
                className="tree-date"
                style={{ width: dateColW }}
                title={modifiedMs != null ? formatFileDateFull(modifiedMs) : t('fileDateUnknown')}
              >
                {formatFileDate(modifiedMs)}
              </span>
            )}
            {node.loading && (
              <span className="tree-spinner">
                <Icon name="refresh" className="spin" />
              </span>
            )}
          </div>
          {node.expanded && node.children && renderNodes(node.children, depth + 1)}
        </div>
      )
    })
  }

  // The local pane's `currentPath` is the empty string (see `browsePath`), and an
  // empty path bar next to a live up button explains neither where you are nor
  // where "up" goes — so show the directory recovered from the listing.
  const pathDisplay = currentPath === '.' ? '~ (home)' : currentPath || browsePath

  // The current directory's own children: the panel already holds this listing,
  // so the counts cost nothing (no extra list call for the summary).
  const rootDirCount = tree.filter((n) => n.isDir).length
  const rootFileCount = tree.length - rootDirCount
  // Selected rows, split by kind. Children of loaded folders are walked too so
  // a selection kept across collapse/expand still counts.
  let selDirCount = 0
  let selFileCount = 0
  const countSelection = (ns: TreeNode[]) => {
    for (const n of ns) {
      if (selPaths.has(n.path)) {
        if (n.isDir) selDirCount++
        else selFileCount++
      }
      if (n.children) countSelection(n.children)
    }
  }
  countSelection(sortedTree)

  return (
    <div
      ref={panelRef}
      className={`file-panel${dragOver ? ' drag-over' : ''}`}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* header — a label row, not a fold switch: the rail already decides
          whether this panel owns the mode column. */}
      <div className="panel-head sec">
        <span className="panel-title">{t('files')}</span>
        {/* Which filesystem this is. The path bar below only says `~ (home)`, so
            with two sessions open this is the one line that names the host. */}
        <span className="cnt" title={serverLabel ?? targetLabel(target)}>
          {serverLabel ?? targetLabel(target)}
        </span>
        {/* Mode switcher: browse the local SSH session, a ProxyJump remote, or a
            Docker container's filesystem. Header material rather than a tool on the
            row below, because the header has room for it and the tools row — six
            verbs at the default 260px column — measures 22px short. */}
        {fileMode !== 'local' && (
          <span className="file-mode-switch" role="tablist">
            {/* Both of these point *at* a session, so they are off the table until
                one exists — the Docker mode is the one that needs no session. */}
            {hasSession && (
              <>
                <button
                  type="button"
                  className={fileMode === 'ssh' ? 'active' : ''}
                  title={t('localSshSession')}
                  onClick={() => handleModeClick('ssh')}
                >
                  {t('modeSsh')}
                </button>
                <button
                  type="button"
                  className={fileMode === 'jump' ? 'active' : ''}
                  title={t('proxyJumpRemote')}
                  onClick={() => handleModeClick('jump')}
                >
                  {t('modeJump')}
                </button>
              </>
            )}
            <button
              type="button"
              className={fileMode === 'docker' ? 'active' : ''}
              title={t('dockerContainer')}
              onClick={() => handleModeClick('docker')}
            >
              {t('modeDocker')}
            </button>
          </span>
        )}
      </div>

      {/* Everything you can *do* to the view sits on its own row under the header. */}
      <div className="toolbar">
        <div className="file-toolbar">
          {onToggleSync && sessionTabId != null && (
            <button
              type="button"
              className="icon-btn"
              data-on={syncEnabled}
              title={syncEnabled ? t('disableShellSync') : t('enableShellSync')}
              aria-pressed={syncEnabled}
              onClick={(e) => {
                e.stopPropagation()
                onToggleSync()
              }}
            >
              <Icon name="link" />
            </button>
          )}
          {sessionTabId != null &&
            (sftpUser ? (
              <>
                <span
                  className="file-sftp-user"
                  title={`${t('sftpAs', { user: sftpUser })} — ${t('sftpUserTtl')}`}
                >
                  <Icon name="lock" />
                  {sftpUser}
                </span>
                <button
                  type="button"
                  className="icon-btn"
                  title={t('restoreOriginalUser')}
                  aria-label={t('restoreOriginalUser')}
                  onClick={(e) => {
                    e.stopPropagation()
                    handleRevertUser()
                  }}
                >
                  <Icon name="undo" />
                </button>
              </>
            ) : currentUser ? (
              <button
                type="button"
                className="file-sftp-user file-sftp-user-btn"
                title={`${t('currentUser')}: ${currentUser} — ${t('switchSftpUser')}`}
                aria-label={t('switchSftpUser')}
                aria-expanded={showSwitchUser}
                onClick={(e) => {
                  e.stopPropagation()
                  setShowSwitchUser(!showSwitchUser)
                }}
              >
                <Icon name="user" size={12} />
                <span className="file-sftp-user-name">{currentUser}</span>
              </button>
            ) : (
              <button
                type="button"
                className="icon-btn"
                title={t('switchSftpUser')}
                aria-label={t('switchSftpUser')}
                aria-expanded={showSwitchUser}
                onClick={(e) => {
                  e.stopPropagation()
                  setShowSwitchUser(!showSwitchUser)
                }}
              >
                <Icon name="user" />
              </button>
            ))}
          {sessionTabId == null && currentUser && (
            <span className="file-sftp-user" title={`${t('currentUser')}: ${currentUser}`}>
              <Icon name="user" size={12} />
              <span className="file-sftp-user-name">{currentUser}</span>
            </span>
          )}
          <button
            type="button"
            className="icon-btn"
            title={t('uploadFile')}
            aria-label={t('uploadFile')}
            onClick={(e) => {
              e.stopPropagation()
              handleUpload()
            }}
          >
            <Icon name="upload" />
          </button>
          <button
            type="button"
            className="icon-btn"
            title={t('uploadFolder')}
            aria-label={t('uploadFolder')}
            onClick={(e) => {
              e.stopPropagation()
              handleUploadFolder()
            }}
          >
            <Icon name="folderUp" />
          </button>
          <button
            type="button"
            className="icon-btn"
            title={t('newItem')}
            aria-label={t('newItem')}
            onClick={(e) => {
              e.stopPropagation()
              const r = e.currentTarget.getBoundingClientRect()
              setContextMenu({ x: r.left, y: r.bottom + 4, node: null })
            }}
          >
            <Icon name="plus" />
          </button>
          <button
            type="button"
            className="icon-btn"
            title={t('refresh')}
            aria-label={t('refresh')}
            disabled={loading}
            onClick={(e) => {
              e.stopPropagation()
              refresh()
            }}
          >
            <Icon name="refresh" />
          </button>
        </div>
      </div>

      {fileToast && (
        <div
          className={`panel-toast panel-toast-${fileToast.kind}`}
          onClick={() => setFileToast(null)}
        >
          <span className="panel-toast-icon">
            {fileToast.kind === 'success' ? '✓' : fileToast.kind === 'error' ? '✕' : 'ℹ'}
          </span>
          <span className="panel-toast-text">{fileToast.text}</span>
        </div>
      )}

      {showTree && (
        <>
          <div className="file-path-bar">
            <div className="file-path-jump-wrap">
              <button
                ref={jumpBtnRef}
                className={`file-path-jump${jumpOpen ? ' open' : ''}`}
                title={t('jumpTo')}
                onClick={(e) => {
                  e.stopPropagation()
                  if (!jumpOpen && jumpBtnRef.current) {
                    const r = jumpBtnRef.current.getBoundingClientRect()
                    setJumpPos({ x: r.left, y: r.bottom + 4 })
                  }
                  setJumpOpen((o) => !o)
                }}
              >
                <Icon name="chevronDown" size={12} />
              </button>
              {jumpOpen && jumpPos && (
                <div className="file-path-jump-menu" style={{ left: jumpPos.x, top: jumpPos.y }}>
                  <div className="file-path-jump-group">
                    <div className="file-path-jump-label">{t('home')}</div>
                    <div
                      className="file-path-jump-item"
                      onClick={() => {
                        setJumpOpen(false)
                        goHome()
                      }}
                    >
                      <Icon name="home" size={12} />
                      {t('home')}
                    </div>
                    <div
                      className="file-path-jump-item"
                      onClick={() => {
                        setJumpOpen(false)
                        loadRootDir('/', true)
                      }}
                    >
                      <Icon name="folderOpen" size={12} />
                      {t('rootDir')} (/)
                    </div>
                  </div>
                  {fileMode === 'local' && target.kind !== 'wsl' && drives.length > 0 && (
                    <div className="file-path-jump-group">
                      <div className="file-path-jump-label">{t('localDrives')}</div>
                      {drives.map((d) => (
                        <div
                          key={d}
                          className="file-path-jump-item"
                          onClick={() => {
                            setJumpOpen(false)
                            loadRootDir(d, true)
                          }}
                        >
                          <Icon name="desktop" size={12} />
                          {d}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
            {editingPath ? (
              <input
                className="file-path-input"
                type="text"
                value={editPathValue}
                onChange={(e) => setEditPathValue(e.target.value)}
                onBlur={commitEditPath}
                onKeyDown={handlePathKeyDown}
                placeholder={t('enterPath')}
                autoFocus
              />
            ) : (
              <span className="file-path-text" title={pathDisplay} onClick={startEditPath}>
                {pathDisplay}
              </span>
            )}
            {/* Set the current browsed directory as the terminal's startup
                directory: an SSH connection (main session) or a WSL terminal's
                saved entry (pin icon next to the path). */}
            {(sessionTabId != null || target.kind === 'wsl') && onSetStartupDir && (
              <span
                className="file-path-pin"
                onClick={() => onSetStartupDir(normalizePath(currentPath))}
                title={target.kind === 'wsl' ? t('setAsStartupDirWsl') : t('setAsStartupDir')}
              >
                <Icon name="pin" />
              </span>
            )}
            <button
              ref={sortBtnRef}
              type="button"
              className={`file-path-sort${sortOpen ? ' open' : ''}`}
              title={`${t('fileSort')}: ${sortKeyLabel(fileSort.key)} ${fileSort.dir === 'asc' ? '↑' : '↓'}`}
              aria-label={t('fileSort')}
              onClick={(e) => {
                e.stopPropagation()
                toggleSortMenu()
              }}
            >
              <Icon name="sort" size={12} />
              <span className="file-path-sort-dir">{fileSort.dir === 'asc' ? '↑' : '↓'}</span>
            </button>
            <span
              className={`file-path-up${upTarget ? '' : ' disabled'}`}
              onClick={upTarget ? navigateUp : undefined}
              title={t('parentDir')}
            >
              <Icon name="arrowUp" />
            </span>
          </div>

          {showSwitchUser && (
            <div className="file-switch-user">
              <input
                type="text"
                placeholder={t('enterUsername')}
                value={switchUsername}
                onChange={(e) => setSwitchUsername(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleSwitchUser()
                }}
              />
              <input
                type="password"
                placeholder={t('enterPassword')}
                value={switchPassword}
                onChange={(e) => setSwitchPassword(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleSwitchUser()
                }}
              />
              <button onClick={handleSwitchUser}>{t('switchUser')}</button>
              <button onClick={() => setShowSwitchUser(false)}>✕</button>
            </div>
          )}

          <div
            className="file-list-wrapper"
            onMouseEnter={onFileMouseEnter}
            onMouseLeave={onFileMouseLeave}
          >
            <div
              className="file-list"
              ref={fileListRef}
              onScroll={onFileScroll}
              onContextMenu={(e) => {
                // Right-click on blank space inside the panel: show the context
                // menu with the currently browsed directory as the target.
                e.preventDefault()
                setContextMenu({ x: e.clientX, y: e.clientY, node: null })
              }}
            >
              {booting && <div className="file-loading">{t('loading')}</div>}
              {error && !booting && (
                <FsErrorCard message={error} onRetry={() => void loadRootDir(currentPath)} />
              )}
              {!loading && !booting && renderNodes(sortedTree, 0)}
              {!loading && !booting && tree.length === 0 && !error && (
                <div className="file-empty">{t('emptyDirectory')}</div>
              )}
            </div>

            {fileThumbHeight > 0 && (
              <div className={`sidebar-scrollbar${fileShowThumb ? ' show' : ''}`}>
                <div
                  className="sidebar-scrollbar-thumb"
                  style={{ height: fileThumbHeight, top: fileThumbTop }}
                  onMouseDown={onFileThumbMouseDown}
                />
              </div>
            )}
          </div>

          {loading && (
            <div className="file-loading">
              <span>Loading...</span>
            </div>
          )}

          {/* Multi-file transfer progress list. Height is user-adjustable via the
              drag handle on its top edge; rows scroll internally when they overflow. */}
          {showTransfers && visibleTransferRows.length > 0 && (
            <div
              className="file-transfers"
              style={{ height: transfersPanelHeight }}
              onMouseEnter={() => setTransfersHovered(true)}
              onMouseLeave={() => setTransfersHovered(false)}
            >
              <div
                className="file-transfers-drag"
                onMouseDown={onTransfersDragStart}
                title={t('dragToResize')}
              />
              <div className="file-transfers-head">
                <span className="file-transfers-title">
                  {visibleTransferRows.some(isLiveTransfer)
                    ? t('transfers')
                    : t('transfersComplete')}
                </span>
                {sessionTabId != null && livePausable.length > 0 && (
                  <button
                    className="file-pause-btn"
                    onClick={togglePause}
                    title={allPaused ? t('resumeTransfer') : t('pauseTransfer')}
                    aria-label={allPaused ? t('resumeTransfer') : t('pauseTransfer')}
                  >
                    {allPaused ? <Icon name="play" /> : <Icon name="pause" />}
                  </button>
                )}
              </div>
              <div className="file-transfers-body-wrap">
                <div
                  className="file-transfers-body"
                  ref={transfersListRef}
                  onScroll={onTransfersScroll}
                  onMouseEnter={onTransfersMouseEnter}
                  onMouseLeave={onTransfersMouseLeave}
                >
                  {visibleTransferRows.map((row) => {
                    const elapsed = transferElapsedMs(row, transferNow)
                    const paused = !!row.paused && isLiveTransfer(row)
                    const eta = transferEtaMs(row)
                    return (
                      <div
                        key={row.key}
                        className={`file-transfer-row ${row.status}${paused ? ' paused' : ''}`}
                        title={row.error ?? undefined}
                      >
                        <div className="file-transfer-info">
                          <div className="file-transfer-name" title={row.filename}>
                            {row.filename}
                          </div>
                          <div className="file-transfer-bar">
                            <div
                              className="file-transfer-fill"
                              style={
                                row.total > 0
                                  ? {
                                      width: `${Math.min(100, (row.transferred / row.total) * 100)}%`,
                                      animation: 'none',
                                    }
                                  : row.status === 'active'
                                    ? undefined
                                    : undefined
                              }
                            />
                          </div>
                          <EllipsisLine className="file-transfer-meta">
                            {row.status === 'error' && (
                              <span className="file-transfer-error">✗ {t('failed')}</span>
                            )}
                            {row.status === 'cancelled' && (
                              <span className="file-transfer-cancelled">✕ {t('cancelled')}</span>
                            )}
                            {row.status === 'done' && <span>✓</span>}
                            {row.status === 'queued' && <span>· · ·</span>}
                            {row.total > 0 && (
                              <span>
                                {' '}
                                {row.op === 'delete'
                                  ? t('deleteProgress', {
                                      done: row.transferred,
                                      total: row.total,
                                    })
                                  : `${formatSize(row.transferred)} / ${formatSize(row.total)}`}
                                {row.speed && row.status === 'active' && !paused
                                  ? ` · ${row.speed}`
                                  : ''}
                              </span>
                            )}
                            {elapsed != null && (
                              <span>
                                {`${row.total > 0 ? ' · ' : ''}${formatDuration(elapsed)}`}
                              </span>
                            )}
                            {eta != null && <span>{` · ~${formatDuration(eta)}`}</span>}
                            {paused && <span>{` · ${t('paused')}`}</span>}
                          </EllipsisLine>
                        </div>
                        {isLiveTransfer(row) && row.transferId != null && (
                          <button
                            className="file-transfer-pause"
                            title={paused ? t('resumeTransfer') : t('pauseTransfer')}
                            aria-label={paused ? t('resumeTransfer') : t('pauseTransfer')}
                            onClick={() => togglePauseRow(row)}
                          >
                            <Icon name={paused ? 'play' : 'pause'} />
                          </button>
                        )}
                        {(row.status === 'error' || row.status === 'cancelled') && row.retry && (
                          <button
                            type="button"
                            className="file-transfer-retry"
                            title={row.transferred > 0 ? t('resumeTransfer') : t('retry')}
                            aria-label={row.transferred > 0 ? t('resumeTransfer') : t('retry')}
                            onClick={() => void retryTransferRow(row)}
                          >
                            <Icon name="refresh" size={11} />
                          </button>
                        )}
                        {(row.status === 'active' || row.status === 'queued') && (
                          <button
                            className="file-transfer-cancel"
                            title={t('cancelTransfer')}
                            onClick={() => cancelTransferRow(row)}
                          >
                            ✕
                          </button>
                        )}
                      </div>
                    )
                  })}
                </div>
                {transfersThumbHeight > 0 && (
                  <div className={`sidebar-scrollbar${transfersShowThumb ? ' show' : ''}`}>
                    <div
                      className="sidebar-scrollbar-thumb"
                      style={{ height: transfersThumbHeight, top: transfersThumbTop }}
                      onMouseDown={onTransfersThumbMouseDown}
                    />
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Status line for the browsed directory itself (direct children). */}
          {!loading && !booting && !error && (
            <div className="file-count-bar">
              <span className="file-dir-count">
                {t('dirCount', { n: rootDirCount })} · {t('fileCount', { n: rootFileCount })}
              </span>
              {selPaths.size > 0 && (
                <span className="file-sel-count">
                  {t('selectedCount', { files: selFileCount, dirs: selDirCount })}
                </span>
              )}
            </div>
          )}
        </>
      )}

      {/* Jump (ProxyJump remote) connection form — shown in `jump` mode before a
          target is chosen. The connected host acts as the jump proxy. */}
      {showJumpForm && (
        <div className="file-jump-form">
          <div className="file-jump-title">{t('connectViaProxyJump')}</div>
          <label>
            {t('host')}
            <input
              type="text"
              value={jumpHost}
              placeholder={t('remoteHost')}
              onChange={(e) => setJumpHost(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleConnectJump()
              }}
            />
          </label>
          <label>
            {t('port')}
            <input
              type="number"
              value={jumpPort}
              onChange={(e) => setJumpPort(Number(e.target.value) || 22)}
            />
          </label>
          <label>
            {t('username')}
            <input
              type="text"
              value={jumpUser}
              placeholder={t('enterUsername')}
              onChange={(e) => setJumpUser(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleConnectJump()
              }}
            />
          </label>
          <div className="file-auth-type">
            <button
              className={jumpAuthType === 'password' ? 'active' : ''}
              onClick={() => setJumpAuthType('password')}
            >
              {t('authPassword')}
            </button>
            <button
              className={jumpAuthType === 'key' ? 'active' : ''}
              onClick={() => setJumpAuthType('key')}
            >
              {t('authKey')}
            </button>
          </div>
          {jumpAuthType === 'password' ? (
            <label>
              {t('password')}
              <input
                type="password"
                value={jumpPassword}
                onChange={(e) => setJumpPassword(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleConnectJump()
                }}
              />
            </label>
          ) : (
            <>
              <label>
                {t('keyPath')}
                <input
                  type="text"
                  value={jumpKeyPath}
                  placeholder="/path/to/key"
                  onChange={(e) => setJumpKeyPath(e.target.value)}
                />
              </label>
              <label>
                {t('passphrase')}
                <input
                  type="password"
                  value={jumpPassphrase}
                  onChange={(e) => setJumpPassphrase(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleConnectJump()
                  }}
                />
              </label>
            </>
          )}
          {jumpError && <div className="file-error">{jumpError}</div>}
          <button
            className="file-jump-connect"
            onClick={handleConnectJump}
            disabled={jumpConnecting}
          >
            {t('connectTo')}
          </button>
          <div className="file-hint">Reached through the current host as a jump proxy.</div>
        </div>
      )}

      {/* Docker container picker — shown in `docker` mode before a container is
          chosen. */}
      {showDockerPicker && (
        <div className="file-docker-picker">
          <div className="file-docker-head">
            <span>{t('dockerContainers')}</span>
            <button title={t('refresh')} onClick={loadDockerContainers} disabled={dockerLoading}>
              <Icon name="refresh" />
            </button>
          </div>
          {dockerError && <div className="file-error">{dockerError}</div>}
          {dockerLoading && <div className="file-empty">{t('loading')}</div>}
          {!dockerLoading &&
            !dockerError &&
            dockerContainers.filter((c) => c.state === 'running').length === 0 && (
              <div className="file-empty">{t('noContainers')}</div>
            )}
          {dockerContainers
            .filter((c) => c.state === 'running')
            .map((c) => (
              <div
                key={c.id}
                className="docker-item"
                onClick={() => handlePickContainer(c)}
                title={`${c.name}\n${c.image}\n${c.status}`}
              >
                <span className="docker-icon">
                  <Icon name="container" />
                </span>
                <div className="docker-info">
                  <div className="docker-name">{c.name}</div>
                  <div className="docker-image">{c.image}</div>
                </div>
                {c.id && (
                  <span
                    className="docker-id"
                    title={`${t('containerId')}: ${c.id}`}
                    onClick={(e) => e.stopPropagation()}
                  >
                    {c.id.slice(0, 12)}
                  </span>
                )}
                <span className={`docker-state ${c.state}`}>{c.state}</span>
              </div>
            ))}
        </div>
      )}

      {/* Sort menu */}
      {sortOpen && (
        <div
          className="context-menu file-sort-menu"
          style={{ left: sortPos.x, top: sortPos.y }}
          onClick={(e) => e.stopPropagation()}
        >
          {(['name', 'size', 'modified'] as const).map((key) => (
            <div
              key={key}
              className={`context-menu-item${fileSort.key === key ? ' active' : ''}`}
              onClick={() => {
                updateFileSort({
                  key,
                  dir: fileSort.key === key ? (fileSort.dir === 'asc' ? 'desc' : 'asc') : 'asc',
                })
                setSortOpen(false)
              }}
            >
              <span className="file-sort-check">
                {fileSort.key === key ? <Icon name="check" size={12} /> : null}
              </span>
              {sortKeyLabel(key)}
            </div>
          ))}
          <div className="context-menu-divider" />
          <div
            className={`context-menu-item${fileSort.dir === 'asc' ? ' active' : ''}`}
            onClick={() => {
              updateFileSort({ ...fileSort, dir: 'asc' })
              setSortOpen(false)
            }}
          >
            <span className="file-sort-check">
              {fileSort.dir === 'asc' ? <Icon name="check" size={12} /> : null}
            </span>
            {t('fileSortAsc')}
          </div>
          <div
            className={`context-menu-item${fileSort.dir === 'desc' ? ' active' : ''}`}
            onClick={() => {
              updateFileSort({ ...fileSort, dir: 'desc' })
              setSortOpen(false)
            }}
          >
            <span className="file-sort-check">
              {fileSort.dir === 'desc' ? <Icon name="check" size={12} /> : null}
            </span>
            {t('fileSortDesc')}
          </div>
          <div className="context-menu-divider" />
          <div
            className={`context-menu-item${fileViewPrefs.showDate ? ' active' : ''}`}
            onClick={() =>
              updateFileViewPrefs({
                ...fileViewPrefs,
                showDate: !fileViewPrefs.showDate,
              })
            }
          >
            <span className="file-sort-check">
              {fileViewPrefs.showDate ? <Icon name="check" size={12} /> : null}
            </span>
            {t('fileShowDate')}
          </div>
          <div
            className={`context-menu-item${fileViewPrefs.showPermissions ? ' active' : ''}`}
            onClick={() =>
              updateFileViewPrefs({
                ...fileViewPrefs,
                showPermissions: !fileViewPrefs.showPermissions,
              })
            }
          >
            <span className="file-sort-check">
              {fileViewPrefs.showPermissions ? <Icon name="check" size={12} /> : null}
            </span>
            {t('fileShowPermissions')}
          </div>
        </div>
      )}

      {/* context menu */}
      {contextMenu && (
        <div
          ref={contextMenuRef}
          className="context-menu"
          style={contextMenuStyle}
          onClick={(e) => e.stopPropagation()}
        >
          {contextMenu.node && contextMenu.node.isDir && (
            <div
              className="context-menu-item"
              onClick={() => {
                setContextMenu(null)
                loadRootDir(contextMenu.node!.path, true)
              }}
            >
              <Icon name="folderOpen" /> Enter directory
            </div>
          )}
          {contextMenu.node && contextMenu.node.isDir && (
            <div
              className="context-menu-item"
              onClick={() => {
                setContextMenu(null)
                reloadDirectory(contextMenu.node!.path)
              }}
            >
              <Icon name="refresh" /> {t('refreshThisFolder')}
            </div>
          )}
          {contextMenu.node && !contextMenu.node.isDir && (
            <div className="context-menu-item" onClick={() => handleEdit(contextMenu.node!)}>
              <Icon name="edit" /> Open
            </div>
          )}
          {contextMenu.node && (
            <div className="context-menu-item" onClick={() => handleDownload(contextMenu.node!)}>
              <Icon name="download" /> Download
            </div>
          )}
          {selectedFiles.length > 1 && (
            <div className="context-menu-item" onClick={() => downloadFiles(selectedFiles)}>
              <Icon name="download" /> Download {selectedFiles.length} files
            </div>
          )}
          {/* Set-as-root temporarily disabled.
          {contextMenu.node && contextMenu.node.isDir && (
            <div className="context-menu-item" onClick={() => setRoot(contextMenu.node!.path)}>
              <Icon name="pin" /> Set as root
            </div>
          )}
          */}
          {contextMenu.node && <div className="context-menu-divider" />}
          <div className="context-menu-item" onClick={() => newFile(contextMenu.node)}>
            <Icon name="file" /> New File
          </div>
          <div className="context-menu-item" onClick={() => newFolder(contextMenu.node)}>
            <Icon name="folder" /> New Folder
          </div>
          {contextMenu.node && <div className="context-menu-divider" />}
          {contextMenu.node && (
            <div className="context-menu-item" onClick={() => handleRename(contextMenu.node!)}>
              <Icon name="edit" /> Rename
            </div>
          )}
          {contextMenu.node && canEditPermissions && (
            <div className="context-menu-item" onClick={() => openPermissions(contextMenu.node!)}>
              <Icon name="lock" /> {t('filePermissions')}
            </div>
          )}
          {contextMenu.node && selectedNodes.length <= 1 && (
            <div
              className="context-menu-item ctx-danger"
              onClick={() => handleDelete(contextMenu.node!)}
            >
              <Icon name="trash" /> Delete
            </div>
          )}
          {contextMenu.node && selectedNodes.length > 1 && (
            <div className="context-menu-item ctx-danger" onClick={handleDeleteSelected}>
              <Icon name="trash" /> {t('fileDeleteCount', { count: selectedNodes.length })}
            </div>
          )}
          {!contextMenu.node && <div className="context-menu-divider" />}
          {!contextMenu.node && (
            <div className="context-menu-item" onClick={handleUpload}>
              <Icon name="upload" /> Upload here
            </div>
          )}
          {!contextMenu.node && (
            <div className="context-menu-item" onClick={handleUploadFolder}>
              <Icon name="folderUp" /> Upload folder here
            </div>
          )}
          <div className="context-menu-divider" />
          <div
            className="context-menu-item"
            onClick={() => {
              if (contextMenu.node) {
                setCopiedNode(contextMenu.node)
                setFileToast({
                  kind: 'info',
                  text: `Copied "${contextMenu.node.name}". Right-click a folder and choose Paste.`,
                })
              }
              setContextMenu(null)
            }}
          >
            <Icon name="copy" /> {t('copy')}
          </div>
          <div
            className={`context-menu-item${copiedNode ? '' : ' disabled'}`}
            onClick={() => handlePaste(contextMenu.node)}
          >
            <Icon name="paste" /> Paste
          </div>
        </div>
      )}

      {/* Custom rename dialog */}
      {renameTarget && (
        <div className="modal-overlay">
          <div className="modal">
            <div className="modal-title">Rename {renameTarget.isDir ? 'directory' : 'file'}</div>
            <div className="modal-body" style={{ padding: '12px 20px' }}>
              <input
                className="file-modal-input"
                type="text"
                value={renameValue}
                onChange={(e) => setRenameValue(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void confirmRename()
                  if (e.key === 'Escape') setRenameTarget(null)
                }}
                autoFocus
                onFocus={(e) => e.target.select()}
                placeholder="New name"
              />
            </div>
            <div className="modal-actions">
              <button onClick={() => setRenameTarget(null)}>Cancel</button>
              <button className="primary" onClick={() => void confirmRename()}>
                Rename
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Custom copy-rename prompt (name clash on remote-internal paste) */}
      {copyRename && (
        <div className="modal-overlay">
          <div className="modal">
            <div className="modal-title">Name conflict</div>
            <div className="modal-body" style={{ padding: '12px 20px' }}>
              <div style={{ marginBottom: 8 }}>
                An item with this name already exists. Enter a new name:
              </div>
              <input
                className="file-modal-input"
                type="text"
                value={copyRenameValue}
                onChange={(e) => {
                  setCopyRenameValue(e.target.value)
                  setCopyRenameError('')
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void confirmCopyRename()
                  if (e.key === 'Escape') setCopyRename(null)
                }}
                autoFocus
                onFocus={(e) => e.target.select()}
                placeholder="New name"
              />
              {copyRenameError && (
                <div style={{ color: '#e5484d', marginTop: 6, fontSize: 12 }}>
                  {copyRenameError}
                </div>
              )}
            </div>
            <div className="modal-actions">
              <button onClick={() => setCopyRename(null)}>Cancel</button>
              <button className="primary" onClick={() => void confirmCopyRename()}>
                Copy
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Custom permissions dialog */}
      {permTarget && (
        <div className="modal-overlay">
          <div className="modal file-perm-modal">
            <div className="modal-title">{t('fileEditPermissions')}</div>
            <div className="modal-body">
              <div className="file-perm-target" title={permTarget.path}>
                {permTarget.name}
              </div>
              <div className="file-perm-table">
                <span />
                <span className="file-perm-head">{t('filePermRead')}</span>
                <span className="file-perm-head">{t('filePermWrite')}</span>
                <span className="file-perm-head">{t('filePermExecute')}</span>
                {(
                  [
                    ['filePermOwner', 0o400, 0o200, 0o100],
                    ['filePermGroup', 0o040, 0o020, 0o010],
                    ['filePermOthers', 0o004, 0o002, 0o001],
                  ] as const
                ).map(([labelKey, rBit, wBit, xBit]) => (
                  <Fragment key={labelKey}>
                    <span className="file-perm-row-label">{t(labelKey)}</span>
                    {[rBit, wBit, xBit].map((bit) => (
                      <label key={bit} className="file-perm-check">
                        <input
                          type="checkbox"
                          checked={(permBits & bit) !== 0}
                          onChange={() => togglePermissionBit(bit)}
                        />
                      </label>
                    ))}
                  </Fragment>
                ))}
              </div>
              <label className="file-perm-octal">
                <span>{t('filePermOctal')}</span>
                <input
                  className="file-modal-input"
                  type="text"
                  inputMode="numeric"
                  value={permOctal}
                  maxLength={4}
                  onChange={(e) => {
                    const next = e.target.value.trim()
                    setPermOctal(next)
                    setPermError('')
                    if (/^[0-7]{3,4}$/.test(next) && parseInt(next, 8) <= 0o7777) {
                      setPermBits(parseInt(next, 8))
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void confirmPermissions()
                    if (e.key === 'Escape') setPermTarget(null)
                  }}
                />
              </label>
              {permError && <div className="file-perm-error">{permError}</div>}
            </div>
            <div className="modal-actions">
              <button onClick={() => setPermTarget(null)}>{t('cancel')}</button>
              <button
                className="primary"
                disabled={permSaving}
                onClick={() => void confirmPermissions()}
              >
                {t('save')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Custom New File / New Folder dialog */}
      {createModal && (
        <div className="modal-overlay">
          <div className="modal">
            <div className="modal-title">
              {createModal.kind === 'folder' ? 'New Folder' : 'New File'}
            </div>
            <div className="modal-body" style={{ padding: '12px 20px' }}>
              <div style={{ marginBottom: 8 }}>Enter a name:</div>
              <input
                className="file-modal-input"
                type="text"
                value={createValue}
                onChange={(e) => {
                  setCreateValue(e.target.value)
                  setCreateError('')
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void confirmCreate()
                  if (e.key === 'Escape') setCreateModal(null)
                }}
                autoFocus
              />
              {createError && (
                <div style={{ color: '#e5484d', marginTop: 6, fontSize: 12 }}>{createError}</div>
              )}
            </div>
            <div className="modal-actions">
              <button onClick={() => setCreateModal(null)}>Cancel</button>
              <button className="primary" onClick={() => void confirmCreate()}>
                Create
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Custom delete confirmation */}
      {deleteTargets.length > 0 && (
        <div className="modal-overlay">
          <div className="modal">
            <div className="modal-title">Delete</div>
            <div className="modal-body" style={{ padding: '12px 20px' }}>
              {deleteTargets.length > 1
                ? t('fileDeleteMultiConfirm', { count: deleteTargets.length })
                : deleteTargets[0].isDir
                  ? `Delete directory "${deleteTargets[0].name}" and all its contents?`
                  : `Delete file "${deleteTargets[0].name}"?`}
            </div>
            <div className="modal-actions">
              <button onClick={() => setDeleteTargets([])}>Cancel</button>
              <button className="danger" onClick={() => void confirmDelete()}>
                Delete
              </button>
            </div>
          </div>
        </div>
      )}

      {outsideRootPrompt && (
        <ConfirmDialog
          title={t('rootDir')}
          message={t('outsideRootMessage', { path: outsideRootPrompt })}
          confirmLabel={t('ok')}
          cancelLabel={t('cancel')}
          onConfirm={() => {
            setRoot(outsideRootPrompt)
            setOutsideRootPrompt(null)
          }}
          onCancel={() => setOutsideRootPrompt(null)}
        />
      )}
    </div>
  )
})

// Keep default export for existing imports
export default FilePanel
