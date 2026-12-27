import React, { useState, useEffect, useCallback, useRef, useMemo, useLayoutEffect } from 'react'
import { createPortal } from 'react-dom'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'

import { check } from '@tauri-apps/plugin-updater'
import type { Update, DownloadEvent } from '@tauri-apps/plugin-updater'
import { Titlebar } from './components/Titlebar'
import { MinimalModeBar } from './components/MinimalModeBar'
import { WorkspaceSelector } from './components/WorkspaceSelector'
import { ActivityRail, type RailMode } from './components/ActivityRail'
import { CommandPalette } from './components/CommandPalette'
import { ConnectionManager } from './components/ConnectionManager'
import {
  TerminalComponent,
  focusTerminal,
  getTerminalInputText,
  markInputEcho,
  pasteToTerminal,
} from './components/Terminal'
import { FilePanel } from './components/FilePanel'
import { VncCanvas } from './components/VncCanvas'
import { serializeTerminal, seedScrollback } from './components/terminal/registry'
import {
  closeFloatWindow,
  onFloatWindowClosed,
  openTerminalFloatWindow,
  putFloatContext,
  putFloatScrollback,
  takeFloatScrollback,
} from './lib/floatWindow'
import {
  buildGhostPool,
  type GhostCandidate,
  type GhostUsageRow,
} from './components/terminal/ghostComplete'
import {
  buildUsageBook,
  collectUsageTemplates,
  type UsageBook,
} from './components/terminal/commandUsage'
import { BUILTIN_USAGE_PACK } from './components/terminal/usagePack'
import { BottomPanel } from './components/BottomPanel'
import { SessionListPanel } from './components/SessionListPanel'
import { WelcomePage } from './components/WelcomePage'
import { DualFilePane } from './components/DualFilePane'
import { InspectorPanel, type InspectorFloatState } from './components/InspectorPanel'
import { NetworkScanPanel } from './components/NetworkScanPanel'
import { FileEditor, type EditorTab } from './components/FileEditor'
import { DockerPanel } from './components/DockerPanel'
import { DockerLogViewer } from './components/DockerLogViewer'
import { K8sPanel, ALL_NAMESPACES } from './components/K8sPanel'
import { K8sHelmHistoryTab, K8sHelmValuesTab, K8sLogTab, K8sYamlTab } from './components/K8sTabs'
import { GitPanel } from './components/GitPanel'
import { CommandListPanel } from './components/CommandListPanel'
import { ShortcutsPane } from './components/ShortcutsPane'
import { StatusBar } from './components/StatusBar'
import NetToolsPanel from './components/nettools/NetToolsPanel'
import { Icon } from './components/Icon'
import type { IconName } from './components/Icon'
import { shellIconName } from './lib/shellIcon'
import { actionForEvent, isDismissKey, shortcutLabel } from './lib/keybindings'
import { useShortcutsVersion } from './hooks/useShortcuts'
import FloatingWindow from './components/FloatingWindow'
import type { FileTreeHandle } from './components/FilePanel'
import type {
  ConnectionConfig,
  TabInfo,
  DeviceIdentity,
  TargetRef,
  ContainerInfo,
  K8sHostRef,
  K8sScope,
  K8sExecTarget,
  K8sTabRef,
  K8sHelmRef,
  K8sForwardRule,
  WorkspaceLayout,
  FileTargetMode,
  LocalTerminalEntry,
  RecentConnectionEntry,
  TrayTabEntry,
  TrayRecentEntry,
  TrayMenuLabels,
  FloatingItem,
  FloatingKind,
  DockSide,
  CommandSetDto,
  CommandSnippetDto,
} from './types'
import {
  defaultLayout,
  mergeLayout,
  DEFAULT_DRAWER_HEIGHT,
  isDockerTarget,
  dockerHostOf,
  targetLabel,
} from './types'
import {
  SplitNode,
  SplitBranch,
  SplitLeaf,
  makeLeaf,
  findLeaf,
  collectLeaves,
  buildTabToLeaf,
  updateLeafTab,
  splitLeaf,
  removeLeafById,
  adjustSiblingSizes,
  pruneEmptyLeaves,
  movePane,
  DropPosition,
} from './components/splitTree'
import {
  loadWindowConfig,
  saveWindowConfig,
  setAutoRecord,
  getKeepalive,
  setKeepalive,
  getDataRoot,
  setDataRoot,
  setKeyFollowOption,
  getDbStats,
  vacuumDatabase,
  setRecordingEnabled,
  getRecordingEnabled,
  fsReadFileContent,
  fsWriteFileContent,
  loadLayout,
  saveLayout,
  sendInput,
  localSendInput,
  saveCommandSnippet,
  getAppVersion,
  openConfigDir,
  loadAiConfig,
  saveAiConfig,
  encryptApiKey,
  decryptApiKey,
  listAiModels,
  restartDockerContainer,
  probeLocalDocker,
  removeDockerContainer,
  removeDockerImage,
  exportDockerImage,
  exportDockerImageToHost,
  startDockerContainer,
  stopDockerContainer,
  k8sPodExecCommand,
  k8sPodShell,
  k8sPodDebugCommand,
  localClose,
  disconnectSession,
  getLocalTerminals,
  saveLocalTerminals,
  listLocalTerminalGroups,
  listWorkspaces,
  createWorkspace,
  deleteWorkspace,
  renameWorkspace,
  switchWorkspace,
  listConnections,
  listGroups,
  recordConnectionUsed,
  recordLocalTerminalUsed,
  listRecentConnections,
  syncTrayMenu,
  quitApp,
  setCloseToTray,
  setTrayVisible,
  setConsoleClipboardSync,
  setConsoleClipboardDirection,
  saveConnection,
  listTunnels,
  startTunnel,
  removeTunnel,
  recordCommandHistory,
  listCommandHistory,
  deleteCommandHistory,
  listCommandUsage,
  clearCommandUsage,
  listHostCommands,
  collectHostCommands,
  clearHostCommands,
  listCommandSets,
  listCommandSnippets,
  saveAiSession,
  loadAiSession,
  listAiSessions,
  deleteAiSession,
  renameAiSession,
  pinAiSession,
} from './commands'
import type {
  AppVersion,
  AiConfig,
  AiEndpointProfile,
  TunnelInfo,
  TunnelConfig,
  WorkspaceInfo,
  DataRootInfo,
  DbStats,
  DbVacuumResult,
  DockerHostRef,
  DockerProbe,
  DockerAnalysisTarget,
  GitHostRef,
  SessionSummary,
  CommandHistoryEntry,
  CommandUsageVersionDto,
  AiSessionSave,
  AiSessionSummary,
  AiStoredMessage,
} from './types'
import { open } from '@tauri-apps/plugin-shell'
import { open as openDialog, save as saveDialog } from '@tauri-apps/plugin-dialog'
import { getModemPrefs, saveModemPrefs, subscribeModemPrefs } from './lib/modemPrefs'
import AiChatPanel from './components/AiChatPanel'
import type { AiConv, ChatMessage } from './aiChatRun'
import { emptyAiConv } from './lib/aiConv'
import { ConfirmDialog } from './components/ConfirmDialog'
import { detectLanguage, detectLanguageForFile } from './editor/languages'
import { useI18n, LANG_LABELS, type LangPref } from './i18n'
import type { TranslationKey } from './i18n/en'
import { highlightStore } from './lib/highlightStore'
import { loadPasteGuard, savePasteGuard, isWslShell } from './lib/pasteGuard'
import type { PasteGuardConfig, PasteMode } from './lib/pasteGuard'
import { loadConfirmCloseTerminal, saveConfirmCloseTerminal } from './lib/closeGuard'
import {
  loadAiSessionPersist,
  saveAiSessionPersist,
  loadAiSessionRestore,
  saveAiSessionRestore,
  loadActiveAiSession,
  saveActiveAiSession,
  toStoredMessage,
  fromStoredMessage,
  firstUserMessage,
  aiScopeKey,
  aiConvContext,
} from './lib/aiSessionStore'
import {
  clearAppearanceHistory,
  listAppearanceHistory,
  subscribeAppSettings,
  undoAppearance,
  applySettingChanges,
  readSetting,
  HOME_RECENT_COUNT,
  readHomeRecentCount,
  readHomeRecentOrder,
  readShowTray,
  readAutoCheckUpdates,
  readWindowCloseAction,
  readConsoleClipboardSync,
  readConsoleClipboardIn,
  readConsoleClipboardOut,
  TERMINAL_FONT_CHOICES,
  withNerdFontFallback,
  type AppearanceSnapshot,
  type HomeRecentCountKey,
  type HomeRecentOrder,
  type SettingGroup,
  type WindowCloseAction,
} from './lib/appSettings'
import { installAiUiBridge, saveAiAppearanceConfig, useAiAppearanceConfig } from './lib/aiUiBridge'
import {
  applyScheme,
  CATEGORY_META,
  cloneDefaultConfig,
  compileHighlighter,
  DISPLAY_ORDER,
  HIGHLIGHT_SAMPLE,
  isBuiltinSchemeId,
  removeCustomRule,
  setGlobalEnabled,
  setRuleColor,
  setRuleEnabled,
  upsertCustomRule,
  type CategoryKey,
  type CustomHighlightRule,
  type HighlightCategoryConfig,
  type HighlightConfig,
} from './lib/highlightRules'
import {
  commitUiFontSize,
  DENSITY_WIDTHS,
  previewUiFontSize,
  UI_FONT_SIZE,
  useTheme,
} from './lib/themeStore'
import type { Motion, TerminalPalette, ThemeMode } from './lib/themeStore'
import { ACCENT_PRESETS } from './lib/accentPresets'
import {
  collectGroupPaths,
  migrateLegacyCollapsedKeys,
  replaceWorkspaceCollapsedKeys,
  workspaceCollapsedKeys,
} from './lib/connectionTree'
import './styles/App.scss'

// Global connection cache
let cachedConnections: ConnectionConfig[] = []

// The ids `list_recent_connections` stores local terminal rows under, matching
// `db::LOCAL_RECENT_PREFIX` / `db::DEFAULT_LOCAL_ENTRY_ID` (and the welcome
// page's own copy). The built-in "open local shell" row has no saved entry.
const LOCAL_RECENT_PREFIX = 'local:'
const DEFAULT_LOCAL_ENTRY_ID = '__default__'
// How many recent rows the tray menu offers: enough to be "where I was", short
// enough that the submenu never runs off the screen.
const TRAY_RECENT_LIMIT = 12

/**
 * The tab's connection details in the shape `TerminalComponent` connects with.
 *
 * Extracted because two windows need it now: the pane in this one, and the float
 * window's `Reconnect` (which is why it is handed over with the pane).
 */
function connectConfigOf(conn: ConnectionConfig) {
  return {
    id: conn.id,
    name: conn.name,
    host: conn.host,
    port: conn.port,
    username: conn.username,
    password: conn.password,
    keyPath: conn.keyPath,
    startupDir: conn.startupDir,
    // Carried through so the backend can file the recording under the
    // connection's real workspace/group instead of default/__ungrouped__.
    group: conn.group,
    workspaceId: conn.workspaceId,
    // Serial-port fields (only meaningful when kind === 'serial').
    kind: conn.kind,
    portName: conn.portName,
    baudRate: conn.baudRate,
    dataBits: conn.dataBits,
    stopBits: conn.stopBits,
    parity: conn.parity,
    flowControl: conn.flowControl,
    // Telnet fields (only meaningful when kind === 'telnet').
    autoLogin: conn.autoLogin,
  }
}

// Auto-incrementing tab id counter
let nextTabId = 1

// The pinned Home tab's id. Negative so it can never collide with `nextTabId`, and
// fixed so unpinning and re-pinning reuse one identity — nothing outside `tabs`
// remembers it, but a stable id keeps React's keyed list from churning the entries
// after it.
const HOME_TAB_ID = -1

// The pinned Home tab. It owns no session and no pane, so — exactly like the
// Settings entry — it is a tab bar entry whose body is an overlay on the stage.
const HOME_TAB: TabInfo = {
  tabId: HOME_TAB_ID,
  connectionName: 'Home',
  host: '',
  status: 'home',
  tabType: 'home',
}

// The 「本机 Docker」 group's host. A module constant so every consumer that receives it
// sees the same object identity — `DockerLogViewer` and `DockerPanel` key work off it.
const LOCAL_DOCKER_HOST: DockerHostRef = { kind: 'local' }

// The Kubernetes mode's host for this machine. Same reasoning as above: one shared
// constant so the panel never sees a fresh identity per paint.
const LOCAL_K8S_HOST: K8sHostRef = { kind: 'local' }
// The Git mode's host for this machine; source of the rail's `git` entry when no
// SSH terminal is focused.
const LOCAL_GIT_HOST: GitHostRef = { kind: 'local' }
const DEFAULT_K8S_SCOPE: K8sScope = {
  mode: 'resources',
  context: '',
  // Show the whole cluster until the user picks a namespace. The context's own
  // default namespace is deliberately not used: pod problems are rarely in the
  // one namespace the kubeconfig happens to name.
  namespace: ALL_NAMESPACES,
  kind: 'pods',
}

// Pixel gap between adjacent terminal split panes. Panes are inset by half of
// this on every edge shared with a sibling (see `renderPane`), and the invisible
// divider overlay is exactly this wide so it fills the gap. The two MUST stay in
// sync: `.term-split-divider.divider-row { width }` / `.divider-col { height }`
// in `styles/App.scss`.
const SPLIT_GAP = 4

// How long a remote-display session must stay up before an automatic reconnect
// counts as recovered and the backoff restarts at 1 s. Below it the session is
// flapping (a server that accepts the handshake and drops right after), and the
// grown backoff must survive.
const AUTO_RETRY_STABLE_MS = 10_000

// The backend prefixes handshake errors that a retry cannot fix — bad or
// missing credentials, or a server refusing the auth offer outright. Such an
// attempt fails identically next time, and servers that blacklist after
// repeated failures only get worse, so these never auto-retry.
const AUTH_FAILURE_MARK = 'auth-failed: '
const isAuthFailure = (message: string | undefined): message is string =>
  message !== undefined && message.startsWith(AUTH_FAILURE_MARK)
/** Drop the marker: it is plumbing, not something to show the user. */
const stripAuthMark = (message: string | undefined): string | undefined =>
  isAuthFailure(message) ? message.slice(AUTH_FAILURE_MARK.length) : message

/** Human-readable byte size (KB / MB / GB) for the Settings → Database row. */
function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

/** Top-level error boundary: render the error instead of silently freezing the
 *  whole window when a child throws during render. */
export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null }
  static getDerivedStateFromError(error: Error) {
    return { error }
  }
  componentDidCatch(error: Error) {
    console.error('[ErrorBoundary]', error)
  }
  render() {
    if (this.state.error) {
      return (
        <div style={{ padding: 24, fontFamily: 'monospace', fontSize: 13, color: '#f88' }}>
          <div style={{ fontWeight: 700, marginBottom: 8 }}>Renderer error</div>
          <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
            {String(this.state.error?.stack || this.state.error)}
          </pre>
          <button onClick={() => this.setState({ error: null })} style={{ marginTop: 12 }}>
            Reload UI
          </button>
        </div>
      )
    }
    return this.props.children
  }
}

/**
 * Convert a path so the OS file manager (explorer on Windows) can open it.
 * Git-bash style POSIX paths like /c/Users/foo become C:\Users\foo; native
 * paths pass through unchanged.
 */
function toNativeWinPath(dir: string): string {
  return /^\/[a-zA-Z](?:\/|$)/.test(dir)
    ? dir.replace(/^\/([a-zA-Z])(?:\/(.*))?$/, (_m, drive, rest) => {
        const tail = rest ? rest.replace(/\//g, '\\') : ''
        return `${drive.toUpperCase()}:\\${tail}`
      })
    : dir
}

const HL_SCHEME_OPTIONS = [
  { id: 'default', labelKey: 'highlightSchemeDefault' },
  { id: 'nord', labelKey: 'highlightSchemeNord' },
  { id: 'solarized', labelKey: 'highlightSchemeSolarized' },
  { id: 'pastel', labelKey: 'highlightSchemePastel' },
] as const

function isValidRegex(src: string): boolean {
  try {
    new RegExp(src, 'g')
    return true
  } catch {
    return false
  }
}

function nextRuleId(): string {
  return `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
}

/**
 * Horizontally-wheelable strip for the pane header's file / docker-log tabs.
 *
 * React registers `wheel` as a PASSIVE listener at the root, so `preventDefault`
 * inside an `onWheel` prop is a no-op — a native non-passive listener is
 * required to both scroll sideways and stop the event from chaining. The
 * native scrollbar is hidden in CSS (`.term-pane-file-tabs`).
 */
function PaneTabsStrip({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      // Only take over when the tabs actually overflow.
      if (el.scrollWidth <= el.clientWidth) return
      const delta = e.deltaY !== 0 ? e.deltaY : e.deltaX
      if (delta === 0) return
      el.scrollLeft += delta
      e.preventDefault()
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])
  return (
    <div className="term-pane-file-tabs" ref={ref}>
      {children}
    </div>
  )
}

/** Settings → Terminal card for the multi-line paste guard (see B20). */
function PasteGuardSettingsCard({
  cfg,
  onSave,
}: {
  cfg: PasteGuardConfig
  onSave: (next: PasteGuardConfig) => void
}) {
  const { t } = useI18n()
  return (
    <div className="settings-card">
      <div className="settings-card-header">
        <div className="settings-card-icon">📋</div>
        <div>
          <h3 className="settings-card-title">{t('pasteGuardTitle')}</h3>
          <p className="settings-card-sub">{t('pasteGuardDesc')}</p>
        </div>
      </div>
      <div className="settings-fields">
        <label
          className="settings-field"
          style={{ display: 'flex', alignItems: 'center', gap: 8, flexDirection: 'row' }}
        >
          <input
            type="checkbox"
            checked={cfg.enabled}
            onChange={(e) => onSave({ ...cfg, enabled: e.target.checked })}
          />
          <span className="settings-label">{t('pasteGuardEnable')}</span>
        </label>

        <div
          className="settings-field"
          style={{ display: 'flex', alignItems: 'center', gap: 8, flexDirection: 'row' }}
        >
          <label
            htmlFor="paste-guard-mode"
            className="settings-label"
            style={{ whiteSpace: 'nowrap' }}
          >
            {t('pasteGuardMode')}
          </label>
          <select
            id="paste-guard-mode"
            className="settings-input"
            value={cfg.mode}
            disabled={!cfg.enabled}
            onChange={(e) => onSave({ ...cfg, mode: e.target.value as PasteMode })}
            // The longest label is what the control shows most of the time, so the
            // width follows the text instead of clipping "recommended" mid-word.
            style={{ width: 'auto', minWidth: 220 }}
          >
            <option value="ask">{t('pasteGuardModeAsk')}</option>
            <option value="insert">{t('pasteGuardModeInsert')}</option>
            <option value="execute">{t('pasteGuardModeExecute')}</option>
          </select>
        </div>

        <div
          className="settings-field"
          style={{ display: 'flex', alignItems: 'center', gap: 8, flexDirection: 'row' }}
        >
          <label
            htmlFor="paste-guard-threshold"
            className="settings-label"
            style={{ whiteSpace: 'nowrap' }}
          >
            {t('pasteGuardThreshold')}
          </label>
          <input
            id="paste-guard-threshold"
            type="number"
            min={1}
            max={50}
            className="settings-input"
            value={cfg.threshold}
            disabled={!cfg.enabled}
            onChange={(e) => onSave({ ...cfg, threshold: Number(e.target.value) })}
            style={{ width: 72 }}
          />
          <span className="settings-help">{t('pasteGuardThresholdHint')}</span>
        </div>

        <label
          className="settings-field"
          style={{ display: 'flex', alignItems: 'center', gap: 8, flexDirection: 'row' }}
        >
          <input
            type="checkbox"
            checked={cfg.appendContinuation}
            disabled={!cfg.enabled}
            onChange={(e) => onSave({ ...cfg, appendContinuation: e.target.checked })}
          />
          <span className="settings-label">{t('pasteGuardContinuation')}</span>
        </label>
        <span className="settings-help">{t('pasteGuardContinuationHint')}</span>
      </div>
    </div>
  )
}

/** A terminal/pane close that was intercepted because the target still owns open
 *  files, and is now waiting for the user's decision (see `closeTab`/`closePane`). */
interface PendingTerminalClose {
  /** 'pane' closes a single pane; 'tab' closes the whole workspace. */
  kind: 'pane' | 'tab'
  /** Set for 'pane'. */
  leafId?: string
  /** Workspace root tab id (target of `closeTab`). */
  rootId: number
  /** Human label used in the dialog (connection / tab name). */
  label: string
  /** How many open editor tabs belong to the sessions being closed. */
  fileCount: number
  /** Keys of those files that have unsaved changes (empty = all clean). */
  dirtyKeys: string[]
}

/** Settings → Terminal card: confirm before closing a terminal with open files. */
function CloseGuardSettingsCard({
  enabled,
  onToggle,
}: {
  enabled: boolean
  onToggle: (next: boolean) => void
}) {
  const { t } = useI18n()
  return (
    <div className="settings-card">
      <div className="settings-card-header">
        <div className="settings-card-icon">🛡️</div>
        <div>
          <h3 className="settings-card-title">{t('closeGuardTitle')}</h3>
          <p className="settings-card-sub">{t('closeGuardDesc')}</p>
        </div>
      </div>
      <div className="settings-fields">
        <label
          className="settings-field"
          style={{ display: 'flex', alignItems: 'center', gap: 8, flexDirection: 'row' }}
        >
          <input type="checkbox" checked={enabled} onChange={(e) => onToggle(e.target.checked)} />
          <span className="settings-label">{t('closeGuardEnable')}</span>
        </label>
        <span className="settings-help">{t('closeGuardHint')}</span>
      </div>
    </div>
  )
}

/** AI conversation persistence toggles (Settings → AI). Backed by localStorage
 *  (not `aiConfig` — these are display prefs, not endpoint config), matching the
 *  close-guard / paste-guard cards. */
function AiSessionStorageSettingsCard() {
  const { t } = useI18n()
  const [persist, setPersist] = useState<boolean>(() => loadAiSessionPersist())
  const [restore, setRestore] = useState<boolean>(() => loadAiSessionRestore())
  return (
    <div className="settings-card">
      <div className="settings-card-header">
        <div className="settings-card-icon">
          <Icon name="history" size={16} />
        </div>
        <div>
          <h3 className="settings-card-title">{t('aiSessionStorage')}</h3>
          <p className="settings-card-sub">{t('aiSessionStorageDesc')}</p>
        </div>
      </div>
      <label className="settings-checkbox-label">
        <input
          type="checkbox"
          checked={persist}
          onChange={(e) => {
            setPersist(e.target.checked)
            saveAiSessionPersist(e.target.checked)
          }}
        />
        <span>{t('aiSessionPersist')}</span>
      </label>
      <span className="settings-help">{t('aiSessionPersistDesc')}</span>
      <label className="settings-checkbox-label">
        <input
          type="checkbox"
          checked={restore}
          onChange={(e) => {
            setRestore(e.target.checked)
            saveAiSessionRestore(e.target.checked)
          }}
        />
        <span>{t('aiSessionRestore')}</span>
      </label>
      <span className="settings-help">{t('aiSessionRestoreDesc')}</span>
    </div>
  )
}

/** Per-terminal switch for the pane's status bar (tail room / line numbers). The
 *  effective value is "pane override ?? global setting"; clicking pins the opposite for
 *  this pane only. `settingKey` is also the `data-setting` the e2e specs locate the
 *  switch by. The global defaults live in Settings → Terminal (`TerminalToggleSetting`). */
function PaneAppearanceToggle({
  settingKey,
  label,
  title,
  override,
  onChange,
}: {
  settingKey: string
  label: string
  title: string
  override: boolean | null
  onChange: (on: boolean) => void
}) {
  const [globalOn, setGlobalOn] = useState(() => readSetting(settingKey)?.value === true)
  useEffect(
    () => subscribeAppSettings(() => setGlobalOn(readSetting(settingKey)?.value === true)),
    [settingKey],
  )
  const on = override ?? globalOn
  return (
    <button
      type="button"
      className={`tsb-toggle${on ? ' active' : ''}`}
      data-setting={settingKey}
      aria-pressed={on}
      title={title}
      // Flipping a switch is meant to be a side trip inside the shell: the terminal must
      // keep the keyboard so the user can type straight after clicking. Focus-on-mousedown
      // is a default action, so cancelling it is what keeps xterm focused — and because a
      // keyboard activation has no mousedown, Tab/Enter still reach the button.
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => onChange(!on)}
    >
      {label}
    </button>
  )
}

/** One row of the history dropdown. `from` is the host / terminal a global entry
 *  came from, shown so a cross-tab pick is not a guess. */
interface HistoryRow {
  command: string
  scope: 'tab' | 'global'
  from: string
}

/** The pane's command-history dropdown: a status-bar button listing what has been
 *  run here (session) and, below it, what has been run in any terminal (persisted).
 *  Picking a row puts it on the input line through the paste pipeline — inserted,
 *  NOT executed — the same route the command list uses, so bracketed paste and
 *  quoted-insert keep working. ↑/↓ walk it while it is open; plain ↑/↓ stay with
 *  the shell, whose own readline / PSReadLine recall must not be hijacked.
 *  Each row can also be forgotten (its ✕, or Delete on the highlighted row), which
 *  drops it from this terminal's list and from the persisted table. */
function PaneCommandHistory({
  tabItems,
  globalItems,
  open,
  onOpenChange,
  onPick,
  onForget,
  label,
  title,
  emptyLabel,
  tabLabel,
  globalLabel,
  deleteLabel,
}: {
  tabItems: string[]
  globalItems: CommandHistoryEntry[]
  open: boolean
  onOpenChange: (open: boolean) => void
  onPick: (command: string) => void
  onForget: (command: string) => void
  label: string
  title: string
  emptyLabel: string
  tabLabel: string
  globalLabel: string
  deleteLabel: string
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const rowRefs = useRef<(HTMLButtonElement | null)[]>([])
  const [active, setActive] = useState(0)

  const rows: HistoryRow[] = [
    ...tabItems.map((command) => ({ command, scope: 'tab' as const, from: '' })),
    // A command already listed for this terminal appears once.
    ...globalItems
      .filter((e) => !tabItems.includes(e.command))
      .map((e) => ({ command: e.command, scope: 'global' as const, from: e.host || e.tabType })),
  ]

  useEffect(() => {
    if (!open) return
    setActive(0)
    listRef.current?.focus()
    // Capture phase: xterm takes focus on its own mousedown, so listening after it
    // would miss the click that lands outside the list.
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) onOpenChange(false)
    }
    document.addEventListener('mousedown', onDown, true)
    return () => document.removeEventListener('mousedown', onDown, true)
  }, [open, onOpenChange])

  useEffect(() => {
    if (open) rowRefs.current[active]?.scrollIntoView({ block: 'nearest' })
  }, [active, open])

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActive((a) => Math.min(a + 1, rows.length - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActive((a) => Math.max(a - 1, 0))
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      const row = rows[active]
      if (row) onPick(row.command)
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      // Forget the highlighted row without reaching for the mouse.
      e.preventDefault()
      const row = rows[active]
      if (row) onForget(row.command)
    } else if (isDismissKey(e)) {
      e.preventDefault()
      onOpenChange(false)
    }
  }

  return (
    <div className="tsb-history" ref={rootRef}>
      <button
        type="button"
        className="tsb-toggle"
        data-setting="terminal.commandHistory"
        aria-expanded={open}
        title={title}
        // Keep xterm focused: the point is to pick a command and carry on typing.
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => onOpenChange(!open)}
      >
        {label}
      </button>
      {open && (
        <div
          className="tsb-history-list"
          ref={listRef}
          role="listbox"
          tabIndex={-1}
          onKeyDown={onKeyDown}
        >
          {rows.length === 0 && <div className="tsb-history-empty">{emptyLabel}</div>}
          {rows.map((row, i) => (
            <React.Fragment key={`${row.scope}:${row.command}`}>
              {(i === 0 || rows[i - 1].scope !== row.scope) && (
                <div className="tsb-history-group">
                  {row.scope === 'tab' ? tabLabel : globalLabel}
                </div>
              )}
              {/* A div, not a button: a row now carries two actions (use it / forget
                  it) and a button cannot contain another. */}
              <div
                role="option"
                aria-selected={i === active}
                data-active={i === active || undefined}
                className="tsb-history-item"
                // Keep the list focused so the arrows keep working; the pick below
                // hands focus back to the terminal.
                onMouseDown={(e) => e.preventDefault()}
              >
                <button
                  type="button"
                  className="tsb-history-cmd"
                  ref={(el) => {
                    rowRefs.current[i] = el
                  }}
                  title={row.from ? `${row.command} — ${row.from}` : row.command}
                  onClick={() => onPick(row.command)}
                >
                  {row.command}
                </button>
                {row.from && <span className="tsb-history-from">{row.from}</span>}
                <button
                  type="button"
                  className="tsb-history-del"
                  aria-label={`${deleteLabel}: ${row.command}`}
                  title={deleteLabel}
                  onClick={() => onForget(row.command)}
                >
                  <Icon name="x" size={11} />
                </button>
              </div>
            </React.Fragment>
          ))}
        </div>
      )}
    </div>
  )
}

/** Rendered by the font preview so the user can judge letterforms, digits, symbols
 *  and the mono spacing at a glance. A pangram + glyph/digit line is the standard
 *  "font specimen" shape used by terminal/IDE font pickers. */
const FONT_PREVIEW_SAMPLE =
  '$ The quick brown fox jumps over the lazy dog\n$ 0123456789 !@#$%^&*()_+-=[]{};:,.<>/?'

/** Settings → Terminal: font family / size / line height / cursor. These registry
 *  keys existed since the AI appearance bridge but never had a user-facing control.
 *  The family field is a dropdown of curated monospace fonts; `getTerminalAppearance()`
 *  re-appends the Nerd Font fallback at read time, so icon glyphs survive whatever
 *  font is picked. */
function TerminalFontSettings() {
  const { t } = useI18n()

  const readFamily = () => String(readSetting('terminal.fontFamily')?.value || '')
  const [family, setFamily] = useState(readFamily)
  useEffect(() => subscribeAppSettings(() => setFamily(readFamily())), [])

  const readSize = () => Number(readSetting('terminal.fontSize')?.value) || 14
  const [size, setSize] = useState(() => String(readSize()))
  useEffect(() => subscribeAppSettings(() => setSize(String(readSize()))), [])

  const readLineHeight = () => Number(readSetting('terminal.lineHeight')?.value) || 1
  const [lineHeight, setLineHeight] = useState(() => String(readLineHeight()))
  useEffect(() => subscribeAppSettings(() => setLineHeight(String(readLineHeight()))), [])

  const readCursor = () => String(readSetting('terminal.cursorStyle')?.value || 'block')
  const [cursor, setCursor] = useState(readCursor)
  useEffect(() => subscribeAppSettings(() => setCursor(readCursor())), [])

  const readSmoothScroll = () => Number(readSetting('terminal.smoothScroll')?.value) || 0
  const [smoothScroll, setSmoothScroll] = useState(() => String(readSmoothScroll()))
  useEffect(() => subscribeAppSettings(() => setSmoothScroll(String(readSmoothScroll()))), [])

  const readScrollSensitivity = () => Number(readSetting('terminal.scrollSensitivity')?.value) || 1
  const [scrollSensitivity, setScrollSensitivity] = useState(() => String(readScrollSensitivity()))
  useEffect(
    () => subscribeAppSettings(() => setScrollSensitivity(String(readScrollSensitivity()))),
    [],
  )

  const commitSize = () => {
    const n = Number(size)
    const next = Number.isFinite(n) ? Math.min(32, Math.max(8, Math.round(n))) : 14
    setSize(String(next))
    if (next !== readSize()) applySettingChanges({ 'terminal.fontSize': next }, 'user')
  }

  const commitLineHeight = () => {
    const n = Number(lineHeight)
    const next = Number.isFinite(n) ? Math.min(2, Math.max(1, n)) : 1
    setLineHeight(String(next))
    if (next !== readLineHeight()) applySettingChanges({ 'terminal.lineHeight': next }, 'user')
  }

  const cursorOptions: Array<[string, string]> = [
    ['block', t('termCursorBlock')],
    ['underline', t('termCursorUnderline')],
    ['bar', t('termCursorBar')],
  ]

  // Presets for the two comfort settings; a value set by the AI bridge outside
  // the presets stays selectable instead of silently snapping to the first one.
  const withCurrent = (presets: number[], current: string) => {
    const n = Number(current)
    return Number.isFinite(n) && !presets.includes(n)
      ? [...presets, n].sort((a, b) => a - b)
      : presets
  }
  const smoothChoices = withCurrent([0, 80, 120], smoothScroll)
  const sensitivityChoices = withCurrent([1, 1.5, 2], scrollSensitivity)

  // Keep the current (possibly custom or legacy) font visible even if it isn't in
  // the curated list, so an old free-text value isn't silently replaced.
  const familyChoices =
    !family.trim() || TERMINAL_FONT_CHOICES.some((c) => c.value === family)
      ? TERMINAL_FONT_CHOICES
      : [...TERMINAL_FONT_CHOICES, { value: family, label: family }]

  return (
    <>
      <div style={{ marginBottom: 6 }}>
        <div className="settings-label" style={{ marginBottom: 4 }}>
          {t('termFontPreview')}
        </div>
        <div
          style={{
            background: 'rgba(0,0,0,0.35)',
            border: '1px solid rgba(255,255,255,0.12)',
            borderRadius: 6,
            padding: '8px 10px',
            fontFamily: withNerdFontFallback(family),
            fontSize: readSize(),
            lineHeight: 1.6,
            whiteSpace: 'pre-wrap',
          }}
        >
          {FONT_PREVIEW_SAMPLE}
        </div>
      </div>

      <div
        className="settings-field"
        style={{ display: 'flex', alignItems: 'center', gap: 8, flexDirection: 'row' }}
      >
        <label
          htmlFor="term-font-family"
          className="settings-label"
          style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
        >
          {t('termFontFamily')}
        </label>
        <select
          id="term-font-family"
          className="settings-input"
          data-setting="terminal.fontFamily"
          value={family}
          style={{ flex: 1, minWidth: 0 }}
          onChange={(e) => applySettingChanges({ 'terminal.fontFamily': e.target.value }, 'user')}
        >
          {familyChoices.map((c, i) => (
            <option key={c.value} value={c.value}>
              {c.label}
              {i === 0 ? ` (${t('default')})` : ''}
            </option>
          ))}
        </select>
      </div>
      <span className="settings-help">{t('termFontFamilyHelp')}</span>

      <div
        className="settings-field"
        style={{ display: 'flex', alignItems: 'center', gap: 8, flexDirection: 'row' }}
      >
        <label
          htmlFor="term-font-size"
          className="settings-label"
          style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
        >
          {t('termFontSize')}
        </label>
        <input
          id="term-font-size"
          type="number"
          min={8}
          max={32}
          step={1}
          className="settings-input"
          data-setting="terminal.fontSize"
          style={{ width: 72 }}
          value={size}
          onChange={(e) => setSize(e.target.value)}
          onBlur={commitSize}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur()
            else if (e.key === 'Escape') {
              setSize(String(readSize()))
              e.currentTarget.blur()
            }
          }}
        />
      </div>
      <span className="settings-help">{t('termFontSizeHelp')}</span>

      <div
        className="settings-field"
        style={{ display: 'flex', alignItems: 'center', gap: 8, flexDirection: 'row' }}
      >
        <label
          htmlFor="term-line-height"
          className="settings-label"
          style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
        >
          {t('termLineHeight')}
        </label>
        <input
          id="term-line-height"
          type="number"
          min={1}
          max={2}
          step={0.1}
          className="settings-input"
          data-setting="terminal.lineHeight"
          style={{ width: 72 }}
          value={lineHeight}
          onChange={(e) => setLineHeight(e.target.value)}
          onBlur={commitLineHeight}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur()
            else if (e.key === 'Escape') {
              setLineHeight(String(readLineHeight()))
              e.currentTarget.blur()
            }
          }}
        />
      </div>
      <span className="settings-help">{t('termLineHeightHelp')}</span>

      <div
        className="settings-field"
        style={{ display: 'flex', alignItems: 'center', gap: 8, flexDirection: 'row' }}
      >
        <label
          htmlFor="term-smooth-scroll"
          className="settings-label"
          style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
        >
          {t('termSmoothScroll')}
        </label>
        <select
          id="term-smooth-scroll"
          className="settings-input"
          data-setting="terminal.smoothScroll"
          value={smoothScroll}
          style={{ width: 140 }}
          onChange={(e) =>
            applySettingChanges({ 'terminal.smoothScroll': Number(e.target.value) }, 'user')
          }
        >
          {smoothChoices.map((ms) => (
            <option key={ms} value={String(ms)}>
              {ms === 0 ? t('termSmoothScrollOff') : `${ms} ms`}
            </option>
          ))}
        </select>
      </div>
      <span className="settings-help">{t('termSmoothScrollHelp')}</span>

      <div
        className="settings-field"
        style={{ display: 'flex', alignItems: 'center', gap: 8, flexDirection: 'row' }}
      >
        <label
          htmlFor="term-scroll-sensitivity"
          className="settings-label"
          style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
        >
          {t('termScrollSensitivity')}
        </label>
        <select
          id="term-scroll-sensitivity"
          className="settings-input"
          data-setting="terminal.scrollSensitivity"
          value={scrollSensitivity}
          style={{ width: 140 }}
          onChange={(e) =>
            applySettingChanges({ 'terminal.scrollSensitivity': Number(e.target.value) }, 'user')
          }
        >
          {sensitivityChoices.map((x) => (
            <option key={x} value={String(x)}>
              {`${x}×`}
            </option>
          ))}
        </select>
      </div>
      <span className="settings-help">{t('termScrollSensitivityHelp')}</span>

      <div
        className="settings-field"
        style={{ display: 'flex', alignItems: 'center', gap: 8, flexDirection: 'row' }}
      >
        <label
          htmlFor="term-cursor-style"
          className="settings-label"
          style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
        >
          {t('termCursorStyle')}
        </label>
        <select
          id="term-cursor-style"
          className="settings-input"
          data-setting="terminal.cursorStyle"
          value={cursor}
          style={{ width: 140 }}
          onChange={(e) => applySettingChanges({ 'terminal.cursorStyle': e.target.value }, 'user')}
        >
          {cursorOptions.map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
      </div>
      <span className="settings-help">{t('termCursorStyleHelp')}</span>
    </>
  )
}

/** Settings → Terminal: the global default of one of the terminal's display behaviours
 *  (tail room / line numbers). The per-terminal switches are in the pane status bar;
 *  both go through the appearance registry so the AI bridge and every open terminal
 *  share one read/write/subscribe path. */
function TerminalToggleSetting({
  settingKey,
  label,
  help,
}: {
  settingKey: string
  label: string
  help: string
}) {
  const [on, setOn] = useState(() => readSetting(settingKey)?.value === true)
  useEffect(
    () => subscribeAppSettings(() => setOn(readSetting(settingKey)?.value === true)),
    [settingKey],
  )
  return (
    <>
      <label
        className="settings-field"
        style={{ display: 'flex', alignItems: 'center', gap: 8, flexDirection: 'row' }}
      >
        <input
          type="checkbox"
          data-setting={settingKey}
          checked={on}
          onChange={(e) => applySettingChanges({ [settingKey]: e.target.checked }, 'user')}
        />
        <span className="settings-label">{label}</span>
      </label>
      <span className="settings-help">{help}</span>
    </>
  )
}

/** Settings → Terminal: ZMODEM transfer preferences (localStorage, not part of
 *  the AI appearance registry — the download folder is a local filesystem path). */
function ModemSettings() {
  const { t } = useI18n()
  const [prefs, setPrefs] = useState(getModemPrefs)
  useEffect(() => subscribeModemPrefs(() => setPrefs(getModemPrefs())), [])
  const pickDir = async () => {
    const chosen = await openDialog({ directory: true, title: t('termModemDownloadDir') })
    if (chosen && !Array.isArray(chosen)) {
      saveModemPrefs({ downloadDir: chosen })
    }
  }
  return (
    <>
      <div className="settings-field checkbox-field">
        <input
          id="modem-auto-receive"
          type="checkbox"
          checked={prefs.autoReceive}
          onChange={(e) => saveModemPrefs({ autoReceive: e.target.checked })}
        />
        <label htmlFor="modem-auto-receive" className="settings-label">
          {t('termModemAutoReceive')}
        </label>
        <span className="settings-help">{t('termModemAutoReceiveHelp')}</span>
      </div>

      <div className="settings-field">
        <label className="settings-label" htmlFor="modem-download-dir">
          {t('termModemDownloadDir')}
        </label>
        <div className="settings-input-with-btn">
          <input
            id="modem-download-dir"
            type="text"
            className="settings-input"
            value={prefs.downloadDir || ''}
            placeholder={t('termModemDownloadDirEmpty')}
            readOnly
            onClick={pickDir}
          />
          <button
            type="button"
            className="settings-save-btn"
            style={{ width: 'auto', padding: '4px 14px' }}
            onClick={pickDir}
          >
            {t('dataRootBrowse')}
          </button>
          {prefs.downloadDir && (
            <button
              type="button"
              className="settings-save-btn"
              style={{ width: 'auto', padding: '4px 14px' }}
              onClick={() => saveModemPrefs({ downloadDir: null })}
            >
              {t('dataRootReset')}
            </button>
          )}
        </div>
        <span className="settings-help">{t('termModemDownloadDirHelp')}</span>
      </div>

      <div className="settings-field">
        <label className="settings-label" htmlFor="modem-send-command">
          {t('termModemSendCommand')}
        </label>
        <input
          id="modem-send-command"
          type="text"
          className="settings-input"
          value={prefs.sendCommand || ''}
          placeholder="rz -be"
          onChange={(e) => saveModemPrefs({ sendCommand: e.target.value || null })}
        />
        <span className="settings-help">{t('termModemSendCommandHelp')}</span>
      </div>
    </>
  )
}

/** Settings → Terminal: what the line-number gutter draws on a wrapped line's
 *  continuation rows (`terminal.continuationSymbol`, an id — the glyphs live in
 *  `components/terminal/lineNumbers.ts`). Same registry path as the toggles above, so
 *  the AI bridge can set it too (e.g. `{"terminal.continuationSymbol": "arrow"}`). */
function TerminalContinuationSetting() {
  const { t } = useI18n()
  const read = () => String(readSetting('terminal.continuationSymbol')?.value || 'arrow')
  const [value, setValue] = useState(read)
  useEffect(() => subscribeAppSettings(() => setValue(read)), [])
  const options: Array<[string, string]> = [
    ['return', t('termContinuationReturn')],
    ['arrow', t('termContinuationArrow')],
    ['dash', t('termContinuationDash')],
    ['none', t('termContinuationNone')],
  ]
  return (
    <>
      <div
        className="settings-field"
        style={{ display: 'flex', alignItems: 'center', gap: 8, flexDirection: 'row' }}
      >
        <label
          htmlFor="term-continuation-symbol"
          className="settings-label"
          style={{ whiteSpace: 'nowrap' }}
        >
          {t('termContinuationSymbol')}
        </label>
        <select
          id="term-continuation-symbol"
          className="settings-input"
          data-setting="terminal.continuationSymbol"
          value={value}
          style={{ width: 220 }}
          onChange={(e) =>
            applySettingChanges({ 'terminal.continuationSymbol': e.target.value }, 'user')
          }
        >
          {options.map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
      </div>
      <span className="settings-help">{t('termContinuationHelp')}</span>
    </>
  )
}

/**
 * Settings → Terminal: how far one → takes from a ghost suggestion.
 *
 * The same two-value shape as the continuation symbol, and for the same reason —
 * the alternative is not a preference to be guessed at. Walking a command a word at
 * a time is what makes a wrong completion cheap to stop, which is why it is the
 * default; one press for the whole tail is what people expect from a Warp-style
 * ghost, so it stays a choice rather than a behaviour change.
 */
function TerminalGhostAcceptSetting() {
  const { t } = useI18n()
  const read = () => String(readSetting('terminal.ghostAccept')?.value || 'word')
  const [value, setValue] = useState(read)
  useEffect(() => subscribeAppSettings(() => setValue(read)), [])
  const options: Array<[string, string]> = [
    ['word', t('termGhostAcceptWord')],
    ['all', t('termGhostAcceptAll')],
  ]
  return (
    <>
      <div
        className="settings-field"
        style={{ display: 'flex', alignItems: 'center', gap: 8, flexDirection: 'row' }}
      >
        <label
          htmlFor="term-ghost-accept"
          className="settings-label"
          style={{ whiteSpace: 'nowrap' }}
        >
          {t('termGhostAccept')}
        </label>
        <select
          id="term-ghost-accept"
          className="settings-input"
          data-setting="terminal.ghostAccept"
          value={value}
          // Sizes to the longest label: "the nearest part (End = whole command)"
          // is longer than any fixed width worth picking, and a clipped label hid
          // exactly the half that explains the mode.
          style={{ width: 'auto', minWidth: 220 }}
          onChange={(e) => applySettingChanges({ 'terminal.ghostAccept': e.target.value }, 'user')}
        >
          {options.map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
      </div>
      <span className="settings-help">{t('termGhostAcceptHelp')}</span>
    </>
  )
}

/**
 * One Home recency count. The input keeps a draft so a half-typed number is not
 * clamped under the caret; the setting is written on blur or Enter.
 */
function RecentCountSetting({
  settingKey,
  id,
  label,
}: {
  settingKey: HomeRecentCountKey
  id: string
  label: string
}) {
  const [draft, setDraft] = useState(() => String(readHomeRecentCount(settingKey)))
  useEffect(() => {
    const sync = () => setDraft(String(readHomeRecentCount(settingKey)))
    sync()
    return subscribeAppSettings(sync)
  }, [settingKey])

  const commit = () => {
    const n = Number(draft)
    const next =
      draft.trim() === '' || !Number.isFinite(n)
        ? HOME_RECENT_COUNT.default
        : Math.min(HOME_RECENT_COUNT.max, Math.max(HOME_RECENT_COUNT.min, Math.round(n)))
    setDraft(String(next))
    if (next !== readHomeRecentCount(settingKey)) {
      applySettingChanges({ [settingKey]: next }, 'user')
    }
  }

  return (
    <label htmlFor={id} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
      <span style={{ color: 'var(--text-secondary)', fontSize: 'var(--fs-sm)' }}>{label}</span>
      <input
        id={id}
        type="number"
        min={HOME_RECENT_COUNT.min}
        max={HOME_RECENT_COUNT.max}
        step={1}
        className="settings-input"
        style={{ width: 72 }}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.currentTarget.blur()
          } else if (e.key === 'Escape') {
            setDraft(String(readHomeRecentCount(settingKey)))
            e.currentTarget.blur()
          }
        }}
      />
    </label>
  )
}

/**
 * Settings → Appearance. Everything on this card already worked — * `themeStore` has applied an accent and a density since P0 — but nothing let a *user*
 * reach them, so the only way to change an accent was to ask the AI.
 *
 * Writes go through the appearance registry rather than the store setters directly:
 * that is what puts a click here into the same undo history the AI bridge reads, and
 * what keeps the two entry points from drifting. Live values come from `useTheme()`,
 * so an accent the AI changed elsewhere shows up here without a reload.
 */
function AppearanceSettingsCard({
  updateLayout,
}: {
  updateLayout: (updater: (prev: WorkspaceLayout) => WorkspaceLayout) => void
}) {
  const { t } = useI18n()
  const { accent, density, uiFontSize, motion, focusRing, statusShapes } = useTheme()
  // Pinned Home is a tab bar fact owned by `App`, not a theme value, so this card
  // reads the registry directly and follows every other writer of it.
  const [alwaysShowHome, setAlwaysShowHome] = useState(
    () => readSetting('ui.alwaysShowHome')?.value !== false,
  )
  // The bottom status bar is window chrome, not a theme value, so the card reads
  // the registry the same way — and `App` subscribes to the same key to hide it.
  const [showStatusBar, setShowStatusBar] = useState(
    () => readSetting('ui.showStatusBar')?.value !== false,
  )
  // The one persisted part of minimal mode: whether entering it goes fullscreen.
  const [minimalFullscreen, setMinimalFullscreen] = useState(
    () => readSetting('ui.minimalFullscreen')?.value === true,
  )
  // Which Home recency list sits on the left. Read through the same registry path
  // as everything else on this card so an AI change shows up here live.
  const [recentOrder, setRecentOrder] = useState<HomeRecentOrder>(() => readHomeRecentOrder())
  // What the window close button does. Pushed to the backend (which cannot read
  // localStorage) on change, so a pick here takes effect on the next close click.
  const [windowCloseAction, setWindowCloseAction] = useState<WindowCloseAction>(() =>
    readWindowCloseAction(),
  )
  // Whether the tray icon is shown. Same push path as the close behaviour; the
  // tray menu's own "hide tray icon" item writes the same key, so this switch
  // follows a hide made from the menu.
  const [showTray, setShowTray] = useState(() => readShowTray())
  useEffect(
    () =>
      subscribeAppSettings(() => {
        setAlwaysShowHome(readSetting('ui.alwaysShowHome')?.value !== false)
        setShowStatusBar(readSetting('ui.showStatusBar')?.value !== false)
        setMinimalFullscreen(readSetting('ui.minimalFullscreen')?.value === true)
        setRecentOrder(readHomeRecentOrder())
        setWindowCloseAction(readWindowCloseAction())
        setShowTray(readShowTray())
      }),
    [],
  )
  // While a drag is in flight the store still reports the last *committed* size —
  // previewing writes the CSS property without notifying anybody, precisely so a
  // slider does not repaint every open terminal once per pixel. The number by the
  // thumb therefore keeps its own copy for the duration.
  const [sizeDraft, setSizeDraft] = useState<number | null>(null)
  const size = sizeDraft ?? uiFontSize

  const write = (changes: Record<string, unknown>) => applySettingChanges(changes, 'user')

  const commitSize = () => {
    if (sizeDraft == null) return
    const next = sizeDraft
    setSizeDraft(null)
    if (next !== uiFontSize) write({ 'theme.uiFontSize': next })
    else commitUiFontSize()
  }

  const pickDensity = (next: 'compact' | 'comfy') => {
    write({ 'theme.density': next })
    // Density and font size are orthogonal (§9.3), but the columns are not: a taller
    // row band wants a wider rail. Only a column the user never dragged is moved —
    // and a width still sitting on the *other* density's default is, by
    // construction, one they never touched.
    const target = DENSITY_WIDTHS[next]
    const origin = DENSITY_WIDTHS[next === 'comfy' ? 'compact' : 'comfy']
    updateLayout((prev) => {
      const sidebar =
        prev.sidebar.width === origin.nav ? { ...prev.sidebar, width: target.nav } : prev.sidebar
      const inspector =
        prev.inspector.width === origin.inspector
          ? { ...prev.inspector, width: target.inspector }
          : prev.inspector
      if (sidebar === prev.sidebar && inspector === prev.inspector) return prev
      return { ...prev, sidebar, inspector }
    })
  }

  return (
    <div className="settings-card">
      <div className="settings-card-header">
        <div className="settings-card-icon">
          <Icon name="eye" size={16} />
        </div>
        <div>
          <h3 className="settings-card-title">{t('appearanceCardTitle')}</h3>
          <p className="settings-card-sub">{t('appearanceCardSub')}</p>
        </div>
      </div>
      <div className="settings-fields">
        <div className="settings-field">
          <span className="settings-label">{t('accentLabel')}</span>
          <div className="swatches">
            {ACCENT_PRESETS.map((preset) => (
              <button
                key={preset.hex}
                type="button"
                className="swatch"
                style={{ '--sw': preset.hex } as React.CSSProperties}
                aria-pressed={accent === preset.hex}
                aria-label={t(preset.labelKey)}
                title={t(preset.labelKey)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => write({ 'theme.accent': preset.hex })}
              />
            ))}
            {/* The native colour picker is the only accessible way to reach an
                arbitrary colour, and `App.tsx` already uses it for the highlight
                colours — so the invisible input sits inside a labelled swatch and
                the whole thing stays one click target. */}
            <label className="swatch custom" title={t('accentCustom')}>
              <input
                type="color"
                aria-label={t('accentCustom')}
                value={/^#[0-9a-f]{6}$/.test(accent) ? accent : '#4d9dff'}
                onChange={(e) => write({ 'theme.accent': e.target.value })}
              />
            </label>
            {accent !== 'default' && (
              <button
                type="button"
                className="settings-inline-btn"
                onClick={() => write({ 'theme.accent': 'default' })}
              >
                {t('accentReset')}
              </button>
            )}
          </div>
          <span className="settings-help">{t('accentHelp')}</span>
        </div>

        <div className="settings-field">
          <span className="settings-label">{t('densityLabel')}</span>
          <div className="segs" role="group" aria-label={t('densityLabel')}>
            {(['compact', 'comfy'] as const).map((bucket) => (
              <button
                key={bucket}
                type="button"
                className="seg"
                aria-pressed={(density === 'comfy' ? 'comfy' : 'compact') === bucket}
                onClick={() => pickDensity(bucket)}
              >
                {bucket === 'comfy' ? t('densityComfy') : t('densityCompact')}
              </button>
            ))}
          </div>
          <span className="settings-help">{t('densityHelp')}</span>
        </div>

        <div className="settings-field">
          <label htmlFor="ui-font-size" className="settings-label">
            {t('uiFontSizeLabel')}
          </label>
          <input
            id="ui-font-size"
            className="settings-range"
            type="range"
            min={UI_FONT_SIZE.min}
            max={UI_FONT_SIZE.max}
            step={UI_FONT_SIZE.step}
            value={size}
            onChange={(e) => {
              const next = Number(e.target.value)
              setSizeDraft(next)
              previewUiFontSize(next)
            }}
            onPointerUp={commitSize}
            onKeyUp={commitSize}
            onBlur={commitSize}
          />
          <span className="settings-help">
            {t('uiFontSizeNow', { val: size })} · {t('uiFontSizeHelp')}
          </span>
        </div>

        <div className="settings-field">
          <span className="settings-label">{t('motionLabel')}</span>
          <div className="segs" role="group" aria-label={t('motionLabel')}>
            {(['system', 'on', 'off'] as const).map((bucket) => (
              <button
                key={bucket}
                type="button"
                className="seg"
                aria-pressed={motion === bucket}
                onClick={() => write({ 'theme.motion': bucket })}
              >
                {bucket === 'system'
                  ? t('motionSystem')
                  : bucket === 'on'
                    ? t('motionOn')
                    : t('motionOff')}
              </button>
            ))}
          </div>
          <span className="settings-help">{t('motionHelp')}</span>
        </div>

        <div className="settings-field switch-field">
          <button
            type="button"
            className="switch"
            role="switch"
            aria-checked={focusRing === 'on'}
            aria-label={t('focusRingLabel')}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => write({ 'theme.focusRing': focusRing !== 'on' })}
          />
          <span className="settings-label">{t('focusRingLabel')}</span>
          <span className="settings-help">{t('focusRingHelp')}</span>
        </div>

        <div className="settings-field switch-field">
          <button
            type="button"
            className="switch"
            role="switch"
            aria-checked={statusShapes === 'on'}
            aria-label={t('statusShapesLabel')}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => write({ 'theme.statusShapes': statusShapes !== 'on' })}
          />
          <span className="settings-label">{t('statusShapesLabel')}</span>
          <span className="settings-help">{t('statusShapesHelp')}</span>
        </div>

        <div className="settings-field switch-field">
          <button
            type="button"
            className="switch"
            role="switch"
            aria-checked={alwaysShowHome}
            aria-label={t('alwaysShowHomeLabel')}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => write({ 'ui.alwaysShowHome': !alwaysShowHome })}
          />
          <span className="settings-label">{t('alwaysShowHomeLabel')}</span>
          <span className="settings-help">{t('alwaysShowHomeHelp')}</span>
        </div>

        <div className="settings-field switch-field">
          <button
            type="button"
            className="switch"
            role="switch"
            aria-checked={showStatusBar}
            aria-label={t('statusBarLabel')}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => write({ 'ui.showStatusBar': !showStatusBar })}
          />
          <span className="settings-label">{t('statusBarLabel')}</span>
          <span className="settings-help">{t('statusBarHelp')}</span>
        </div>

        <div className="settings-field switch-field">
          <button
            type="button"
            className="switch"
            role="switch"
            aria-checked={minimalFullscreen}
            aria-label={t('minimalFullscreenLabel')}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => write({ 'ui.minimalFullscreen': !minimalFullscreen })}
          />
          <span className="settings-label">{t('minimalFullscreenLabel')}</span>
          <span className="settings-help">{t('minimalFullscreenHelp')}</span>
        </div>

        <div className="settings-field switch-field">
          <button
            type="button"
            className="switch"
            role="switch"
            aria-checked={showTray}
            aria-label={t('showTrayLabel')}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => write({ 'ui.showTray': !showTray })}
          />
          <span className="settings-label">{t('showTrayLabel')}</span>
          <span className="settings-help">{t('showTrayHelp')}</span>
        </div>

        <div className="settings-field">
          <label htmlFor="window-close-action" className="settings-label">
            {t('windowCloseActionLabel')}
          </label>
          <select
            id="window-close-action"
            className="settings-select"
            value={windowCloseAction}
            onChange={(e) => write({ 'ui.windowCloseAction': e.target.value })}
          >
            <option value="hide">{t('windowCloseActionHide')}</option>
            <option value="quit">{t('windowCloseActionQuit')}</option>
          </select>
          <span className="settings-help">{t('windowCloseActionHelp')}</span>
        </div>

        <div className="settings-field">
          <label htmlFor="home-recent-order" className="settings-label">
            {t('homeRecentOrderLabel')}
          </label>
          <select
            id="home-recent-order"
            className="settings-select"
            value={recentOrder}
            onChange={(e) => write({ 'ui.recentOrder': e.target.value })}
          >
            <option value="local-first">{t('homeRecentOrderLocalFirst')}</option>
            <option value="remote-first">{t('homeRecentOrderRemoteFirst')}</option>
          </select>
          <span className="settings-help">{t('homeRecentOrderHelp')}</span>
        </div>

        <div className="settings-field">
          <span className="settings-label">{t('homeRecentCountLabel')}</span>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16 }}>
            <RecentCountSetting
              settingKey="ui.recentRemoteCount"
              id="home-recent-remote"
              label={t('homeRecentRemote')}
            />
            <RecentCountSetting
              settingKey="ui.recentLocalCount"
              id="home-recent-local"
              label={t('homeRecentLocal')}
            />
          </div>
          <span className="settings-help">{t('homeRecentCountHelp')}</span>
        </div>
      </div>
    </div>
  )
}

/** Settings → AI card: let the AI read/change display + system settings.
 *  See task/plans/AI-UI-CONFIG-PLAN.md. */
function AiAppearanceSettingsCard() {
  const { t } = useI18n()
  const cfg = useAiAppearanceConfig()
  const [history, setHistory] = useState<AppearanceSnapshot[]>(() => listAppearanceHistory())
  // Refresh the list whenever any setting is applied (settings page or AI).
  useEffect(() => subscribeAppSettings(() => setHistory(listAppearanceHistory())), [])

  const groups: { id: SettingGroup; label: string }[] = [
    { id: 'theme', label: t('aiAppearanceGroupTheme') },
    { id: 'terminal', label: t('aiAppearanceGroupTerminal') },
    { id: 'highlight', label: t('aiAppearanceGroupHighlight') },
    { id: 'ui', label: t('aiAppearanceGroupUi') },
  ]
  const rowStyle: React.CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    flexDirection: 'row',
  }

  return (
    <div className="settings-card">
      <div className="settings-card-header">
        <div className="settings-card-icon">🎨</div>
        <div>
          <h3 className="settings-card-title">{t('aiAppearanceTitle')}</h3>
          <p className="settings-card-sub">{t('aiAppearanceDesc')}</p>
        </div>
      </div>
      <div className="settings-fields">
        <label className="settings-field" style={rowStyle}>
          <input
            type="checkbox"
            checked={cfg.enabled}
            onChange={(e) => saveAiAppearanceConfig({ ...cfg, enabled: e.target.checked })}
          />
          <span className="settings-label">{t('aiAppearanceEnable')}</span>
        </label>

        <span className="settings-help">{t('aiAppearanceGroupsHint')}</span>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
          {groups.map((g) => (
            <label key={g.id} className="settings-field" style={{ ...rowStyle, gap: 6 }}>
              <input
                type="checkbox"
                checked={cfg.groups[g.id]}
                disabled={!cfg.enabled}
                onChange={(e) =>
                  saveAiAppearanceConfig({
                    ...cfg,
                    groups: { ...cfg.groups, [g.id]: e.target.checked },
                  })
                }
              />
              <span className="settings-label">{g.label}</span>
            </label>
          ))}
        </div>

        <label className="settings-field" style={rowStyle}>
          <input
            type="checkbox"
            checked={cfg.requireConfirm}
            disabled={!cfg.enabled}
            onChange={(e) => saveAiAppearanceConfig({ ...cfg, requireConfirm: e.target.checked })}
          />
          <span className="settings-label">{t('aiAppearanceRequireConfirm')}</span>
        </label>
        <span className="settings-help">{t('aiAppearanceRequireConfirmHint')}</span>

        {/* Concrete example prompts so users know what to actually ask the AI.
            Keep the listed examples in sync with the registry keys
            (theme / terminal / highlight / ui) — see src/lib/appSettings.ts. */}
        <span className="settings-help" style={{ marginTop: 8, whiteSpace: 'pre-line' }}>
          {t('aiAppearanceExamples')}
        </span>

        <div className="settings-label" style={{ marginTop: 8 }}>
          {t('aiAppearanceHistory')}
        </div>
        {history.length === 0 ? (
          <span className="settings-help">{t('aiAppearanceHistoryEmpty')}</span>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {history.map((h) => (
              <div key={h.undoId} style={rowStyle}>
                <span
                  className="settings-help"
                  style={{
                    flex: 1,
                    minWidth: 0,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {new Date(h.ts).toLocaleTimeString()} · {Object.keys(h.changes).join(', ')}
                </span>
                <button
                  type="button"
                  className="settings-inline-btn"
                  onClick={() => {
                    undoAppearance(h.undoId)
                    setHistory(listAppearanceHistory())
                  }}
                >
                  {t('aiAppearanceUndo')}
                </button>
              </div>
            ))}
            <div>
              <button
                type="button"
                className="settings-inline-btn danger"
                onClick={() => {
                  clearAppearanceHistory()
                  setHistory([])
                }}
              >
                {t('aiAppearanceClear')}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

/** Settings → Terminal card for terminal output category highlighting. */
function HighlightSettingsCard({
  cfg,
  onSave,
}: {
  cfg: HighlightConfig
  onSave: (next: HighlightConfig) => void
}) {
  const { t } = useI18n()
  const ruleByKey = new Map<CategoryKey, HighlightCategoryConfig>(cfg.rules.map((r) => [r.key, r]))
  const previewSegs = compileHighlighter(
    cfg.enabled ? cfg.rules : [],
    cfg.enabled ? cfg.custom : [],
  ).annotate(HIGHLIGHT_SAMPLE)

  return (
    <div className="settings-card">
      <div className="settings-card-header">
        <div className="settings-card-icon">🎨</div>
        <div>
          <h3 className="settings-card-title">{t('highlightOutput')}</h3>
          <p className="settings-card-sub">{t('highlightOutputDesc')}</p>
        </div>
      </div>
      <div className="settings-fields">
        {/* Global master switch */}
        <label
          className="settings-field"
          style={{ display: 'flex', alignItems: 'center', gap: 8, flexDirection: 'row' }}
        >
          <input
            type="checkbox"
            checked={cfg.enabled}
            onChange={(e) => onSave(setGlobalEnabled(cfg, e.target.checked))}
          />
          <span className="settings-label">{t('highlightOutputGlobal')}</span>
        </label>

        {/* Built-in color scheme */}
        <div
          className="settings-field"
          style={{ display: 'flex', alignItems: 'center', gap: 8, flexDirection: 'row' }}
        >
          <label
            htmlFor="terminal-hl-scheme"
            className="settings-label"
            style={{ whiteSpace: 'nowrap' }}
          >
            {t('highlightScheme')}
          </label>
          <select
            id="terminal-hl-scheme"
            className="settings-input"
            value={cfg.schemeId}
            onChange={(e) => {
              const v = e.target.value
              if (isBuiltinSchemeId(v)) onSave(applyScheme(cfg, v))
            }}
            style={{ width: 200 }}
          >
            {HL_SCHEME_OPTIONS.map((s) => (
              <option key={s.id} value={s.id}>
                {t(s.labelKey)}
              </option>
            ))}
            {cfg.schemeId === 'custom' && (
              <option value="custom">{t('highlightSchemeCustom')}</option>
            )}
          </select>
        </div>

        {/* Per-category rules */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, margin: '2px 0 6px' }}>
          {DISPLAY_ORDER.map((key) => {
            const rule = ruleByKey.get(key)
            if (!rule) return null
            const meta = CATEGORY_META[key]
            return (
              <div
                key={key}
                className="settings-field"
                style={{ display: 'flex', alignItems: 'center', gap: 10, flexDirection: 'row' }}
              >
                <input
                  type="checkbox"
                  checked={rule.enabled}
                  onChange={(e) => onSave(setRuleEnabled(cfg, key, e.target.checked))}
                />
                <input
                  type="color"
                  value={rule.color}
                  disabled={!rule.enabled}
                  onChange={(e) => onSave(setRuleColor(cfg, key, e.target.value))}
                  style={{
                    width: 36,
                    height: 22,
                    padding: 0,
                    border: 'none',
                    background: 'transparent',
                    cursor: 'pointer',
                  }}
                />
                <span className="settings-label" style={{ minWidth: 128 }}>
                  {t(meta.labelKey as TranslationKey)}
                </span>
                <span className="settings-help" style={{ opacity: 0.6 }}>
                  {meta.sample}
                </span>
              </div>
            )
          })}
        </div>

        {/* User custom regex rules (WindTerm-Trigger style) */}
        <div
          style={{
            display: 'flex',
            flexDirection: 'row',
            alignItems: 'baseline',
            gap: 8,
            marginTop: 10,
          }}
        >
          <span className="settings-label">{t('highlightCustomTitle')}</span>
          <span className="settings-help" style={{ opacity: 0.6, flex: 1 }}>
            {t('highlightCustomHint')}
          </span>
          <button
            type="button"
            // Same small secondary button as the appearance-history rows: the inline styles
            // it used to carry were a hand-rolled copy of it — with a *hardcoded white*
            // border (`rgba(255,255,255,0.25)`) that vanished in the light theme.
            className="settings-inline-btn"
            onClick={() =>
              onSave(
                upsertCustomRule(cfg, {
                  id: nextRuleId(),
                  label: '',
                  pattern: '',
                  color: '#e06c75',
                  enabled: true,
                }),
              )
            }
          >
            {t('highlightCustomAdd')}
          </button>
        </div>
        <details className="settings-help" style={{ marginTop: 6 }}>
          <summary style={{ cursor: 'pointer', fontSize: 11, userSelect: 'none' }}>
            {t('highlightCustomSamplesTitle')}
          </summary>
          <div
            style={{
              marginTop: 6,
              padding: '6px 10px',
              background: 'rgba(255,255,255,0.04)',
              borderRadius: 6,
              fontSize: 11,
              lineHeight: 1.7,
              whiteSpace: 'pre-line',
            }}
          >
            {t('highlightCustomSamplesBody')}
          </div>
        </details>
        {cfg.custom.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 2 }}>
            {cfg.custom.map((rule) => {
              const trimmed = rule.pattern.trim()
              const invalid = trimmed !== '' && !isValidRegex(trimmed)
              const update = (patch: Partial<CustomHighlightRule>) =>
                onSave(upsertCustomRule(cfg, { ...rule, ...patch }))
              return (
                <div
                  key={rule.id}
                  className="settings-field"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    flexDirection: 'row',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={rule.enabled}
                    onChange={(e) => update({ enabled: e.target.checked })}
                  />
                  <input
                    type="color"
                    value={rule.color}
                    onChange={(e) => update({ color: e.target.value })}
                    style={{
                      width: 36,
                      height: 22,
                      padding: 0,
                      border: 'none',
                      background: 'transparent',
                      cursor: 'pointer',
                    }}
                  />
                  <input
                    type="text"
                    value={rule.label}
                    placeholder={t('highlightCustomLabelPlaceholder')}
                    onChange={(e) => update({ label: e.target.value })}
                    className="settings-input"
                    style={{ width: 110 }}
                  />
                  <input
                    type="text"
                    value={rule.pattern}
                    placeholder={t('highlightCustomPatternPlaceholder')}
                    onChange={(e) => update({ pattern: e.target.value })}
                    className="settings-input"
                    title={invalid ? t('highlightCustomInvalid') : undefined}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontFamily: 'var(--font-mono, Consolas, monospace)',
                      fontSize: 12,
                      borderColor: invalid ? 'rgba(224,108,117,0.8)' : undefined,
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => onSave(removeCustomRule(cfg, rule.id))}
                    title={t('highlightCustomRemove')}
                    style={{
                      background: 'transparent',
                      border: 'none',
                      color: 'rgba(255,255,255,0.5)',
                      cursor: 'pointer',
                      fontSize: 14,
                      padding: '0 4px',
                    }}
                  >
                    ✕
                  </button>
                </div>
              )
            })}
          </div>
        )}

        {/* Live preview */}
        <div style={{ marginTop: 4 }}>
          <div className="settings-label" style={{ marginBottom: 4 }}>
            {t('highlightPreview')}
          </div>
          <div
            style={{
              background: 'rgba(0,0,0,0.35)',
              border: '1px solid rgba(255,255,255,0.12)',
              borderRadius: 6,
              padding: '8px 10px',
              fontFamily: 'var(--font-mono, Consolas, monospace)',
              fontSize: 12,
              lineHeight: 1.7,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-all',
            }}
          >
            {previewSegs.length === 0
              ? HIGHLIGHT_SAMPLE
              : previewSegs.map((seg, i) =>
                  seg.color ? (
                    <span key={i} style={{ color: seg.color }}>
                      {seg.text}
                    </span>
                  ) : (
                    <span key={i}>{seg.text}</span>
                  ),
                )}
          </div>
        </div>

        <button
          type="button"
          onClick={() => onSave({ ...cloneDefaultConfig(), custom: cfg.custom })}
          style={{
            marginTop: 10,
            alignSelf: 'flex-start',
            background: 'transparent',
            border: 'none',
            padding: 0,
            color: 'var(--accent, #4f8cff)',
            cursor: 'pointer',
            textDecoration: 'underline',
            fontSize: 13,
          }}
        >
          {t('highlightRestoreDefault')}
        </button>
      </div>
    </div>
  )
}

// The settings sidebar, top to bottom. `title` / `desc` are i18n keys read by BOTH the
// nav button and the pane header, so the two can never name a pane differently.
// What used to be one 「General」 scroll — where a 370-line card mixed window opacity
// with the data root and the updater — is now one pane per theme.
type SettingsPane =
  | 'appearance'
  | 'shortcuts'
  | 'terminal'
  | 'security'
  | 'data'
  | 'docker'
  | 'ai'
  | 'about'
const SETTINGS_PANES: {
  key: SettingsPane
  icon: IconName
  title: TranslationKey
  desc: TranslationKey
}[] = [
  {
    key: 'appearance',
    icon: 'desktop',
    title: 'settingsPaneAppearance',
    desc: 'settingsPaneAppearanceDesc',
  },
  // Second, not last: a rebindable key is a property of the interface, and the
  // pane that lists them has to be where someone looks for "what does this key do".
  {
    key: 'shortcuts',
    icon: 'keyboard',
    title: 'settingsPaneShortcuts',
    desc: 'settingsPaneShortcutsDesc',
  },
  {
    key: 'terminal',
    icon: 'terminal',
    title: 'settingsPaneTerminal',
    desc: 'settingsPaneTerminalDesc',
  },
  {
    key: 'security',
    icon: 'lock',
    title: 'settingsPaneSecurity',
    desc: 'settingsPaneSecurityDesc',
  },
  { key: 'data', icon: 'folder', title: 'settingsPaneData', desc: 'settingsPaneDataDesc' },
  // The nav entry is the short region name; the card inside still leads with the longer
  // `dockerLogs` title and its description.
  { key: 'docker', icon: 'container', title: 'docker', desc: 'dockerLogsDesc' },
  { key: 'ai', icon: 'sparkles', title: 'aiSettingsHeader', desc: 'settingsPaneAiDesc' },
  // Last, and it holds the updater: "what version am I on" and "check for a new one" are
  // one question, so they share a pane rather than two nav entries.
  { key: 'about', icon: 'link', title: 'about', desc: 'settingsPaneAboutDesc' },
]

// Every tab type backed by a session/PTY. This is the single source of truth for
// "does this tab own a live session": the close paths, pane reassignment, portal
// mounting and visibility checks all branch on it, so adding a tab type here
// admits it everywhere at once instead of leaving one filter behind.
// Embedded pane tabs are sessions too — `isWorkspaceTab` adds the bar-level
// requirement on top.
function isSessionTab(tab: TabInfo | undefined): boolean {
  return (
    tab != null &&
    (tab.tabType === 'terminal' ||
      tab.tabType === 'localShell' ||
      tab.tabType === 'serial' ||
      tab.tabType === 'telnet' ||
      tab.tabType === 'bmc' ||
      tab.tabType === 'vnc' ||
      tab.tabType === 'spice')
  )
}

// A tab bar entry that owns a workspace: a session with a pane tree of its own.
// The other kinds — Settings, a docker log view, an open file — are entries in
// the same bar but have no panes, so anything that splits, focuses or sends has
// to skip them when it works out "the current workspace".
function isWorkspaceTab(tab: TabInfo | undefined): tab is TabInfo {
  return isSessionTab(tab) && tab != null && !tab.embedded
}

// Tabs that render a Kubernetes view over the main area instead of owning panes.
const K8S_TAB_TYPES: ReadonlySet<TabInfo['tabType']> = new Set([
  'k8sLog',
  'k8sYaml',
  'k8sHelmValues',
  'k8sHelmHistory',
])

// The bar entry that owns a session: a root tab owns itself, an embedded pane
// belongs to whichever root's tree holds it. Anything that has to *select* a
// session after leaving a file or a float behind needs this, because an embedded
// pane id is not in the tab bar.
function workspaceRootOf(
  trees: Record<number, SplitNode>,
  tabs: TabInfo[],
  sessionTabId: number,
): number | null {
  if (isWorkspaceTab(tabs.find((t) => t.tabId === sessionTabId))) return sessionTabId
  for (const [root, tree] of Object.entries(trees)) {
    if (collectLeaves(tree).some((l) => l.tabId === sessionTabId)) return Number(root)
  }
  return null
}

// A rejected Tauri command is usually a plain string, but a failed `invoke`
// can also surface an Error. One formatter keeps every error toast readable.
function errorText(err: unknown): string {
  return typeof err === 'string' ? err : ((err as Error)?.message ?? String(err))
}

// The built-in usage pack is static, so its whole-line templates are projected
// once instead of rebuilt per command-pool cache miss.
const BUILTIN_USAGE_TEMPLATES: readonly GhostUsageRow[] = collectUsageTemplates(
  BUILTIN_USAGE_PACK,
).map((command) => ({ command }))

export default function App() {
  const { t, lang, langPref, setLang } = useI18n()
  // The tooltips that quote a combo (the inspector button) have to follow it
  // when the user rebinds one, so App subscribes to the shortcut table.
  useShortcutsVersion()
  const [tabs, setTabs] = useState<TabInfo[]>([])
  const [activeTabId, setActiveTabId] = useState<number | null>(null)
  // 「一直显示首页」. Home stops being whatever stands behind an empty stage and
  // becomes a pinned tab bar entry, so it stays reachable while sessions are open.
  // The tab is derived from this value: the page's own switch, Settings →
  // Appearance and closing the tab all write the setting, and the effect below is
  // the only place that decides whether the entry exists.
  const [alwaysShowHome, setAlwaysShowHome] = useState(
    () => readSetting('ui.alwaysShowHome')?.value !== false,
  )
  // Settings → Appearance can hide the bottom status bar; the switch writes the
  // registry and this subscription is what re-renders the window chrome.
  const [showStatusBar, setShowStatusBar] = useState(
    () => readSetting('ui.showStatusBar')?.value !== false,
  )
  // Minimal mode hides every piece of window chrome and leaves the terminal
  // alone on the stage. Deliberately NOT persisted: a restart must always come
  // back to the normal window, never to a canvas with no visible way out.
  const [minimalMode, setMinimalMode] = useState(false)
  // Whether the current minimal session also took the OS fullscreen. Only the
  // setting that decides it is persisted (`ui.minimalFullscreen`); the live
  // state drives whether the exit bar shows window controls.
  const [minimalFullscreen, setMinimalFullscreen] = useState(false)
  // Per-tab current working directory, reported by the Terminal so the FilePanel
  // shell-sync can follow the real (interactive) directory instead of $HOME.
  const [cwdByTab, setCwdByTab] = useState<Record<string, string | null>>({})
  const handleCwdChange = useCallback((tabId: number, cwd: string | null) => {
    setCwdByTab((prev) => (prev[tabId] === cwd ? prev : { ...prev, [tabId]: cwd }))
  }, [])
  const [commandListOpen, setCommandListOpen] = useState(false)
  // Bumped after a snippet is saved from outside the panel (terminal / AI
  // context menu) so an ALREADY-OPEN command list re-reads the backend instead
  // of showing a stale list — opening it again was the only way to see the new
  // entry before.
  const [commandListReloadKey, setCommandListReloadKey] = useState(0)
  const [paletteOpen, setPaletteOpen] = useState(false)
  // The dual-pane file view (v8-P5). It takes the main area, so it is a view the
  // user opens and closes rather than a panel that is always mounted.
  const [dualPaneOpen, setDualPaneOpen] = useState(false)
  // A session the rail's list asked to replay. The viewer itself lives in the
  // drawer, so this hands it over instead of mounting a second copy.
  const [sessionToView, setSessionToView] = useState<SessionSummary | null>(null)
  // Commands the rail's session list extracted for the command-set tab — same
  // hand-over, since the list no longer lives inside the drawer.
  const [prefillCommands, setPrefillCommands] = useState<string[] | null>(null)
  // Which panel the activity rail has parked in the mode column. Always starts
  // on hosts: the rail is where you pick a connection, so resuming whatever
  // panel a previous session happened to leave open cost a step on every launch.
  const [railMode, setRailMode] = useState<RailMode>('hosts')
  const changeRailMode = useCallback((mode: RailMode) => setRailMode(mode), [])
  // A one-shot ask for the new-connection form, raised by the places that mean
  // "start creating one" (Home's CTA, the palette's New SSH connection) and
  // cleared by the hosts panel as soon as it has opened the modal.
  const [newConnectionRequested, setNewConnectionRequested] = useState(false)
  const clearNewConnectionRequest = useCallback(() => setNewConnectionRequested(false), [])
  const [connections, setConnections] = useState<ConnectionConfig[]>([])
  // The active workspace's explicitly declared group paths, in list order
  // (empty groups + independent sibling order — see connectionTree.ts).
  const [groups, setGroups] = useState<string[]>([])
  const [workspaces, setWorkspaces] = useState<WorkspaceInfo[]>([])
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string>('default')
  const [localTerminals, setLocalTerminals] = useState<LocalTerminalEntry[]>([])
  // Declared local-terminal groups for the active workspace (ordered paths).
  const [localTerminalGroups, setLocalTerminalGroups] = useState<string[]>([])
  // Recently opened items, for the tray menu's "Recent" submenu. The welcome
  // page reads its own copy on mount; this one is refreshed on every connect
  // (that edge is where the backend writes a recency row) and on a workspace
  // switch, which changes which hosts the list may contain.
  const [recentConnections, setRecentConnections] = useState<RecentConnectionEntry[]>([])
  const refreshRecents = useCallback(() => {
    listRecentConnections()
      .then(setRecentConnections)
      .catch((err) => console.error('Failed to load recent connections:', err))
  }, [])
  useEffect(() => {
    refreshRecents()
  }, [refreshRecents, activeWorkspaceId])
  const [tunnels, setTunnels] = useState<TunnelInfo[]>([])
  const [tabContextMenu, setTabContextMenu] = useState<{
    x: number
    y: number
    tab: TabInfo
    // True when the menu was opened from a split-pane header (the root tab of a
    // workspace has no `embedded` flag, so duplication must still split).
    fromPane?: boolean
  } | null>(null)
  const tabContextMenuRef = useRef<HTMLDivElement | null>(null)
  const [tabDragIndex, setTabDragIndex] = useState<number | null>(null)
  const tabDragRef = useRef<number | null>(null)
  const tabScrollRef = useRef<HTMLDivElement | null>(null)
  // The tab strip lives in the titlebar, so switching to a tab that sits outside
  // the visible slice has to scroll it back in. `minimalMode` is in the deps
  // because toggling it unmounts/remounts the titlebar (and resets scrollLeft).
  useEffect(() => {
    const active = tabScrollRef.current?.querySelector('.tab-item.active')
    active?.scrollIntoView({ inline: 'nearest', block: 'nearest' })
  }, [activeTabId, minimalMode])
  // Customizable workspace layout (sidebar side/visibility, panel position,
  // section visibility/collapse, sizes). Persisted to layout.json via loadLayout/saveLayout.
  const [layout, setLayout] = useState<WorkspaceLayout>(defaultLayout)
  const layoutLoadedRef = useRef(false)
  const updateLayout = useCallback(
    (updater: (prev: WorkspaceLayout) => WorkspaceLayout) => setLayout(updater),
    [],
  )
  // Picking a mode while the column is hidden has to bring it back, or the
  // click looks like it did nothing. Every entry point that means "show me this
  // panel" — the rail, the titlebar's globe, the welcome card — goes through
  // here so they cannot drift apart.
  const openRailMode = useCallback(
    (mode: RailMode) => {
      changeRailMode(mode)
      updateLayout((l) =>
        l.sidebar.visible ? l : { ...l, sidebar: { ...l.sidebar, visible: true } },
      )
    },
    [changeRailMode, updateLayout],
  )
  // "New SSH connection" from outside the hosts panel. Parking the rail alone
  // was a no-op in the default layout (the panel is already showing), so the
  // panel is also asked to open its form — that is what the click promises.
  const requestNewConnection = useCallback(() => {
    openRailMode('hosts')
    setNewConnectionRequested(true)
  }, [openRailMode])
  // The inspector column popped out into its own window (null = docked in the
  // row). Not part of `layout`: a float shares the restart rule every other
  // popped-out pane follows, and its `z` rides the same ladder the terminal
  // floats use so the two stack by recency rather than by kind.
  const [inspectorFloat, setInspectorFloat] = useState<InspectorFloatState | null>(null)

  // Derived values so the rest of the render can keep using the familiar names.
  const sidebarWidth = layout.sidebar.width
  const showSidebar = layout.sidebar.visible
  // The rail's own buttons toggle: clicking the mode that is already showing
  // folds the column away (VS Code activity-bar behaviour). Other entry points
  // — the titlebar globe, the welcome card — always mean "show me this panel",
  // so they keep going through `openRailMode`. Declared after `showSidebar`
  // because its deps array reads that derived value.
  const toggleRailMode = useCallback(
    (mode: RailMode) => {
      if (mode === railMode && showSidebar) {
        updateLayout((l) => ({ ...l, sidebar: { ...l.sidebar, visible: false } }))
      } else {
        openRailMode(mode)
      }
    },
    [openRailMode, railMode, showSidebar, updateLayout],
  )
  // What this machine has, as last probed (null = the probe has not answered yet).
  const [localDocker, setLocalDocker] = useState<DockerProbe | null>(null)
  const [localDockerProbing, setLocalDockerProbing] = useState(false)
  const probeLocalDockerNow = useCallback(async (refresh: boolean) => {
    setLocalDockerProbing(true)
    try {
      setLocalDocker(await probeLocalDocker(refresh))
    } catch {
      // A failed probe is not a toast-worthy event: the group simply stays hidden and
      // the row offers 重试 again.
      setLocalDocker(null)
    } finally {
      setLocalDockerProbing(false)
    }
  }, [])
  // The 「本机 Docker」 group can only exist if a daemon does, so ask once on boot — and
  // again from the retry row, which is how a user who has just started Docker Desktop
  // gets the list without restarting the app.
  useEffect(() => {
    probeLocalDockerNow(false)
  }, [probeLocalDockerNow])
  const bottomPanelShown = layout.bottomPanel.shown
  const bottomPanelExpanded = layout.bottomPanel.visible
  const inspectorOpen = layout.inspector.visible
  // Remote filesystem shown in the Files panel (null = the tab's main session).
  const [fileTarget, setFileTarget] = useState<TargetRef | null>(null)
  const [dockerAnalysisTarget, setDockerAnalysisTarget] = useState<DockerAnalysisTarget | null>(
    null,
  )
  // Which filesystem mode the Files panel switcher is on (ssh / jump / docker).
  const [fileMode, setFileMode] = useState<FileTargetMode>('ssh')
  // The nav column's single filter box. Deliberately not persisted and not
  // shared with the command drawer's own search: a filter that survives a
  // restart hides the list on next launch, and two boxes driving one list is
  // worse than one box driving its own region.
  const [navQuery, setNavQuery] = useState('')
  // Trimmed but not case-folded: the lists lower-case it themselves to match,
  // and the "no match" state echoes it back, so it has to stay as typed.
  const navFilter = navQuery.trim()

  // Shell (terminal) pane height / collapse when a file editor is open

  // SSH terminal size (cols × rows) reported by the active Terminal component,
  // shown in the shell-pane status bar.
  // Per-pane terminal size, keyed by leaf id so each shell window shows its
  // own dimensions in its status bar.
  const [termSizes, setTermSizes] = useState<Record<string, { cols: number; rows: number }>>({})

  // Tail room (末尾留白) per pane: missing = follow the global setting
  // (`terminal.tailRoom`, OFF by default). The pane's status bar is the switch.
  const [tailRoomByPane, setTailRoomByPane] = useState<Record<string, boolean>>({})

  // Line numbers (行号) per pane: same override model as the tail room — the pane's
  // status bar owns the switch, `terminal.lineNumbers` is the global default (OFF).
  const [lineNumbersByPane, setLineNumbersByPane] = useState<Record<string, boolean>>({})

  // Commands the user has submitted, newest first, per TAB. The terminal reports
  // each submission (it knows the line only at Enter); the pane's status bar shows
  // the list. Keyed by tab, not leaf, so floating a pane out and back keeps it.
  const [cmdHistoryByTab, setCmdHistoryByTab] = useState<Record<number, string[]>>({})
  // Which pane's history dropdown is open — one at a time, and only its own button
  // closes it (see `PaneCommandHistory`).
  const [historyOpenLeaf, setHistoryOpenLeaf] = useState<string | null>(null)
  // Panes whose header row is collapsed to reclaim its 26px. The header stays
  // mounted (hidden in CSS) so portaled console controls survive and can be
  // peeked by hovering the pane's top edge.
  const [hiddenPaneHeaders, setHiddenPaneHeaders] = useState<Record<string, boolean>>({})
  const [peekPaneHeader, setPeekPaneHeader] = useState<string | null>(null)
  // The persisted, cross-tab history (SQLite `command_history`), loaded once at
  // boot and then updated optimistically as commands are recorded. The ref is what
  // `rememberCommand` reads — it runs inside the terminal's callback and must not
  // see a stale closure.
  const [globalCmdHistory, setGlobalCmdHistory] = useState<CommandHistoryEntry[]>([])
  const globalCmdHistoryRef = useRef<CommandHistoryEntry[]>([])

  const rememberCommand = useCallback(
    (tabId: number, command: string, tabType: string, host: string) => {
      const cmd = command.trim()
      if (!cmd) return
      setCmdHistoryByTab((prev) => {
        // Re-running a command moves it to the top rather than adding a duplicate —
        // the list is a picker, and two identical rows are noise.
        const rest = (prev[tabId] ?? []).filter((c) => c !== cmd)
        return { ...prev, [tabId]: [cmd, ...rest].slice(0, 50) }
      })
      // Same rule in the persisted list: refresh the entry, never append a copy.
      const prior = globalCmdHistoryRef.current.find((e) => e.command === cmd)
      const next = [
        {
          command: cmd,
          tabType,
          host,
          usedAtMs: Date.now(),
          count: (prior?.count ?? 0) + 1,
        },
        ...globalCmdHistoryRef.current.filter((e) => e.command !== cmd),
      ].slice(0, 1000)
      globalCmdHistoryRef.current = next
      setGlobalCmdHistory(next)
      void recordCommandHistory(cmd, tabType, host).catch((err) =>
        console.error('record_command_history failed:', err),
      )
    },
    [],
  )

  // Forget one command: out of this terminal's list, out of the persisted list, and
  // out of the table. A command run here is usually also in the persisted list, so
  // all three go — otherwise it would reappear on the next reload, which reads as
  // the delete not working.
  const forgetCommand = useCallback((tabId: number, command: string) => {
    const cmd = command.trim()
    if (!cmd) return
    setCmdHistoryByTab((prev) => {
      const here = prev[tabId]
      if (!here) return prev
      const rest = here.filter((c) => c !== cmd)
      if (rest.length === here.length) return prev
      return { ...prev, [tabId]: rest }
    })
    const next = globalCmdHistoryRef.current.filter((e) => e.command !== cmd)
    globalCmdHistoryRef.current = next
    setGlobalCmdHistory(next)
    void deleteCommandHistory(cmd).catch((err) =>
      console.error('delete_command_history failed:', err),
    )
  }, [])

  useEffect(() => {
    let cancelled = false
    listCommandHistory()
      .then((rows) => {
        if (cancelled) return
        globalCmdHistoryRef.current = rows
        setGlobalCmdHistory(rows)
      })
      .catch((err) => console.error('list_command_history failed:', err))
    return () => {
      cancelled = true
    }
  }, [])

  // ---------------------------------------------------------------------------
  // Ghost command completion's library side.
  // ---------------------------------------------------------------------------
  // The commands the user ADDED (the floating command list and the command sets),
  // which are the completion's other half next to the two histories above. They
  // live in SQLite and are edited from their own panels, so the app holds them
  // once and hands each terminal a ready pool rather than letting every pane
  // re-read the tables per keystroke.
  const [cmdLibrary, setCmdLibrary] = useState<{
    snippets: CommandSnippetDto[]
    sets: CommandSetDto[]
  }>({ snippets: [], sets: [] })

  const loadCmdLibrary = useCallback(() => {
    Promise.all([listCommandSnippets(), listCommandSets()])
      .then(([snippets, sets]) => setCmdLibrary({ snippets, sets }))
      .catch((err) => console.error('list_command_snippets/sets failed:', err))
  }, [])

  useEffect(() => {
    loadCmdLibrary()
  }, [loadCmdLibrary])

  // Re-read when an editing surface closes. A save made inside the command list or
  // the drawer is invisible to this component until then, and offering a command
  // the user just deleted is worth more than the one local read it costs.
  const libraryEditorWasOpenRef = useRef(false)
  useEffect(() => {
    const open = commandListOpen || bottomPanelExpanded
    if (libraryEditorWasOpenRef.current && !open) loadCmdLibrary()
    libraryEditorWasOpenRef.current = open
  }, [bottomPanelExpanded, commandListOpen, loadCmdLibrary])

  // The device command index (plan §2.B), keyed by fingerprint because that is the
  // unit it is collected at: two tabs onto one machine share one index, and two
  // saved connections onto one box do too. Read once per device and kept in memory
  // — the pool is consulted on every keystroke, so it must not hit SQLite.
  const [hostIndexByDevice, setHostIndexByDevice] = useState<Record<string, string[]>>({})

  const loadHostIndex = useCallback((fingerprint: string) => {
    listHostCommands(fingerprint)
      .then((rows) =>
        setHostIndexByDevice((prev) => ({
          ...prev,
          [fingerprint]: rows.map((r) => r.command),
        })),
      )
      // A device with no index is the normal case before its first collection, not
      // an error worth telling anyone about.
      .catch((err) => console.error('list_host_commands failed:', err))
  }, [])

  // Re-read a device's list whenever the backend finishes a collection (its own
  // auto-collect after a first connect, or the settings card's refresh button).
  useEffect(() => {
    const unlisten = listen<{ fingerprint: string }>('host-commands-updated', (event) => {
      loadHostIndex(event.payload.fingerprint)
    })
    return () => {
      unlisten.then((fn) => fn())
    }
  }, [loadHostIndex])

  // The remote shells' own history, read over SSH on every connect. In memory
  // only — shell history can hold secrets, so it never goes to SQLite, and the
  // backend simply re-reads it next session. Keyed by fingerprint like the index.
  const [hostHistoryByDevice, setHostHistoryByDevice] = useState<Record<string, string[]>>({})

  useEffect(() => {
    const unlisten = listen<{ fingerprint: string; commands: string[] }>(
      'host-history-updated',
      (event) => {
        const { fingerprint, commands } = event.payload
        setHostHistoryByDevice((prev) => ({ ...prev, [fingerprint]: commands }))
      },
    )
    return () => {
      unlisten.then((fn) => fn())
    }
  }, [])

  // Cached device `--help` flags: read once into memory, refreshed when an explicit
  // usage-card fetch writes one. Keystroke completion never queries SQLite.
  const [cachedUsage, setCachedUsage] = useState<CommandUsageVersionDto[]>([])
  useEffect(() => {
    const load = () => {
      listCommandUsage()
        .then(setCachedUsage)
        .catch((err) => console.error('list_command_usage failed:', err))
    }
    load()
    const unlisten = listen('command-usage-updated', load)
    return () => {
      unlisten.then((fn) => fn())
    }
  }, [])

  // Built-in usage pack switch (Settings → Terminal). Turning it off removes the
  // curated templates/flags but keeps flags learned from history.
  const [usagePackOn, setUsagePackOn] = useState(
    () => readSetting('terminal.usagePack')?.value !== false,
  )
  useEffect(
    () =>
      subscribeAppSettings(() =>
        setUsagePackOn(readSetting('terminal.usagePack')?.value !== false),
      ),
    [],
  )

  // One pool per (tab, connection, device) triple, rebuilt only when the histories,
  // the library or the device index change. Returning the same array from render to
  // render matters more than it looks: a terminal reads it through a ref per
  // keystroke, so a new identity per render would be a new array per poll for every
  // pane.
  //
  // The device is part of the key because two tabs on one machine share one index —
  // and two tabs on *different* machines must not share theirs.
  const commandPoolFor = useMemo(() => {
    const cache = new Map<string, GhostCandidate[]>()
    return (
      tabId: number,
      connectionId?: string | null,
      fingerprint?: string,
    ): GhostCandidate[] => {
      const key = `${tabId}|${connectionId ?? ''}|${fingerprint ?? ''}`
      let pool = cache.get(key)
      if (!pool) {
        pool = buildGhostPool({
          snippets: cmdLibrary.snippets,
          sets: cmdLibrary.sets,
          tabHistory: cmdHistoryByTab[tabId] ?? [],
          deviceHistory: fingerprint ? (hostHistoryByDevice[fingerprint] ?? []) : [],
          globalHistory: globalCmdHistory,
          connectionId,
          hostIndex: fingerprint ? (hostIndexByDevice[fingerprint] ?? []) : [],
          usage: usagePackOn ? BUILTIN_USAGE_TEMPLATES : undefined,
        })
        cache.set(key, pool)
      }
      return pool
    }
    // A fresh index for one device invalidates only the pools that name it, but the
    // cache is cheap to rebuild and keyed per tab, so dropping it wholesale on any
    // change is simpler than tracking which entries held which device.
  }, [
    cmdHistoryByTab,
    cmdLibrary,
    globalCmdHistory,
    hostIndexByDevice,
    hostHistoryByDevice,
    usagePackOn,
  ])

  // Flag book for parameter-level completion: the same built-in pack plus flags
  // observed in this tab's / device's / global history. Keyed like the pool so
  // each pane reads it without rebuilding on every render.
  const usageBookFor = useMemo(() => {
    const cache = new Map<string, UsageBook>()
    return (tabId: number, fingerprint?: string): UsageBook => {
      const key = `${tabId}|${fingerprint ?? ''}`
      let book = cache.get(key)
      if (!book) {
        book = buildUsageBook(
          usagePackOn ? BUILTIN_USAGE_PACK : [],
          [
            cmdHistoryByTab[tabId] ?? [],
            fingerprint ? (hostHistoryByDevice[fingerprint] ?? []) : [],
            globalCmdHistory,
          ],
          cachedUsage,
        )
        cache.set(key, book)
      }
      return book
    }
  }, [cmdHistoryByTab, hostHistoryByDevice, globalCmdHistory, usagePackOn, cachedUsage])

  // ---------------------------------------------------------------------------
  // Terminal split layout (Phase 2). The tree is ephemeral (tabIds are
  // session-scoped) and is intentionally NOT persisted to layout.json.
  // ---------------------------------------------------------------------------
  // Each top-level tab (workspace) owns its own split-pane tree, so tabs are
  // fully isolated and switching tabs shows that tab's own layout. The active
  // workspace's tree is `splitTree` (derived below) and is rendered inside its
  // own always-mounted container, toggled by visibility — so sessions are never
  // remounted and never reconnect when you switch tabs.
  const [splitTrees, setSplitTrees] = useState<Record<number, SplitNode>>({})
  const [focusedLeafByRoot, setFocusedLeafByRoot] = useState<Record<number, string>>({})
  // Phase 3 — terminal pane drag reorder. `source` is the dragged leaf id,
  // `target`/`position` describe where it would drop. `center` swaps the two
  // panes' sessions; a direction inserts the source as a sibling of the target.
  const [paneDrag, setPaneDrag] = useState<{
    source: string | null
    target: string | null
    position: DropPosition | null
  }>({
    source: null,
    target: null,
    position: null,
  })
  // Mirror of `paneDrag` kept in a ref so the drop can be applied reliably in
  // `onDragEnd` (which ALWAYS fires on release) instead of relying on the native
  // `drop` event, which is frequently swallowed by the portaled xterm surface.
  const paneDragRef = useRef<{
    source: string | null
    target: string | null
    position: DropPosition | null
  }>({
    source: null,
    target: null,
    position: null,
  })
  const leafIdCounter = useRef(1)
  const newLeafId = useCallback(() => `leaf-${leafIdCounter.current++}`, [])
  // The workspace the pane-level world belongs to. Usually that is simply the
  // selected tab, but a file / Settings / docker-log entry sits in the same tab
  // bar while owning no panes — selecting one must not move the terminal focus,
  // the Files panel or the AI binding, so they keep following the workspace
  // selected before it. (Writing the ref during render matches the `tabsRef`
  // pattern below and stays correct on the render that adds the tab.)
  const selectedTab = tabs.find((t) => t.tabId === activeTabId)
  const workspaceAnchorRef = useRef<number | null>(null)
  if (isWorkspaceTab(selectedTab)) workspaceAnchorRef.current = selectedTab.tabId
  const workspaceAnchorId = isWorkspaceTab(selectedTab)
    ? selectedTab.tabId
    : workspaceAnchorRef.current
  const workspaceAnchorIdRef = useRef<number | null>(workspaceAnchorId)
  workspaceAnchorIdRef.current = workspaceAnchorId
  // Active workspace's tree (a stable single leaf if missing).
  const splitTree: SplitNode =
    workspaceAnchorId != null
      ? (splitTrees[workspaceAnchorId] ?? makeLeaf(newLeafId(), workspaceAnchorId))
      : makeLeaf('leaf-0')
  const splitTreeRef = useRef<SplitNode>(splitTree)
  splitTreeRef.current = splitTree
  // Focused leaf within the active workspace.
  const focusedLeafId =
    workspaceAnchorId != null ? (focusedLeafByRoot[workspaceAnchorId] ?? null) : null
  const focusedLeafIdRef = useRef<string | null>(focusedLeafId)
  focusedLeafIdRef.current = focusedLeafId
  // The connection whose remote filesystem the Files panel should show: the
  // focused pane's session within the active workspace (falls back to the
  // workspace's own session). Clicking a different split pane switches the
  // Files panel to that pane's connection.
  const focusedLeafTabId: number | null =
    workspaceAnchorId != null
      ? ((focusedLeafId ? findLeaf(splitTree, focusedLeafId)?.tabId : null) ?? workspaceAnchorId)
      : null
  // The host the one Docker group talks to: whichever daemon the terminal you are
  // looking at can reach. A local shell — or no terminal at all, which is how this
  // machine's containers first appear — means the local CLI; a connected SSH or
  // Telnet session means that host. Serial has no shell to exec in, so nothing shows.
  // Memoised on the tab rather than built at the call site, so `DockerLogViewer` and
  // `DockerPanel` never see a fresh object identity per paint.
  const dockerHost = useMemo<DockerHostRef | null>(() => {
    const tab = focusedLeafTabId != null ? tabs.find((t) => t.tabId === focusedLeafTabId) : null
    if (tab == null || tab.tabType === 'localShell') return LOCAL_DOCKER_HOST
    if (tab.status !== 'connected') return null
    return tab.tabType === 'terminal' || tab.tabType === 'telnet'
      ? { kind: 'ssh', jumpTabId: tab.tabId }
      : null
  }, [focusedLeafTabId, tabs])
  // The Kubernetes mode follows the same rule: a local shell (or no terminal at all)
  // means this machine's kubeconfig, a connected SSH/Telnet session means kubectl on
  // that host. Whether kubectl is actually installed is the panel's first call —
  // refusing to show the mode here would require probing every host on connect.
  const k8sHost = useMemo<K8sHostRef | null>(() => {
    const tab = focusedLeafTabId != null ? tabs.find((t) => t.tabId === focusedLeafTabId) : null
    if (tab == null || tab.tabType === 'localShell') return LOCAL_K8S_HOST
    if (tab.status !== 'connected') return null
    return tab.tabType === 'terminal' || tab.tabType === 'telnet'
      ? { kind: 'ssh', jumpTabId: tab.tabId }
      : null
  }, [focusedLeafTabId, tabs])
  // Git follows the focused pane too, but unlike k8s it can only exec through an
  // SSH session: Telnet has no jump handle and serial has no shell, so those
  // tabs hide the mode rather than failing every command.
  const gitHost = useMemo<GitHostRef | null>(() => {
    const tab = focusedLeafTabId != null ? tabs.find((t) => t.tabId === focusedLeafTabId) : null
    if (tab == null || tab.tabType === 'localShell') return LOCAL_GIT_HOST
    if (tab.status !== 'connected') return null
    return tab.tabType === 'terminal' ? { kind: 'ssh', jumpTabId: tab.tabId } : null
  }, [focusedLeafTabId, tabs])
  const gitSuggestedPath =
    focusedLeafTabId != null
      ? (cwdByTab[String(focusedLeafTabId)] ??
        tabs.find((t) => t.tabId === focusedLeafTabId)?.localShellCwd ??
        null)
      : null
  const gitHostKey = gitHost?.kind === 'ssh' ? `ssh:${gitHost.jumpTabId}` : gitHost ? 'local' : ''
  const [k8sScopes, setK8sScopes] = useState<Record<string, K8sScope>>({})
  const k8sScopeKey = k8sHost?.kind === 'ssh' ? `ssh:${k8sHost.jumpTabId}` : k8sHost ? 'local' : ''
  const updateK8sScope = useCallback(
    (patch: Partial<K8sScope>) => {
      if (!k8sScopeKey) return
      setK8sScopes((prev) => {
        const current = prev[k8sScopeKey] ?? DEFAULT_K8S_SCOPE
        const next = { ...current, ...patch }
        if (
          current.mode === next.mode &&
          current.context === next.context &&
          current.namespace === next.namespace &&
          current.kind === next.kind
        )
          return prev
        return { ...prev, [k8sScopeKey]: next }
      })
    },
    [k8sScopeKey],
  )
  // The connection behind the panel's host. A saved forward records it (never a tab
  // id, which means nothing to the next session) so it can be reopened later.
  const k8sConnectionId =
    k8sHost?.kind === 'ssh'
      ? (tabs.find((t) => t.tabId === k8sHost.jumpTabId)?.connectionId ?? null)
      : null
  const k8sConnection = k8sConnectionId
    ? connections.find((c) => c.id === k8sConnectionId)
    : undefined
  const k8sConnectionName = k8sConnection
    ? k8sConnection.name === k8sConnection.host
      ? `${k8sConnection.host}:${k8sConnection.port}`
      : `${k8sConnection.name} (${k8sConnection.host}:${k8sConnection.port})`
    : null
  // Where a saved rule would run now: this machine, or an open session to the
  // connection it was saved against. Null means "start a session first".
  const resolveK8sRuleHost = useCallback(
    (rule: K8sForwardRule): K8sHostRef | null => {
      if (rule.hostKind === 'local') return LOCAL_K8S_HOST
      if (!rule.connectionId) return null
      const tab = tabs.find(
        (t) =>
          t.connectionId === rule.connectionId &&
          t.status === 'connected' &&
          (t.tabType === 'terminal' || t.tabType === 'telnet'),
      )
      return tab ? { kind: 'ssh', jumpTabId: tab.tabId } : null
    },
    [tabs],
  )
  // connectionId of the pane the command list sends to (drives its
  // "this connection only" filter + default scope for new commands).
  const activeSnippetConnectionId: string | null =
    focusedLeafTabId != null
      ? (tabs.find((t) => t.tabId === focusedLeafTabId)?.connectionId ?? null)
      : null
  const activeTabIdRef = useRef(activeTabId)
  activeTabIdRef.current = activeTabId
  const splitTreesRef = useRef(splitTrees)
  splitTreesRef.current = splitTrees
  const tabsRef = useRef(tabs)
  tabsRef.current = tabs
  const focusedLeafByRootRef = useRef(focusedLeafByRoot)
  focusedLeafByRootRef.current = focusedLeafByRoot
  useEffect(
    () =>
      subscribeAppSettings(() => {
        setAlwaysShowHome(readSetting('ui.alwaysShowHome')?.value !== false)
        setShowStatusBar(readSetting('ui.showStatusBar')?.value !== false)
      }),
    [],
  )
  // Pin or unpin the Home entry. `hasHome` is read from `tabsRef` because this runs
  // on the setting alone: the tab list it has to judge is the live one, not the one
  // this render closed over.
  useEffect(() => {
    const hasHome = tabsRef.current.some((tab) => tab.tabType === 'home')
    if (hasHome === alwaysShowHome) return
    if (alwaysShowHome) {
      setTabs((prev) => (prev.some((tab) => tab.tabType === 'home') ? prev : [HOME_TAB, ...prev]))
      return
    }
    setTabs((prev) => prev.filter((tab) => tab.tabType !== 'home'))
    setActiveTabId((prev) => {
      if (prev !== HOME_TAB_ID) return prev
      const rest = tabsRef.current.filter((tab) => tab.tabType !== 'home' && isWorkspaceTab(tab))
      return rest.length ? rest[0].tabId : null
    })
  }, [alwaysShowHome])
  // Home is the fallback surface while it is pinned, exactly as the bare empty
  // stage is while it is not: closing the last session must not leave a Home entry
  // in the bar with nothing on the stage behind it.
  useEffect(() => {
    if (activeTabId === null && alwaysShowHome) setActiveTabId(HOME_TAB_ID)
  }, [activeTabId, alwaysShowHome])
  // Update the active workspace's tree.
  const updateActiveTree = useCallback(
    (updater: (t: SplitNode) => SplitNode) => {
      const root = workspaceAnchorIdRef.current
      if (root == null) return
      setSplitTrees((prev) => ({
        ...prev,
        [root]: updater(prev[root] ?? makeLeaf(newLeafId(), root)),
      }))
    },
    [newLeafId],
  )
  // Focus a pane within the active workspace.
  const setFocusedLeafId = useCallback((id: string | null) => {
    const root = workspaceAnchorIdRef.current
    if (root == null) return
    setFocusedLeafByRoot((prev) => ({ ...prev, [root]: id ?? '' }))
  }, [])

  // When the user clicks a different shell (split pane), sync the Files panel
  // with the newly focused session: a Docker shell shows that container's file
  // panel; a regular host shell shows the host's session file panel.
  const prevFocusedLeafTabIdRef = useRef<number | null>(null)
  useEffect(() => {
    if (prevFocusedLeafTabIdRef.current === focusedLeafTabId) return
    prevFocusedLeafTabIdRef.current = focusedLeafTabId
    const focusedTab =
      focusedLeafTabId != null ? tabs.find((t) => t.tabId === focusedLeafTabId) : null
    if (!focusedTab) return
    const container = focusedTab.dockerContainer
    if (focusedTab.tabType === 'localShell') {
      if (container) {
        // A local container's shell → browse that container, not the Windows side.
        setFileMode('docker')
        setFileTarget({ kind: 'dockerLocal', container })
      } else if (isWslShell(focusedTab.localShellType)) {
        // WSL shell → browse the distribution's filesystem, not Windows'.
        setFileMode('local')
        setFileTarget({
          kind: 'wsl',
          tabId: focusedTab.tabId,
          distro: focusedTab.localShellDistro,
        })
      } else {
        // Local shell → browse the user's own machine.
        setFileMode('local')
        setFileTarget({ kind: 'local', tabId: focusedTab.tabId })
      }
    } else if (container) {
      // Focused shell is inside a Docker container → show its file panel.
      // The docker exec runs on the same SSH session the shell uses, so that
      // session's tabId is the jump host for the container file ops.
      setFileMode('docker')
      setFileTarget({ kind: 'docker', jumpTabId: focusedTab.tabId, container })
    } else {
      // Regular host shell → host session file panel.
      setFileMode('ssh')
      setFileTarget(null)
    }
  }, [focusedLeafTabId, tabs])

  // Split the currently focused pane inside the active workspace and open the
  // chosen connection in the new pane as an EMBEDDED session. The new session is
  // NOT added to the top tab bar (it lives inside this workspace's pane layout),
  // so the split never spawns a new top-level tab. Returns the new tab id.
  const openInSplit = useCallback(
    (
      conn: ConnectionConfig,
      direction: 'row' | 'column',
      dockerContainer?: string,
      shell?: { postConnectCmd: string; commandLabel: string; kubectlExec?: K8sExecTarget },
    ): number | null => {
      const rootId = workspaceAnchorIdRef.current
      if (rootId == null) return null
      // The new pane lives in the anchor workspace, so the bar follows it: a file
      // or Settings tab can be selected while the split happens, and would
      // otherwise keep covering the pane that just opened.
      setActiveTabId(rootId)
      const tree = splitTreeRef.current
      const focus = focusedLeafIdRef.current
      const focusLeaf = focus ? findLeaf(tree, focus) : null
      const targetId = focusLeaf ? focus! : collectLeaves(tree)[0]?.id
      if (!targetId) return null
      const tabId = nextTabId++
      const isSerial = conn.kind === 'serial'
      const isTelnet = conn.kind === 'telnet'
      const isBmc = conn.kind === 'bmc'
      const isVnc = conn.kind === 'vnc'
      const isSpice = conn.kind === 'spice'
      const newTab: TabInfo = {
        tabId,
        connectionId: conn.id,
        connectionName: conn.name,
        host: isSerial ? conn.portName || 'Serial' : `${conn.host}:${conn.port}`,
        status: 'connecting',
        tabType: isSerial
          ? 'serial'
          : isTelnet
            ? 'telnet'
            : isBmc
              ? 'bmc'
              : isVnc
                ? 'vnc'
                : isSpice
                  ? 'spice'
                  : 'terminal',
        embedded: true,
        dockerContainer,
        kubectlExec: shell?.kubectlExec,
        commandLabel: shell?.commandLabel,
        // Persisted so the shell re-enters the container/pod on every reconnect
        // (e.g. when the pane is floated/restored and reconnects).
        postConnectCmd:
          shell?.postConnectCmd ??
          (dockerContainer
            ? `docker exec -it ${dockerContainer} /bin/bash || docker exec -it ${dockerContainer} /bin/sh\r`
            : isSerial || (isTelnet && !conn.autoLogin)
              ? undefined
              : conn.startupDir
                ? `cd "${conn.startupDir.replace(/"/g, '\\"')}"\r`
                : undefined),
      }
      setTabs((prev) => [...prev, newTab])
      const { tree: nt, newLeafId: nl } = splitLeaf(tree, targetId, tabId, direction, newLeafId)
      updateActiveTree(() => nt)
      if (nl) setFocusedLeafId(nl)
      return tabId
    },
    [newLeafId, updateActiveTree, setFocusedLeafId],
  )

  // Phase 3 — apply a terminal-pane drag drop: move/swap the dragged leaf
  // relative to the drop target within the active workspace's split tree.
  const performPaneMove = useCallback(
    (sourceId: string, targetId: string, position: DropPosition) => {
      const root = workspaceAnchorIdRef.current
      if (root == null) return
      setSplitTrees((prev) => {
        const tree = prev[root]
        if (!tree) return prev
        return { ...prev, [root]: movePane(tree, sourceId, targetId, position, newLeafId) }
      })
    },
    [newLeafId],
  )

  // Keep terminal instances mounted even when not shown in any pane by portaling
  // their DOM into stable containers. Pane-body ref callbacks are cached per leaf
  // id so React only calls them on mount/unmount (not every render); that lets us
  // re-trigger portal placement via a render tick.
  const paneBodyRefs = useRef<Map<string, HTMLDivElement>>(new Map())
  const paneBodyRefCallbacks = useRef<Map<string, (el: HTMLDivElement | null) => void>>(new Map())
  const getPaneBodyRef = useCallback((id: string) => {
    let cb = paneBodyRefCallbacks.current.get(id)
    if (!cb) {
      cb = (el: HTMLDivElement | null) => {
        if (el) paneBodyRefs.current.set(id, el)
        else paneBodyRefs.current.delete(id)
        setPaneRenderTick((t) => (t + 1) % 1_000_000)
      }
      paneBodyRefCallbacks.current.set(id, cb)
    }
    return cb
  }, [])
  const [, setPaneRenderTick] = useState(0)
  const terminalPoolRef = useRef<HTMLDivElement>(null)
  const terminalPoolRefCb = useCallback((el: HTMLDivElement | null) => {
    terminalPoolRef.current = el
    setPaneRenderTick((t) => (t + 1) % 1_000_000)
  }, [])
  const tabToLeafRef = useRef<Map<number, string>>(new Map())

  // Reset the Files panel target when switching tabs (targets are tab-scoped).
  // NOTE: do NOT reset the file panel mode here on workspace switch — the
  // focused-leaf effect above decides the correct mode (ssh/jump/docker/local)
  // for the newly focused tab, so a blanket reset would override local/docker.

  // Send any post-connect command (e.g. docker exec) when a tab finishes
  // connecting. The command is persisted on the tab (`postConnectCmd`) so it is
  // re-sent on every reconnect — floating/restoring a docker-shell pane triggers
  // a fresh SSH connect, and without this the pane would show the host shell.
  //
  // The waiting timers live in a ref, not in this effect's cleanup, because the
  // settle window is open while unrelated writes land on the tab — `host-identified`
  // stamps the device onto it a few hundred ms after connect. A cleanup that cancelled
  // the pending timer then lost the command for good: the edge trigger below cannot
  // fire twice for one connect, so the pane stayed at the host shell.
  const prevStatusesRef = useRef<Record<number, string>>({})
  const postConnectTimersRef = useRef(new Map<number, ReturnType<typeof setTimeout>>())
  useEffect(() => {
    const pending = postConnectTimersRef.current
    // A tab closed while its command was still waiting must not have it fire into a
    // dead session — that, and only that, is what tears a pending timer down.
    const live = new Set(tabs.map((t) => t.tabId))
    for (const [tabId, timer] of pending) {
      if (!live.has(tabId)) {
        clearTimeout(timer)
        pending.delete(tabId)
      }
    }
    for (const tab of tabs) {
      const prev = prevStatusesRef.current[tab.tabId]
      if (prev !== 'connected' && tab.status === 'connected') {
        // "Recently used" for the welcome page's host card. Fire-and-forget: a
        // recency bump is never worth a re-render, and a failure must not disturb
        // the connect flow that got us here. No dedup needed — this branch is
        // edge-triggered (the assignment at the bottom of the loop records the
        // status we just saw), so one connect is one write and a reconnect is one
        // more, which is the truth we want to record.
        //
        // `connectionId` is absent for local shells, docker logs, file editors and
        // the settings tab: none of those is a saved connection, so there is
        // nothing to have been "recently used" — except a local shell, which is
        // still somewhere the user goes, so it is recorded against the sidebar
        // entry it was opened from (the built-in shortcut included).
        if (tab.connectionId) {
          // `then` rather than only `catch`: the tray menu's Recent list is
          // built from the same table, so it must re-read once the row is
          // really written, not race the connect it was just recorded from.
          void recordConnectionUsed(tab.connectionId)
            .then((written) => {
              if (written) refreshRecents()
            })
            .catch((err) => {
              console.error('Failed to record connection use:', err)
            })
        } else if (tab.tabType === 'localShell') {
          void recordLocalTerminalUsed(tab.localShellEntryId ?? DEFAULT_LOCAL_ENTRY_ID)
            .then((written) => {
              if (written) refreshRecents()
            })
            .catch((err) => {
              console.error('Failed to record local terminal use:', err)
            })
        }
        const cmd = tab.postConnectCmd
        if (cmd && !pending.has(tab.tabId)) {
          // Allow the terminal a moment to settle
          pending.set(
            tab.tabId,
            setTimeout(() => {
              pending.delete(tab.tabId)
              sendInput(tab.tabId, cmd)
            }, 300),
          )
        }
      }
      prevStatusesRef.current[tab.tabId] = tab.status
    }
  }, [tabs, refreshRecents])

  // Open (or toggle closed) a Docker container's filesystem in the Files panel.
  // `host` carries everything the target needs: a jump-host container names the
  // session it execs through, a local one names nothing but the CLI — so the local
  // group works with no session tab open.
  const handleOpenContainer = useCallback((host: DockerHostRef, container: ContainerInfo) => {
    const kind = host.kind === 'local' ? 'dockerLocal' : 'docker'
    setFileTarget((prev) =>
      isDockerTarget(prev) && prev.container === container.name && prev.kind === kind
        ? null
        : host.kind === 'local'
          ? { kind: 'dockerLocal', container: container.name }
          : { kind: 'docker', jumpTabId: host.jumpTabId, container: container.name },
    )
    setFileMode('docker')
  }, [])

  // Trigger Docker container analysis (opens the report in the inspector's
  // "Docker" tab, which is the tab the target is focused on).
  const handleAnalyzeContainer = useCallback(
    (host: DockerHostRef, container: ContainerInfo) => {
      setDockerAnalysisTarget({ host, container: container.name })
      updateLayout((l) => ({
        ...l,
        inspector: { ...l.inspector, visible: true, tab: 'docker' },
      }))
    },
    [updateLayout],
  )

  // Bumped to force the DockerPanel list to reload after a stop/delete/start/restart.
  const [dockerRefreshKey, setDockerRefreshKey] = useState(0)

  // The four lifecycle verbs share one shape — progress toast, call, success or error
  // toast, list reload — and differ only in the word and the three keys. `host` comes from
  // the panel that asked, so the same verb runs against the jump host or this machine.
  const runDockerVerb = useCallback(
    async (
      host: DockerHostRef,
      container: ContainerInfo,
      verb: 'start' | 'stop' | 'restart' | 'rm',
    ) => {
      const spec = {
        start: {
          fn: startDockerContainer,
          keys: ['dockerStarting', 'dockerStarted', 'dockerStartFailed'] as const,
        },
        stop: {
          fn: stopDockerContainer,
          keys: ['dockerStopping', 'dockerStopped', 'dockerStopFailed'] as const,
        },
        restart: {
          fn: restartDockerContainer,
          keys: ['dockerRestarting', 'dockerRestarted', 'dockerRestartFailed'] as const,
        },
        rm: {
          fn: removeDockerContainer,
          keys: ['dockerDeleting', 'dockerDeleted', 'dockerDeleteFailed'] as const,
        },
      }[verb]
      setToast({ kind: 'progress', text: t(spec.keys[0], { name: container.name }) })
      try {
        await spec.fn(host, container.name)
        setToast({ kind: 'success', text: t(spec.keys[1], { name: container.name }) })
        setDockerRefreshKey((k) => k + 1)
      } catch (e) {
        const msg = String(e)
        console.error(`Docker ${verb} failed: ${msg}`)
        setToast({ kind: 'error', text: t(spec.keys[2], { name: container.name, err: msg }) })
      }
    },
    [t],
  )

  const runDockerImageRmi = useCallback(
    async (host: DockerHostRef, imageRef: string): Promise<void> => {
      setToast({ kind: 'progress', text: t('dockerDeletingImage', { name: imageRef }) })
      try {
        await removeDockerImage(host, imageRef)
        setToast({ kind: 'success', text: t('dockerImageDeleted', { name: imageRef }) })
        setDockerRefreshKey((key) => key + 1)
      } catch (error) {
        setToast({
          kind: 'error',
          text: t('dockerImageDeleteFailed', { name: imageRef, err: String(error) }),
        })
        throw error
      }
    },
    [t],
  )

  // Export an image as a tar onto this machine. The save dialog runs first and
  // the backend streams `docker save` straight into that file — a jump-host
  // daemon's tar comes back over SSH — so one entry point serves both hosts.
  const runDockerImageExport = useCallback(
    async (host: DockerHostRef, imageRef: string): Promise<void> => {
      // Windows forbids `:` and friends in file names; repo:tag would carry them.
      const suggested = `${imageRef.replace(/[<>:"/\\|?*\s]+/g, '-')}.tar`
      const target = await saveDialog({
        title: t('dockerExportImageTitle'),
        defaultPath: suggested,
        filters: [{ name: 'tar', extensions: ['tar'] }],
      })
      if (!target) return
      setToast({ kind: 'progress', text: t('dockerExportingImage', { name: imageRef }) })
      try {
        await exportDockerImage(host, imageRef, target as string)
        setToast({
          kind: 'success',
          text: t('dockerImageExported', { name: imageRef, path: target as string }),
        })
      } catch (error) {
        console.error('Docker image export failed:', error)
        setToast({
          kind: 'error',
          text: t('dockerImageExportFailed', { name: imageRef, err: String(error) }),
        })
        throw error
      }
    },
    [t],
  )

  // Export onto the daemon host itself: `docker save -o <path>` runs there, so
  // nothing crosses the network. The dialog owns the path (and its listing).
  const runDockerImageExportToHost = useCallback(
    async (host: DockerHostRef, imageRef: string, targetPath: string): Promise<void> => {
      setToast({ kind: 'progress', text: t('dockerExportingImage', { name: imageRef }) })
      try {
        await exportDockerImageToHost(host, imageRef, targetPath)
        setToast({
          kind: 'success',
          text: t('dockerImageExported', { name: imageRef, path: targetPath }),
        })
      } catch (error) {
        console.error('Docker image export failed:', error)
        setToast({
          kind: 'error',
          text: t('dockerImageExportFailed', { name: imageRef, err: String(error) }),
        })
        throw error
      }
    },
    [t],
  )

  // Open a Docker container log viewer. With a pane on screen it rides the focused
  // pane's `shellView` (an embedded tab, like an open file). With none — the local
  // Docker group lists containers without needing a session — it becomes a plain
  // tab-bar entry that takes the main area itself, the way a Settings tab does.
  const handleViewContainerLogs = useCallback(
    (host: DockerHostRef, container: ContainerInfo) => {
      const paneTabId = focusedLeafTabId
      const tabId = nextTabId++
      const newTab: TabInfo = {
        tabId,
        connectionName: `Logs: ${container.name}`,
        host: host.kind === 'local' ? 'Docker (local)' : `Docker`,
        status: 'connected',
        tabType: 'dockerLog',
        jumpTabId: paneTabId ?? undefined,
        dockerHost: host,
        containerName: container.name,
        containerId: container.id,
        containerImage: container.image,
        embedded: paneTabId != null,
      }
      setTabs((prev) => [...prev, newTab])
      if (paneTabId == null) {
        setActiveTabId(tabId)
        return
      }
      // Show the log view on the focused pane (like opening a file), and select
      // that pane's workspace so a file or Settings tab can't cover it.
      setShellViewFor(paneTabId, `dockerlog:${tabId}`)
      const rootId = workspaceAnchorIdRef.current
      if (rootId != null) setActiveTabId(rootId)
    },
    [focusedLeafTabId],
  )

  /**
   * Open a Kubernetes log / manifest as a tab-bar entry. The rail is a 264px
   * column, so the old dialogs covered the very list the object came from; a tab
   * takes the main area and keeps the panel usable. The host is frozen on the tab
   * (`k8sHost` follows the focused terminal), and re-opening the same object
   * focuses its tab instead of stacking a duplicate.
   */
  const openK8sTab = useCallback(
    (kind: 'k8sLog' | 'k8sYaml', target: K8sTabRef) => {
      const host = k8sHost
      if (!host) return
      const sameTarget = (r?: K8sTabRef) =>
        r != null &&
        r.context === target.context &&
        r.namespace === target.namespace &&
        r.kind === target.kind &&
        r.name === target.name
      const existing = tabsRef.current.find((t) => t.tabType === kind && sameTarget(t.k8sRef))
      if (existing) {
        setActiveTabId(existing.tabId)
        return
      }
      const tabId = nextTabId++
      setTabs((prev) => [
        ...prev,
        {
          tabId,
          connectionName: target.name,
          host: 'Kubernetes',
          status: 'connected',
          tabType: kind,
          k8sHost: host,
          k8sRef: target,
        },
      ])
      setActiveTabId(tabId)
    },
    [k8sHost],
  )
  const handleOpenK8sLogs = useCallback(
    (target: K8sTabRef) => openK8sTab('k8sLog', target),
    [openK8sTab],
  )
  const handleOpenK8sYaml = useCallback(
    (target: K8sTabRef) => openK8sTab('k8sYaml', target),
    [openK8sTab],
  )

  /** Helm values / history ride the same tab mechanism as logs and manifests. */
  const openK8sHelmTab = useCallback(
    (kind: 'k8sHelmValues' | 'k8sHelmHistory', helm: K8sHelmRef) => {
      const host = k8sHost
      if (!host) return
      const existing = tabsRef.current.find(
        (t) =>
          t.tabType === kind &&
          t.k8sHelm != null &&
          t.k8sHelm.context === helm.context &&
          t.k8sHelm.namespace === helm.namespace &&
          t.k8sHelm.release === helm.release,
      )
      if (existing) {
        setActiveTabId(existing.tabId)
        return
      }
      const tabId = nextTabId++
      setTabs((prev) => [
        ...prev,
        {
          tabId,
          connectionName: helm.release,
          host: 'Kubernetes',
          status: 'connected',
          tabType: kind,
          k8sHost: host,
          k8sHelm: helm,
        },
      ])
      setActiveTabId(tabId)
    },
    [k8sHost],
  )
  const handleOpenK8sHelmValues = useCallback(
    (target: K8sHelmRef) => openK8sHelmTab('k8sHelmValues', target),
    [openK8sHelmTab],
  )
  const handleOpenK8sHelmHistory = useCallback(
    (target: K8sHelmRef) => openK8sHelmTab('k8sHelmHistory', target),
    [openK8sHelmTab],
  )

  // An edited manifest tab keeps its draft in App: the tab body unmounts when
  // another tab is selected, and the tab's ✕ has to be able to ask first.
  const [k8sYamlDrafts, setK8sYamlDrafts] = useState<Record<number, string | null>>({})
  const [k8sYamlDirty, setK8sYamlDirty] = useState<Record<number, boolean>>({})
  const k8sYamlDirtyRef = useRef(k8sYamlDirty)
  k8sYamlDirtyRef.current = k8sYamlDirty
  const [pendingCloseK8sYaml, setPendingCloseK8sYaml] = useState<number | null>(null)
  const setK8sYamlDraft = useCallback((tabId: number, draft: string | null) => {
    setK8sYamlDrafts((prev) => {
      if (draft == null) {
        if (!(tabId in prev)) return prev
        const next = { ...prev }
        delete next[tabId]
        return next
      }
      return prev[tabId] === draft ? prev : { ...prev, [tabId]: draft }
    })
  }, [])
  const setK8sYamlTabDirty = useCallback((tabId: number, dirty: boolean) => {
    setK8sYamlDirty((prev) => (prev[tabId] === dirty ? prev : { ...prev, [tabId]: dirty }))
  }, [])
  // Drop bookkeeping for tabs that no longer exist (closed, or their session went).
  useEffect(() => {
    const live = new Set(tabs.map((t) => t.tabId))
    const staleIds = (prev: Record<number, unknown>) =>
      Object.keys(prev).filter((id) => !live.has(Number(id)))
    setK8sYamlDrafts((prev) => {
      const stale = staleIds(prev)
      if (stale.length === 0) return prev
      const next = { ...prev }
      for (const id of stale) delete next[Number(id)]
      return next
    })
    setK8sYamlDirty((prev) => {
      const stale = staleIds(prev)
      if (stale.length === 0) return prev
      const next = { ...prev }
      for (const id of stale) delete next[Number(id)]
      return next
    })
  }, [tabs])

  // Remote file editor state
  const [editorTabs, setEditorTabs] = useState<EditorTab[]>([])
  const editorTabsRef = useRef(editorTabs)
  editorTabsRef.current = editorTabs
  // Editor tab whose close was intercepted because it has unsaved changes.
  // While set, a confirm dialog asks whether to save before closing.
  const [pendingCloseEditorKey, setPendingCloseEditorKey] = useState<string | null>(null)
  // Ask-before-close guard: closing a terminal / pane that still has open files
  // is intercepted so the files (and any unsaved edits) are never silently
  // discarded. Display-only preference (localStorage), default ON.
  const [confirmCloseWithFiles, setConfirmCloseWithFiles] = useState(loadConfirmCloseTerminal)
  const confirmCloseWithFilesRef = useRef(confirmCloseWithFiles)
  confirmCloseWithFilesRef.current = confirmCloseWithFiles
  // A close that was intercepted and is waiting for the user's decision.
  const [pendingClose, setPendingClose] = useState<PendingTerminalClose | null>(null)
  const saveConfirmCloseWithFiles = useCallback((next: boolean) => {
    setConfirmCloseWithFiles(next)
    saveConfirmCloseTerminal(next)
  }, [])
  // Set when a tunnel was auto-stopped because the server refused TCP
  // forwarding (AdministrativelyProhibited); shows a fix-it dialog.
  const [tunnelFatalInfo, setTunnelFatalInfo] = useState<{ host: string; port: string } | null>(
    null,
  )
  // The tray's Quit asks first: it is the only action that ends the app (the
  // close button hides to the tray), and it takes every live session with it.
  const [trayQuitConfirm, setTrayQuitConfirm] = useState(false)
  // The tray's own "hide tray icon" asks first too: without the icon the close
  // button quits, and the way back is the Settings switch (`ui.showTray`).
  const [trayHideConfirm, setTrayHideConfirm] = useState(false)
  // Which view occupies the shell pane area, per session (tabId): 'terminal' or
  // `dockerlog:<id>`. Files are not here — an open file owns a tab bar entry and
  // its own surface. Isolated per session so a log view in one tab doesn't cover
  // another's terminal.
  const [shellView, setShellView] = useState<Record<number, string>>({})
  const getShellView = (tabId: number) => shellView[tabId] ?? 'terminal'
  const setShellViewFor = useCallback((tabId: number, view: string) => {
    setShellView((prev) => {
      if (prev[tabId] === view) return prev
      return { ...prev, [tabId]: view }
    })
  }, [])
  const [syncEnabled, setSyncEnabled] = useState(() => {
    try {
      // Default OFF: the file list stays decoupled from the terminal.
      // Only an explicit "on" (localStorage '1') enables shell sync.
      return localStorage.getItem('wrolp-sync-enabled') === '1'
    } catch {
      return false
    }
  })
  const [opacity, setOpacity] = useState(1)
  // UI theme + terminal palette preferences (src/lib/themeStore.ts). `resolvedTheme`
  // is what the "follow system" setting currently maps to; the terminal palette is
  // deliberately independent so a dark terminal can sit under a light UI.
  const {
    mode: themeMode,
    resolved: resolvedTheme,
    palette: terminalPalette,
    setThemeMode,
    setTerminalPalette,
  } = useTheme()
  const isLightTheme = resolvedTheme === 'light'
  const [aiInputHeight, setAiInputHeight] = useState(0)
  // Persisted form of the collapse state: `"<workspaceId>\u0000<group path>"`
  // entries (see connectionTree.ts), so each workspace remembers its own folds.
  const [collapsedGroups, setCollapsedGroups] = useState<string[]>([])
  // When window.json and the workspace list have both arrived, legacy (unscoped)
  // collapse keys are bound to the active workspace — see the migration effect.
  const [windowConfigLoaded, setWindowConfigLoaded] = useState(false)
  const [workspacesLoaded, setWorkspacesLoaded] = useState(false)
  const [autoRecord, setAutoRecordState] = useState(false)
  // SSH keepalive settings (Settings page). Read on startup, persisted to
  // window.json so future connect() calls in Rust pick them up.
  const [keepaliveInterval, setKeepaliveInterval] = useState<number | ''>(30)
  const [keepaliveMax, setKeepaliveMax] = useState<number | ''>(3)
  // Data directory (storage location) shown in Settings. Relocating it only
  // writes an anchor file — the move happens on the next launch (data_root.rs).
  const [dataRoot, setDataRootState] = useState<DataRootInfo | null>(null)
  const [dataRootMsg, setDataRootMsg] = useState('')
  // Database footprint shown in Settings: deleting sessions leaves free pages
  // behind, which the "shrink now" action (VACUUM) releases back to disk.
  const [dbStats, setDbStats] = useState<DbStats | null>(null)
  const [dbBusy, setDbBusy] = useState(false)
  const [dbMsg, setDbMsg] = useState<{ text: string; ok: boolean } | null>(null)
  // Per-tab recording indicator (map from tabId → recording on/off). Loaded
  // from the backend so the button reflects the actual state after reconnect.
  const [recordingByTab, setRecordingByTab] = useState<Record<number, boolean>>({})
  const [appVersion, setAppVersion] = useState<AppVersion | null>(null)

  // Fetch app version info on mount
  useEffect(() => {
    getAppVersion()
      .then(setAppVersion)
      .catch(() => {})
  }, [])

  // AI config
  const [aiConfig, setAiConfig] = useState<AiConfig | null>(null)
  const [aiApiKeyInput, setAiApiKeyInput] = useState('')
  const [aiShowKey, setAiShowKey] = useState(false)
  const [aiModels, setAiModels] = useState<string[]>([])
  // Local draft for the "Max rounds per AI run" input so it can be cleared
  // (empty) without writing an invalid value into aiConfig; resets to the
  // default (200) on blur.
  const [aiMaxRoundsText, setAiMaxRoundsText] = useState('200')
  const [aiFetchingModels, setAiFetchingModels] = useState(false)
  const [aiModelManual, setAiModelManual] = useState(false)
  // Which endpoint accordion section is expanded. Only the active (expanded)
  // endpoint reveals its editable config fields.
  const [expandedProfileId, setExpandedProfileId] = useState<string | null>(null)
  const didInitExpand = useRef(false)
  // AI conversation state is keyed per tab (tabId) so each shell tab keeps its
  // own conversation, and survives tab switches / panel remounts.
  // Shared with the float window's own AI panel (`src/lib/aiConv.ts`).
  const emptyConv = emptyAiConv
  const [aiConversations, setAiConversations] = useState<Record<number, AiConv>>({})
  const aiConversationsRef = useRef(aiConversations)
  aiConversationsRef.current = aiConversations
  // The inspector column's conversation. It belongs to no terminal: switching
  // panes or closing every tab leaves this transcript where it is, which is why
  // it is kept out of the per-tab `aiConversations` record altogether.
  const [aiGlobalConv, setAiGlobalConv] = useState<AiConv>(emptyConv())
  const aiGlobalConvRef = useRef(aiGlobalConv)
  aiGlobalConvRef.current = aiGlobalConv
  // Which shell tabs have their AI pane open (docked).
  const [showAiByTab, setShowAiByTab] = useState<Record<number, boolean>>({})
  // Dock side of the AI pane per shell tab: 'right' | 'left' | 'top' | 'bottom'.
  const [aiDockSideByTab, setAiDockSideByTab] = useState<
    Record<number, 'right' | 'left' | 'top' | 'bottom'>
  >({})
  // Dock size (px) of the AI pane per shell tab: width for left/right, height for top/bottom.
  const [aiDockSizeByTab, setAiDockSizeByTab] = useState<Record<number, number>>({})
  const aiDockResizeRef = useRef<{ dir: string; sx: number; sy: number; sSize: number } | null>(
    null,
  )
  const MIN_DOCK = 140
  const MAX_DOCK = 900
  // Gap (px) between the terminal surface and a docked AI pane. MUST equal
  // `.term-pane-body { gap }` in styles/App.scss; the dock resize handle below
  // is exactly this size and sits inside the gap.
  const DOCK_GAP = 4
  // Persist AI input-area height (debounced) so it survives reloads.
  const aiInputHeightSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const handleAiInputHeightChange = useCallback((height: number) => {
    setAiInputHeight(height)
    if (aiInputHeightSaveTimer.current) clearTimeout(aiInputHeightSaveTimer.current)
    aiInputHeightSaveTimer.current = setTimeout(() => {
      const win = getCurrentWindow()
      Promise.all([win.outerPosition(), win.outerSize(), win.isMaximized()])
        .then(([pos, size, maximized]) =>
          saveWindowConfig({
            x: pos.x,
            y: pos.y,
            width: size.width,
            height: size.height,
            maximized,
            opacity: opacityRef.current,
            aiInputHeight: height,
          }),
        )
        .catch(() => {})
    }, 400)
  }, [])
  // Persist collapsed connection-group state (debounced). The persisted list
  // carries every workspace's slice (`"<workspaceId>\u0000<key>"`); the sidebar
  // hands over only the active workspace's keys, so only that slice is swapped.
  const collapsedGroupsSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const activeWorkspaceIdRef = useRef(activeWorkspaceId)
  activeWorkspaceIdRef.current = activeWorkspaceId
  const handleCollapsedGroupsChange = useCallback((value: string[]) => {
    const next = replaceWorkspaceCollapsedKeys(
      collapsedGroupsRef.current,
      activeWorkspaceIdRef.current,
      value,
    )
    setCollapsedGroups(next)
    if (collapsedGroupsSaveTimer.current) clearTimeout(collapsedGroupsSaveTimer.current)
    collapsedGroupsSaveTimer.current = setTimeout(() => {
      const win = getCurrentWindow()
      Promise.all([win.outerPosition(), win.outerSize(), win.isMaximized()])
        .then(([pos, size, maximized]) =>
          saveWindowConfig({
            x: pos.x,
            y: pos.y,
            width: size.width,
            height: size.height,
            maximized,
            opacity: opacityRef.current,
            aiInputHeight: aiInputHeightRef.current,
            collapsedGroups: next,
          }),
        )
        .catch(() => {})
    }, 400)
  }, [])
  // The collapse state the sidebar works with: just the active workspace's keys.
  const activeCollapsedGroups = useMemo(
    () => workspaceCollapsedKeys(collapsedGroups, activeWorkspaceId),
    [collapsedGroups, activeWorkspaceId],
  )
  // Pre-scoping builds wrote bare keys. Bind them to the workspace that was
  // active when they were read, once both halves (window config + workspace
  // list) have landed; afterwards every entry carries its own scope.
  const collapsedMigrated = useRef(false)
  useEffect(() => {
    if (!windowConfigLoaded || !workspacesLoaded || collapsedMigrated.current) return
    collapsedMigrated.current = true
    setCollapsedGroups((all) => migrateLegacyCollapsedKeys(all, activeWorkspaceIdRef.current))
  }, [windowConfigLoaded, workspacesLoaded])
  // Auto-record Sessions toggle (Settings). Persists to window.json so future
  // connect() calls in Rust pick it up.
  const handleAutoRecordChange = useCallback((enabled: boolean) => {
    setAutoRecordState(enabled)
    setAutoRecord(enabled).catch(() => {})
  }, [])

  // SSH keepalive settings (Settings). Persists to window.json so future
  // connect() calls in Rust pick them up. Minimums enforced (interval >= 10,
  // count >= 2) on both frontend and backend.
  const handleKeepaliveChange = useCallback((interval: number | '', max: number | '') => {
    const i =
      typeof interval === 'number' && Number.isFinite(interval)
        ? Math.max(10, Math.floor(interval))
        : 30
    const m = typeof max === 'number' && Number.isFinite(max) ? Math.max(2, Math.floor(max)) : 3
    setKeepaliveInterval(i)
    setKeepaliveMax(m)
    setKeepalive(i, m).catch(() => {})
  }, [])

  // Data directory (Settings): pick a custom folder via the native dialog, or
  // reset to default. Only persists the choice — the move happens next launch.
  const handleDataRootBrowse = async () => {
    try {
      const sel = await openDialog({ directory: true, multiple: false, title: t('dataRootBrowse') })
      if (typeof sel === 'string' && sel) {
        const info = await setDataRoot(sel)
        setDataRootState(info)
        setDataRootMsg(t('dataRootApplied'))
      }
    } catch (e) {
      setDataRootMsg(e instanceof Error ? e.message : String(e))
    }
  }
  const handleDataRootReset = async () => {
    try {
      const info = await setDataRoot(null)
      setDataRootState(info)
      setDataRootMsg(t('dataRootApplied'))
    } catch (e) {
      setDataRootMsg(e instanceof Error ? e.message : String(e))
    }
  }

  /** FUT4: opt into / out of carrying `vault.key` with the next migration. */
  const handleKeyFollowToggle = async (enabled: boolean) => {
    try {
      const ok = await setKeyFollowOption(enabled)
      setDataRootState((s) => (s ? { ...s, keyFollows: ok } : s))
      setDataRootMsg(t('keyFollowApplied'))
    } catch (e) {
      setDataRootMsg(e instanceof Error ? e.message : String(e))
    }
  }

  /**
   * Settings → Database: rewrite wrolp.db (VACUUM) so the pages freed by
   * deleted sessions are given back to the filesystem.
   */
  const handleVacuumDb = async () => {
    setDbBusy(true)
    setDbMsg(null)
    try {
      const res: DbVacuumResult = await vacuumDatabase()
      setDbMsg({
        ok: true,
        text:
          res.freedBytes > 0
            ? t('dbVacuumDone', {
                size: formatBytes(res.freedBytes),
                before: formatBytes(res.beforeBytes),
                after: formatBytes(res.afterBytes),
              })
            : t('dbVacuumNone'),
      })
    } catch (e) {
      setDbMsg({
        ok: false,
        text: t('dbVacuumFailed', { err: e instanceof Error ? e.message : String(e) }),
      })
    } finally {
      setDbBusy(false)
      getDbStats()
        .then(setDbStats)
        .catch(() => {})
    }
  }

  // Toggle session recording for one pane (the record button in the pane
  // header). Only meaningful for SSH sessions; the button is hidden otherwise.
  const handleToggleRecording = useCallback(
    async (tabId: number) => {
      try {
        const cur = recordingByTab[tabId] ?? false
        const next = await setRecordingEnabled(tabId, !cur)
        setRecordingByTab((prev) => ({ ...prev, [tabId]: next }))
      } catch {
        // ignore
      }
    },
    [recordingByTab],
  )

  // Refresh the recording indicator for a tab (after connect/reconnect).
  const refreshRecordingState = useCallback((tabId: number) => {
    getRecordingEnabled(tabId)
      .then((enabled) => {
        setRecordingByTab((prev) => ({ ...prev, [tabId]: enabled }))
      })
      .catch(() => {})
  }, [])
  // Which tab's AI is currently floating as a separate draggable panel (null = none).
  const [aiFloatingTabId, setAiFloatingTabId] = useState<number | null>(null)
  // Position of the floating AI panel (top-left in px).
  const [aiFloatPos, setAiFloatPos] = useState<{ x: number; y: number }>({ x: 120, y: 120 })
  // Size of the floating AI panel (px).
  const [aiFloatSize, setAiFloatSize] = useState<{ w: number; h: number }>({ w: 420, h: 560 })
  const aiFloatDragRef = useRef<{ dx: number; dy: number } | null>(null)
  const aiFloatResizeRef = useRef<{
    dir: string
    sx: number
    sy: number
    sw: number
    sh: number
  } | null>(null)

  const getAiConv = useCallback(
    (tabId: number): AiConv => aiConversations[tabId] ?? emptyConv(),
    [aiConversations],
  )
  const setAiConv = useCallback((tabId: number, updater: AiConv | ((c: AiConv) => AiConv)) => {
    setAiConversations((prev) => {
      const cur = prev[tabId] ?? emptyConv()
      const next =
        typeof updater === 'function'
          ? (updater as (c: AiConv) => AiConv)(cur)
          : { ...cur, ...updater }
      return { ...prev, [tabId]: next }
    })
  }, [])
  const [saveFlash, setSaveFlash] = useState<string | null>(null)
  // Which settings pane is showing. Deliberately not persisted: a settings tab opens on
  // the first pane, the way it did when there was only one.
  const [settingsActiveTab, setSettingsActiveTab] = useState<SettingsPane>('appearance')
  // The active entry, for the pane header. `?? SETTINGS_PANES[0]` only satisfies the
  // type — every `SettingsPane` is in the list.
  const settingsPane = SETTINGS_PANES.find((p) => p.key === settingsActiveTab) ?? SETTINGS_PANES[0]
  useEffect(() => {
    if (saveFlash) {
      const t = setTimeout(() => setSaveFlash(null), 1800)
      return () => clearTimeout(t)
    }
  }, [saveFlash])

  // Transient toast notification (auto-dismiss, manually closable)
  const [toast, setToast] = useState<{
    kind: 'success' | 'error' | 'progress' | 'info'
    text: string
  } | null>(null)
  // Which message the pointer is over. Keyed by the text rather than a boolean so
  // the NEXT toast can never be born already-held — a stale `true` would leave it
  // on screen forever, since nothing would ever clear the flag again.
  const [toastHeldFor, setToastHeldFor] = useState<string | null>(null)
  const toastHeld = toast !== null && toastHeldFor === toast.text
  useEffect(() => {
    // Hovering holds it: an error you are still reading must not vanish mid-read.
    // Leaving starts the window again from the top rather than resuming whatever
    // was left, which is what makes the message readable at all.
    if (toast && toast.kind !== 'progress' && !toastHeld) {
      const id = setTimeout(() => setToast(null), 3000)
      return () => clearTimeout(id)
    }
  }, [toast, toastHeld])

  // Background refreshes (connection list, workspace list) can fail on every
  // call — a locked vault or a backend that is still starting would otherwise
  // stack one identical toast per attempt. Remember the last one and ignore an
  // identical message inside the window; a genuinely new error still shows at
  // once. This is the single funnel for "same error must not spam".
  const lastErrorToastRef = useRef<{ text: string; at: number }>({ text: '', at: 0 })
  const toastErrorOnce = useCallback((text: string) => {
    const now = Date.now()
    const last = lastErrorToastRef.current
    if (last.text === text && now - last.at < 5000) return
    lastErrorToastRef.current = { text, at: now }
    setToast({ kind: 'error', text })
  }, [])

  // Manual "collect now" for the settings card, bypassing the weekly gate: someone
  // who just installed a package wants it in the list this second, not after the
  // next connection. Lives down here because it reports through the toast above.
  const [hostIndexBusy, setHostIndexBusy] = useState(false)
  const refreshHostIndex = useCallback(
    async (tab: TabInfo) => {
      const device = tab.device
      if (!device) {
        setToast({ kind: 'error', text: t('hostIndexNoDevice') })
        return
      }
      setHostIndexBusy(true)
      try {
        const count = await collectHostCommands({
          tabId: tab.tabId,
          fingerprint: device.fingerprint,
          kind: device.kind,
          distro: tab.localShellDistro,
        })
        // An empty result says so out loud: the alternative is the count staying
        // where it was, which reads as the button doing nothing.
        setToast({
          kind: count > 0 ? 'success' : 'error',
          text: count > 0 ? t('hostIndexRefreshed', { count: String(count) }) : t('hostIndexEmpty'),
        })
        loadHostIndex(device.fingerprint)
      } catch (err) {
        const message = typeof err === 'string' ? err : ((err as Error)?.message ?? String(err))
        setToast({ kind: 'error', text: message })
        console.error('collect_host_commands failed:', err)
      } finally {
        setHostIndexBusy(false)
      }
    },
    [loadHostIndex, setToast, t],
  )

  // Forget this device's index (the privacy exit). Deliberately unconfirmed and
  // undoable in practice: it is derived data, and the 刷新 button above re-collects
  // it in one click — a dialog on a one-click recovery would cost more attention
  // than the action itself.
  const [hostIndexClearing, setHostIndexClearing] = useState(false)
  const clearHostIndex = useCallback(
    async (fingerprint: string) => {
      setHostIndexClearing(true)
      try {
        const removed = await clearHostCommands(fingerprint)
        setToast({ kind: 'success', text: t('hostIndexCleared', { count: String(removed) }) })
        loadHostIndex(fingerprint)
      } catch (err) {
        const message = typeof err === 'string' ? err : ((err as Error)?.message ?? String(err))
        setToast({ kind: 'error', text: message })
        console.error('clear_host_commands failed:', err)
      } finally {
        setHostIndexClearing(false)
      }
    },
    [loadHostIndex, setToast, t],
  )

  // Forget the cached command usage library (derived data; one explicit
  // shortcut can refill a command). Device version memory is left untouched.
  const [usageClearing, setUsageClearing] = useState(false)
  const clearUsageLibrary = useCallback(async () => {
    setUsageClearing(true)
    try {
      const removed = await clearCommandUsage()
      setToast({ kind: 'success', text: t('usageLibraryCleared', { count: String(removed) }) })
      getDbStats()
        .then(setDbStats)
        .catch(() => {})
    } catch (err) {
      const message = typeof err === 'string' ? err : ((err as Error)?.message ?? String(err))
      setToast({ kind: 'error', text: message })
      console.error('clear_command_usage failed:', err)
    } finally {
      setUsageClearing(false)
    }
  }, [setToast, t])

  // AI appearance/settings bridge — answers `ai-ui-tool-request` events even
  // while the AI chat panel is closed. MUST stay at this top level (installing
  // it inside AiChatPanel would leave requests unanswered once the panel
  // unmounts). See task/plans/AI-UI-CONFIG-PLAN.md §4.4.
  useEffect(() => installAiUiBridge(), [])

  useEffect(() => {
    loadAiConfig()
      .then(async (cfg) => {
        setAiConfig(cfg)
        const active = cfg.profiles.find((p) => p.id === cfg.activeId) ?? cfg.profiles[0]
        if (active?.apiKeyEnc) {
          try {
            const dec = await decryptApiKey(active.apiKeyEnc)
            setAiApiKeyInput(dec)
          } catch {
            /* leave empty */
          }
        } else {
          setAiApiKeyInput('')
        }
      })
      .catch(() => setAiConfig(null))
  }, [])

  // Keep the max-rounds draft in sync when aiConfig changes externally
  // (initial load, profile switch, reset, etc.).
  useEffect(() => {
    if (aiConfig?.maxAgentRounds != null) {
      setAiMaxRoundsText(String(aiConfig.maxAgentRounds))
    }
  }, [aiConfig?.maxAgentRounds])

  // The profile currently being edited / used (falls back to first profile).
  const activeProfile =
    aiConfig?.profiles.find((p) => p.id === aiConfig.activeId) ?? aiConfig?.profiles[0] ?? null

  // Expand the active endpoint's accordion section once, on first load.
  useEffect(() => {
    if (aiConfig && !didInitExpand.current) {
      didInitExpand.current = true
      setExpandedProfileId(activeProfile?.id ?? null)
    }
  }, [aiConfig, activeProfile?.id])

  // Whether a usable AI endpoint is configured (endpoint + model + saved key).
  const aiConfigured =
    !!activeProfile &&
    !!activeProfile.endpoint.trim() &&
    !!activeProfile.model.trim() &&
    !!activeProfile.apiKeyEnc

  // Switch the active AI endpoint from within an AI chat panel (persisted).
  const handleSelectAiProfile = useCallback((id: string) => {
    setAiConfig((prev) => {
      if (!prev) return prev
      const next = { ...prev, activeId: id }
      saveAiConfig(next).catch(() => {})
      return next
    })
  }, [])

  // Change the model for the active endpoint (persisted).
  const handleSelectAiModel = useCallback((model: string) => {
    setAiConfig((prev) => {
      if (!prev) return prev
      const next = {
        ...prev,
        profiles: prev.profiles.map((p) => (p.id === prev.activeId ? { ...p, model } : p)),
      }
      saveAiConfig(next).catch(() => {})
      return next
    })
  }, [])

  // ==================== AI conversation persistence ====================
  // Ref snapshots so the auto-save effect only re-runs when a *conversation*
  // changes (not when the connection list / profile does — switching profiles
  // must not rewrite every session's recorded profile).
  const activeProfileRef = useRef(activeProfile)
  activeProfileRef.current = activeProfile
  // `tabsRef` is already declared above (used by other callbacks).
  const connectionsRef = useRef(connections)
  connectionsRef.current = connections
  // Read by the tray-action listener, which outlives individual list edits.
  const localTerminalsRef = useRef(localTerminals)
  localTerminalsRef.current = localTerminals

  // Persist one conversation. Empty conversations are never written (a session
  // is only created on the first message). Streaming convs are *not* skipped:
  // the user's message is already in `messages` the moment it is sent (the
  // in-progress assistant text lives in `streamingText`, not `messages`), so a
  // mid-stream save still captures a consistent prefix — and the send→streaming
  // transition is what makes the user message durable immediately.
  const persistAiConv = useCallback((tabId: number | null, conv: AiConv) => {
    if (conv.messages.length === 0) return
    const ctx = aiConvContext(tabId, tabsRef.current, connectionsRef.current)
    const payload: AiSessionSave = {
      id: conv.sessionId,
      title: conv.sessionTitle || firstUserMessage(conv.messages),
      tabId: ctx.tabId,
      connectionId: ctx.connectionId,
      connectionName: ctx.connectionName,
      workspaceId: ctx.workspaceId,
      profileId: activeProfileRef.current?.id ?? null,
      model: activeProfileRef.current?.model ?? null,
      mode: conv.mode,
      toolCallFormat: conv.toolCallFormat,
      pinned: false,
      messages: conv.messages.map(toStoredMessage),
      createdAt: null,
    }
    const scope = aiScopeKey(tabId, tabsRef.current)
    void saveAiSession(payload)
      .then(() => saveActiveAiSession(scope, conv.sessionId))
      .catch(() => {})
  }, [])

  // Restore the conversation bound to `tabId` (null = the global chat) from the
  // last active session, when persistence + restore are both on and the conv is
  // still empty (the guard inside `apply` protects against a message sent while
  // the load was in flight).
  const restoreAiConv = useCallback((tabId: number | null) => {
    if (!loadAiSessionPersist() || !loadAiSessionRestore()) return
    const scope = aiScopeKey(tabId, tabsRef.current)
    const sessionId = loadActiveAiSession()[scope]
    if (!sessionId) return
    void loadAiSession(sessionId)
      .then((sess) => {
        if (!sess) return
        const apply = (c: AiConv): AiConv => {
          if (c.messages.length > 0) return c
          return {
            ...c,
            sessionId: sess.id,
            sessionTitle: sess.title,
            messages: sess.messages.map(fromStoredMessage),
            toolCallFormat: sess.toolCallFormat,
            mode:
              sess.mode === 'chat' || sess.mode === 'command' || sess.mode === 'read_only'
                ? sess.mode
                : 'command',
            streaming: false,
            streamingText: '',
            flow: null,
            run: null,
            error: null,
            input: '',
          }
        }
        if (tabId == null) setAiGlobalConv(apply)
        else setAiConv(tabId, apply)
      })
      .catch(() => {})
  }, [])

  // Debounced auto-save. A streaming→idle transition saves immediately so the
  // final assistant message is never stranded in the debounce window; otherwise
  // an 800 ms debounce coalesces typing pauses and tool-call updates.
  const aiSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const aiStreamingRef = useRef<Record<string, boolean>>({})
  useEffect(() => {
    if (!loadAiSessionPersist()) return
    const entries: Array<[number | null, AiConv]> = [
      [null, aiGlobalConv],
      ...Object.entries(aiConversations).map(([k, v]) => [Number(k), v] as [number | null, AiConv]),
    ]
    let immediate = false
    for (const [tabId, conv] of entries) {
      const key = tabId == null ? 'global' : String(tabId)
      const was = aiStreamingRef.current[key] ?? false
      aiStreamingRef.current[key] = conv.streaming
      // Any streaming transition (send → streaming, streaming → done) saves
      // immediately; otherwise the 800 ms debounce coalesces typing/tool updates.
      if (was !== conv.streaming) immediate = true
    }
    const run = () => {
      const now: Array<[number | null, AiConv]> = [
        [null, aiGlobalConvRef.current],
        ...Object.entries(aiConversationsRef.current).map(
          ([k, v]) => [Number(k), v] as [number | null, AiConv],
        ),
      ]
      for (const [tabId, conv] of now) persistAiConv(tabId, conv)
    }
    if (aiSaveTimer.current) clearTimeout(aiSaveTimer.current)
    aiSaveTimer.current = setTimeout(run, immediate ? 0 : 800)
    return () => {
      if (aiSaveTimer.current) clearTimeout(aiSaveTimer.current)
    }
  }, [aiConversations, aiGlobalConv, persistAiConv])

  // Restore the global chat once, on mount.
  const didRestoreGlobalRef = useRef(false)
  useEffect(() => {
    if (didRestoreGlobalRef.current) return
    didRestoreGlobalRef.current = true
    restoreAiConv(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Restore a per-tab conversation the first time its AI pane opens.
  const restoredTabsRef = useRef<Set<number>>(new Set())
  useEffect(() => {
    for (const key of Object.keys(showAiByTab)) {
      const tid = Number(key)
      if (!showAiByTab[tid] || restoredTabsRef.current.has(tid)) continue
      restoredTabsRef.current.add(tid)
      const conv = aiConversationsRef.current[tid]
      if (!conv || conv.messages.length === 0) restoreAiConv(tid)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showAiByTab])

  // Reload the key input from the *expanded* (being-edited) profile's encrypted
  // key whenever the expanded profile changes, so each endpoint keeps and shows
  // its own key. Depends only on `expandedProfileId` (not `aiConfig`) so typing in
  // the key field isn't clobbered by unrelated edits to that same profile.
  useEffect(() => {
    let cancelled = false
    const editProfile = aiConfig?.profiles.find((x) => x.id === expandedProfileId) ?? null
    if (editProfile?.apiKeyEnc) {
      decryptApiKey(editProfile.apiKeyEnc)
        .then((dec) => {
          if (!cancelled) setAiApiKeyInput(dec)
        })
        .catch(() => {
          if (!cancelled) setAiApiKeyInput('')
        })
    } else {
      setAiApiKeyInput('')
    }
    return () => {
      cancelled = true
    }
  }, [expandedProfileId])
  const [maxScrollback, setMaxScrollback] = useState<number | ''>(() => {
    try {
      const v = localStorage.getItem('wrolp-maxScrollback')
      return v ? Number(v) : 5000
    } catch {
      return 5000
    }
  })
  // Max file size (in MB) that can be opened in the editor. Defaults to 5 MB,
  // matching the Rust `DEFAULT_MAX_EDIT_SIZE`. Empty string means "use default".
  const [maxFileOpenSizeMB, setMaxFileOpenSizeMB] = useState<number | ''>(() => {
    try {
      const v = localStorage.getItem('wrolp-maxFileOpenSizeMB')
      return v ? Number(v) : 5
    } catch {
      return 5
    }
  })
  // Docker log viewer preferences (persisted; apply to new viewers).
  const [dockerWordWrap, setDockerWordWrap] = useState(() => {
    try {
      const v = localStorage.getItem('wrolp-docker-wordwrap')
      return v === null ? true : v === '1'
    } catch {
      return true
    }
  })
  const [dockerFollow, setDockerFollow] = useState(() => {
    try {
      const v = localStorage.getItem('wrolp-docker-follow')
      return v === null ? true : v === '1'
    } catch {
      return true
    }
  })
  const [dockerMaxLines, setDockerMaxLines] = useState(() => {
    try {
      const v = localStorage.getItem('wrolp-docker-maxlines')
      return v ? Number(v) : 5000
    } catch {
      return 5000
    }
  })
  // Terminal output category highlight (persisted via highlightStore).
  const [hlCfg, setHlCfg] = useState<HighlightConfig>(() => highlightStore.load())
  const saveHlCfg = useCallback((next: HighlightConfig) => {
    setHlCfg(highlightStore.save(next))
  }, [])
  // Multi-line paste guard (persisted via pasteGuardStore).
  const [pasteGuardCfg, setPasteGuardCfg] = useState<PasteGuardConfig>(() => loadPasteGuard())
  const savePasteGuardCfg = useCallback((next: PasteGuardConfig) => {
    setPasteGuardCfg(savePasteGuard(next))
  }, [])
  const [reconnectKeys, setReconnectKeys] = useState<Record<number, number>>({})
  const isDragging = useRef(false)
  const panelDragRef = useRef(false)

  // Update state
  const [updateInfo, setUpdateInfo] = useState<{ version: string; body?: string } | null>(null)
  const [updateState, setUpdateState] = useState<
    'idle' | 'checking' | 'downloading' | 'installing'
  >('idle')
  const [showUpdateBanner, setShowUpdateBanner] = useState(true)
  const updateRef = useRef<Update | null>(null)
  // Startup auto-check toggle, shown as a switch next to the manual check button
  // in Settings → About. The subscription keeps it live when the AI bridge writes
  // the same key.
  const [autoCheckUpdates, setAutoCheckUpdates] = useState(() => readAutoCheckUpdates())
  useEffect(
    () =>
      subscribeAppSettings(() => {
        setAutoCheckUpdates(readAutoCheckUpdates())
      }),
    [],
  )

  // Load connection list + workspaces
  useEffect(() => {
    loadConnections()
    loadWorkspaceData()
    reloadLocalTerminals()
  }, [])

  // Close tab context menu on click anywhere
  useEffect(() => {
    const closeMenu = (e: MouseEvent) => {
      const target = e.target as HTMLElement
      if (target.closest('.tab-context-menu')) return
      setTabContextMenu(null)
    }
    document.addEventListener('click', closeMenu)
    return () => document.removeEventListener('click', closeMenu)
  }, [])

  // Keep the tab context menu fully on-screen (e.g. when triggered near the
  // bottom edge it would otherwise be clipped).
  useLayoutEffect(() => {
    if (!tabContextMenu) return
    const el = tabContextMenuRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const vh = window.innerHeight
    let top = tabContextMenu.y
    if (top + rect.height > vh - 8) {
      top = Math.max(8, vh - rect.height - 8)
    }
    let left = tabContextMenu.x
    const vw = window.innerWidth
    if (left + rect.width > vw - 8) {
      left = Math.max(8, vw - rect.width - 8)
    }
    el.style.top = `${top}px`
    el.style.left = `${left}px`
  }, [tabContextMenu])

  // --- auto-reconnect for remote-display tabs -------------------------------
  // A canvas tab (VNC / SPICE) that drops or fails to open retries on its own
  // with exponential backoff: a VM that is rebooting comes back without the
  // user re-clicking the tab. A manual reconnect resets the backoff.
  //
  // Two rules keep a failing attempt from looking like a strobe light:
  //  1. An automatic attempt never touches the tab status. Setting it back to
  //     'connecting' unmounted the error placeholder between attempts, so every
  //     retry flashed the whole pane; the placeholder now stays mounted and
  //     names the attempt instead.
  //  2. The backoff resets only after a *stable* session, not when `connect`
  //     merely resolved. A server that accepts the handshake and drops right
  //     after would otherwise clear the counter every cycle and retry at the
  //     1 s floor forever.
  const autoRetryRef = useRef<Record<number, { attempt: number; timer: number | null }>>({})
  // Mirrors the backoff's attempt count into render state so the placeholder
  // can say "auto-retrying (attempt N)" without remounting.
  const [autoRetryAttempt, setAutoRetryAttempt] = useState<Record<number, number>>({})
  // When the canvas last reported 'connected'. Compared against the time a
  // `connection-closed` arrives to tell flapping from a session that had been
  // fine and only now dropped.
  const canvasConnectedAtRef = useRef<Record<number, number>>({})

  const clearAutoRetryDisplay = useCallback((tabId: number) => {
    setAutoRetryAttempt((prev) => {
      if (!(tabId in prev)) return prev
      const next = { ...prev }
      delete next[tabId]
      return next
    })
  }, [])

  const resetAutoRetry = useCallback(
    (tabId: number) => {
      const pending = autoRetryRef.current[tabId]
      if (pending?.timer != null) window.clearTimeout(pending.timer)
      delete autoRetryRef.current[tabId]
      delete canvasConnectedAtRef.current[tabId]
      clearAutoRetryDisplay(tabId)
    },
    [clearAutoRetryDisplay],
  )

  const scheduleAutoRetry = useCallback((tabId: number) => {
    const pending = autoRetryRef.current[tabId]
    if (pending?.timer != null) return
    const attempt = (pending?.attempt ?? 0) + 1
    // 1s, 2s, 4s … capped at 30s.
    const delay = Math.min(1000 * 2 ** (attempt - 1), 30_000)
    const timer = window.setTimeout(() => {
      const entry = autoRetryRef.current[tabId]
      if (!entry) return
      entry.timer = null
      const tab = tabsRef.current.find((t) => t.tabId === tabId)
      if (!tab || (tab.tabType !== 'vnc' && tab.tabType !== 'spice')) {
        delete autoRetryRef.current[tabId]
        return
      }
      // Same effect as a manual reconnect, minus the backoff reset (this IS the
      // backoff), minus the focus grab, and minus the status change (rule 1
      // above — the placeholder must stay mounted across automatic attempts).
      setReconnectKeys((prev) => ({ ...prev, [tabId]: (prev[tabId] || 0) + 1 }))
    }, delay)
    autoRetryRef.current[tabId] = { attempt, timer }
    setAutoRetryAttempt((prev) => (prev[tabId] === attempt ? prev : { ...prev, [tabId]: attempt }))
  }, [])

  // Listen for unexpected SSH disconnections. `connect` resolves before the
  // handshake finishes, and a failed one emits this event right afterwards, so
  // `connecting` has to be included: otherwise the event lands while the tab
  // still says "connecting" and is dropped, leaving a green dot for a session
  // that never opened. `reason` is the backend's readable failure text.
  useEffect(() => {
    const unlisten = listen<{ tabId: number; reason?: string; message?: string }>(
      'connection-closed',
      (event) => {
        const tid = event.payload.tabId
        // VNC/SPICE also send `message` — the actual poll/decode error — which
        // beats the bare `vnc-error`/`spice-error` reason.
        const reason = event.payload.message ?? event.payload.reason
        const authFailed = isAuthFailure(reason)
        setTabs((prev) =>
          prev.map((t) =>
            t.tabId === tid &&
            (t.status === 'connected' || t.status === 'suspect' || t.status === 'connecting')
              ? {
                  ...t,
                  status: 'disconnected',
                  // Keep the backend's readable reason (if any) instead of a generic
                  // string: the terminal line it also writes can be dropped together
                  // with the cleared output buffer, so this is the surviving copy.
                  errorMessage: stripAuthMark(reason),
                }
              : t,
          ),
        )
        // Canvas tabs recover on their own; terminals keep their existing
        // keepalive/retry path.
        const tab = tabsRef.current.find((t) => t.tabId === tid)
        if (tab && (tab.tabType === 'vnc' || tab.tabType === 'spice')) {
          // A rejected credential will be rejected again; stop the loop and
          // leave the error page (with Retry) to the user.
          if (authFailed) {
            resetAutoRetry(tid)
            return
          }
          // Only a session that stayed up counts as recovered: clearing the
          // counter here is what makes the next retry start back at 1 s. A
          // session that dies right after connecting is flapping, and its grown
          // backoff must survive.
          const connectedAt = canvasConnectedAtRef.current[tid]
          if (connectedAt != null && Date.now() - connectedAt >= AUTO_RETRY_STABLE_MS) {
            resetAutoRetry(tid)
          }
          scheduleAutoRetry(tid)
        }
      },
    )
    return () => {
      unlisten.then((fn) => fn())
    }
  }, [scheduleAutoRetry, resetAutoRetry])

  // Listen for keepalive probe results: turn the status dot yellow on the first
  // failed probe (suspect), back to green when a probe succeeds again. Reaching
  // the max retry count is reported separately as "connection-closed" (red).
  useEffect(() => {
    const unlistenSuspect = listen<{ tabId: number }>('connection-suspect', (event) => {
      const tid = event.payload.tabId
      setTabs((prev) =>
        prev.map((t) =>
          t.tabId === tid && t.status === 'connected' ? { ...t, status: 'suspect' } : t,
        ),
      )
    })
    const unlistenOk = listen<{ tabId: number }>('connection-ok', (event) => {
      const tid = event.payload.tabId
      setTabs((prev) =>
        prev.map((t) =>
          t.tabId === tid && t.status === 'suspect' ? { ...t, status: 'connected' } : t,
        ),
      )
    })
    return () => {
      unlistenSuspect.then((fn) => fn())
      unlistenOk.then((fn) => fn())
    }
  }, [])

  // Device identity (SSH-COMMAND-INDEX-COMPLETION-PLAN §2.A): the backend reports
  // which machine each tab reached as soon as the handshake completes. Kept on the
  // tab so closing it drops the identity with no extra bookkeeping.
  //
  // A changed key is the one case that speaks up. It is either a rebuilt machine
  // (mundane) or someone between you and it (not), and the two look identical from
  // here — so the warning shows both fingerprints and points at the switch that
  // turns this from a notice into a refusal.
  useEffect(() => {
    const unlisten = listen<DeviceIdentity & { tabId: number }>('host-identified', (event) => {
      const { tabId, ...device } = event.payload
      setTabs((prev) => prev.map((t) => (t.tabId === tabId ? { ...t, device } : t)))
      // The backend collects a device's commands right after this event; reading
      // the (still empty) list now costs one query and means the pool is warm by
      // the time the update event arrives.
      loadHostIndex(device.fingerprint)
      if (device.changed) {
        setToast({
          kind: 'error',
          text: t('hostKeyChangedToast', {
            host: device.host || device.fingerprint,
            previous: device.previousFingerprint ?? '',
            fingerprint: device.fingerprint,
          }),
        })
      }
    })
    return () => {
      unlisten.then((fn) => fn())
    }
  }, [setToast, t, loadHostIndex])

  // Enter key retry on disconnected/error tabs
  const handleReconnectRef = useRef<((tabId: number) => void) | null>(null)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Enter') return
      // Only retry while a terminal workspace is on screen — otherwise Enter in
      // Settings / a file editor could reach a disconnected pane behind it.
      const active = activeTabId == null ? undefined : tabs.find((t) => t.tabId === activeTabId)
      if (!active || !isWorkspaceTab(active)) return
      // xterm keeps focus on a hidden TEXTAREA and stops the key from bubbling,
      // so this listener runs in the capture phase and must allow that one
      // textarea through. Every other editable control still owns its Enter.
      const target = e.target as HTMLElement | null
      const tag = target?.tagName
      const isTerminalInput = target?.classList.contains('xterm-helper-textarea') ?? false
      if (
        !isTerminalInput &&
        (tag === 'INPUT' || tag === 'BUTTON' || tag === 'TEXTAREA' || tag === 'SELECT')
      ) {
        return
      }
      // In a split workspace the top-level tab is the workspace, while the
      // disconnected session lives in the focused leaf pane.
      const tabId = focusedLeafTabId ?? activeTabId
      if (tabId == null) return
      const tab = tabs.find((t) => t.tabId === tabId)
      if (!tab || (tab.status !== 'disconnected' && tab.status !== 'error')) return
      e.preventDefault()
      e.stopPropagation() // don't also feed Enter into the dead session
      handleReconnectRef.current?.(tabId)
    }
    document.addEventListener('keydown', handleKeyDown, true)
    return () => document.removeEventListener('keydown', handleKeyDown, true)
  }, [activeTabId, focusedLeafTabId, tabs])

  // The combos these three effects used to spell out — Ctrl+Shift+P, Ctrl+Shift+H,
  // Ctrl+K — are now read from the shortcut table in one listener next to
  // `handleSplitTerminal`, so they can be rebound in Settings → Shortcuts.

  // Load persisted workspace layout on startup (merged onto defaults).
  useEffect(() => {
    let cancelled = false
    loadLayout()
      .then((json) => {
        if (cancelled) return
        try {
          setLayout((prev) => mergeLayout(prev, JSON.parse(json)))
        } catch {
          // keep defaults on parse error
        }
        layoutLoadedRef.current = true
      })
      .catch(() => {
        layoutLoadedRef.current = true
      })
    return () => {
      cancelled = true
    }
  }, [])

  // Persist layout changes (debounced) once the initial load has completed.
  useEffect(() => {
    if (!layoutLoadedRef.current) return
    const id = setTimeout(() => {
      saveLayout(JSON.stringify(layout)).catch(() => {})
    }, 400)
    return () => clearTimeout(id)
  }, [layout])

  // Opening the dual-pane file view also opens the drawer: every transfer it
  // starts shows up in the queue, and a queue you cannot see is only half a
  // transfer.
  const openDualPane = useCallback(() => {
    setDualPaneOpen(true)
    updateLayout((l) => ({ ...l, bottomPanel: { ...l.bottomPanel, shown: true, visible: true } }))
  }, [updateLayout])

  // Ctrl+B / Ctrl+Alt+B / Ctrl+J / Ctrl+Alt+J / Ctrl+Alt+I / Ctrl+Shift+F moved
  // into the same table-driven listener as the rest (see `handleSplitTerminal`).

  // Ref to keep current opacity accessible in debounced save without re-registering listeners
  const opacityRef = useRef(opacity)
  opacityRef.current = opacity

  const aiInputHeightRef = useRef(aiInputHeight)
  aiInputHeightRef.current = aiInputHeight
  const collapsedGroupsRef = useRef(collapsedGroups)
  collapsedGroupsRef.current = collapsedGroups

  // Load opacity from saved window config on startup
  useEffect(() => {
    loadWindowConfig()
      .then((config) => {
        if (config.opacity !== undefined) {
          setOpacity(config.opacity)
        }
        if (config.aiInputHeight !== undefined && config.aiInputHeight > 0) {
          setAiInputHeight(config.aiInputHeight)
        } else {
          setAiInputHeight(0)
        }
        if (config.collapsedGroups !== undefined && Array.isArray(config.collapsedGroups)) {
          setCollapsedGroups(config.collapsedGroups)
        }
        if (config.autoRecordSessions !== undefined) {
          setAutoRecordState(config.autoRecordSessions)
        }
      })
      .catch(() => {})
      .finally(() => setWindowConfigLoaded(true))
    getKeepalive()
      .then((k) => {
        setKeepaliveInterval(k.interval)
        setKeepaliveMax(k.max)
      })
      .catch(() => {})
    getDataRoot()
      .then(setDataRootState)
      .catch(() => {})
  }, [])

  // Save window position/size on move/resize (restore handled by Rust setup)
  useEffect(() => {
    const win = getCurrentWindow()
    let unlistenMoved: (() => void) | undefined
    let unlistenResized: (() => void) | undefined
    let saveTimer: ReturnType<typeof setTimeout> | null = null

    const scheduleSave = () => {
      if (saveTimer) clearTimeout(saveTimer)
      saveTimer = setTimeout(async () => {
        try {
          if (await win.isMinimized()) return
          const pos = await win.outerPosition()
          const size = await win.outerSize()
          const maximized = await win.isMaximized()
          await saveWindowConfig({
            x: pos.x,
            y: pos.y,
            width: size.width,
            height: size.height,
            maximized,
            opacity: opacityRef.current,
            aiInputHeight: aiInputHeightRef.current,
            collapsedGroups: collapsedGroupsRef.current,
          })
        } catch (e) {
          console.error('Failed to save window config:', e)
        }
      }, 500)
    }

    win
      .onMoved(() => scheduleSave())
      .then((fn) => {
        unlistenMoved = fn
      })
    win
      .onResized(() => scheduleSave())
      .then((fn) => {
        unlistenResized = fn
      })

    return () => {
      if (unlistenMoved) unlistenMoved()
      if (unlistenResized) unlistenResized()
      if (saveTimer) clearTimeout(saveTimer)
    }
  }, [])

  // Save config immediately when opacity changes (slider already provides final value)
  const mountedRef = useRef(false)
  useEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true
      return // skip initial render (handled by load effect above)
    }
    const win = getCurrentWindow()
    Promise.all([win.outerPosition(), win.outerSize(), win.isMaximized()])
      .then(([pos, size, maximized]) => {
        saveWindowConfig({
          x: pos.x,
          y: pos.y,
          width: size.width,
          height: size.height,
          maximized,
          opacity,
          aiInputHeight,
          collapsedGroups,
        })
      })
      .catch(() => {})
  }, [opacity])

  // Auto-check for updates on mount. Dev builds skip it: `tauri dev` runs a debug
  // binary carrying the last release's version, so the check would either be a
  // guaranteed no-op or pop a bogus banner. The manual button below still works,
  // which is how the update flow gets tested. The startup check honours the
  // `ui.autoCheckUpdates` setting — read once here, since the effect runs at boot.
  useEffect(() => {
    if (import.meta.env.DEV) return
    if (!readAutoCheckUpdates()) return
    const checkForUpdates = async () => {
      try {
        const update = await check()
        if (update) {
          updateRef.current = update
          setUpdateInfo({ version: update.version, body: update.body })
        }
      } catch (_) {
        // No update available or check failed — silently ignore
      }
    }
    checkForUpdates()
  }, [])

  // Manual update check + install flow
  const handleCheckUpdate = async () => {
    try {
      setUpdateState('checking')
      const update = await check()
      if (update) {
        updateRef.current = update
        setUpdateInfo({ version: update.version, body: update.body })
        setShowUpdateBanner(true)
      } else {
        setUpdateInfo(null)
      }
      setUpdateState('idle')
    } catch (_) {
      setUpdateState('idle')
    }
  }

  const handleDownloadUpdate = async () => {
    const update = updateRef.current
    if (!update) return
    try {
      setUpdateState('downloading')
      await update.download((_event: DownloadEvent) => {
        // Progress: _event.event === 'Progress' with _event.data.chunkLength
      })
      setUpdateState('installing')
      await update.install()
      // App will restart after install
    } catch (e) {
      console.error('Update failed:', e)
      setUpdateState('idle')
    }
  }

  const loadConnections = async () => {
    try {
      // The declared groups are part of the same snapshot: an empty group exists
      // only in that list, and dropping the refresh would make it vanish.
      const [conns, groupPaths] = await Promise.all([listConnections(), listGroups()])
      cachedConnections = conns
      setConnections(conns)
      setGroups(groupPaths)
    } catch (err) {
      console.error('Failed to load connections:', err)
      // Keep the sidebar showing the last known list instead of blanking it.
      toastErrorOnce(t('connectionsLoadFailed', { err: errorText(err) }))
    }
  }

  const loadWorkspaceData = async () => {
    try {
      const data = await listWorkspaces()
      setWorkspaces(data.workspaces)
      setActiveWorkspaceId(data.activeWorkspaceId)
      setWorkspacesLoaded(true)
    } catch (err) {
      console.error('Failed to load workspaces:', err)
      toastErrorOnce(t('workspacesLoadFailed', { err: errorText(err) }))
    }
  }

  // Keep the tunnel list in sync: refresh on mount, whenever the backend
  // reports a change, and whenever any connection drops (its tunnels die too).
  const loadTunnels = useCallback(async () => {
    try {
      setTunnels(await listTunnels())
    } catch (err) {
      console.error('Failed to load tunnels:', err)
    }
  }, [])

  useEffect(() => {
    void loadTunnels()
    let unlistenTunnelChanged: (() => void) | null = null
    let unlistenConnClosed: (() => void) | null = null
    let unlistenTunnelError: (() => void) | null = null
    void listen('tunnel-changed', () => void loadTunnels()).then((un) => {
      unlistenTunnelChanged = un
    })
    void listen('connection-closed', () => void loadTunnels()).then((un) => {
      unlistenConnClosed = un
    })
    // Runtime forward failures (e.g. sshd refuses the direct-tcpip channel)
    // surface as an error toast instead of only showing up in backend logs.
    void listen<{
      localAddr: string
      remoteHost: string
      remotePort: number
      error: string
      fatal?: boolean
    }>('tunnel-error', (event) => {
      const p = event.payload
      setToast({
        kind: 'error',
        text: t('tunnelForwardFailed', {
          host: p.remoteHost,
          port: String(p.remotePort),
          err: p.error,
        }),
      })
      // Fatal: the server refuses forwarding (AdministrativelyProhibited)
      // and the backend already auto-stopped the tunnel. Show a fix-it hint.
      if (p.fatal) {
        setTunnelFatalInfo({ host: p.remoteHost, port: String(p.remotePort) })
      }
    }).then((un) => {
      unlistenTunnelError = un
    })
    return () => {
      unlistenTunnelChanged?.()
      unlistenConnClosed?.()
      unlistenTunnelError?.()
    }
  }, [loadTunnels, setToast, t])

  // Open new tab (create tab only, connect later)
  // Open a connection as a NEW top-level tab (workspace). Each workspace owns
  // its own single-pane tree; splitting later adds panes inside it (not a new
  // top tab). This keeps tabs isolated — switching tabs shows that workspace's
  // own layout.
  const openTab = useCallback(
    (conn: ConnectionConfig): number => {
      // A COM (serial) port is exclusive: if a terminal for this connection is
      // already open, focus it instead of opening a second tab — a second open
      // would fail to acquire the port and leave a dead tab.
      if (conn.kind === 'serial') {
        const existing = tabsRef.current.find(
          (t) => t.connectionId === conn.id && t.tabType === 'serial',
        )
        if (existing) {
          setActiveTabId(existing.tabId)
          const leaf = tabToLeafRef.current.get(existing.tabId)
          if (leaf) setFocusedLeafByRoot((prev) => ({ ...prev, [existing.tabId]: leaf }))
          setToast({ kind: 'info', text: t('serialAlreadyOpen') })
          return existing.tabId
        }
      }
      const tabId = nextTabId++
      // Honour the connection kind: serial connections must open a COM-port
      // terminal, not an SSH session (otherwise the port name is fed to russh
      // as an SSH host and the connect fails).
      const isSerial = conn.kind === 'serial'
      const isTelnet = conn.kind === 'telnet'
      const isBmc = conn.kind === 'bmc'
      const isVnc = conn.kind === 'vnc'
      const isSpice = conn.kind === 'spice'
      const newTab: TabInfo = {
        tabId,
        connectionId: conn.id,
        connectionName: conn.name,
        host: isSerial ? conn.portName || 'Serial' : `${conn.host}:${conn.port}`,
        status: 'connecting',
        tabType: isSerial
          ? 'serial'
          : isTelnet
            ? 'telnet'
            : isBmc
              ? 'bmc'
              : isVnc
                ? 'vnc'
                : isSpice
                  ? 'spice'
                  : 'terminal',
        // When the connection defines a startup directory, cd into it once the
        // shell is ready (same mechanism as docker-shell panes). Serial ports
        // have no shell, so they never get a startup command. Telnet only gets
        // one when auto-login is on — otherwise the `cd` would be typed into
        // the `login:` prompt.
        postConnectCmd:
          isSerial || (isTelnet && !conn.autoLogin)
            ? undefined
            : conn.startupDir
              ? `cd "${conn.startupDir.replace(/"/g, '\\"')}"\r`
              : undefined,
      }
      setTabs((prev) => [...prev, newTab])
      const leafId = newLeafId()
      setSplitTrees((prev) => ({ ...prev, [tabId]: makeLeaf(leafId, tabId) }))
      setFocusedLeafByRoot((prev) => ({ ...prev, [tabId]: leafId }))
      setActiveTabId(tabId)
      return tabId
    },
    // `t` reads the current language at call time from the module-level store,
    // so it never goes stale and is safe to leave out of the dependency list.
    [newLeafId],
  )

  // Open a local shell as a NEW top-level tab (workspace). Passing `container` makes it
  // a local container's shell instead: the same tab type, but the PTY runs
  // `docker exec -it` (see `open_local_docker_shell`) and the tab names the container.
  // `kubectlExec` is the same idea for a pod on a local cluster.
  const openLocalShellTab = useCallback(
    (
      cwd?: string,
      shell?: string,
      name?: string,
      distro?: string,
      entryId?: string,
      container?: string,
      kubectlExec?: K8sExecTarget,
    ): number => {
      const tabId = nextTabId++
      const newTab: TabInfo = {
        tabId,
        connectionId: undefined,
        connectionName: container ?? t('localTerminal'),
        host: 'localhost',
        status: 'connected',
        tabType: 'localShell',
        localShellCwd: cwd,
        // A container's shell is a POSIX one — `docker exec` lands in bash or sh — and
        // this is the field the terminal's line-editor heuristics read (clear vs cls,
        // Ctrl-A/E raw sequences). Left undefined it would fall back to the Windows
        // default and send `cls` inside a Linux container.
        localShellType: container || kubectlExec ? 'sh' : shell,
        // An explicit label wins (a debug shell names itself), then the container,
        // then the pod the exec entered.
        localShellName: container ?? name ?? (kubectlExec ? kubectlExec.pod : undefined),
        localShellDistro: distro,
        localShellEntryId: entryId,
        dockerContainer: container,
        kubectlExec,
      }
      setTabs((prev) => [...prev, newTab])
      const leafId = newLeafId()
      setSplitTrees((prev) => ({ ...prev, [tabId]: makeLeaf(leafId, tabId) }))
      setFocusedLeafByRoot((prev) => ({ ...prev, [tabId]: leafId }))
      setActiveTabId(tabId)
      return tabId
    },
    [newLeafId, t],
  )

  // Open a local shell as a NEW top-level tab (workspace).
  const handleOpenLocalTerminal = useCallback(
    (cwd?: string, shell?: string, name?: string, distro?: string, entryId?: string) => {
      return openLocalShellTab(cwd, shell, name, distro, entryId)
    },
    [openLocalShellTab],
  )

  // "Enter Shell" from the Docker group. The two hosts get there differently: a jump
  // host's container is a `docker exec -it …` typed into a new pane of that session
  // (persisted as `postConnectCmd`, so a reconnect re-sends it), while a local one is
  // its own PTY running the exec — there is no session terminal to type into.
  const handleEnterContainerShell = useCallback(
    (host: DockerHostRef, container: ContainerInfo) => {
      if (host.kind === 'local') {
        openLocalShellTab(undefined, undefined, undefined, undefined, undefined, container.name)
        return
      }
      if (focusedLeafTabId == null) return
      const activeTab = tabs.find((t) => t.tabId === focusedLeafTabId)
      if (!activeTab?.connectionId) return
      const conn = connections.find((c) => c.id === activeTab.connectionId)
      if (!conn) return
      openInSplit(conn, 'column', container.name)
    },
    [focusedLeafTabId, tabs, connections, openInSplit, openLocalShellTab],
  )

  // Pod shells whose image has none (distroless / scratch) land here after the probe
  // comes back empty; the dialog offers the `kubectl debug` route instead.
  const [noShellTarget, setNoShellTarget] = useState<K8sExecTarget | null>(null)

  // "Open shell" from the Kubernetes panel. The image decides which shell exists:
  // probe first (`/bin/sh`, then bash), and when neither does, offer an ephemeral
  // container instead of spawning a kubectl that can only fail. A jump host gets a
  // split pane with the line typed into it (persisted as `postConnectCmd`, so a
  // reconnect re-enters the pod); a local cluster gets a PTY of its own.
  const handleExecK8sPod = useCallback(
    async (target: K8sExecTarget) => {
      if (!k8sHost) return
      try {
        const shell = await k8sPodShell(k8sHost, target)
        if (!shell) {
          setNoShellTarget(target)
          return
        }
        const execTarget: K8sExecTarget = { ...target, shell }
        if (k8sHost.kind === 'local') {
          openLocalShellTab(
            undefined,
            'sh',
            target.pod,
            undefined,
            undefined,
            undefined,
            execTarget,
          )
          return
        }
        const activeTab =
          focusedLeafTabId != null ? tabs.find((t) => t.tabId === focusedLeafTabId) : null
        if (!activeTab?.connectionId) return
        const conn = connections.find((c) => c.id === activeTab.connectionId)
        if (!conn) return
        const cmd = await k8sPodExecCommand(execTarget, shell)
        openInSplit(conn, 'column', undefined, {
          postConnectCmd: `${cmd}\r`,
          commandLabel: target.container ? `${target.pod}:${target.container}` : target.pod,
          kubectlExec: execTarget,
        })
      } catch (e) {
        setToast({ kind: 'error', text: String(e) })
      }
    },
    [k8sHost, focusedLeafTabId, tabs, connections, openInSplit, openLocalShellTab],
  )

  // "Debug shell": an ephemeral container with its own shell, for images that have
  // none of their own. Same two host paths as the pod shell.
  const handleDebugK8sPod = useCallback(
    async (target: K8sExecTarget) => {
      if (!k8sHost) return
      const label = `${target.pod} (debug)`
      if (k8sHost.kind === 'local') {
        openLocalShellTab(undefined, 'sh', label, undefined, undefined, undefined, {
          ...target,
          debug: true,
        })
        return
      }
      const activeTab =
        focusedLeafTabId != null ? tabs.find((t) => t.tabId === focusedLeafTabId) : null
      if (!activeTab?.connectionId) return
      const conn = connections.find((c) => c.id === activeTab.connectionId)
      if (!conn) return
      try {
        const cmd = await k8sPodDebugCommand(target)
        openInSplit(conn, 'column', undefined, {
          postConnectCmd: `${cmd}\r`,
          commandLabel: label,
          kubectlExec: target,
        })
      } catch (e) {
        setToast({ kind: 'error', text: String(e) })
      }
    },
    [k8sHost, focusedLeafTabId, tabs, connections, openInSplit, openLocalShellTab],
  )

  // "Browse files" from the Kubernetes panel: the pod's own filesystem, read through
  // `kubectl exec` by the same Files panel that browses containers. Clicking the
  // already-open pod drops back to the session's filesystem.
  const handleBrowsePod = useCallback(
    (target: K8sExecTarget) => {
      if (!k8sHost) return
      const same =
        fileTarget?.kind === 'k8sPod' &&
        fileTarget.pod === target.pod &&
        fileTarget.namespace === target.namespace &&
        (fileTarget.container ?? null) === (target.container ?? null)
      if (same) {
        setFileTarget(null)
        setFileMode('ssh')
        return
      }
      setFileTarget({
        kind: 'k8sPod',
        host: k8sHost,
        context: target.context ?? null,
        namespace: target.namespace,
        pod: target.pod,
        container: target.container ?? null,
      })
      setFileMode('k8s')
      setToast({
        kind: 'info',
        text: t('k8sFilesOpened', { pod: target.pod, namespace: target.namespace }),
      })
    },
    [k8sHost, fileTarget, t],
  )

  // Right-click → split the current window; default (left-click) opens a new tab.
  const handleOpenSplit = useCallback(
    (conn: ConnectionConfig, direction: 'row' | 'column') => {
      openInSplit(conn, direction)
    },
    [openInSplit],
  )

  // Open a LOCAL shell as an embedded split pane inside the active workspace.
  const handleOpenLocalSplit = useCallback(
    (
      cwd: string | undefined,
      shell: string | undefined,
      direction: 'row' | 'column',
      name?: string,
      distro?: string,
      entryId?: string,
    ): number | null => {
      const rootId = workspaceAnchorIdRef.current
      if (rootId == null) return null
      // Same reason as `openInSplit`: the pane lands in the anchor workspace, so
      // select it or a file tab keeps covering the new shell.
      setActiveTabId(rootId)
      const tree = splitTreeRef.current
      const focus = focusedLeafIdRef.current
      const focusLeaf = focus ? findLeaf(tree, focus) : null
      const targetId = focusLeaf ? focus! : collectLeaves(tree)[0]?.id
      if (!targetId) return null
      const tabId = nextTabId++
      const newTab: TabInfo = {
        tabId,
        connectionId: undefined,
        connectionName: t('localTerminal'),
        host: 'localhost',
        status: 'connected',
        tabType: 'localShell',
        embedded: true,
        localShellCwd: cwd,
        localShellType: shell,
        localShellName: name,
        localShellDistro: distro,
        localShellEntryId: entryId,
      }
      setTabs((prev) => [...prev, newTab])
      const { tree: nt, newLeafId: nl } = splitLeaf(tree, targetId, tabId, direction, newLeafId)
      updateActiveTree(() => nt)
      if (nl) setFocusedLeafId(nl)
      return tabId
    },
    [t, newLeafId, updateActiveTree, setFocusedLeafId],
  )

  // Open settings as a tab (reuse if already open)
  const handleOpenSettings = useCallback(() => {
    const existing = tabs.find((t) => t.tabType === 'settings')
    if (existing) {
      setActiveTabId(existing.tabId)
      return
    }
    const tabId = nextTabId++
    const settingsTab: TabInfo = {
      tabId,
      connectionName: 'Settings',
      host: '',
      status: 'settings',
      tabType: 'settings',
    }
    setTabs((prev) => [...prev, settingsTab])
    setActiveTabId(tabId)
  }, [tabs])

  const [aiContextText, setAiContextText] = useState<string | null>(null)

  // Open the Settings tab on the AI section (used when AI is not configured).
  const handleOpenAiSettings = useCallback(() => {
    setSettingsActiveTab('ai')
    handleOpenSettings()
  }, [handleOpenSettings])

  // Open AI chat. The conversation shown here is the app-level one in the
  // inspector column — no terminal owns it, so the terminal stays visible while
  // it runs and it survives closing every tab. `contextText` (a terminal
  // selection offered by "Ask AI") is injected into that one global panel; the
  // per-pane dock keeps its own separate conversation and never consumes it.
  const handleOpenAiChat = useCallback(
    (contextText?: string) => {
      if (contextText) setAiContextText(contextText)
      updateLayout((l) => ({
        ...l,
        inspector: { ...l.inspector, visible: true, tab: 'ai' },
      }))
    },
    [updateLayout],
  )

  // Remove the editor buffers of the given sessions *and* their tab bar entries.
  // A `fileEditor` tab owns a tabId of its own — it is not in `sessionIds` — so
  // matching on the buffer key is what stops an orphan tab being left behind
  // pointing at a file that no longer exists. Returns the dropped keys so the
  // caller can tell whether it also has to move the selection.
  const dropSessionFiles = useCallback((sessionIds: number[]) => {
    const keys = new Set(
      editorTabsRef.current.filter((et) => sessionIds.includes(et.sshTabId)).map((et) => et.key),
    )
    if (keys.size === 0) return keys
    setEditorTabs((prev) => prev.filter((et) => !keys.has(et.key)))
    setTabs((prev) =>
      prev.filter((t) => !(t.tabType === 'fileEditor' && t.editorKey && keys.has(t.editorKey))),
    )
    return keys
  }, [])

  // Unpinning Home from the page's own switch or from the tab's ✕ has to say where
  // it comes back from. Settings → Appearance writes the same key without the hint:
  // there the switch is under the cursor already.
  const setHomePinned = useCallback(
    (on: boolean) => {
      applySettingChanges({ 'ui.alwaysShowHome': on }, 'user')
      if (!on) setToast({ kind: 'info', text: t('homeUnpinnedHint') })
    },
    [t],
  )

  const cancelAiForTabs = useCallback(
    async (ids: number[]) => {
      try {
        await Promise.all(ids.map((id) => aiConversationsRef.current[id]?.run?.cancel()))
        return true
      } catch (error) {
        setToast({ kind: 'error', text: `${t('aiFlowCloseBlocked')} ${String(error)}` })
        return false
      }
    },
    [t],
  )

  // Close a top-level tab (workspace): disconnect and remove its own session
  // plus every embedded session created by splitting inside it, and drop its
  // tree.
  const closeTab = useCallback(
    async (tabId: number, opts?: { force?: boolean }) => {
      const root = tabsRef.current.find((t) => t.tabId === tabId)
      if (!root) return
      // Closing the tab also cancels any pending auto-reconnect for it.
      resetAutoRetry(tabId)
      // An edited manifest tab asks before its draft is thrown away. `force` is
      // set by the confirm handler, and by session teardown — where the host is
      // already gone and there is nothing left to apply to.
      if (root.tabType === 'k8sYaml' && !opts?.force && k8sYamlDirtyRef.current[tabId]) {
        setPendingCloseK8sYaml(tabId)
        return
      }
      // Home owns no session to tear down; its ✕ unpins it and the pin effect
      // removes the entry.
      if (root.tabType === 'home') {
        setHomePinned(false)
        return
      }
      // Sessions belonging to this workspace: the root itself + any embedded ones
      // referenced by its tree.
      const tree = splitTreesRef.current[tabId]
      const sessionIds = tree
        ? collectLeaves(tree)
            .map((l) => l.tabId)
            .filter((x): x is number => x != null)
        : [tabId]
      // Ask-before-close guard: an accidental click must not silently discard the
      // open (possibly unsaved) files owned by the sessions this close tears down.
      // `force` is set by the confirm handler once the user has agreed.
      if (!opts?.force && confirmCloseWithFilesRef.current) {
        const files = editorTabsRef.current.filter((et) => sessionIds.includes(et.sshTabId))
        if (files.length > 0) {
          setPendingClose({
            kind: 'tab',
            rootId: tabId,
            label: root.connectionName,
            fileCount: files.length,
            dirtyKeys: files.filter((f) => f.isDirty).map((f) => f.key),
          })
          return
        }
      }
      if (!(await cancelAiForTabs(sessionIds))) return
      for (const sid of sessionIds) {
        const s = tabsRef.current.find((t) => t.tabId === sid)
        try {
          if (s && isSessionTab(s)) {
            if (s.tabType === 'localShell') await localClose(sid)
            else await disconnectSession(sid)
          }
        } catch (e) {
          console.error('Disconnect error:', e)
          setToast({
            kind: 'error',
            text: t('sessionDisconnectFailed', { err: String(e) }),
          })
        }
      }
      // Docker log views belong to the session they stream from. Their tab ids
      // are not leaves of the split tree, so `sessionIds` alone never collects
      // them and they would outlive the host as invisible, dangling tabs.
      const dockerLogIds = new Set(
        tabsRef.current
          .filter(
            (x) =>
              x.tabType === 'dockerLog' && x.jumpTabId != null && sessionIds.includes(x.jumpTabId),
          )
          .map((x) => x.tabId),
      )
      // Kubernetes tabs read through `kubectl` on their jump host. Closing that
      // session leaves them polling a dead handle, so they go with it — the same
      // rule Docker log tabs follow above.
      const k8sTabIds = new Set(
        tabsRef.current
          .filter(
            (x) =>
              K8S_TAB_TYPES.has(x.tabType) &&
              x.k8sHost?.kind === 'ssh' &&
              sessionIds.includes(x.k8sHost.jumpTabId),
          )
          .map((x) => x.tabId),
      )
      setSplitTrees((prev) => {
        const n = { ...prev }
        delete n[tabId]
        return n
      })
      setFocusedLeafByRoot((prev) => {
        const n = { ...prev }
        delete n[tabId]
        return n
      })
      // Clean up per-session view/editor state belonging to the closed sessions.
      setShellView((prev) => {
        const n = { ...prev }
        for (const sid of sessionIds) delete n[sid]
        for (const lid of dockerLogIds) delete n[lid]
        return n
      })
      // The editor buffers die with their session, and so do their tab bar entries.
      const dyingKeys = dropSessionFiles(sessionIds)
      setTabs((prev) =>
        prev.filter(
          (t) =>
            !sessionIds.includes(t.tabId) && !dockerLogIds.has(t.tabId) && !k8sTabIds.has(t.tabId),
        ),
      )
      setActiveTabId((prev) => {
        // `tabsRef.current` is still the pre-close list here, so "was the selected
        // tab removed" has to be answered from the sets above: the workspace
        // itself, one of its files, or a Kubernetes view on the closing host.
        const gone =
          prev == null ||
          prev === tabId ||
          (prev != null && k8sTabIds.has(prev)) ||
          tabsRef.current.some(
            (t) =>
              t.tabId === prev && t.tabType === 'fileEditor' && dyingKeys.has(t.editorKey ?? ''),
          )
        if (!gone) return prev
        const remaining = tabsRef.current.filter(
          (t) => isWorkspaceTab(t) && !sessionIds.includes(t.tabId),
        )
        return remaining.length ? remaining[0].tabId : null
      })
    },
    // `t` is resolved per call from the module-level language store, not per render.
    [dropSessionFiles, setHomePinned, cancelAiForTabs, resetAutoRetry],
  )

  // Select connection — always open a new tab
  const handleSelectConnection = useCallback(
    (conn: ConnectionConfig) => {
      openTab(conn)
    },
    [openTab],
  )

  // Open a remote file as a first-class editor tab (loads content on demand).
  // `target` identifies which remote filesystem the file lives on.
  const openInEditor = useCallback(async (target: TargetRef, path: string) => {
    const key = `${JSON.stringify(target)}:${path}`
    const ownerTabId =
      target.kind === 'session' ||
      target.kind === 'local' ||
      target.kind === 'wsl' ||
      target.kind === 'ftp'
        ? target.tabId
        : target.kind === 'dockerLocal' || target.kind === 'k8sPod'
          ? // A local container (or a pod on a local cluster) has no jump session to
            // name, but the Files panel it was opened from lives in a pane of some
            // session — that workspace owns the editor tab (close routing and the
            // pane header both key off this).
            (workspaceAnchorIdRef.current ?? 0)
          : target.jumpTabId
    setEditorTabs((prev) => {
      if (prev.some((t) => t.key === key)) return prev
      return [
        ...prev,
        {
          key,
          sshTabId: ownerTabId,
          targetRef: target,
          path,
          name: path.split('/').pop() || path,
          content: '',
          savedContent: '',
          isBinary: false,
          isTooLarge: false,
          isDirty: false,
          loading: true,
          size: 0,
          language: detectLanguage(path),
          encoding: 'utf-8',
          needsEncoding: false,
          lineEnding: 'LF' as const,
        },
      ]
    })
    // The tab bar entry is created (or focused) here rather than derived from
    // `editorTabs`, so the two lists stay in lockstep through the same close
    // paths instead of one silently outliving the other.
    const name = path.split('/').pop() || path
    const existing = tabsRef.current.find((t) => t.tabType === 'fileEditor' && t.editorKey === key)
    if (existing) {
      setTabs((prev) =>
        prev.map((t) => (t.tabId === existing.tabId ? { ...t, connectionName: name } : t)),
      )
      setActiveTabId(existing.tabId)
    } else {
      const tabId = nextTabId++
      setTabs((prev) => [
        ...prev,
        {
          tabId,
          connectionName: name,
          // `host` is what the tab bar tooltip and the window title read; for a
          // file the full path is the useful one.
          host: path,
          status: 'connected',
          tabType: 'fileEditor',
          editorKey: key,
        },
      ])
      setActiveTabId(tabId)
    }
    try {
      const fc = await fsReadFileContent(target, path, {
        maxSize: (typeof maxFileOpenSizeMB === 'number' ? maxFileOpenSizeMB : 5) * 1024 * 1024,
      })
      setEditorTabs((prev) =>
        prev.map((t) =>
          t.key === key
            ? {
                ...t,
                loading: false,
                content: fc.content,
                savedContent: fc.content,
                isBinary: fc.isBinary,
                isTooLarge: fc.isTooLarge,
                size: fc.size,
                encoding: fc.encoding,
                needsEncoding: fc.needsEncoding,
                hexBase64: fc.hexBase64,
                imageMime: fc.imageMime,
                // The name told us nothing (`deploy`, `unit.service`): the loaded
                // text may (shebang / modeline / markup). Only ever fills in a
                // language that is still the default — a manual pick is final.
                language:
                  t.language === 'plaintext' && !fc.isBinary && typeof fc.content === 'string'
                    ? detectLanguageForFile(t.path, fc.content)
                    : t.language,
                lineEnding: (typeof fc.content === 'string' && /\r\n/.test(fc.content)
                  ? 'CRLF'
                  : 'LF') as 'LF' | 'CRLF',
              }
            : t,
        ),
      )
    } catch (e) {
      setEditorTabs((prev) =>
        prev.map((t) => (t.key === key ? { ...t, loading: false, error: String(e) } : t)),
      )
    }
  }, [])

  // Close a file: the editor buffer and its tab bar entry go together, and the
  // selection falls back to the next file of the same session, then to the
  // session itself. Falling back to a *session* is what keeps the tab bar from
  // landing on a workspace the user never opened.
  const closeEditorTab = useCallback((key: string) => {
    const prev = editorTabsRef.current
    const closing = prev.find((t) => t.key === key)
    if (!closing) return
    const sshTabId = closing.sshTabId
    const sessionBefore = prev.filter((t) => t.sshTabId === sshTabId)
    const posInSession = sessionBefore.findIndex((t) => t.key === key)
    const sessionFiles = sessionBefore.filter((t) => t.key !== key)
    // The tab sliding into the freed slot (its right neighbour), else the last
    // remaining one; null once the session has no files left.
    const nextFile = sessionFiles.length
      ? sessionFiles[Math.min(posInSession, sessionFiles.length - 1)]
      : null

    setEditorTabs((tabs) => tabs.filter((t) => t.key !== key))
    setTabs((prev) => prev.filter((t) => !(t.tabType === 'fileEditor' && t.editorKey === key)))
    const closed = tabsRef.current.find((t) => t.tabType === 'fileEditor' && t.editorKey === key)
    if (closed && closed.tabId === activeTabIdRef.current) {
      // The list the updater above will produce, read from the ref rather than
      // computed inside it: a state updater has to stay pure, and this decides
      // which tab to select next.
      const rest = tabsRef.current.filter((t) => t !== closed)
      const nextFileTab = nextFile
        ? rest.find((t) => t.tabType === 'fileEditor' && t.editorKey === nextFile.key)
        : undefined
      const rootId = workspaceRootOf(splitTreesRef.current, rest, sshTabId)
      const fallback =
        nextFileTab ?? rest.find((t) => t.tabId === rootId) ?? rest.find((t) => isWorkspaceTab(t))
      setActiveTabId(fallback ? fallback.tabId : null)
    }
    // A floated copy of this file has to go with it — its body looks the buffer up
    // by key and would otherwise render an empty window.
    setFloatingItems((prev) => prev.filter((i) => !(i.kind === 'editor' && i.editorKey === key)))
  }, [])

  // Close an editor tab, first asking whether to save if it has unsaved changes.
  const requestCloseEditorTab = useCallback(
    (key: string) => {
      const target = editorTabsRef.current.find((t) => t.key === key)
      if (target && target.isDirty) {
        setPendingCloseEditorKey(key)
      } else {
        closeEditorTab(key)
      }
    },
    [closeEditorTab],
  )

  // Close a docker log view tab (it lives on the pane header like a file).
  // The DockerLogViewer unmount effect stops its own stream.
  const closeDockerLogTab = useCallback((tabId: number) => {
    const dl = tabsRef.current.find((t) => t.tabId === tabId)
    setTabs((prev) => prev.filter((t) => t.tabId !== tabId))
    if (dl?.jumpTabId != null) {
      setShellView((prev) => {
        if (prev[dl.jumpTabId!] !== `dockerlog:${tabId}`) return prev
        const next = { ...prev }
        delete next[dl.jumpTabId!]
        return next
      })
    }
  }, [])

  const fileTreeRef = useRef<FileTreeHandle>(null)

  const handleEditorContentChange = useCallback((key: string, content: string) => {
    setEditorTabs((prev) =>
      prev.map((t) => (t.key === key ? { ...t, content, isDirty: content !== t.savedContent } : t)),
    )
  }, [])

  // Resolve the remote filesystem a tab's file lives on (defaults to its session).
  const tabTarget = (t: EditorTab): TargetRef =>
    t.targetRef ?? { kind: 'session', tabId: t.sshTabId }

  const handleSaveEditorTab = useCallback(
    async (key: string): Promise<boolean> => {
      const target = editorTabs.find((t) => t.key === key)
      if (!target || target.isBinary || target.isTooLarge) return false
      // Clear the previous SAVE failure only — `error` is the open/read failure
      // that replaces the editing surface, and a retry must not touch it.
      setEditorTabs((prev) =>
        prev.map((t) => (t.key === key ? { ...t, saving: true, saveError: undefined } : t)),
      )
      try {
        await fsWriteFileContent(tabTarget(target), target.path, target.content, target.encoding)
        setEditorTabs((prev) =>
          prev.map((t) =>
            t.key === key
              ? {
                  ...t,
                  saving: false,
                  savedContent: t.content,
                  isDirty: false,
                  needsEncoding: false,
                  saveError: undefined,
                }
              : t,
          ),
        )
        // Refresh the saved file's own directory (partial refresh). The whole
        // tree used to be reloaded here — `refresh()` re-lists the current
        // directory *and* recursively re-lists every expanded one, so saving a
        // single file fired one `list_files` per expanded directory and made the
        // panel flash its loading state (BUGS.md B36).
        fileTreeRef.current?.refreshForFile(target.path)
        return true
      } catch (e) {
        // A save failure goes to `saveError`, NOT `error`: `error` swaps the
        // whole editing surface for the message, which is how a permission
        // denial used to make the user's text "disappear". The banner keeps the
        // editor (and the unsaved text) on screen.
        setEditorTabs((prev) =>
          prev.map((t) => (t.key === key ? { ...t, saving: false, saveError: String(e) } : t)),
        )
        return false
      }
    },
    [editorTabs],
  )

  /**
   * Reconcile the tab after a save that happened OUTSIDE the normal write path
   * (sudo wrote the bytes as root). A normal retry would still be refused by
   * the file's permissions, so the current content becomes the saved baseline.
   */
  const handleEditorSavedExternally = useCallback((key: string) => {
    setEditorTabs((prev) =>
      prev.map((t) =>
        t.key === key
          ? {
              ...t,
              saving: false,
              savedContent: t.content,
              isDirty: false,
              needsEncoding: false,
              saveError: undefined,
            }
          : t,
      ),
    )
    const target = editorTabsRef.current.find((t) => t.key === key)
    if (target) fileTreeRef.current?.refreshForFile(target.path)
  }, [])

  const confirmCloseSave = useCallback(async () => {
    const key = pendingCloseEditorKey
    setPendingCloseEditorKey(null)
    if (!key) return
    const ok = await handleSaveEditorTab(key)
    if (ok) closeEditorTab(key)
  }, [pendingCloseEditorKey, handleSaveEditorTab, closeEditorTab])

  const confirmCloseDiscard = useCallback(() => {
    const key = pendingCloseEditorKey
    setPendingCloseEditorKey(null)
    if (!key) return
    closeEditorTab(key)
  }, [pendingCloseEditorKey, closeEditorTab])

  const confirmCloseCancel = useCallback(() => {
    setPendingCloseEditorKey(null)
  }, [])

  const changeEditorTabLanguage = useCallback((key: string, language: string) => {
    setEditorTabs((prev) => prev.map((t) => (t.key === key ? { ...t, language } : t)))
  }, [])

  const changeEditorTabLineEnding = useCallback((key: string, lineEnding: 'LF' | 'CRLF') => {
    setEditorTabs((prev) => prev.map((t) => (t.key === key ? { ...t, lineEnding } : t)))
  }, [])

  const changeEditorTabEncoding = useCallback(
    async (key: string, encoding: string) => {
      const target = editorTabs.find((t) => t.key === key)
      if (!target) return
      if (target?.isDirty) {
        const ok = window.confirm(
          'Switching encoding will reload the file and discard unsaved changes. Continue?',
        )
        if (!ok) return
      }
      try {
        const fc = await fsReadFileContent(tabTarget(target), target.path, {
          encoding,
          maxSize: (typeof maxFileOpenSizeMB === 'number' ? maxFileOpenSizeMB : 5) * 1024 * 1024,
        })
        if (fc.isBinary || fc.isTooLarge) return
        setEditorTabs((prev) =>
          prev.map((t) =>
            t.key === key
              ? {
                  ...t,
                  content: fc.content,
                  savedContent: fc.content,
                  isDirty: false,
                  encoding: fc.encoding,
                  needsEncoding: fc.needsEncoding,
                  error: undefined,
                }
              : t,
          ),
        )
      } catch {
        // encoding not supported by server; keep current tab state
      }
    },
    [editorTabs],
  )

  // Reconnect a disconnected tab
  const handleReconnect = useCallback(
    (tabId: number) => {
      // A manual attempt starts a fresh backoff.
      resetAutoRetry(tabId)
      setTabs((prev) =>
        prev.map((t) =>
          t.tabId === tabId ? { ...t, status: 'connecting', errorMessage: undefined } : t,
        ),
      )
      setReconnectKeys((prev) => ({ ...prev, [tabId]: (prev[tabId] || 0) + 1 }))
      // Return keyboard focus to the terminal so the user can start typing right
      // after the reconnect completes (the underlying xterm instance is preserved
      // across reconnects, so focusing it is always valid).
      requestAnimationFrame(() => focusTerminal(tabId))
    },
    [resetAutoRetry],
  )

  // Sync handleReconnect to ref for keyboard listener
  useEffect(() => {
    handleReconnectRef.current = handleReconnect
  }, [handleReconnect])

  // Save selected text as a command snippet, then open the floating command
  // list so the user immediately sees the new entry.
  const handleAddCommandSnippet = useCallback(
    (text: string) => {
      const trimmed = text.trim()
      if (trimmed.length === 0) return
      saveCommandSnippet({
        id: `snip-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        command: trimmed,
        alias: null,
        favorite: false,
        hidden: false,
        sortOrder: 0,
        connectionId: activeSnippetConnectionId,
        groupName: null,
        description: null,
        params: [],
        options: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })
        // Bump only once the row is actually persisted: reloading before the
        // write lands would re-read the list without the new snippet.
        .then(() => setCommandListReloadKey((k) => k + 1))
        .catch((e) => console.error('save_command_snippet failed:', e))
      setCommandListOpen(true)
    },
    [activeSnippetConnectionId],
  )

  // Send a command snippet's text into the currently focused terminal WITHOUT
  // executing it (no trailing newline), then return focus to the terminal.
  // Multi-line snippets go through the SAME paste pipeline as a Ctrl+V (guard /
  // bracketed-paste / quoted-insert + line continuation), so the block is
  // inserted into the edit buffer and the user presses Enter to run it as one
  // command — exactly like pasting. A single-line snippet layered on top of a
  // partial command keeps the legacy ` && ` join to continue the pipeline.
  // `focusedLeafTabId` is the pane the user last clicked (the root workspace tab
  // when not split), not necessarily `activeTabId`.
  const handleSendSnippetToTerminal = useCallback(
    (command: string) => {
      const tabId = focusedLeafTabId
      const tab = tabId != null ? tabs.find((t) => t.tabId === tabId) : undefined
      if (!tab || tabId == null) return
      const isMultiLine = /\r\n|\r|\n/.test(command)
      const existing = getTerminalInputText(tabId)
      if (isMultiLine || existing.trim().length === 0) {
        // Insert like a paste: continuation + quoted-insert for POSIX shells,
        // bracketed paste when the shell enabled it, or the guard dialog for a
        // multi-line non-bracketed paste (same flow as Ctrl+V).
        pasteToTerminal(tabId, command)
      } else {
        // Single-line snippet on top of a partially-typed command: continue the
        // pipeline with `&&` (legacy behaviour). This bypasses `onData`, so the
        // terminal's "awaiting echo" gate must be raised explicitly — otherwise
        // the stream highlighter runs the shell's echo through its tokenizer and
        // holds its trailing token back (issue #26).
        markInputEcho(tabId)
        const joined = ` && ${command}`
        const isLocal = tab.tabType === 'localShell'
        const send = isLocal ? localSendInput : sendInput
        send(tabId, joined).catch((e) => console.error('send snippet failed:', e))
      }
      focusTerminal(tabId)
    },
    [tabs, focusedLeafTabId],
  )

  // Compute tab display label (number tabs sharing the same connection)
  const getTabLabel = useCallback(
    (tab: TabInfo): string => {
      if (tab.tabType === 'home') return t('tabHome')
      if (tab.tabType === 'settings') return t('tabSettings')
      if (tab.tabType === 'dockerLog') return tab.containerName ?? t('logs')
      if (tab.tabType === 'k8sLog') return t('k8sLogTab', { name: tab.k8sRef?.name ?? '' })
      if (tab.tabType === 'k8sYaml') return t('k8sYamlTab', { name: tab.k8sRef?.name ?? '' })
      if (tab.tabType === 'k8sHelmValues')
        return t('k8sHelmValuesTab', { name: tab.k8sHelm?.release ?? '' })
      if (tab.tabType === 'k8sHelmHistory')
        return t('k8sHelmHistoryTab', { name: tab.k8sHelm?.release ?? '' })
      if (tab.commandLabel) return tab.commandLabel
      if (tab.tabType === 'localShell')
        return tab.localShellName || tab.localShellCwd || t('localTerminal')
      if (tab.dockerContainer) return tab.dockerContainer
      if (!tab.connectionId) return tab.connectionName
      const siblings = tabs.filter(
        (t) => t.tabType === 'terminal' && !t.embedded && t.connectionId === tab.connectionId,
      )
      if (siblings.length <= 1) return tab.connectionName
      const idx = siblings.findIndex((t) => t.tabId === tab.tabId)
      return `${tab.connectionName} (${idx + 1})`
    },
    // `t` is live from the module-level language store; only the tab list matters.
    [tabs],
  )

  // Push the tray menu's dynamic half — the open sessions and the recent items
  // — after any change. The menu is native, so it cannot read React state; the
  // captions travel with the rows, which is also how a language switch reaches
  // it. `t` changes identity with the language, so it is the dependency that
  // rebuilds the captions.
  useEffect(() => {
    const trayTabs: TrayTabEntry[] = tabs
      .filter((tab) => !tab.embedded && tab.tabType !== 'home')
      .map((tab) => ({
        tabId: tab.tabId,
        label: getTabLabel(tab),
        active: tab.tabId === activeTabId,
      }))

    const connectionsById = new Map(connections.map((conn) => [conn.id, conn]))
    const localsById = new Map(localTerminals.map((entry) => [entry.id, entry]))
    // A row whose connection was deleted (or lives in another workspace)
    // resolves to nothing and drops out, exactly like the welcome card — so
    // the cap applies to rows that can actually be shown, not to raw rows.
    const trayRecents = recentConnections
      .flatMap((row): TrayRecentEntry[] => {
        if (row.connectionId.startsWith(LOCAL_RECENT_PREFIX)) {
          const entryId = row.connectionId.slice(LOCAL_RECENT_PREFIX.length)
          if (entryId === DEFAULT_LOCAL_ENTRY_ID) {
            return [{ id: row.connectionId, label: t('openLocalShell') }]
          }
          const entry = localsById.get(entryId)
          return entry ? [{ id: row.connectionId, label: entry.name }] : []
        }
        const conn = connectionsById.get(row.connectionId)
        return conn ? [{ id: conn.id, label: conn.name }] : []
      })
      .slice(0, TRAY_RECENT_LIMIT)

    const labels: TrayMenuLabels = {
      show: t('trayShow'),
      hide: t('trayHide'),
      hideTray: t('trayHideTray'),
      quit: t('trayQuit'),
      sessions: t('traySessions'),
      recent: t('trayRecent'),
      noSessions: t('trayNoSessions'),
      noRecent: t('trayNoRecent'),
    }
    void syncTrayMenu(trayTabs, trayRecents, labels).catch((err) => {
      console.error('Failed to sync the tray menu:', err)
    })
  }, [tabs, activeTabId, connections, localTerminals, recentConnections, getTabLabel, t])

  // Push the window-close behaviour, the tray visibility and the console
  // clipboard sync switch to the backend on mount and on every settings change.
  // Rust owns the CloseRequested handler, the icon and the VNC / SPICE sessions,
  // and cannot read localStorage, so AppState is its only source of truth; each
  // reads it at use time, so a toggle takes effect without a restart. Re-pushing
  // on any setting change is cheap and keeps the two sides in sync if the AI
  // bridge or the tray menu writes the same keys.
  useEffect(() => {
    const push = () => {
      void setCloseToTray(readWindowCloseAction() === 'hide').catch((err) => {
        console.error('Failed to push the close-to-tray setting:', err)
      })
      void setTrayVisible(readShowTray()).catch((err) => {
        console.error('Failed to push the tray visibility setting:', err)
      })
      void setConsoleClipboardSync(readConsoleClipboardSync()).catch((err) => {
        console.error('Failed to push the console clipboard sync setting:', err)
      })
      void setConsoleClipboardDirection('in', readConsoleClipboardIn()).catch((err) => {
        console.error('Failed to push the console clipboard direction (in):', err)
      })
      void setConsoleClipboardDirection('out', readConsoleClipboardOut()).catch((err) => {
        console.error('Failed to push the console clipboard direction (out):', err)
      })
    }
    push()
    return subscribeAppSettings(push)
  }, [])

  /**
   * Names the terminal a file was opened from. `EditorTab.sshTabId` is the owner
   * session, and for a split pane that is the pane's own shell — so this names the
   * exact terminal whose Files panel produced the open, not merely its connection.
   * A file opened from a non-session target (docker container, WSL distro, jump
   * remote) actually lives on that target's filesystem, so the target's own label
   * is used — `targetLabel` is the same dispatch the Files panel header uses, which
   * is the only way two same-named files behind one host tell each other apart.
   * Null once that session is closed: the file stays open, there is just nothing
   * left to point at.
   */
  const describeFileOrigin = useCallback(
    (sshTabId: number, targetRef?: TargetRef): string | null => {
      const src = tabs.find((t) => t.tabId === sshTabId)
      const srcLabel = src
        ? (() => {
            const label = getTabLabel(src)
            // Two connections can share a display name (`prod-web-01` on two hosts), and
            // the tab label disambiguates those only among *open* siblings.
            return src.host && src.host !== label ? `${label} · ${src.host}` : label
          })()
        : null

      if (
        targetRef &&
        targetRef.kind !== 'session' &&
        targetRef.kind !== 'local' &&
        targetRef.kind !== 'ftp'
      ) {
        const target = targetLabel(targetRef)
        // A jump-host container (and a pod on a remote cluster) is reached *through*
        // the session, so keep the terminal as context — "prod → docker:nginx", the
        // same shape the Files panel header uses. Everything else (local container,
        // WSL, jump remote) already names its own filesystem.
        const throughSession =
          targetRef.kind === 'docker' ||
          (targetRef.kind === 'k8sPod' && targetRef.host.kind === 'ssh')
        return throughSession && srcLabel ? `${srcLabel} → ${target}` : target
      }

      return srcLabel
    },
    [tabs, getTabLabel],
  )

  // What used to be an emoji prefix on the label. Text and icon are separate now so
  // the same value can feed a window title (text only) and the tab strip (both),
  // and so the glyphs stop rendering as colour pictures at a size where the shell
  // flavours are indistinguishable.
  const getTabIcon = useCallback((tab: TabInfo): IconName => {
    if (tab.tabType === 'home') return 'home'
    if (tab.tabType === 'settings') return 'settings'
    if (tab.tabType === 'fileEditor') return 'file'
    if (tab.tabType === 'dockerLog') return 'clipboard'
    if (tab.tabType === 'k8sLog') return 'clipboard'
    if (tab.tabType === 'k8sYaml') return 'file'
    if (tab.tabType === 'k8sHelmValues') return 'file'
    if (tab.tabType === 'k8sHelmHistory') return 'history'
    // A pod's exec shell is named after the pod; the boxes glyph keeps it distinct
    // from the connection tabs it split away from.
    if (tab.kubectlExec) return 'boxes'
    // Checked before the shell flavour: a local container's shell is a `localShell` tab,
    // and what distinguishes it from a plain one is the container it exec'd into.
    if (tab.dockerContainer) return 'container'
    if (tab.tabType === 'localShell') return shellIconName(tab.localShellType ?? '')
    return 'terminal'
  }, [])

  // Duplicate tab via right-click menu
  const duplicateTab = useCallback(
    (tab: TabInfo, fromPane?: boolean) => {
      setTabContextMenu(null)
      // Split-pane tab (an embedded session, or a pane right-click on the root
      // tab which itself has no `embedded` flag) → clone it as a new split pane
      // inside the active workspace instead of a new top-level tab.
      if (tab.embedded || fromPane) {
        if (tab.tabType === 'localShell') {
          handleOpenLocalSplit(
            tab.localShellCwd,
            tab.localShellType,
            'row',
            tab.localShellName,
            tab.localShellDistro,
            tab.localShellEntryId,
          )
          return
        }
        if (tab.tabType === 'terminal' && tab.connectionId) {
          const conn = cachedConnections.find((c) => c.id === tab.connectionId)
          if (conn) openInSplit(conn, 'row', tab.dockerContainer)
        }
        return
      }
      if (tab.tabType === 'localShell') {
        openLocalShellTab(
          tab.localShellCwd,
          tab.localShellType,
          tab.localShellName,
          tab.localShellDistro,
          tab.localShellEntryId,
        )
        return
      }
      if (tab.tabType !== 'terminal' || !tab.connectionId) return
      const conn = cachedConnections.find((c) => c.id === tab.connectionId)
      if (conn) openTab(conn)
    },
    [openTab, openInSplit, handleOpenLocalSplit],
  )

  // Right-click → "Open in File Manager" for a local shell tab. Uses the live cwd
  // (follows `cd`) when available, otherwise the startup directory.
  const openLocalShellDir = useCallback(
    async (tab: TabInfo) => {
      setTabContextMenu(null)
      const dir = cwdByTab[tab.tabId] ?? tab.localShellCwd
      if (!dir) return
      try {
        await open(toNativeWinPath(dir))
      } catch (e) {
        console.error('Failed to open directory in file manager:', e)
        setToast({ kind: 'error', text: String(e) })
      }
    },
    [cwdByTab, setToast],
  )

  // Right-click → "Open in File Manager" for a local terminal entry in the
  // sidebar connection list: opens the entry's configured directory.
  const handleOpenLocalDir = useCallback(
    async (entry: LocalTerminalEntry) => {
      if (!entry.cwd) return
      try {
        await open(toNativeWinPath(entry.cwd))
      } catch (e) {
        console.error('Failed to open local terminal directory:', e)
        setToast({ kind: 'error', text: String(e) })
      }
    },
    [setToast],
  )

  // Close a single pane within a workspace. Only that pane's session is
  // disconnected/removed; the workspace (top tab) stays open as long as at
  // least one pane remains. The workspace is keyed by its top-tab id (rootId)
  // and is never re-keyed on pane close, so surviving terminals are never
  // remounted or reconnected. When the closed pane is the workspace's own
  // (identity) session but other panes remain, we keep the rootId tab as the
  // workspace entry (marking it disconnected) and just drop its leaf, rather
  // than tearing down the whole workspace. Only when the last pane is closed
  // does the whole workspace close.
  const closePane = useCallback(
    async (leafId: string, opts?: { force?: boolean }) => {
      const disconnectTab = async (id: number) => {
        const tab = tabsRef.current.find((t) => t.tabId === id)
        if (!tab || !isSessionTab(tab)) return
        try {
          if (tab.tabType === 'localShell') await localClose(id)
          else await disconnectSession(id)
        } catch (e) {
          console.error('Disconnect error:', e)
          setToast({
            kind: 'error',
            text: t('sessionDisconnectFailed', { err: String(e) }),
          })
        }
      }
      // Find which workspace contains this leaf.
      let rootId: number | null = null
      let closedTabId: number | null = null
      for (const [rid, t] of Object.entries(splitTreesRef.current)) {
        const leaf = findLeaf(t, leafId)
        if (leaf) {
          rootId = Number(rid)
          closedTabId = leaf.tabId ?? null
          break
        }
      }
      if (rootId == null) return
      const prevTree = splitTreesRef.current[rootId]
      const removed = removeLeafById(prevTree, leafId, newLeafId)
      const isLastPane =
        !removed || collectLeaves(pruneEmptyLeaves(removed, newLeafId)).length === 0
      // Ask-before-close guard: closing this pane discards the open files of its
      // session — or, when it is the last pane, of the whole workspace (the close
      // then falls through to `closeTab`). Confirm first unless already agreed.
      if (!opts?.force && confirmCloseWithFilesRef.current) {
        const ids = isLastPane
          ? collectLeaves(prevTree)
              .map((l) => l.tabId)
              .filter((x): x is number => x != null)
          : closedTabId != null
            ? [closedTabId]
            : []
        const files = editorTabsRef.current.filter((et) => ids.includes(et.sshTabId))
        if (files.length > 0) {
          const rootTab = tabsRef.current.find((t) => t.tabId === rootId)
          setPendingClose({
            kind: 'pane',
            leafId,
            rootId,
            label: rootTab?.connectionName ?? '',
            fileCount: files.length,
            dirtyKeys: files.filter((f) => f.isDirty).map((f) => f.key),
          })
          return
        }
      }
      if (!removed) {
        // The closed pane was the last one in the workspace -> close it fully.
        closeTab(rootId, { force: true })
        return
      }
      const nt = pruneEmptyLeaves(removed, newLeafId)
      const remainingLeaves = collectLeaves(nt)
      if (remainingLeaves.length === 0) {
        closeTab(rootId, { force: true })
        return
      }
      // Tear down only the closed session's tab.
      if (closedTabId != null) {
        if (!(await cancelAiForTabs([closedTabId]))) return
        // Docker log tabs stream from this session; their ids are not leaf ids,
        // so they must be removed alongside the host or they linger invisible.
        const closedDockerLogIds = tabsRef.current
          .filter(
            (t) => t.tabType === 'dockerLog' && t.jumpTabId != null && t.jumpTabId === closedTabId,
          )
          .map((t) => t.tabId)
        // Kubernetes views read through this session's kubectl; they cannot run
        // once the pane is gone.
        const closedK8sIds = tabsRef.current
          .filter(
            (t) =>
              K8S_TAB_TYPES.has(t.tabType) &&
              t.k8sHost?.kind === 'ssh' &&
              t.k8sHost.jumpTabId === closedTabId,
          )
          .map((t) => t.tabId)
        const goneIds = [...closedDockerLogIds, ...closedK8sIds]
        if (closedTabId === rootId) {
          // The workspace's identity pane closed, but others remain. Keep the
          // rootId tab as the workspace entry (now disconnected) so the top tab
          // bar stays valid; do not remove it.
          await disconnectTab(rootId)
          setTabs((prev) =>
            prev
              .filter((t) => !goneIds.includes(t.tabId))
              .map((t) => (t.tabId === rootId ? { ...t, status: 'disconnected' } : t)),
          )
        } else {
          await disconnectTab(closedTabId)
          setTabs((prev) =>
            prev.filter((t) => t.tabId !== closedTabId && !goneIds.includes(t.tabId)),
          )
        }
        setShellView((prev) => {
          const n = { ...prev }
          delete n[closedTabId]
          for (const lid of closedDockerLogIds) delete n[lid]
          return n
        })
        // The session took its open files — and their tab bar entries — with it,
        // whether the workspace entry survived as disconnected or not.
        const dropped = dropSessionFiles([closedTabId])
        if (
          dropped.size > 0 &&
          tabsRef.current.some(
            (t) =>
              t.tabId === activeTabIdRef.current &&
              t.tabType === 'fileEditor' &&
              dropped.has(t.editorKey ?? ''),
          )
        ) {
          // The selection was on a file that no longer exists; land on the
          // workspace the pane came out of rather than a dangling tabId.
          setActiveTabId(rootId)
        }
      }
      // Update the tree (functional updater composes correctly with rapid calls).
      setSplitTrees((prev) => {
        const tree = prev[rootId]
        if (!tree) return prev
        const r = removeLeafById(tree, leafId, newLeafId)
        if (!r) return prev
        return { ...prev, [rootId!]: pruneEmptyLeaves(r, newLeafId) }
      })
      // Keep focus on a still-present pane.
      setFocusedLeafByRoot((prev) => {
        const next: Record<number, string> = { ...prev }
        const f = next[rootId!]
        next[rootId!] =
          f && findLeaf(nt, f) ? f : (remainingLeaves[remainingLeaves.length - 1]?.id ?? '')
        return next
      })
    },
    // `t` is read live from the module-level language store at call time.
    [newLeafId, closeTab, dropSessionFiles, cancelAiForTabs],
  )

  // ---- Ask-before-close confirm handlers ------------------------------------
  /** Run the close the user just approved (bypasses the guard). */
  const performPendingClose = useCallback(
    (req: PendingTerminalClose) => {
      if (req.kind === 'pane' && req.leafId) closePane(req.leafId, { force: true })
      else void closeTab(req.rootId, { force: true })
    },
    [closePane, closeTab],
  )

  /** Discard the open files (without saving) and close. */
  const confirmPendingCloseDiscard = useCallback(() => {
    const req = pendingClose
    setPendingClose(null)
    if (req) performPendingClose(req)
  }, [pendingClose, performPendingClose])

  /** Save every dirty file first, then close. Aborts (no close) if a save fails,
   *  so an edit the backend rejected is never silently lost. */
  const confirmPendingCloseSave = useCallback(async () => {
    const req = pendingClose
    setPendingClose(null)
    if (!req) return
    for (const key of req.dirtyKeys) {
      const ok = await handleSaveEditorTab(key)
      if (!ok) return
    }
    performPendingClose(req)
  }, [pendingClose, handleSaveEditorTab, performPendingClose])

  const cancelPendingClose = useCallback(() => setPendingClose(null), [])

  // ===== Floating (pop-out) panes =====
  // Floated panes are removed from the split-tree layout (their leaf is pruned)
  // and re-rendered as draggable, top-most overlays inside the same window. The
  // underlying session keeps running; closing the overlay restores the exact
  // previous tree so the pane returns to its spot.
  const [floatingItems, setFloatingItems] = useState<FloatingItem[]>([])
  const floatingItemsRef = useRef(floatingItems)
  floatingItemsRef.current = floatingItems
  // floatId -> { rootId, tree, shellView } snapshot taken when the pane was
  // floated. `shellView` is captured so a floated docker-log / editor overlay
  // can be restored when the floating window closes (and reset meanwhile so
  // other panes don't render the overlay).
  // `tree` is null for overlay floats (file editor / docker log): the leaf is
  // kept in the split tree so the shell below stays mounted and usable, and
  // only the overlay is popped out — closing the float restores shellView.
  const floatRestoreRef = useRef<
    Record<string, { rootId: number; tree: SplitNode | null; shellView?: string }>
  >({})
  const floatingZRef = useRef(1000)

  const floatPane = useCallback(
    async (leafId: string, force?: { kind?: 'dockerLog'; dockerLogTabId?: number }) => {
      // Locate the leaf + its workspace root.
      let rootId: number | null = null
      let leaf: SplitLeaf | null = null
      for (const [rid, tree] of Object.entries(splitTreesRef.current)) {
        const l = findLeaf(tree, leafId)
        if (l) {
          rootId = Number(rid)
          leaf = l
          break
        }
      }
      if (rootId == null || !leaf || leaf.tabId == null) return
      const tabId = leaf.tabId
      const tab = tabsRef.current.find((t) => t.tabId === tabId)
      if (!tab) return
      const floatId = `float-${leafId}`
      if (floatingItemsRef.current.some((i) => i.floatId === floatId)) return

      // Decide what the pane is currently showing. Note: the docker log view is
      // an overlay on top of a connection's terminal leaf, so the leaf's tabId
      // is the *connection* tabId, not the dockerLog tabId. An explicit `force`
      // (from the log tab's own float button) takes precedence over the
      // inferred view. Files are not here: an open file floats through
      // `floatEditor`, which detaches a tab rather than a pane.
      const sv = getShellView(tabId)
      let kind: FloatingKind = force?.kind ?? 'terminal'
      let dockerLogTabId: number | undefined = force?.dockerLogTabId
      let title = getTabLabel(tab)
      if (force?.kind) {
        if (force.kind === 'dockerLog' && force.dockerLogTabId != null) {
          const dl = dockerLogTabsRef.current.find((d) => d.tabId === force.dockerLogTabId)
          if (dl) title = `${t('dockerLogs')}: ${dl.containerName ?? force.dockerLogTabId}`
        }
      } else if (sv.startsWith('dockerlog:')) {
        const dlId = Number(sv.slice('dockerlog:'.length))
        const dl = dockerLogTabsRef.current.find((d) => d.tabId === dlId)
        // The log view is shown on the pane whose session owns it; `jumpTabId`
        // points at the workspace root tab while the leaf may be an embedded
        // split tab, so accept the match when sv says this leaf shows it.
        if (dl && dl.jumpTabId === tabId) {
          kind = 'dockerLog'
          dockerLogTabId = dl.tabId
          title = `${t('dockerLogs')}: ${dl.containerName ?? dlId}`
        }
      }

      // Snapshot the tree so we can restore the pane exactly on close. When the
      // floated pane was showing the docker log, `shellView` is reset to the
      // terminal so the workspace underneath doesn't keep rendering that overlay
      // — it is restored to the log when the floating window closes.
      let restoreShellView: string | undefined
      if (kind === 'dockerLog') {
        // Prefer the docker log's own view key (works even when floated via the
        // tab's explicit float button and shellView points elsewhere).
        restoreShellView =
          sv.startsWith('dockerlog:') && sv === `dockerlog:${dockerLogTabId}`
            ? sv
            : `dockerlog:${dockerLogTabId}`
      }

      // A docker-log float lifts the overlay off a terminal leaf. Keep the leaf
      // in the split tree so the shell below stays mounted and usable — only the
      // overlay moves to the floating window.
      if (kind === 'dockerLog') {
        floatRestoreRef.current[floatId] = { rootId, tree: null, shellView: restoreShellView }
        setShellViewFor(tabId, 'terminal')
      } else {
        // Terminal float: a real OS window now owns this session.
        //
        // Order matters. The screen is serialized while this window still has the
        // terminal, then the window is opened, and only then is the leaf pruned —
        // pruning unmounts the terminal, and output is *polled* per session, so
        // this window must stop reading it exactly when the float window starts.
        // The float window cannot read this window's React state, and it needs more
        // than the session id: which kind of shell this is, and the connection
        // fields that make its "Reconnect" able to re-open the same host.
        const floatTab = tabsRef.current.find((t) => t.tabId === tabId)
        const floatConn = floatTab?.connectionId
          ? cachedConnections.find((c) => c.id === floatTab.connectionId)
          : undefined
        await putFloatContext(tabId, {
          title,
          tabType: floatTab?.tabType ?? 'terminal',
          host: floatConn?.host,
          connectConfig: floatConn ? connectConfigOf(floatConn) : undefined,
          isLocal: floatTab?.tabType === 'localShell',
          isSerial: floatTab?.tabType === 'serial',
          isTelnet: floatTab?.tabType === 'telnet',
          isBmc: floatTab?.tabType === 'bmc',
          dockerContainer: floatTab?.dockerContainer ?? null,
          kubectlExec: floatTab?.kubectlExec ?? undefined,
          localCwd: floatTab?.localShellCwd,
          localShellType: floatTab?.localShellType,
          localDistro: floatTab?.localShellDistro,
          consoleConfig: floatConn,
        }).catch(() => {})
        const screen = serializeTerminal(tabId)
        if (screen) await putFloatScrollback(tabId, screen).catch(() => {})
        try {
          await openTerminalFloatWindow(floatId, tabId, title, { width: 760, height: 460 })
        } catch {
          // No window, no float: leave the pane exactly where it is rather than
          // stranding the session in a window that never opened.
          return
        }
        // Snapshot the tree, prune the leaf (session is NOT torn down), and clear
        // the pane's focus.
        floatRestoreRef.current[floatId] = { rootId, tree: splitTreesRef.current[rootId] }
        setSplitTrees((prev) => {
          const tree = prev[rootId]
          if (!tree) return prev
          const r = removeLeafById(tree, leafId, newLeafId)
          if (!r) {
            // The floated leaf was the root's only leaf — removeLeafById
            // returns null (no node left). Replace the tree with an empty
            // placeholder so the original pane disappears (otherwise the
            // terminal stays mounted AND the floating copy renders → two live
            // instances, input echoes).
            return { ...prev, [rootId]: makeLeaf(newLeafId()) }
          }
          return { ...prev, [rootId]: pruneEmptyLeaves(r, newLeafId) }
        })
        setFocusedLeafByRoot((prev) => {
          const next = { ...prev }
          if (next[rootId] === leafId) delete next[rootId]
          return next
        })
      }

      const z = ++floatingZRef.current
      setFloatingItems((prev) => [
        ...prev,
        {
          floatId,
          kind,
          tabId,
          dockerLogTabId,
          title,
          x: 120,
          y: 90,
          w: 640,
          h: 420,
          z,
          // A terminal float lives in its own OS window: tracked here so the pane
          // can be restored and cleaned up, but not rendered inside this one.
          os: kind === 'terminal',
        },
      ])
    },
    // `t` is live from the module-level language store at call time.
    [newLeafId, getTabLabel],
  )

  // Pop a file editor out of the main area. There is no pane to detach here —
  // the editor is a tab, not a split leaf — so nothing is snapshotted: closing
  // the window *is* docking it back, because the tab is still selected and its
  // overlay reappears.
  const floatEditor = useCallback((editorKey: string) => {
    const et = editorTabsRef.current.find((e) => e.key === editorKey)
    if (!et) return
    const floatId = `float-editor-${editorKey}`
    if (floatingItemsRef.current.some((i) => i.floatId === floatId)) return
    const z = ++floatingZRef.current
    setFloatingItems((prev) => [
      ...prev,
      {
        floatId,
        kind: 'editor',
        tabId: et.sshTabId,
        editorKey,
        title: et.name,
        x: 160,
        y: 110,
        w: 720,
        h: 480,
        z,
      },
    ])
    // Hand the main area back to the session the file came from, so popping the
    // editor out reveals a terminal rather than an empty frame. The owner can be
    // an embedded pane, which the bar cannot select — that resolves to its root.
    const cur = tabsRef.current.find((t) => t.tabId === activeTabIdRef.current)
    if (cur?.tabType === 'fileEditor' && cur.editorKey === editorKey) {
      const rootId = workspaceRootOf(splitTreesRef.current, tabsRef.current, et.sshTabId)
      setActiveTabId(rootId)
    }
  }, [])

  const closeFloating = useCallback((floatId: string) => {
    const item = floatingItemsRef.current.find((i) => i.floatId === floatId)
    const snap = floatRestoreRef.current[floatId]
    if (snap) {
      const { rootId, tree, shellView } = snap
      // Only terminal floats detached the leaf from the split tree; overlay
      // floats (file editor / docker log) left the tree untouched, so there is
      // nothing to restore there.
      if (tree) {
        setSplitTrees((prev) => ({ ...prev, [rootId]: tree }))
        const leafId = floatId.replace('float-', '')
        setFocusedLeafByRoot((prev) => ({ ...prev, [rootId]: leafId }))
      }
      // Restore the overlay (docker log / file editor) that the floated pane
      // was showing before it was popped out.
      if (shellView !== undefined && item && item.tabId != null) {
        setShellViewFor(item.tabId, shellView)
      }
      delete floatRestoreRef.current[floatId]
    }
    // Closing an editor float docks it back: its tab is selected again, so the
    // main area takes the editor that the float was showing.
    if (item?.kind === 'editor') {
      const fileTab = tabsRef.current.find(
        (t) => t.tabType === 'fileEditor' && t.editorKey === item.editorKey,
      )
      if (fileTab) setActiveTabId(fileTab.tabId)
    }
    setFloatingItems((prev) => prev.filter((i) => i.floatId !== floatId))
  }, [])

  // A float window reports its own destruction. Take the session's screen back
  // first (the window left it in the backend), then restore the pane where it came
  // from — same path as closing an in-window overlay.
  useEffect(() => {
    let disposed = false
    let unlisten: (() => void) | undefined
    void onFloatWindowClosed(({ label, tabId: closedTabId }) => {
      void (async () => {
        if (closedTabId != null) {
          const screen = await takeFloatScrollback(closedTabId).catch(() => null)
          if (screen) seedScrollback(closedTabId, screen)
        }
        closeFloating(label)
      })()
    }).then((fn) => {
      if (disposed) fn()
      else unlisten = fn
    })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [closeFloating])

  // A popped-out pane's terminal lives in the float window, so *it* hears the shell
  // disconnect. Mirror that onto the tab: the pane, its title and the status bar in
  // this window would otherwise keep claiming "connected".
  useEffect(() => {
    let disposed = false
    let unlisten: (() => void) | undefined
    void listen<{ tabId: number; status: string; errorMessage?: string }>(
      'float-window-status',
      (e) => {
        const { tabId: statusTabId, status, errorMessage } = e.payload
        setTabs((prev) =>
          prev.map((tab) =>
            tab.tabId === statusTabId
              ? { ...tab, status: status as TabInfo['status'], errorMessage }
              : tab,
          ),
        )
      },
    ).then((fn) => {
      if (disposed) fn()
      else unlisten = fn
    })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [])

  // Drop a floating window whose subject is gone — its session closed, or its
  // file buffer was removed. The pre-float snapshot is discarded rather than
  // restored: the pane it pointed at is gone too.
  useEffect(() => {
    if (floatingItems.length === 0) return
    const liveSessions = new Set(
      tabs
        .filter((t) => t.tabType !== 'fileEditor' && t.tabType !== 'dockerLog')
        .map((t) => t.tabId),
    )
    const liveFiles = new Set(editorTabs.map((e) => e.key))
    // Inlined rather than using `dockerLogTabs` (derived further down the file).
    const liveLogs = new Set(
      tabs.filter((t) => t.tabType === 'dockerLog' && t.embedded).map((t) => t.tabId),
    )
    const dead = floatingItems.filter((i) => {
      if (i.tabId != null && !liveSessions.has(i.tabId)) return true
      if (i.kind === 'editor') return !liveFiles.has(i.editorKey ?? '')
      if (i.kind === 'dockerLog') return i.dockerLogTabId == null || !liveLogs.has(i.dockerLogTabId)
      return false
    })
    if (dead.length === 0) return
    for (const i of dead) {
      delete floatRestoreRef.current[i.floatId]
      // An OS-window float outlives this list: close it, or it would keep polling
      // a session that no longer exists.
      if (i.os) void closeFloatWindow(i.floatId).catch(() => {})
    }
    const deadIds = new Set(dead.map((i) => i.floatId))
    setFloatingItems((prev) => prev.filter((i) => !deadIds.has(i.floatId)))
  }, [tabs, editorTabs, floatingItems])

  const bringFloatingToFront = useCallback((floatId: string) => {
    const z = ++floatingZRef.current
    setFloatingItems((prev) => prev.map((i) => (i.floatId === floatId ? { ...i, z } : i)))
  }, [])

  const moveFloating = useCallback((floatId: string, x: number, y: number) => {
    setFloatingItems((prev) => prev.map((i) => (i.floatId === floatId ? { ...i, x, y } : i)))
  }, [])

  const resizeFloating = useCallback((floatId: string, w: number, h: number) => {
    setFloatingItems((prev) => prev.map((i) => (i.floatId === floatId ? { ...i, w, h } : i)))
  }, [])

  // ---- The inspector's float / dock pair (P3-5) ----
  // Hiding the column ends its float too: reopening should land in the row the
  // user left, not in a window at last session's coordinates.
  const hideInspector = useCallback(() => {
    setInspectorFloat(null)
    updateLayout((l) => ({ ...l, inspector: { ...l.inspector, visible: false } }))
  }, [updateLayout])

  const toggleInspectorFloat = useCallback(() => {
    if (inspectorFloat) {
      setInspectorFloat(null)
      return
    }
    // Open along the edge the column was hugging, so popping out reads as the same
    // object moving rather than something new appearing. Half the window by
    // default — the point of the float is the width the column cannot offer.
    const w = Math.max(520, Math.min(760, Math.round(window.innerWidth * 0.5)))
    const h = Math.max(360, window.innerHeight - 150)
    const x = layout.inspector.side === 'left' ? 48 : Math.max(48, window.innerWidth - w - 48)
    setInspectorFloat({ x, y: 88, w, h, z: ++floatingZRef.current })
  }, [inspectorFloat, layout.inspector.side])

  const dockInspectorSide = useCallback(
    (side: DockSide) => {
      // "Which edge" only means something to a docked column, so this also ends
      // the float.
      setInspectorFloat(null)
      updateLayout((l) => ({ ...l, inspector: { ...l.inspector, side } }))
    },
    [updateLayout],
  )

  const focusInspectorFloat = useCallback(() => {
    // Read outside the updater: a state updater must stay pure, and bumping a
    // shared counter is a side effect.
    const z = ++floatingZRef.current
    setInspectorFloat((prev) => (prev ? { ...prev, z } : prev))
  }, [])

  const moveInspectorFloat = useCallback((x: number, y: number) => {
    setInspectorFloat((prev) => (prev ? { ...prev, x, y } : prev))
  }, [])

  const resizeInspectorFloat = useCallback((w: number, h: number) => {
    setInspectorFloat((prev) => (prev ? { ...prev, w, h } : prev))
  }, [])

  // Tab-bar click: switch the active workspace. Because each workspace renders
  // inside its own always-mounted container, switching only toggles visibility —
  // no portal moves, so sessions are preserved (no reconnect). The focused pane
  // is reset to the workspace's first pane.
  const handleTabClick = useCallback((tabId: number) => {
    setActiveTabId(tabId)
    // Only a workspace switch moves the focus. A file / Settings tab has no pane
    // to focus, and clearing it would also drop the target that "send to
    // terminal" and the AI binding read.
    const tab = tabsRef.current.find((t) => t.tabId === tabId)
    if (!isWorkspaceTab(tab)) return
    const tree = splitTreesRef.current[tabId]
    if (tree) {
      const leaves = collectLeaves(tree)
      setFocusedLeafId(leaves.length ? leaves[0].id : null)
    } else {
      setFocusedLeafId(null)
    }
  }, [])

  // Tray menu clicks. The backend already brought the window forward; all that
  // is left is the switch — the two actions that change how the app can be
  // reached (Quit, hide the tray icon) ask first. A session closed while the
  // menu was open resolves to nothing and is ignored — the menu is rebuilt
  // right after, without it.
  useEffect(() => {
    let unlisten: (() => void) | null = null
    let live = true
    void listen<{
      kind: 'tab' | 'recent' | 'quit' | 'hide-tray'
      tabId?: number
      id?: string
    }>('tray-action', (event) => {
      const payload = event.payload
      if (payload.kind === 'quit') {
        setTrayQuitConfirm(true)
        return
      }
      if (payload.kind === 'hide-tray') {
        // Nothing has been hidden yet: the backend waits for the confirmed
        // setting, whose push (`set_tray_visible(false)`) removes the icon.
        setTrayHideConfirm(true)
        return
      }
      if (payload.kind === 'tab') {
        if (payload.tabId === undefined) return
        if (!tabsRef.current.some((tab) => tab.tabId === payload.tabId)) return
        handleTabClick(payload.tabId)
        return
      }
      if (payload.kind !== 'recent' || !payload.id) return
      const id = payload.id
      if (id.startsWith(LOCAL_RECENT_PREFIX)) {
        const entryId = id.slice(LOCAL_RECENT_PREFIX.length)
        if (entryId === DEFAULT_LOCAL_ENTRY_ID) {
          handleOpenLocalTerminal()
          return
        }
        const entry = localTerminalsRef.current.find((e) => e.id === entryId)
        if (entry) {
          handleOpenLocalTerminal(entry.cwd, entry.shell, entry.name, entry.distro, entry.id)
        }
        return
      }
      const conn = connectionsRef.current.find((c) => c.id === id)
      if (conn) handleSelectConnection(conn)
    })
      .then((un) => {
        if (live) unlisten = un
        else un()
      })
      .catch(() => {})
    return () => {
      live = false
      unlisten?.()
    }
  }, [handleTabClick, handleOpenLocalTerminal, handleSelectConnection])

  // Tab drag to reorder
  const handleTabDragStart = useCallback((e: React.DragEvent, index: number) => {
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('text/plain', String(index))
    tabDragRef.current = index
    setTabDragIndex(index)
  }, [])

  const handleTabDragOver = useCallback((e: React.DragEvent, index: number) => {
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    if (tabDragRef.current !== null && tabDragRef.current !== index) {
      setTabDragIndex(index)
    }
  }, [])

  const handleTabDragEnd = useCallback(() => {
    tabDragRef.current = null
    setTabDragIndex(null)
  }, [])

  const handleTabDrop = useCallback((e: React.DragEvent, targetIndex: number) => {
    e.preventDefault()
    const sourceIndex = tabDragRef.current
    tabDragRef.current = null
    setTabDragIndex(null)
    if (sourceIndex === null || sourceIndex === targetIndex) return
    setTabs((prev) => {
      const nonEmbedded = prev.filter((t) => !t.embedded)
      const embedded = prev.filter((t) => t.embedded)
      if (
        sourceIndex < 0 ||
        sourceIndex >= nonEmbedded.length ||
        targetIndex < 0 ||
        targetIndex >= nonEmbedded.length
      )
        return prev
      const [moved] = nonEmbedded.splice(sourceIndex, 1)
      nonEmbedded.splice(targetIndex, 0, moved)
      // A pinned Home entry is not part of the order the user is dragging into:
      // it goes back to the front whatever the drop was.
      const pinned = nonEmbedded.filter((t) => t.tabType === 'home')
      const rest = nonEmbedded.filter((t) => t.tabType !== 'home')
      return [...pinned, ...rest, ...embedded]
    })
  }, [])

  // Vertical wheel over the tab strip scrolls it horizontally — the strip is the
  // only horizontal scroller in the titlebar.
  const handleTabWheel = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
    const el = e.currentTarget
    if (el.scrollWidth <= el.clientWidth) return
    const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY
    if (delta !== 0) el.scrollLeft += delta
  }, [])

  // Drag a split divider to resize two adjacent panes.
  const handleSplitDividerMouseDown = useCallback(
    (e: React.MouseEvent, branch: SplitBranch, index: number) => {
      e.preventDefault()
      e.stopPropagation()
      // The divider lives directly inside the workspace container now (no
      // intermediate .term-split wrapper), so measure the workspace box.
      const el = e.currentTarget as HTMLElement
      const splitEl = el.closest('.term-workspace') as HTMLElement | null
      if (!splitEl) return
      const rect = splitEl.getBoundingClientRect()
      const isRow = branch.dir === 'row'
      const total = isRow ? rect.width : rect.height
      if (total <= 0) return
      const startPos = isRow ? e.clientX : e.clientY
      const sizeA = branch.sizes[index - 1]
      const sizeB = branch.sizes[index]
      const startSum = sizeA + sizeB
      const onMove = (ev: MouseEvent) => {
        const pos = isRow ? ev.clientX : ev.clientY
        const delta = ((pos - startPos) / total) * startSum
        let na = sizeA + delta
        let nb = sizeB - delta
        const min = 0.05
        na = Math.max(min, Math.min(startSum - min, na))
        nb = startSum - na
        updateActiveTree((t) => adjustSiblingSizes(t, branch.id, index - 1, index, na, nb))
      }
      const onUp = () => {
        document.removeEventListener('mousemove', onMove)
        document.removeEventListener('mouseup', onUp)
        document.body.classList.remove('resizing-h', 'resizing-v')
        el.classList.remove('dragging')
        document.body.style.userSelect = ''
        try {
          getCurrentWindow().setResizable(true)
        } catch {
          /* ignore */
        }
      }
      document.body.classList.add(isRow ? 'resizing-h' : 'resizing-v')
      el.classList.add('dragging')
      document.body.style.userSelect = 'none'
      document.addEventListener('mousemove', onMove)
      document.addEventListener('mouseup', onUp)
      try {
        getCurrentWindow().setResizable(false)
      } catch {
        /* ignore — internal resize must still work even if window lock fails */
      }
    },
    [],
  )

  // Split the active session into a new side-by-side pane (Ctrl+\): open the
  // same connection again as an embedded pane within the current workspace.
  const handleSplitTerminal = useCallback(() => {
    const rootId = workspaceAnchorIdRef.current
    if (rootId == null) return
    const focus = focusedLeafIdRef.current
    const tree = splitTreeRef.current
    const leaf = focus ? findLeaf(tree, focus) : collectLeaves(tree)[0]
    const sessId = leaf?.tabId
    const sess = sessId != null ? tabsRef.current.find((t) => t.tabId === sessId) : null
    if (!sess || sess.tabType !== 'terminal' || !sess.connectionId) return
    const conn = cachedConnections.find((c) => c.id === sess.connectionId)
    if (conn) openInSplit(conn, 'row')
  }, [openInSplit])

  const toggleMinimalMode = useCallback(() => {
    setMinimalMode((prev) => !prev)
  }, [])

  // Fullscreen follows the mode only when the setting asks for it. Clearing it
  // on every exit (whatever the setting says now) keeps a window from being
  // stranded fullscreen after the user has turned the option off mid-session.
  // The ref skips the initial render: mounting the app must not touch the
  // window's fullscreen state.
  const minimalPrevRef = useRef(false)
  useEffect(() => {
    if (minimalPrevRef.current === minimalMode) return
    minimalPrevRef.current = minimalMode
    const win = getCurrentWindow()
    if (minimalMode && readSetting('ui.minimalFullscreen')?.value === true) {
      setMinimalFullscreen(true)
      void win.setFullscreen(true)
      return
    }
    setMinimalFullscreen(false)
    void win.setFullscreen(false)
  }, [minimalMode])

  // Every app-level combination key, read from the shortcut table. This one
  // listener replaces the six that used to spell their combos out inline
  // (Settings → Shortcuts now edits them):
  //   Ctrl+K            command palette
  //   Ctrl+Shift+P      floating command list
  //   Ctrl+Shift+H      this pane's command history
  //   Ctrl+Shift+F      dual-pane file view — and the drawer, since a transfer
  //                     you cannot see the queue for is only half a transfer
  //   Ctrl+B / Ctrl+Alt+B      sidebar: visibility / side
  //   Ctrl+J / Ctrl+Alt+J      panel: visibility / bottom <-> right
  //   Ctrl+Alt+I        inspector column
  //   Ctrl+Shift+Z      minimal mode (hide every panel, keep the terminal)
  //   Ctrl+\            split the active session
  // Keys that live inside a view — the terminal's completion and scrollback, the
  // editor's save, an overlay's dismiss — are matched where that view has focus
  // instead, so a global listener cannot take them away from the shell.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const action = actionForEvent(e)
      if (!action) return
      switch (action) {
        case 'togglePalette':
          e.preventDefault()
          setPaletteOpen((prev) => !prev)
          return
        case 'toggleCommandList':
          e.preventDefault()
          setCommandListOpen((prev) => !prev)
          return
        case 'toggleCommandHistory':
          // Only the pane with focus has a history to show. Plain ↑/↓ are
          // deliberately not bound anywhere: they belong to the shell's own
          // recall (readline / PSReadLine / cmd).
          if (!focusedLeafTabId) return
          e.preventDefault()
          setHistoryOpenLeaf((prev) => (prev === focusedLeafId ? null : focusedLeafId))
          return
        case 'openDualFilePanel':
          e.preventDefault()
          openDualPane()
          return
        case 'toggleSidebar':
          e.preventDefault()
          updateLayout((l) => ({ ...l, sidebar: { ...l.sidebar, visible: !l.sidebar.visible } }))
          return
        case 'flipSidebarSide':
          e.preventDefault()
          updateLayout((l) => ({
            ...l,
            sidebar: { ...l.sidebar, side: l.sidebar.side === 'left' ? 'right' : 'left' },
          }))
          return
        case 'toggleBottomPanel':
          e.preventDefault()
          // Hidden by the status-bar toggle: the shortcut is the "open it" verb,
          // so it brings the drawer back expanded rather than collapsing a strip
          // nobody can see.
          updateLayout((l) => ({
            ...l,
            bottomPanel: l.bottomPanel.shown
              ? { ...l.bottomPanel, visible: !l.bottomPanel.visible }
              : { ...l.bottomPanel, shown: true, visible: true },
          }))
          return
        case 'flipPanelPosition':
          e.preventDefault()
          updateLayout((l) => ({
            ...l,
            bottomPanel: {
              ...l.bottomPanel,
              pos: l.bottomPanel.pos === 'bottom' ? 'right' : 'bottom',
            },
          }))
          return
        case 'toggleInspector':
          e.preventDefault()
          // Clearing the float is right on both branches: closing the column must
          // end it, and opening one is only possible from a state with no float.
          setInspectorFloat(null)
          updateLayout((l) => ({
            ...l,
            inspector: { ...l.inspector, visible: !l.inspector.visible },
          }))
          return
        case 'toggleMinimalMode':
          e.preventDefault()
          toggleMinimalMode()
          return
        case 'splitTerminal':
          e.preventDefault()
          handleSplitTerminal()
          return
        default:
          return
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [
    updateLayout,
    openDualPane,
    handleSplitTerminal,
    toggleMinimalMode,
    focusedLeafId,
    focusedLeafTabId,
  ])

  // Handle connection changes (reload list)

  const handleConnectionChange = useCallback(() => {
    loadConnections()
  }, [])

  // Load saved local terminal entries and their declared groups
  const reloadLocalTerminals = useCallback(() => {
    getLocalTerminals()
      .then(setLocalTerminals)
      .catch((err: unknown) => console.error('getLocalTerminals', err))
    listLocalTerminalGroups()
      .then(setLocalTerminalGroups)
      .catch((err: unknown) => console.error('listLocalTerminalGroups', err))
  }, [])

  // Set the focused terminal's startup directory (triggered from the file
  // panel). SSH targets update their connection; WSL targets update the saved
  // local-terminal entry they were opened from. `.`/"" mean home, which clears
  // the startup directory (SSH: no startup dir; WSL: `$HOME` by default).
  const handleSetStartupDir = useCallback(
    async (dir: string) => {
      const ftabId = focusedLeafTabId ?? 0
      const ftab = tabs.find((t) => t.tabId === ftabId)
      const isHome = dir === '.' || dir === ''
      const dirLabel = isHome ? '~ (home)' : dir
      const nextDir = isHome ? '' : dir
      // WSL local shell → persist onto its sidebar entry (its `cwd`).
      if (ftab?.tabType === 'localShell' && isWslShell(ftab.localShellType)) {
        const entryId = ftab.localShellEntryId
        if (!entryId || entryId === '__default__') {
          setToast({ kind: 'error', text: t('startupDirNeedsSavedEntry') })
          return
        }
        try {
          const current = await getLocalTerminals()
          await saveLocalTerminals(
            current.map((e) => (e.id === entryId ? { ...e, cwd: nextDir } : e)),
          )
          reloadLocalTerminals()
          // Reflect it on the live tab so a later duplicate/remount uses it.
          setTabs((prev) =>
            prev.map((t) => (t.tabId === ftab.tabId ? { ...t, localShellCwd: nextDir } : t)),
          )
          setToast({ kind: 'success', text: t('startupDirSet', { dir: dirLabel }) })
        } catch (err) {
          setToast({ kind: 'error', text: t('startupDirFailed', { err: errorText(err) }) })
        }
        return
      }
      const conn = ftab?.connectionId
        ? connections.find((c) => c.id === ftab.connectionId)
        : undefined
      if (!conn) return
      try {
        await saveConnection({ ...conn, startupDir: nextDir || undefined })
        setToast({ kind: 'success', text: t('startupDirSet', { dir: dirLabel }) })
        loadConnections()
      } catch (err) {
        setToast({ kind: 'error', text: t('startupDirFailed', { err: errorText(err) }) })
      }
    },
    [focusedLeafTabId, tabs, connections, setToast, t, reloadLocalTerminals],
  )

  // Workspace handlers
  const handleWorkspaceSwitch = useCallback(
    async (workspaceId: string) => {
      try {
        await switchWorkspace(workspaceId)
        setActiveWorkspaceId(workspaceId)
        loadConnections()
        // Local terminals are workspace-scoped too — the sidebar's 本地 section
        // must follow the switch instead of showing the previous workspace's.
        reloadLocalTerminals()
      } catch (err) {
        console.error('Failed to switch workspace:', err)
        toastErrorOnce(t('workspaceSwitchFailed', { err: errorText(err) }))
      }
    },
    [toastErrorOnce, t, reloadLocalTerminals],
  )

  const handleWorkspaceCreate = useCallback(
    async (name: string) => {
      try {
        await createWorkspace(name)
        loadWorkspaceData()
        loadConnections()
      } catch (err) {
        console.error('Failed to create workspace:', err)
        toastErrorOnce(t('workspaceCreateFailed', { err: errorText(err) }))
      }
    },
    [toastErrorOnce, t],
  )

  const handleWorkspaceDelete = useCallback(
    async (workspaceId: string) => {
      try {
        await deleteWorkspace(workspaceId)
        loadWorkspaceData()
        loadConnections()
      } catch (err) {
        console.error('Failed to delete workspace:', err)
        toastErrorOnce(t('workspaceDeleteFailed', { err: errorText(err) }))
      }
    },
    [toastErrorOnce, t],
  )

  const handleWorkspaceRename = useCallback(
    async (workspaceId: string, name: string) => {
      try {
        await renameWorkspace(workspaceId, name)
        loadWorkspaceData()
      } catch (err) {
        console.error('Failed to rename workspace:', err)
        toastErrorOnce(t('workspaceRenameFailed', { err: errorText(err) }))
      }
    },
    [toastErrorOnce, t],
  )

  // Sidebar drag-to-resize
  const handleDividerMouseDown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault()
      e.stopPropagation()
      isDragging.current = true
      const win = getCurrentWindow()
      win.setResizable(false).catch(() => {})

      // Delta-based, not absolute: the divider no longer sits at the window
      // edge (the rail occupies the left of it), so `clientX` at the divider is
      // already `rail + width` — the first mousemove used to jump the panel
      // right by the rail's width.
      const side = layout.sidebar.side
      const startX = e.clientX
      const startWidth = layout.sidebar.width
      const handleMouseMove = (ev: MouseEvent) => {
        if (!isDragging.current) return
        const delta = ev.clientX - startX
        const newWidth = side === 'right' ? startWidth - delta : startWidth + delta
        updateLayout((l) => ({
          ...l,
          // No artificial min/max: the width may go as small or as wide as the
          // window itself, and the drag is the user's call.
          sidebar: { ...l.sidebar, width: Math.max(0, Math.min(window.innerWidth, newWidth)) },
        }))
      }

      const handleMouseUp = () => {
        isDragging.current = false
        document.removeEventListener('mousemove', handleMouseMove)
        document.removeEventListener('mouseup', handleMouseUp)
        document.body.classList.remove('resize-h')
        document.body.style.userSelect = ''
        win.setResizable(true).catch(() => {})
      }

      document.body.classList.add('resize-h')
      document.body.style.userSelect = 'none'
      document.addEventListener('mousemove', handleMouseMove)
      document.addEventListener('mouseup', handleMouseUp)
    },
    // `updateLayout` is a stable wrapper around `setLayout`; layout persistence is
    // a separate debounced effect, so it does not belong in this dependency list.
    [layout.sidebar.side, layout.sidebar.width],
  )

  // v8 removed the dividers between sidebar sections — the rail shows one section
  // at a time, so there is nothing to split. The two drag handlers they drove
  // (`handleVDividerMouseDown` / `handleSectionDividerMouseDown`) went with them
  // rather than being left as dead code.

  // Bottom panel resize when docked to the bottom (horizontal divider -> height).
  const handleBottomDividerMouseDown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault()
      const win = getCurrentWindow()
      win.setResizable(false).catch(() => {})
      const isDragging = panelDragRef
      isDragging.current = true
      const startY = e.clientY
      const startSize = layout.bottomPanel.size ?? DEFAULT_DRAWER_HEIGHT
      const handleMouseMove = (ev: MouseEvent) => {
        if (!isDragging.current) return
        const delta = startY - ev.clientY
        const newSize = Math.max(120, Math.min(800, startSize + delta))
        updateLayout((l) => ({
          ...l,
          bottomPanel: {
            ...l.bottomPanel,
            size: newSize,
          },
        }))
      }
      const handleMouseUp = () => {
        isDragging.current = false
        document.removeEventListener('mousemove', handleMouseMove)
        document.removeEventListener('mouseup', handleMouseUp)
        document.body.classList.remove('resize-v')
        document.body.style.userSelect = ''
        win.setResizable(true).catch(() => {})
      }
      document.body.classList.add('resize-v')
      document.body.style.userSelect = 'none'
      document.addEventListener('mousemove', handleMouseMove)
      document.addEventListener('mouseup', handleMouseUp)
    },
    // `updateLayout` is stable; persistence runs in its own debounced effect.
    [layout.bottomPanel.size],
  )

  // Bottom panel resize when docked to the right (vertical divider -> width).
  const handlePanelDividerMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    const win = getCurrentWindow()
    win.setResizable(false).catch(() => {})
    const isDragging = panelDragRef
    isDragging.current = true
    const handleMouseMove = (ev: MouseEvent) => {
      if (!isDragging.current) return
      const newWidth = window.innerWidth - ev.clientX
      updateLayout((l) => ({
        ...l,
        bottomPanel: {
          ...l.bottomPanel,
          size: Math.max(180, Math.min(700, newWidth)),
        },
      }))
    }
    const handleMouseUp = () => {
      isDragging.current = false
      document.removeEventListener('mousemove', handleMouseMove)
      document.removeEventListener('mouseup', handleMouseUp)
      document.body.classList.remove('resize-col')
      document.body.style.userSelect = ''
      win.setResizable(true).catch(() => {})
    }
    document.body.classList.add('resize-col')
    document.body.style.userSelect = 'none'
    document.addEventListener('mousemove', handleMouseMove)
    document.addEventListener('mouseup', handleMouseUp)
    // `updateLayout` is stable; persistence runs in its own debounced effect.
  }, [])

  // Inspector column drag-to-resize. The grab zone is a child of the column, so
  // its parent's rect is the thing being resized, and the column's *far* edge is
  // the one that stays put. Measuring that from the element instead of from the
  // window fixes two cases at once: a sidebar docked on the same side (the old
  // `window.innerWidth` overshot by its width) and a column docked at the left,
  // which has to grow the other way.
  const handleInspectorResizeMouseDown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault()
      const column = e.currentTarget.parentElement
      if (!column) return
      const rect = column.getBoundingClientRect()
      const fixedEdge = layout.inspector.side === 'right' ? rect.right : rect.left
      const win = getCurrentWindow()
      win.setResizable(false).catch(() => {})
      const handleMouseMove = (ev: MouseEvent) => {
        const delta =
          layout.inspector.side === 'right' ? fixedEdge - ev.clientX : ev.clientX - fixedEdge
        updateLayout((l) => ({
          ...l,
          // Same freedom as the sidebar: only the window bounds the column.
          inspector: { ...l.inspector, width: Math.max(0, Math.min(window.innerWidth, delta)) },
        }))
      }
      const handleMouseUp = () => {
        document.removeEventListener('mousemove', handleMouseMove)
        document.removeEventListener('mouseup', handleMouseUp)
        // Its own class, not `resize-h`: that one is the sidebar's seam, and the
        // seam highlights key off it — sharing it lit the sidebar's divider
        // whenever this drag was in flight.
        document.body.classList.remove('resize-inspector')
        document.body.style.userSelect = ''
        win.setResizable(true).catch(() => {})
      }
      document.body.classList.add('resize-inspector')
      document.body.style.userSelect = 'none'
      document.addEventListener('mousemove', handleMouseMove)
      document.addEventListener('mouseup', handleMouseUp)
    },
    [layout.inspector.side, updateLayout],
  )

  // ---- Editor host ----
  // One `FileEditor` wiring, two hosts: the docked overlay that covers the main
  // area, and the floating window. Both show the file `key` names; switching
  // file means switching tab, since the tab bar is the only tab strip now.
  const renderEditorHost = (key: string | null, onFloat?: () => void) => (
    <FileEditor
      tabs={editorTabs}
      activeKey={key}
      onContentChange={handleEditorContentChange}
      onSave={handleSaveEditorTab}
      onChangeLanguage={changeEditorTabLanguage}
      onChangeEncoding={changeEditorTabEncoding}
      onChangeLineEnding={changeEditorTabLineEnding}
      onFloat={onFloat}
      describeOrigin={describeFileOrigin}
      onSudoSaved={handleEditorSavedExternally}
    />
  )

  // ---- Log viewer host ----
  // One `DockerLogViewer` wiring, three hosts: a pane's surface, a floating window,
  // and the main area when the log is a tab-bar entry (no pane existed). The
  // `key` travels with the element, which is what keeps B35 fixed — see the pane
  // site below for why switching `dockerlog:<A>` to `dockerlog:<B>` must remount.
  const renderLogHost = (dl: TabInfo) => (
    <DockerLogViewer
      key={dl.tabId}
      tabId={dl.tabId}
      host={dl.dockerHost ?? { kind: 'ssh', jumpTabId: dl.jumpTabId! }}
      containerName={dl.containerName!}
      containerImage={dl.containerImage}
      defaultWordWrap={dockerWordWrap}
      defaultFollow={dockerFollow}
      maxLines={dockerMaxLines}
      onAskAi={(text) => handleOpenAiChat(text)}
    />
  )

  // ---- Floating pane content ----
  // Renders the same content a floated pane would show, hosted inside the
  // FloatingWindow overlay. Reuses the exact component wiring used inside a
  // normal pane so behaviour is identical.
  const renderFloatingContent = (item: FloatingItem) => {
    const tab = tabs.find((t) => t.tabId === item.tabId)
    if (!tab) return null
    if (item.kind === 'editor' && item.editorKey) {
      const et = editorTabs.find((e) => e.key === item.editorKey)
      if (!et) return null
      // No `onFloat`: this editor already *is* the floating window.
      return renderEditorHost(item.editorKey)
    }
    if (item.kind === 'dockerLog') {
      const dl = dockerLogTabs.find((d) => d.tabId === item.dockerLogTabId)
      if (!dl) return null
      return renderLogHost(dl)
    }
    // terminal / docker shell panes are handled by terminalPortals (the same
    // mounted TerminalComponent is re-routed into the floating window's body),
    // so they are intentionally not rendered here.
    return null
  }
  // ---- Split-tree render helpers ----
  // Map every session to the leaf that shows it, across ALL workspaces (leaf
  // ids are globally unique). Used by terminalPortals to route each terminal
  // into its own workspace's pane body — every workspace container stays mounted
  // (just hidden), so sessions never remount or reconnect.
  const allTabToLeaf = useMemo(() => {
    const m = new Map<number, string>()
    for (const root of tabs) {
      if (!isWorkspaceTab(root)) continue
      const tree = splitTrees[root.tabId]
      if (tree) {
        buildTabToLeaf(tree).forEach((v, k) => m.set(k, v))
      } else {
        // Mirror the fallback leaf `terminalContent` renders below. Without it
        // the pane is drawn but its portal has no destination, so the body
        // paints nothing — on the transparent window that shows the desktop —
        // and the session unmounts, taking its connection down with it.
        m.set(root.tabId, `leaf-${root.tabId}`)
      }
    }
    return m
  }, [tabs, splitTrees])
  tabToLeafRef.current = allTabToLeaf
  const activeTerminalTab = tabs.find((t) => t.tabId === activeTabId)
  // Which tab the device-index card describes. While Settings is open the active
  // tab *is* the settings tab, so reading the active tab there would always answer
  // "no device" at exactly the moment the user is looking for the number — the card
  // has to remember the terminal it was opened from.
  const [indexSubjectTabId, setIndexSubjectTabId] = useState<number | null>(null)
  useEffect(() => {
    const tab = tabs.find((t) => t.tabId === activeTabId)
    if (
      tab &&
      tab.tabType !== 'settings' &&
      tab.tabType !== 'fileEditor' &&
      tab.tabType !== 'k8sLog' &&
      tab.tabType !== 'k8sYaml' &&
      tab.tabType !== 'home'
    ) {
      setIndexSubjectTabId(tab.tabId)
    }
  }, [tabs, activeTabId])
  const indexSubjectTab = tabs.find((t) => t.tabId === indexSubjectTabId)
  const hostIndexCount = indexSubjectTab?.device
    ? (hostIndexByDevice[indexSubjectTab.device.fingerprint]?.length ?? 0)
    : 0

  // What the settings card says about that tab. Three states, because "no device
  // yet", "device with no index" and "indexed" need different next actions.
  const hostIndexSummary = !indexSubjectTab?.device
    ? t('hostIndexNoDevice')
    : hostIndexCount > 0
      ? t('hostIndexCount', { count: String(hostIndexCount) })
      : t('hostIndexNone')

  const settingsActive = activeTerminalTab?.tabType === 'settings'
  const homeActive = activeTerminalTab?.tabType === 'home'
  const settingsOverlayRef = useRef<HTMLDivElement>(null)

  // Refresh the database figures whenever the Settings tab becomes active.
  useEffect(() => {
    if (!settingsActive) return
    getDbStats()
      .then(setDbStats)
      .catch(() => {})
  }, [settingsActive])

  // Map connection id → a connected terminal tab (the tunnel carrier). First
  // tab found per connection that is a connected SSH terminal.
  const tunnelCarrierTabId = useMemo(() => {
    const map: Record<string, number> = {}
    for (const tab of tabs) {
      if (tab.tabType !== 'terminal' || tab.status !== 'connected') continue
      if (tab.connectionId && !(tab.connectionId in map)) map[tab.connectionId] = tab.tabId
    }
    return map
  }, [tabs])

  // Saved tunnel definitions waiting for their connection to come online.
  // Populated when a tunnel is started while the connection has no connected
  // tab; drained once that tab reports status 'connected'.
  const pendingTunnelStartsRef = useRef<Record<string, TunnelConfig[]>>({})

  // Start a saved tunnel definition. If the connection already has a connected
  // terminal tab it is reused; otherwise a new tab is opened and the tunnel
  // starts automatically once that tab connects.
  const handleStartTunnel = useCallback(
    (connId: string, config: TunnelConfig) => {
      const start = (tabId: number) => {
        void startTunnel({
          tabId,
          connectionId: connId,
          configId: config.id,
          localAddr: config.localAddr,
          localPort: config.localPort,
          remoteHost: config.remoteHost,
          remotePort: config.remotePort,
          name: config.name,
        })
          .then(() => loadTunnels())
          .catch((err) => {
            const msg = String(err)
            console.error('Failed to start tunnel:', msg)
            setToast({
              kind: 'error',
              text: t('tunnelStartFailed', {
                name: config.name ?? `${config.localPort}`,
                err: msg,
              }),
            })
          })
      }
      const carrier = tunnelCarrierTabId[connId]
      if (carrier != null) {
        start(carrier)
        return
      }
      const conn = connections.find((c) => c.id === connId)
      if (!conn) return
      openTab(conn)
      const pending = pendingTunnelStartsRef.current
      pending[connId] = [...(pending[connId] ?? []), config]
    },
    [tunnelCarrierTabId, connections, openTab, loadTunnels, setToast, t],
  )

  // Delete a saved tunnel definition (backend also stops it if running).
  const handleRemoveTunnel = useCallback(
    async (connId: string, tunnelId: string) => {
      try {
        await removeTunnel(connId, tunnelId)
        loadTunnels()
        handleConnectionChange()
      } catch (err) {
        console.error('Failed to remove tunnel:', err)
      }
    },
    [loadTunnels, handleConnectionChange],
  )

  // Resolve which input channel "send to terminal" should use for a tab's
  // connection type (mirrors the dispatch inside Terminal.tsx).
  const connFlagsForType = (
    type?: string,
  ): { isLocal: boolean; isSerial: boolean; isTelnet: boolean; isBmc: boolean } => ({
    isLocal: type === 'localShell',
    isSerial: type === 'serial',
    isTelnet: type === 'telnet',
    isBmc: type === 'bmc',
  })

  // The inspector's AI surface: the app-level chat. No terminal owns it, so it
  // renders unbound (`tabId={null}`) and the backend refuses every shell tool for
  // its runs. A conversation that should type into a session lives in that
  // pane's own dock instead, and switching panes leaves this one alone.
  const aiPanelNode = !activeProfile ? (
    <div className="inspector-empty">{t('aiConfigRequired')}</div>
  ) : (
    <AiChatPanel
      tabId={null}
      config={activeProfile}
      profiles={aiConfig?.profiles ?? []}
      onSelectProfile={handleSelectAiProfile}
      onSelectModel={handleSelectAiModel}
      conv={aiGlobalConv}
      setConv={setAiGlobalConv}
      floating={false}
      onClose={hideInspector}
      onAddCommandSnippet={handleAddCommandSnippet}
      initialContext={aiContextText}
      onContextConsumed={() => setAiContextText(null)}
      inputHeight={aiInputHeight > 0 ? aiInputHeight : undefined}
      onInputHeightChange={handleAiInputHeightChange}
      onOpenSettings={handleOpenAiSettings}
      defaultMode={aiConfig?.defaultMode ?? 'command'}
      defaultMaxAgentRounds={aiConfig?.maxAgentRounds ?? 200}
    />
  )

  // The scan is the one inspector tool that is not about the focused target, so
  // unlike `aiPanelNode` it never has an empty state. It stays mounted across tab
  // switches because its rows arrive as `scan-progress` events; the group list is
  // derived from the same connections the nav column renders, and saving a hit
  // has to refresh that column.
  const networkPanelNode = (
    <NetworkScanPanel
      existingGroups={collectGroupPaths(connections, groups)}
      onSaved={handleConnectionChange}
    />
  )

  const renderTerminalForTab = (
    tab: TabInfo,
    isFocused: boolean,
    leafId?: string,
    isVisible = true,
  ) => {
    const tabConn = tab.connectionId
      ? cachedConnections.find((c) => c.id === tab.connectionId)
      : undefined
    const connectConfig = tabConn ? connectConfigOf(tabConn) : undefined
    const isLocalShell = tab.tabType === 'localShell'
    const isSerial = tab.tabType === 'serial'
    const isTelnet = tab.tabType === 'telnet'
    const isBmc = tab.tabType === 'bmc'
    const isVnc = tab.tabType === 'vnc'
    const isSpice = tab.tabType === 'spice'
    return (
      <div style={{ height: '100%', width: '100%', position: 'relative' }}>
        {tab.tabType !== 'settings' && (
          <div
            style={{
              display: 'block',
              height: '100%',
            }}
          >
            {!isVnc && !isSpice && (
              <TerminalComponent
                tabId={tab.tabId}
                isActive={true}
                isFocused={isFocused}
                isVisible={isVisible}
                shellView={getShellView(tab.tabId)}
                reconnectTrigger={reconnectKeys[tab.tabId] || 0}
                connectConfig={connectConfig}
                autoConnect={!!tab.connectionId || isLocalShell}
                isLocal={isLocalShell}
                isSerial={isSerial}
                isTelnet={isTelnet}
                isBmc={isBmc}
                dockerContainer={tab.dockerContainer}
                kubectlExec={tab.kubectlExec}
                localCwd={tab.localShellCwd}
                localShellType={tab.localShellType}
                localDistro={tab.localShellDistro}
                onNotify={(kind, text) => setToast({ kind, text })}
                maxScrollback={typeof maxScrollback === 'number' ? maxScrollback : 5000}
                onStatusChange={(status, errorMessage) => {
                  setTabs((prev) =>
                    prev.map((t) => (t.tabId === tab.tabId ? { ...t, status, errorMessage } : t)),
                  )
                  if (status === 'connected') {
                    refreshRecordingState(tab.tabId)
                    // Start any tunnels queued for this connection while it was offline.
                    const connId = tab.connectionId ?? ''
                    const pending = pendingTunnelStartsRef.current[connId]
                    if (pending && pending.length > 0) {
                      pendingTunnelStartsRef.current[connId] = []
                      for (const cfg of pending) {
                        void startTunnel({
                          tabId: tab.tabId,
                          connectionId: tab.connectionId,
                          configId: cfg.id,
                          localAddr: cfg.localAddr,
                          localPort: cfg.localPort,
                          remoteHost: cfg.remoteHost,
                          remotePort: cfg.remotePort,
                          name: cfg.name,
                        })
                          .then(() => loadTunnels())
                          .catch((err) => {
                            const msg = String(err)
                            console.error('Failed to start tunnel:', msg)
                            setToast({
                              kind: 'error',
                              text: t('tunnelStartFailed', {
                                name: cfg.name ?? `${cfg.localPort}`,
                                err: msg,
                              }),
                            })
                          })
                      }
                    }
                  }
                }}
                tailRoomOverride={leafId ? (tailRoomByPane[leafId] ?? null) : null}
                onSetTailRoom={(on) => {
                  if (leafId) setTailRoomByPane((prev) => ({ ...prev, [leafId]: on }))
                }}
                lineNumbersOverride={leafId ? (lineNumbersByPane[leafId] ?? null) : null}
                onSetLineNumbers={(on) => {
                  if (leafId) setLineNumbersByPane((prev) => ({ ...prev, [leafId]: on }))
                }}
                onSizeChange={(cols, rows) => {
                  if (leafId) setTermSizes((prev) => ({ ...prev, [leafId]: { cols, rows } }))
                }}
                onCommandSubmitted={(command) =>
                  rememberCommand(tab.tabId, command, tab.tabType ?? '', tab.host ?? '')
                }
                commandPool={commandPoolFor(tab.tabId, tab.connectionId, tab.device?.fingerprint)}
                commandUsage={usageBookFor(tab.tabId, tab.device?.fingerprint)}
                deviceFingerprint={tab.device?.fingerprint}
                onAskAi={(selectedText) => {
                  handleOpenAiChat(selectedText)
                }}
                onAddCommandSnippet={handleAddCommandSnippet}
                onOpenFile={openInEditor}
                onCwdChange={(cwd) => handleCwdChange(tab.tabId, cwd)}
              />
            )}
            {(isVnc || isSpice) && (
              <VncCanvas
                tabId={tab.tabId}
                kind={isSpice ? 'spice' : 'vnc'}
                config={tabConn ?? null}
                reconnectTrigger={reconnectKeys[tab.tabId] || 0}
                onStatusChange={(status, errorMessage) => {
                  const authFailed = status === 'error' && isAuthFailure(errorMessage)
                  setTabs((prev) =>
                    prev.map((t) =>
                      t.tabId === tab.tabId
                        ? { ...t, status, errorMessage: stripAuthMark(errorMessage) }
                        : t,
                    ),
                  )
                  // Failed canvas opens retry on their own. A resolved handshake
                  // starts the stability clock instead of clearing the backoff —
                  // see the auto-reconnect block above.
                  if (status === 'connected') {
                    canvasConnectedAtRef.current[tab.tabId] = Date.now()
                    clearAutoRetryDisplay(tab.tabId)
                  } else if (authFailed) {
                    // Credentials are the one failure a retry cannot fix — and
                    // on servers that blacklist, replaying them is harmful.
                    // Keep whatever attempt count is displayed off; Retry stays.
                    resetAutoRetry(tab.tabId)
                  } else {
                    scheduleAutoRetry(tab.tabId)
                  }
                }}
              />
            )}
          </div>
        )}
        {tab.tabType === 'settings' && (
          <div className="settings-layout">
            <div className="settings-sidebar">
              {SETTINGS_PANES.map((pane) => (
                <button
                  key={pane.key}
                  className={
                    'settings-nav-item' + (settingsActiveTab === pane.key ? ' active' : '')
                  }
                  onClick={() => setSettingsActiveTab(pane.key)}
                >
                  <Icon name={pane.icon} size={15} />
                  {t(pane.title)}
                </button>
              ))}
            </div>

            <div className="settings-content">
              {settingsActiveTab !== 'ai' && (
                <div className="settings-pane">
                  <div className="settings-pane-header">
                    <h3>{t(settingsPane.title)}</h3>
                    <p>{t(settingsPane.desc)}</p>
                  </div>

                  {/* One pane per nav entry, so a card never appears under two headings.
                      The old 「General」 scroll is these five, split at the same lines. */}
                  {settingsActiveTab === 'appearance' && (
                    <>
                      <div className="settings-card">
                        <div className="settings-fields">
                          <div className="settings-field">
                            <label htmlFor="ui-language" className="settings-label">
                              {t('language')}
                            </label>
                            <select
                              id="ui-language"
                              className="settings-input"
                              style={{ width: '200px' }}
                              value={langPref}
                              onChange={(e) => setLang(e.target.value as LangPref)}
                            >
                              <option value="system">{t('languageSystem')}</option>
                              {(['en', 'zh'] as const).map((l) => (
                                <option key={l} value={l}>
                                  {LANG_LABELS[l]}
                                </option>
                              ))}
                            </select>
                            <span className="settings-help">
                              {langPref === 'system'
                                ? t('uiLanguageFollowHelp', { lang: LANG_LABELS[lang] })
                                : t('uiLanguageHelp')}
                            </span>
                          </div>
                        </div>
                      </div>

                      <div className="settings-card">
                        <div className="settings-fields">
                          <div className="settings-field">
                            <label htmlFor="ui-theme" className="settings-label">
                              {t('themeLabel')}
                            </label>
                            <select
                              id="ui-theme"
                              className="settings-input"
                              style={{ width: '200px' }}
                              value={themeMode}
                              onChange={(e) => setThemeMode(e.target.value as ThemeMode)}
                            >
                              <option value="system">{t('themeSystem')}</option>
                              <option value="dark">{t('themeDark')}</option>
                              <option value="light">{t('themeLight')}</option>
                            </select>
                            <span className="settings-help">{t('themeHelp')}</span>
                          </div>

                          <div className="settings-field">
                            <label htmlFor="terminal-palette" className="settings-label">
                              {t('terminalPaletteLabel')}
                            </label>
                            <select
                              id="terminal-palette"
                              className="settings-input"
                              style={{ width: '200px' }}
                              value={terminalPalette}
                              onChange={(e) =>
                                setTerminalPalette(e.target.value as TerminalPalette)
                              }
                            >
                              <option value="follow">{t('terminalPaletteFollow')}</option>
                              <option value="dark">{t('terminalPaletteDark')}</option>
                              <option value="light">{t('terminalPaletteLight')}</option>
                            </select>
                            <span className="settings-help">{t('terminalPaletteHelp')}</span>
                          </div>
                        </div>
                      </div>

                      <AppearanceSettingsCard updateLayout={updateLayout} />

                      <div className="settings-card">
                        <div className="settings-fields">
                          <div className="settings-field">
                            <label className="settings-label">{t('windowOpacity')}</label>
                            {/* The native window is `transparent: true`, so a translucent UI
                            lets the desktop show through — which reads as "dirty" over a
                            light background. The light theme therefore renders opaque and
                            the slider is disabled; the stored value is kept and comes back
                            when switching back to dark. */}
                            <input
                              type="range"
                              min="20"
                              max="100"
                              value={Math.round(opacity * 100)}
                              onChange={(e) => setOpacity(Number(e.target.value) / 100)}
                              className="settings-range"
                              disabled={isLightTheme}
                            />
                            <span className="settings-help">
                              {isLightTheme
                                ? t('windowOpacityLightDisabled')
                                : t('currentPercent', { val: Math.round(opacity * 100) })}
                            </span>
                          </div>
                        </div>
                      </div>
                    </>
                  )}

                  {settingsActiveTab === 'shortcuts' && <ShortcutsPane />}

                  {settingsActiveTab === 'terminal' && (
                    <>
                      <div className="settings-card">
                        <div className="settings-fields">
                          <TerminalFontSettings />

                          <div className="settings-field">
                            <label htmlFor="maxScrollback" className="settings-label">
                              {t('maxScrollbackLines')}
                            </label>
                            <input
                              id="maxScrollback"
                              type="number"
                              min="100"
                              max="100000"
                              step="100"
                              className="settings-input"
                              style={{ width: '140px' }}
                              value={maxScrollback}
                              onChange={(e) => {
                                const raw = e.target.value
                                if (raw === '') {
                                  setMaxScrollback('')
                                  try {
                                    localStorage.removeItem('wrolp-maxScrollback')
                                  } catch {}
                                  return
                                }
                                const v = Math.max(100, Math.min(100000, Number(raw) || 5000))
                                setMaxScrollback(v)
                                try {
                                  localStorage.setItem('wrolp-maxScrollback', String(v))
                                } catch {}
                              }}
                              onBlur={() => {
                                if (maxScrollback === '') {
                                  setMaxScrollback(5000)
                                  try {
                                    localStorage.setItem('wrolp-maxScrollback', '5000')
                                  } catch {}
                                }
                              }}
                            />
                            <span className="settings-help">{t('appliesToNewTabs')}</span>
                          </div>

                          <TerminalToggleSetting
                            settingKey="terminal.tailRoom"
                            label={t('termTailRoom')}
                            help={t('termTailRoomHelp')}
                          />

                          <TerminalToggleSetting
                            settingKey="terminal.lineNumbers"
                            label={t('termLineNumbers')}
                            help={t('termLineNumbersHelp')}
                          />

                          <TerminalToggleSetting
                            settingKey="terminal.cdSuggest"
                            label={t('termCdSuggest')}
                            help={t('termCdSuggestHelp')}
                          />

                          <TerminalToggleSetting
                            settingKey="terminal.ghostSuggest"
                            label={t('termGhostSuggest')}
                            help={t('termGhostSuggestHelp')}
                          />

                          <TerminalToggleSetting
                            settingKey="terminal.usagePack"
                            label={t('termUsagePack')}
                            help={t('termUsagePackHelp')}
                          />

                          <TerminalToggleSetting
                            settingKey="terminal.usageFetch"
                            label={t('termUsageFetch')}
                            help={t('termUsageFetchHelp')}
                          />

                          <TerminalGhostAcceptSetting />

                          <TerminalContinuationSetting />
                          <ModemSettings />
                        </div>
                      </div>

                      {/* The device index, in the terminal pane because that is the
                          only thing it feeds — completion. It reads the tab the user
                          is looking at, since "which machine" has no answer without
                          one. */}
                      <div className="settings-card">
                        <div className="settings-fields">
                          <div className="settings-field">
                            <span className="settings-label">{t('hostIndexLabel')}</span>
                            <span className="settings-inline-value">{hostIndexSummary}</span>
                            <button
                              type="button"
                              className="settings-inline-btn"
                              disabled={!indexSubjectTab?.device || hostIndexBusy}
                              onClick={() => indexSubjectTab && refreshHostIndex(indexSubjectTab)}
                            >
                              {hostIndexBusy ? t('hostIndexRefreshing') : t('hostIndexRefresh')}
                            </button>
                            {hostIndexCount > 0 && (
                              <button
                                type="button"
                                className="settings-inline-btn danger"
                                disabled={hostIndexClearing}
                                onClick={() =>
                                  indexSubjectTab?.device &&
                                  clearHostIndex(indexSubjectTab.device.fingerprint)
                                }
                              >
                                {t('hostIndexClear')}
                              </button>
                            )}
                            <span className="settings-help">{t('hostIndexHelp')}</span>
                          </div>
                        </div>
                      </div>

                      {/* Cached --help library stats + clear (explicit action only). */}
                      <div className="settings-card">
                        <div className="settings-fields">
                          <div className="settings-field">
                            <span className="settings-label">{t('usageLibraryLabel')}</span>
                            <span className="settings-inline-value">
                              {dbStats
                                ? t('usageLibraryValue', {
                                    bodies: String(dbStats.commandUsage),
                                    versions: String(dbStats.commandUsageVersions),
                                    saved: String(dbStats.commandUsageDedupSaved),
                                    size: formatBytes(
                                      dbStats.commandUsageBytes +
                                        dbStats.commandUsageVersionsBytes +
                                        dbStats.hostCommandVersionsBytes,
                                    ),
                                  })
                                : t('usageLibraryLoading')}
                            </span>
                            {(dbStats?.commandUsage ?? 0) > 0 && (
                              <button
                                type="button"
                                className="settings-inline-btn danger"
                                disabled={usageClearing}
                                onClick={clearUsageLibrary}
                              >
                                {usageClearing ? t('usageLibraryClearing') : t('usageLibraryClear')}
                              </button>
                            )}
                            <span className="settings-help">{t('usageLibraryHelp')}</span>
                          </div>
                        </div>
                      </div>
                    </>
                  )}

                  {settingsActiveTab === 'security' && (
                    <>
                      <div className="settings-card">
                        <div className="settings-fields">
                          <TerminalToggleSetting
                            settingKey="security.strictHostKey"
                            label={t('strictHostKeyLabel')}
                            help={t('strictHostKeyHelp')}
                          />
                          <TerminalToggleSetting
                            settingKey="security.consoleClipboardSync"
                            label={t('consoleClipboardSyncLabel')}
                            help={t('consoleClipboardSyncHelp')}
                          />
                          <TerminalToggleSetting
                            settingKey="security.consoleClipboardIn"
                            label={t('consoleClipboardInLabel')}
                            help={t('consoleClipboardInHelp')}
                          />
                          <TerminalToggleSetting
                            settingKey="security.consoleClipboardOut"
                            label={t('consoleClipboardOutLabel')}
                            help={t('consoleClipboardOutHelp')}
                          />
                        </div>
                      </div>
                    </>
                  )}

                  {settingsActiveTab === 'data' && (
                    <>
                      <div className="settings-card">
                        <div className="settings-fields">
                          <div className="settings-field">
                            <label className="settings-label" htmlFor="maxFileOpenSize">
                              {t('maxFileOpenSize')}
                            </label>
                            <input
                              id="maxFileOpenSize"
                              type="number"
                              min={1}
                              max={500}
                              step={1}
                              className="settings-input"
                              style={{ width: '100px' }}
                              value={maxFileOpenSizeMB}
                              onChange={(e) => {
                                const raw = e.target.value
                                if (raw === '') {
                                  setMaxFileOpenSizeMB('')
                                  try {
                                    localStorage.removeItem('wrolp-maxFileOpenSizeMB')
                                  } catch {}
                                  return
                                }
                                const v = Math.max(1, Math.min(500, Number(raw) || 5))
                                setMaxFileOpenSizeMB(v)
                                try {
                                  localStorage.setItem('wrolp-maxFileOpenSizeMB', String(v))
                                } catch {}
                              }}
                              onBlur={() => {
                                if (maxFileOpenSizeMB === '') {
                                  setMaxFileOpenSizeMB(5)
                                  try {
                                    localStorage.setItem('wrolp-maxFileOpenSizeMB', '5')
                                  } catch {}
                                }
                              }}
                            />
                            <span className="settings-help">{t('maxFileOpenSizeDesc')}</span>
                          </div>
                        </div>
                      </div>
                    </>
                  )}

                  {settingsActiveTab === 'terminal' && (
                    <>
                      <div className="settings-card">
                        <div className="settings-fields">
                          <div className="settings-field checkbox-field">
                            <input
                              id="auto-record-sessions"
                              type="checkbox"
                              checked={autoRecord}
                              onChange={(e) => handleAutoRecordChange(e.target.checked)}
                            />
                            <label htmlFor="auto-record-sessions" className="settings-label">
                              {t('autoRecordSessions')}
                            </label>
                            <span className="settings-help">{t('autoRecordSessionsDesc')}</span>
                          </div>

                          <div className="settings-field">
                            <label className="settings-label" htmlFor="keepaliveInterval">
                              {t('keepaliveInterval')}
                            </label>
                            <input
                              id="keepaliveInterval"
                              type="number"
                              min={10}
                              step={1}
                              className="settings-input"
                              style={{ width: '100px' }}
                              value={keepaliveInterval}
                              onChange={(e) => {
                                const raw = e.target.value
                                if (raw === '') {
                                  setKeepaliveInterval('')
                                  return
                                }
                                handleKeepaliveChange(
                                  Number(raw),
                                  typeof keepaliveMax === 'number' ? keepaliveMax : 3,
                                )
                              }}
                              onBlur={() => {
                                if (keepaliveInterval === '') {
                                  handleKeepaliveChange(
                                    30,
                                    typeof keepaliveMax === 'number' ? keepaliveMax : 3,
                                  )
                                }
                              }}
                            />
                            <span className="settings-help">{t('keepaliveIntervalDesc')}</span>
                          </div>

                          <div className="settings-field">
                            <label className="settings-label" htmlFor="keepaliveMax">
                              {t('keepaliveMax')}
                            </label>
                            <input
                              id="keepaliveMax"
                              type="number"
                              min={2}
                              step={1}
                              className="settings-input"
                              style={{ width: '100px' }}
                              value={keepaliveMax}
                              onChange={(e) => {
                                const raw = e.target.value
                                if (raw === '') {
                                  setKeepaliveMax('')
                                  return
                                }
                                handleKeepaliveChange(
                                  typeof keepaliveInterval === 'number' ? keepaliveInterval : 30,
                                  Number(raw),
                                )
                              }}
                              onBlur={() => {
                                if (keepaliveMax === '') {
                                  handleKeepaliveChange(
                                    typeof keepaliveInterval === 'number' ? keepaliveInterval : 30,
                                    3,
                                  )
                                }
                              }}
                            />
                            <span className="settings-help">{t('keepaliveMaxDesc')}</span>
                          </div>
                        </div>
                      </div>
                    </>
                  )}

                  {settingsActiveTab === 'data' && (
                    <>
                      <div className="settings-card">
                        <div className="settings-fields">
                          <div
                            className="settings-field"
                            style={{ flexDirection: 'column', alignItems: 'flex-start' }}
                          >
                            <label className="settings-label">{t('dataRoot')}</label>
                            <div
                              className="settings-data-root-row"
                              style={{
                                display: 'flex',
                                gap: 8,
                                alignItems: 'center',
                                margin: '4px 0',
                              }}
                            >
                              <button
                                className="settings-save-btn"
                                style={{ width: 'auto', padding: '4px 14px' }}
                                onClick={handleDataRootBrowse}
                              >
                                {t('dataRootBrowse')}
                              </button>
                              {dataRoot && !dataRoot.isDefault && (
                                <button
                                  className="settings-save-btn"
                                  style={{ width: 'auto', padding: '4px 14px' }}
                                  onClick={handleDataRootReset}
                                >
                                  {t('dataRootReset')}
                                </button>
                              )}
                              <span
                                className="settings-help"
                                style={{ margin: 0, wordBreak: 'break-all' }}
                              >
                                {dataRoot ? dataRoot.path : ''}
                                {dataRoot?.isDefault ? ` ${t('dataRootDefault')}` : ''}
                              </span>
                            </div>
                            <span className="settings-help">{t('dataRootDesc')}</span>
                            <span className="settings-help">{t('dataRootRestartHint')}</span>
                            <div
                              className="settings-check-row"
                              style={{
                                display: 'flex',
                                gap: 8,
                                alignItems: 'center',
                                margin: '4px 0',
                              }}
                            >
                              <input
                                type="checkbox"
                                checked={!!dataRoot?.keyFollows}
                                onChange={(e) => handleKeyFollowToggle(e.target.checked)}
                              />
                              <label className="settings-help" style={{ margin: 0 }}>
                                {t('keyFollow')}
                              </label>
                            </div>
                            <span className="settings-help">{t('keyFollowDesc')}</span>
                            {dataRootMsg && (
                              <span
                                className="settings-help"
                                style={{ margin: '2px 0 0', color: '#4caf50' }}
                              >
                                {dataRootMsg}
                              </span>
                            )}
                          </div>

                          <div
                            className="settings-field"
                            style={{ flexDirection: 'column', alignItems: 'flex-start' }}
                          >
                            <label className="settings-label">{t('dbMaintenance')}</label>
                            <div
                              style={{
                                display: 'flex',
                                gap: 8,
                                alignItems: 'center',
                                margin: '4px 0',
                              }}
                            >
                              <span className="settings-help" style={{ margin: 0 }}>
                                {dbStats
                                  ? t('dbSizeValue', {
                                      size: formatBytes(dbStats.dbBytes + dbStats.walBytes),
                                    })
                                  : '—'}
                              </span>
                              {dbStats && dbStats.reclaimableBytes > 0 && (
                                <span
                                  className="settings-help"
                                  style={{ margin: 0, color: '#ffb74d' }}
                                >
                                  {t('dbReclaimable', {
                                    size: formatBytes(dbStats.reclaimableBytes),
                                  })}
                                </span>
                              )}
                              {/* The device command index, sized separately: it is
                                  the only table that grows by itself (one collection
                                  per device), so "why is the file bigger" needs its
                                  own number rather than the total. */}
                              {dbStats && dbStats.hostCommands > 0 && (
                                <span className="settings-help" style={{ margin: 0 }}>
                                  {t('dbHostIndexValue', {
                                    count: String(dbStats.hostCommands),
                                    devices: String(dbStats.hostCommandDevices),
                                    size: formatBytes(dbStats.hostCommandBytes),
                                  })}
                                </span>
                              )}
                              <button
                                className="settings-save-btn"
                                style={{ width: 'auto', padding: '4px 14px' }}
                                onClick={handleVacuumDb}
                                disabled={dbBusy || !dbStats}
                              >
                                {dbBusy ? t('dbVacuuming') : t('dbVacuum')}
                              </button>
                            </div>
                            <span className="settings-help">{t('dbMaintenanceDesc')}</span>
                            {dbMsg && (
                              <span
                                className="settings-help"
                                style={{
                                  margin: '2px 0 0',
                                  color: dbMsg.ok ? '#4caf50' : '#ff8a80',
                                }}
                              >
                                {dbMsg.text}
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                    </>
                  )}

                  {/* Highlighting, the paste guard and the close guard are all about how a
                      terminal behaves, so they belong to that pane even though each is its
                      own card. AI's own appearance card moved to the AI pane. */}
                  {settingsActiveTab === 'terminal' && (
                    <>
                      <HighlightSettingsCard cfg={hlCfg} onSave={saveHlCfg} />
                      <PasteGuardSettingsCard cfg={pasteGuardCfg} onSave={savePasteGuardCfg} />
                      <CloseGuardSettingsCard
                        enabled={confirmCloseWithFiles}
                        onToggle={saveConfirmCloseWithFiles}
                      />
                    </>
                  )}

                  {settingsActiveTab === 'docker' && (
                    <>
                      <div className="settings-card">
                        <div className="settings-card-header">
                          <div className="settings-card-icon">🐳</div>
                          <div>
                            <h3 className="settings-card-title">{t('dockerLogs')}</h3>
                            <p className="settings-card-sub">{t('dockerLogsDesc')}</p>
                          </div>
                        </div>
                        <div className="settings-fields">
                          <div className="settings-field checkbox-field">
                            <input
                              id="docker-wordwrap"
                              type="checkbox"
                              checked={dockerWordWrap}
                              onChange={(e) => {
                                setDockerWordWrap(e.target.checked)
                                try {
                                  localStorage.setItem(
                                    'wrolp-docker-wordwrap',
                                    e.target.checked ? '1' : '0',
                                  )
                                } catch {}
                              }}
                            />
                            <label htmlFor="docker-wordwrap" className="settings-label">
                              {t('autoWrapLines')}
                            </label>
                          </div>
                          <div className="settings-field checkbox-field">
                            <input
                              id="docker-follow"
                              type="checkbox"
                              checked={dockerFollow}
                              onChange={(e) => {
                                setDockerFollow(e.target.checked)
                                try {
                                  localStorage.setItem(
                                    'wrolp-docker-follow',
                                    e.target.checked ? '1' : '0',
                                  )
                                } catch {}
                              }}
                            />
                            <label htmlFor="docker-follow" className="settings-label">
                              {t('followNewest')}
                            </label>
                          </div>
                          <div className="settings-field">
                            <label htmlFor="docker-maxlines" className="settings-label">
                              {t('maxRetainedLines')}
                            </label>
                            <input
                              id="docker-maxlines"
                              type="number"
                              min="100"
                              max="1000000"
                              step="100"
                              className="settings-input"
                              style={{ width: '140px' }}
                              value={dockerMaxLines}
                              onChange={(e) => {
                                const v = Math.max(
                                  100,
                                  Math.min(1000000, Number(e.target.value) || 5000),
                                )
                                setDockerMaxLines(v)
                                try {
                                  localStorage.setItem('wrolp-docker-maxlines', String(v))
                                } catch {}
                              }}
                            />
                            <span className="settings-help">{t('olderLinesDropped')}</span>
                          </div>
                        </div>
                      </div>
                    </>
                  )}

                  {settingsActiveTab === 'about' && appVersion && (
                    <div className="settings-card">
                      <div className="settings-card-header">
                        <img src="/icon-256.png" alt="" className="about-logo" />
                        <div>
                          <h3 className="settings-card-title">{t('about')}</h3>
                          <p className="settings-card-sub">{t('aboutDesc')}</p>
                        </div>
                      </div>
                      <div className="app-version-info">
                        <div className="app-version-row">
                          <span className="app-version-label">Version</span>
                          <span className="app-version-value">{appVersion.version}</span>
                        </div>
                        <div className="app-version-row">
                          <span className="app-version-label">Git Commit</span>
                          <span className="app-version-value" title={appVersion.gitCommit}>
                            {appVersion.gitHash}
                          </span>
                        </div>
                        <div className="app-version-row">
                          <span className="app-version-label">Branch</span>
                          <span className="app-version-value">{appVersion.gitBranch}</span>
                        </div>
                        <div className="app-version-row">
                          <span className="app-version-label">Build Time</span>
                          <span className="app-version-value">
                            {appVersion.buildTime !== 'unknown'
                              ? new Date(Number(appVersion.buildTime) * 1000).toLocaleString()
                              : 'unknown'}
                          </span>
                        </div>
                        <div style={{ marginTop: 10, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                          <button
                            className="app-version-link"
                            onClick={async () => {
                              try {
                                await openConfigDir()
                              } catch (e) {
                                console.error('open config dir failed', e)
                              }
                            }}
                          >
                            <svg
                              width="14"
                              height="14"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              style={{ verticalAlign: 'middle', marginRight: 4 }}
                            >
                              <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
                            </svg>
                            {t('openConfigDir')}
                          </button>
                          <button
                            className="app-version-link"
                            onClick={() => open(appVersion.repoUrl)}
                          >
                            <svg
                              width="14"
                              height="14"
                              viewBox="0 0 16 16"
                              fill="currentColor"
                              style={{ verticalAlign: 'middle', marginRight: 4 }}
                            >
                              <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
                            </svg>
                            GitHub Repository
                          </button>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Update checking merged into this pane rather than standing on its
                      own: "what version am I on" and "check for a new one" are one
                      question, and a nav entry for the latter alone was noise. */}
                  {settingsActiveTab === 'about' && (
                    <div className="settings-card">
                      <div className="settings-fields">
                        <div className="settings-field">
                          <label className="settings-label">{t('updates')}</label>
                          <div className="settings-update-row">
                            <button
                              className="settings-save-btn"
                              onClick={handleCheckUpdate}
                              disabled={
                                updateState === 'checking' ||
                                updateState === 'downloading' ||
                                updateState === 'installing'
                              }
                            >
                              {updateState === 'checking' ? t('loading') : t('checkForUpdates')}
                            </button>
                            {updateInfo ? (
                              <span className="settings-update-status">
                                {t('newVersion', { ver: updateInfo.version })}
                              </span>
                            ) : updateInfo === null && updateState !== 'checking' ? (
                              <span className="settings-update-status">{t('upToDate')}</span>
                            ) : null}
                          </div>
                          <div className="settings-field switch-field">
                            <button
                              type="button"
                              className="switch"
                              role="switch"
                              aria-checked={autoCheckUpdates}
                              aria-label={t('autoCheckUpdatesLabel')}
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() =>
                                applySettingChanges(
                                  { 'ui.autoCheckUpdates': !autoCheckUpdates },
                                  'user',
                                )
                              }
                            />
                            <span className="settings-label">{t('autoCheckUpdatesLabel')}</span>
                            <span className="settings-help">{t('autoCheckUpdatesHelp')}</span>
                          </div>
                          {updateInfo && (
                            <div className="settings-update-row" style={{ marginTop: 10 }}>
                              <button
                                className="settings-save-btn"
                                onClick={handleDownloadUpdate}
                                disabled={updateState !== 'idle'}
                              >
                                {updateState === 'downloading'
                                  ? t('downloading')
                                  : updateState === 'installing'
                                    ? t('installing')
                                    : t('downloadAndInstall')}
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {settingsActiveTab === 'ai' && (
                <div className="settings-pane">
                  <div className="settings-pane-header">
                    <h3>{t(settingsPane.title)}</h3>
                    <p>{t(settingsPane.desc)}</p>
                  </div>

                  {aiConfig && aiConfig.profiles.length > 0 && (
                    <div className="settings-card">
                      <div className="settings-card-header">
                        <div className="settings-card-icon">
                          <Icon name="sparkles" size={16} />
                        </div>
                        <div>
                          <h3 className="settings-card-title">{t('endpoints')}</h3>
                          <p className="settings-card-sub">{t('endpointsDesc')}</p>
                        </div>
                      </div>

                      <div className="ai-accordion">
                        {aiConfig.profiles.map((p) => {
                          const isActive = p.id === activeProfile?.id
                          const open = expandedProfileId === p.id
                          const wasActive = activeProfile?.id === p.id
                          return (
                            <div
                              key={p.id}
                              className={
                                'ai-acc-item' + (isActive ? ' active' : '') + (open ? ' open' : '')
                              }
                            >
                              <div
                                className="ai-acc-header"
                                onClick={() => {
                                  setExpandedProfileId(open ? null : p.id)
                                  if (!open) {
                                    setAiModels([])
                                    setAiModelManual(false)
                                  }
                                }}
                              >
                                <span className={'ai-acc-chevron' + (open ? ' open' : '')}>
                                  <Icon name="chevronDown" size={14} />
                                </span>
                                <div className="ai-profile-info">
                                  <span className="ai-profile-name">{p.name || 'Untitled'}</span>
                                  <span className="ai-profile-endpoint">{p.endpoint}</span>
                                </div>
                                {isActive ? (
                                  <span className="ai-acc-badge">{t('activeEndpoint')}</span>
                                ) : (
                                  <button
                                    type="button"
                                    className="ai-acc-setactive"
                                    title={t('setActiveEndpoint')}
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      setAiConfig((prev) => {
                                        if (!prev) return prev
                                        const next = { ...prev, activeId: p.id }
                                        saveAiConfig(next).catch(() => {})
                                        return next
                                      })
                                    }}
                                  >
                                    {t('setActiveEndpoint')}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="ai-profile-del"
                                  title={t('deleteEndpoint')}
                                  disabled={aiConfig.profiles.length <= 1}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    const remaining = aiConfig.profiles.filter((x) => x.id !== p.id)
                                    setAiConfig((prev) => {
                                      if (!prev) return prev
                                      const profiles = remaining
                                      const activeId =
                                        prev.activeId === p.id
                                          ? (profiles[0]?.id ?? '')
                                          : prev.activeId
                                      const next = { ...prev, profiles, activeId }
                                      saveAiConfig(next).catch(() => {})
                                      return next
                                    })
                                    if (wasActive) setExpandedProfileId(remaining[0]?.id ?? null)
                                  }}
                                >
                                  <Icon name="x" size={13} />
                                </button>
                              </div>

                              {open && (
                                <div className="ai-acc-body">
                                  <p className="settings-card-desc">
                                    Works with OpenAI, Anthropic (via compatible proxy), Ollama,
                                    vLLM, and any OpenAI-compatible endpoint. The assistant can run
                                    read-only tools on your connected servers to give accurate
                                    answers.
                                  </p>

                                  <div className="settings-fields">
                                    <div className="settings-field">
                                      <label htmlFor="ai-name" className="settings-label">
                                        <Icon name="sparkles" size={13} /> {t('connectionName')}
                                      </label>
                                      <input
                                        id="ai-name"
                                        type="text"
                                        className="settings-input"
                                        value={p.name}
                                        onChange={(e) =>
                                          setAiConfig((prev) =>
                                            prev
                                              ? {
                                                  ...prev,
                                                  profiles: prev.profiles.map((x) =>
                                                    x.id === p.id
                                                      ? { ...x, name: e.target.value }
                                                      : x,
                                                  ),
                                                }
                                              : prev,
                                          )
                                        }
                                        placeholder="My Endpoint"
                                      />
                                    </div>

                                    <div className="settings-field">
                                      <label htmlFor="ai-endpoint" className="settings-label">
                                        <Icon name="link" size={13} /> {t('baseUrl')}
                                      </label>
                                      <input
                                        id="ai-endpoint"
                                        type="text"
                                        className="settings-input"
                                        value={p.endpoint}
                                        onChange={(e) =>
                                          setAiConfig((prev) =>
                                            prev
                                              ? {
                                                  ...prev,
                                                  profiles: prev.profiles.map((x) =>
                                                    x.id === p.id
                                                      ? { ...x, endpoint: e.target.value }
                                                      : x,
                                                  ),
                                                }
                                              : prev,
                                          )
                                        }
                                        placeholder="https://api.openai.com/v1"
                                      />
                                      <span className="settings-help">
                                        Base URL including the <code>/v1</code> path.
                                      </span>
                                    </div>

                                    <div className="settings-field">
                                      <label htmlFor="ai-key" className="settings-label">
                                        <Icon name="lock" size={13} /> {t('apiKey')}
                                      </label>
                                      <div className="settings-input-with-btn">
                                        <input
                                          id="ai-key"
                                          type={aiShowKey ? 'text' : 'password'}
                                          className="settings-input"
                                          value={aiApiKeyInput}
                                          onChange={(e) => setAiApiKeyInput(e.target.value)}
                                          placeholder="sk-..."
                                          autoComplete="off"
                                        />
                                        <button
                                          type="button"
                                          className="settings-icon-btn"
                                          onClick={() => setAiShowKey(!aiShowKey)}
                                          title={aiShowKey ? t('off') : t('on')}
                                        >
                                          <Icon name={aiShowKey ? 'eyeOff' : 'eye'} size={15} />
                                        </button>
                                      </div>
                                      <span className="settings-help">
                                        Stored encrypted locally; never sent anywhere except your
                                        endpoint.
                                      </span>
                                    </div>

                                    <div className="settings-field">
                                      <label htmlFor="ai-model" className="settings-label">
                                        <Icon name="terminal" size={13} /> {t('model')}
                                      </label>
                                      {aiModelManual || aiModels.length === 0 ? (
                                        <input
                                          id="ai-model"
                                          type="text"
                                          className="settings-input"
                                          value={p.model}
                                          onChange={(e) =>
                                            setAiConfig((prev) =>
                                              prev
                                                ? {
                                                    ...prev,
                                                    profiles: prev.profiles.map((x) =>
                                                      x.id === p.id
                                                        ? { ...x, model: e.target.value }
                                                        : x,
                                                    ),
                                                  }
                                                : prev,
                                            )
                                          }
                                          placeholder="gpt-4o"
                                        />
                                      ) : (
                                        <select
                                          id="ai-model"
                                          className="settings-input"
                                          value={p.model}
                                          onChange={(e) =>
                                            setAiConfig((prev) =>
                                              prev
                                                ? {
                                                    ...prev,
                                                    profiles: prev.profiles.map((x) =>
                                                      x.id === p.id
                                                        ? { ...x, model: e.target.value }
                                                        : x,
                                                    ),
                                                  }
                                                : prev,
                                            )
                                          }
                                        >
                                          {!aiModels.includes(p.model) && p.model && (
                                            <option value={p.model}>{p.model} (current)</option>
                                          )}
                                          {aiModels.map((m) => (
                                            <option key={m} value={m}>
                                              {m}
                                            </option>
                                          ))}
                                        </select>
                                      )}
                                      <button
                                        type="button"
                                        className="settings-model-fetch"
                                        disabled={aiFetchingModels || !p.endpoint}
                                        onClick={async () => {
                                          setAiFetchingModels(true)
                                          try {
                                            const keyEnc = aiApiKeyInput
                                              ? await encryptApiKey(aiApiKeyInput)
                                              : ''
                                            const models = await listAiModels(keyEnc, p.endpoint)
                                            setAiModels(models)
                                            setAiModelManual(false)
                                          } catch (e) {
                                            setAiModels([])
                                            setAiModelManual(true)
                                            alert(
                                              'Failed to fetch models from /v1/models: ' +
                                                String(e) +
                                                '\n\nYou can type the model name manually.',
                                            )
                                          } finally {
                                            setAiFetchingModels(false)
                                          }
                                        }}
                                      >
                                        {aiFetchingModels
                                          ? t('downloading')
                                          : t('fetchModelsFromV1')}
                                      </button>
                                      {aiModels.length > 0 && (
                                        <label className="settings-checkbox-label">
                                          <input
                                            type="checkbox"
                                            checked={aiModelManual}
                                            onChange={(e) => setAiModelManual(e.target.checked)}
                                          />
                                          Type model name manually
                                        </label>
                                      )}
                                      <span className="settings-help">
                                        {aiModels.length > 0
                                          ? 'Select a model from the dropdown, or tick the box to enter one manually.'
                                          : 'Click to list models from the endpoint. You can type the model name manually.'}
                                      </span>
                                    </div>

                                    <div className="settings-field">
                                      <label
                                        htmlFor="ai-tool-call-format"
                                        className="settings-label"
                                      >
                                        <Icon name="settings" size={13} /> Tool Call Format
                                      </label>
                                      <select
                                        id="ai-tool-call-format"
                                        className="settings-input"
                                        value={p.toolCallFormat ?? 'nested'}
                                        onChange={(e) =>
                                          setAiConfig((prev) =>
                                            prev
                                              ? {
                                                  ...prev,
                                                  profiles: prev.profiles.map((x) =>
                                                    x.id === p.id
                                                      ? {
                                                          ...x,
                                                          toolCallFormat: e.target.value as
                                                            | 'flat'
                                                            | 'nested',
                                                        }
                                                      : x,
                                                  ),
                                                }
                                              : prev,
                                          )
                                        }
                                      >
                                        <option value="nested">nested (standard)</option>
                                        <option value="flat">flat</option>
                                      </select>
                                      <span className="settings-help">
                                        How the endpoint returns tool calls: <code>nested</code> =
                                        standard OpenAI{' '}
                                        <code>tool_calls[].function.{'{name,arguments}'}</code>;{' '}
                                        <code>flat</code> = <code>tool_calls[]</code> items carry{' '}
                                        <code>name</code>/<code>arguments</code> directly.
                                      </span>
                                    </div>

                                    <div className="settings-field">
                                      <label htmlFor="ai-system-prompt" className="settings-label">
                                        <Icon name="edit" size={13} /> System Prompt
                                      </label>
                                      <textarea
                                        id="ai-system-prompt"
                                        className="settings-input settings-textarea"
                                        value={p.systemPrompt}
                                        onChange={(e) =>
                                          setAiConfig((prev) =>
                                            prev
                                              ? {
                                                  ...prev,
                                                  profiles: prev.profiles.map((x) =>
                                                    x.id === p.id
                                                      ? { ...x, systemPrompt: e.target.value }
                                                      : x,
                                                  ),
                                                }
                                              : prev,
                                          )
                                        }
                                        rows={3}
                                      />
                                      <span className="settings-help">
                                        Optional instructions that shape the assistant's behavior.
                                      </span>
                                    </div>
                                  </div>

                                  <div className="settings-actions">
                                    <button
                                      className="settings-save-btn"
                                      onClick={async () => {
                                        if (!aiConfig) return
                                        try {
                                          const keyEnc = await encryptApiKey(aiApiKeyInput)
                                          const toSave: AiConfig = {
                                            ...aiConfig,
                                            profiles: aiConfig.profiles.map((x) =>
                                              x.id === p.id ? { ...x, apiKeyEnc: keyEnc } : x,
                                            ),
                                          }
                                          await saveAiConfig(toSave)
                                          setAiConfig(toSave)
                                          setSaveFlash('ai')
                                        } catch (e) {
                                          alert('Failed to save: ' + String(e))
                                        }
                                      }}
                                    >
                                      {saveFlash === 'ai' ? 'Saved ✓' : 'Save AI Settings'}
                                    </button>
                                  </div>
                                </div>
                              )}
                            </div>
                          )
                        })}
                      </div>

                      <button
                        type="button"
                        className="ai-profile-add"
                        onClick={() => {
                          const id = crypto.randomUUID()
                          const newProfile: AiEndpointProfile = {
                            id,
                            name: `Endpoint ${aiConfig.profiles.length + 1}`,
                            endpoint: 'https://api.openai.com/v1',
                            apiKeyEnc: '',
                            model: 'gpt-4o',
                            toolCallFormat: 'nested',
                            systemPrompt:
                              activeProfile?.systemPrompt ??
                              'You are the AI assistant built into Wrolp Terminal, an SSH terminal and server operations (DevOps / Ops) tool for system administrators. You help users with system administration, command-line operations, debugging, performance tuning, Docker and service management, and understanding server configurations. When asked, run read-only tools on the connected server to investigate. Be concise, practical, and safety-conscious.',
                          }
                          setAiConfig((prev) => {
                            if (!prev) return prev
                            const next = {
                              ...prev,
                              profiles: [...prev.profiles, newProfile],
                              activeId: id,
                            }
                            saveAiConfig(next).catch(() => {})
                            return next
                          })
                          setAiApiKeyInput('')
                          setExpandedProfileId(id)
                        }}
                      >
                        <Icon name="plus" size={14} /> {t('addEndpoint')}
                      </button>
                    </div>
                  )}

                  {/* The assistant's own look (bubble style, streaming) sat under
                      「General」 only because that was the pane that held everything. */}
                  <AiAppearanceSettingsCard />

                  <div className="settings-card">
                    <div className="settings-card-header">
                      <div className="settings-card-icon">
                        <Icon name="lock" size={16} />
                      </div>
                      <div>
                        <h3 className="settings-card-title">{t('aiModeTitle')}</h3>
                        <p className="settings-card-sub">{t('aiModeDesc')}</p>
                      </div>
                    </div>
                    <select
                      className="settings-select"
                      value={aiConfig?.defaultMode ?? 'command'}
                      onChange={(e) => {
                        setAiConfig((prev) => {
                          if (!prev) return prev
                          const next = {
                            ...prev,
                            defaultMode: e.target.value as 'chat' | 'command' | 'read_only',
                          }
                          saveAiConfig(next).catch(() => {})
                          return next
                        })
                      }}
                    >
                      <option value="chat">{t('aiModeChat')}</option>
                      <option value="command">{t('aiModeCommand')}</option>
                      <option value="read_only">{t('aiModeReadOnly')}</option>
                    </select>
                  </div>

                  <div className="settings-card">
                    <div className="settings-card-header">
                      <div className="settings-card-icon">
                        <Icon name="terminal" size={16} />
                      </div>
                      <div>
                        <h3 className="settings-card-title">{t('aiRunInTerminal')}</h3>
                        <p className="settings-card-sub">{t('aiRunInTerminalDesc')}</p>
                      </div>
                    </div>
                    <label className="settings-checkbox-label">
                      <input
                        type="checkbox"
                        checked={aiConfig?.runInTerminal ?? true}
                        onChange={(e) => {
                          setAiConfig((prev) => {
                            if (!prev) return prev
                            const next = { ...prev, runInTerminal: e.target.checked }
                            saveAiConfig(next).catch(() => {})
                            return next
                          })
                        }}
                      />
                      <span>{t('aiRunInTerminalOn')}</span>
                    </label>
                  </div>

                  <AiSessionStorageSettingsCard />

                  <div className="settings-card">
                    <div className="settings-card-header">
                      <div className="settings-card-icon">
                        <Icon name="refresh" size={16} />
                      </div>
                      <div>
                        <h3 className="settings-card-title">{t('aiMaxRounds')}</h3>
                        <p className="settings-card-sub">{t('aiMaxRoundsDesc')}</p>
                      </div>
                    </div>
                    <label className="settings-number-label">
                      <input
                        type="number"
                        min={0}
                        max={1000}
                        value={aiMaxRoundsText}
                        onChange={(e) => {
                          const raw = e.target.value
                          setAiMaxRoundsText(raw)
                          if (raw === '') return
                          const parsed = parseInt(raw, 10)
                          const n = Math.max(0, Math.min(1000, Number.isNaN(parsed) ? 200 : parsed))
                          setAiConfig((prev) => {
                            if (!prev) return prev
                            const next = { ...prev, maxAgentRounds: n }
                            saveAiConfig(next).catch(() => {})
                            return next
                          })
                        }}
                        onBlur={() => {
                          if (aiMaxRoundsText.trim() === '') {
                            setAiMaxRoundsText('200')
                            setAiConfig((prev) => {
                              if (!prev) return prev
                              const next = { ...prev, maxAgentRounds: 200 }
                              saveAiConfig(next).catch(() => {})
                              return next
                            })
                          }
                        }}
                      />
                      <span>{t('aiMaxRoundsUnit')}</span>
                    </label>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
        {tab.tabType !== 'settings' && tab.status === 'disconnected' ? (
          <div
            className="terminal-placeholder"
            style={{
              position: 'absolute',
              inset: 0,
              background: 'rgba(0,0,0,0.55)',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              // The WebGL renderer can put its canvas above the terminal's DOM;
              // keep the retry affordance clickable in real windows too.
              zIndex: 20,
            }}
          >
            <div className="icon">🔌</div>
            <div style={{ color: '#f44747' }}>{t('connectionLost')}</div>
            <div style={{ fontSize: '12px', color: '#888' }}>
              {tab.connectionName} — {tab.host}
            </div>
            {tab.errorMessage && (
              <div
                style={{
                  fontSize: '12px',
                  color: '#808080',
                  marginTop: 8,
                  maxWidth: '560px',
                  wordBreak: 'break-word',
                  textAlign: 'center',
                }}
              >
                {tab.errorMessage}
              </div>
            )}
            {autoRetryAttempt[tab.tabId] != null && (
              <div style={{ fontSize: '12px', color: '#d7ba7d', marginTop: 8 }}>
                {t('autoReconnecting', { attempt: autoRetryAttempt[tab.tabId] })}
              </div>
            )}
            <button
              className="terminal-placeholder-reconnect"
              onClick={(e) => {
                e.stopPropagation()
                handleReconnect(tab.tabId)
              }}
            >
              {t('reconnect')}
            </button>
            <div style={{ fontSize: '12px', color: '#666', marginTop: 8 }}>
              {t('pressEnterToRetry')}
            </div>
          </div>
        ) : tab.tabType !== 'settings' && tab.status === 'error' ? (
          <div
            className="terminal-placeholder"
            style={{
              position: 'absolute',
              inset: 0,
              background: 'rgba(0,0,0,0.55)',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              zIndex: 20,
            }}
          >
            <div style={{ color: '#f44747' }}>
              {t('connectionFailed')}: {tab.connectionName}
            </div>
            {tab.errorMessage && (
              <div
                style={{
                  color: '#808080',
                  fontSize: '12px',
                  marginTop: '8px',
                  maxWidth: '500px',
                  wordBreak: 'break-word',
                  textAlign: 'center',
                }}
              >
                {tab.errorMessage}
              </div>
            )}
            {autoRetryAttempt[tab.tabId] != null && (
              <div style={{ fontSize: '12px', color: '#d7ba7d', marginTop: 8 }}>
                {t('autoReconnecting', { attempt: autoRetryAttempt[tab.tabId] })}
              </div>
            )}
            <button
              className="terminal-placeholder-reconnect"
              onClick={(e) => {
                e.stopPropagation()
                handleReconnect(tab.tabId)
              }}
            >
              {t('reconnect')}
            </button>
            <div style={{ fontSize: '12px', color: '#666', marginTop: 12 }}>
              {t('pressEnterToRetry')}
            </div>
          </div>
        ) : null}
      </div>
    )
  }

  // Render a workspace's split layout as a FLAT list of absolutely-positioned
  // panes (one per leaf) plus divider handles. Panes are keyed by their stable
  // leaf id, so restructuring the tree (split / close) only changes a pane's
  // position/size — the pane DOM (and the terminal portaled into its body) is
  // never remounted, so sessions never reconnect on split/close. The recursive
  // tree is used only to compute each pane's rectangle.
  interface PaneRect {
    left: number
    top: number
    width: number
    height: number
  }

  // Docker log viewer tabs — each is a view on a pane's header (like a file).
  // Defined BEFORE renderPane/terminalContent so the pane header (which renders
  // the log tabs) can reference them without hitting a temporal-dead-zone error.
  const dockerLogTabs = tabs.filter((t) => t.tabType === 'dockerLog' && t.embedded)
  const dockerLogTabsRef = useRef(dockerLogTabs)
  dockerLogTabsRef.current = dockerLogTabs

  // True when the given file-editor tab / docker-log tab has been popped out to
  // a floating window. While floated, the overlay is rendered ONLY in the
  // floating window — the original pane (whose leaf stays in the split tree for
  // overlay floats) must not render it again.
  const isOverlayFloated = (editorKeyOrDlTabId: string | number) =>
    floatingItemsRef.current.some(
      (i) =>
        (i.kind === 'editor' && i.editorKey === editorKeyOrDlTabId) ||
        (i.kind === 'dockerLog' && i.dockerLogTabId === editorKeyOrDlTabId),
    )

  const renderPane = (
    leaf: SplitLeaf,
    focusedLeafIdForRoot: string | null,
    rect: PaneRect,
  ): React.ReactElement => {
    const tab = leaf.tabId != null ? tabs.find((t) => t.tabId === leaf.tabId) : undefined
    const isFocused = leaf.id === focusedLeafIdForRoot
    const isDragSource = paneDrag.source === leaf.id
    const headerHidden = !!hiddenPaneHeaders[leaf.id]
    const headerPeeking = headerHidden && peekPaneHeader === leaf.id
    const togglePaneHeader = () => {
      setHiddenPaneHeaders((prev) => {
        if (!headerHidden) return { ...prev, [leaf.id]: true }
        const next = { ...prev }
        delete next[leaf.id]
        return next
      })
      setPeekPaneHeader(null)
    }
    // Per-session view state: which overlay (if any) this session's pane shows.
    // Files no longer live here — an open file is a tab bar entry with its own
    // surface (see the editor overlay in `terminalContent`) — so `sv` only ever
    // names the terminal or a docker log view.
    const sv = leaf.tabId != null ? getShellView(leaf.tabId) : 'terminal'
    const sessionDockerLogTabs = dockerLogTabs.filter((dt) => dt.jumpTabId === leaf.tabId)
    const dropPos = paneDrag.target === leaf.id ? paneDrag.position : null
    // A non-floated docker log replaces the terminal surface of ITS OWN pane —
    // the whole terminal column (including its status bar) is hidden so the log
    // gets the full pane width. Whether a pane shows the overlay is decided by
    // its per-session `shellView` (sv), not by focus, so switching to another
    // split pane keeps the log open here.
    const overlayVisible = sv.startsWith('dockerlog:') && !isOverlayFloated(sv)
    // Decide where a drop would land from the cursor position within the pane.
    const computePos = (e: React.DragEvent): DropPosition => {
      const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
      const relX = (e.clientX - r.left) / r.width
      const relY = (e.clientY - r.top) / r.height
      if (relX > 0.3 && relX < 0.7 && relY > 0.3 && relY < 0.7) return 'center'
      if (relX < relY && relX < 1 - relY) return 'left'
      if (relX > relY && relX > 1 - relY) return 'right'
      if (relY < relX && relY < 1 - relX) return 'top'
      return 'bottom'
    }
    // Real gap between panes: inset this pane by half the split gap on every edge
    // that is NOT on the workspace boundary (i.e. every edge shared with a sibling
    // pane). `calc()` keeps the fractional-% layout responsive while subtracting a
    // fixed px gap; boundary edges stay flush, so a single unsplit pane has no
    // outer frame. The divider overlay is centred on the seam and is exactly
    // SPLIT_GAP wide, so it fills this gap.
    const gapHalf = SPLIT_GAP / 2
    const insL = rect.left > 1e-6 ? gapHalf : 0
    const insT = rect.top > 1e-6 ? gapHalf : 0
    const insR = rect.left + rect.width < 1 - 1e-6 ? gapHalf : 0
    const insB = rect.top + rect.height < 1 - 1e-6 ? gapHalf : 0
    return (
      <div
        key={leaf.id}
        className={`term-pane${isFocused ? ' focused' : ''}${isDragSource ? ' drag-source' : ''}${dropPos ? ` drop-${dropPos}` : ''}`}
        onMouseDown={() => setFocusedLeafId(leaf.id)}
        onDragOver={(e) => {
          if (!paneDrag.source || paneDrag.source === leaf.id) return
          e.preventDefault()
          e.dataTransfer.dropEffect = 'move'
          const pos = computePos(e)
          if (paneDrag.target !== leaf.id || paneDrag.position !== pos) {
            setPaneDrag((d) => ({ ...d, target: leaf.id, position: pos }))
          }
          paneDragRef.current = { source: paneDrag.source, target: leaf.id, position: pos }
        }}
        onDrop={(e) => {
          // Only accept the drop here; the actual reorder is applied in the
          // grip's `onDragEnd` (which always fires) using `paneDragRef`.
          e.preventDefault()
        }}
        style={{
          position: 'absolute',
          left: `calc(${rect.left * 100}% + ${insL}px)`,
          top: `calc(${rect.top * 100}% + ${insT}px)`,
          width: `calc(${rect.width * 100}% - ${insL + insR}px)`,
          height: `calc(${rect.height * 100}% - ${insT + insB}px)`,
          display: 'flex',
          flexDirection: 'column',
          minWidth: 0,
          minHeight: 0,
        }}
      >
        {headerHidden && (
          <button
            type="button"
            className="term-pane-header-hotzone"
            title={t('paneHeaderPeekHint')}
            aria-label={t('showPaneHeader')}
            onMouseDown={(e) => e.stopPropagation()}
            onMouseEnter={() => setPeekPaneHeader(leaf.id)}
            onFocus={() => setPeekPaneHeader(leaf.id)}
            onClick={(e) => {
              e.stopPropagation()
              togglePaneHeader()
            }}
          />
        )}
        <div
          className={`term-pane-header${headerHidden ? (headerPeeking ? ' is-peek' : ' is-hidden') : ''}`}
          onMouseLeave={() => {
            if (headerHidden) {
              setPeekPaneHeader((cur) => (cur === leaf.id ? null : cur))
            }
          }}
          onBlur={(e) => {
            if (headerHidden && !e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setPeekPaneHeader((cur) => (cur === leaf.id ? null : cur))
            }
          }}
        >
          <span
            className="term-pane-grip"
            title="Drag to reorder this pane"
            draggable
            onMouseDown={(e) => e.stopPropagation()}
            onDragStart={(e) => {
              e.dataTransfer.effectAllowed = 'move'
              e.dataTransfer.setData('text/plain', leaf.id)
              setPaneDrag({ source: leaf.id, target: null, position: null })
              paneDragRef.current = { source: leaf.id, target: null, position: null }
            }}
            onDragEnd={() => {
              const d = paneDragRef.current
              if (d.source && d.target && d.target !== d.source) {
                performPaneMove(d.source, d.target, d.position ?? 'center')
              }
              paneDragRef.current = { source: null, target: null, position: null }
              setPaneDrag({ source: null, target: null, position: null })
            }}
          >
            ⠿
          </span>
          <span
            className="term-pane-title"
            onContextMenu={(e) => {
              // Right-click on a split-pane tab opens the same context menu as the
              // top tab bar (e.g. "Open in File Manager" for local shells).
              e.preventDefault()
              e.stopPropagation()
              if (tab) setTabContextMenu({ x: e.clientX, y: e.clientY, tab, fromPane: true })
            }}
          >
            {tab ? getTabLabel(tab) : 'No terminal'}
          </span>
          {tab?.tabType === 'terminal' ||
          tab?.tabType === 'serial' ||
          tab?.tabType === 'bmc' ||
          tab?.tabType === 'vnc' ||
          tab?.tabType === 'spice' ? (
            <button
              className="term-pane-reconnect"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation()
                handleReconnect(leaf.tabId as number)
              }}
              title={t('reconnect')}
            >
              <Icon name="refresh" size={12} />
            </button>
          ) : null}
          {/* Session recording toggle — only for SSH terminal sessions. */}
          {tab?.tabType === 'terminal' && leaf.tabId != null && (
            <button
              className={'term-pane-record' + (recordingByTab[leaf.tabId] ? ' active' : '')}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation()
                handleToggleRecording(leaf.tabId as number)
              }}
              title={recordingByTab[leaf.tabId] ? t('stopRecording') : t('startRecording')}
            >
              <Icon name="recordButton" size={12} />
            </button>
          )}
          {(tab?.tabType === 'terminal' ||
            tab?.tabType === 'localShell' ||
            tab?.tabType === 'telnet' ||
            tab?.tabType === 'serial' ||
            tab?.tabType === 'bmc') &&
            leaf.tabId != null && (
              <button
                className={'term-pane-ai-toggle' + (showAiByTab[leaf.tabId] ? ' active' : '')}
                // `stopPropagation` keeps the pane from reading this as a drag; the
                // `preventDefault` keeps the click from pulling keyboard focus out of the
                // shell (same rule as the status-bar switches, see `PaneAppearanceToggle`).
                onMouseDown={(e) => {
                  e.stopPropagation()
                  e.preventDefault()
                }}
                onClick={(e) => {
                  e.stopPropagation()
                  setShowAiByTab((prev) => ({
                    ...prev,
                    [leaf.tabId as number]: !prev[leaf.tabId as number],
                  }))
                }}
                title={t('aiToggleTitle')}
              >
                <Icon name="sparkles" size={12} /> {t('aiToggle')}
              </button>
            )}
          {/* Docker logs live on the same pane-header panel as the AI button;
              the `Terminal` chip is what gets you back from one. Each pane shows
              only the logs that belong to ITS OWN session (leaf.tabId). Files are
              no longer here — an open file is a tab bar entry of its own. */}
          <PaneTabsStrip>
            <div
              className={`term-pane-file-tab${sv === 'terminal' ? ' active' : ''}`}
              onClick={(e) => {
                e.stopPropagation()
                if (leaf.tabId != null) setShellViewFor(leaf.tabId, 'terminal')
              }}
              title={t('shellTerminal')}
            >
              <Icon name="terminal" size={11} />
              <span>{t('shellTerminal')}</span>
            </div>
            <span
              className="term-pane-float"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation()
                void floatPane(leaf.id)
              }}
              title={t('floatPane')}
            >
              ⤢
            </span>
            <button
              type="button"
              className="term-pane-header-toggle"
              onMouseDown={(e) => {
                e.stopPropagation()
                e.preventDefault()
              }}
              onClick={(e) => {
                e.stopPropagation()
                togglePaneHeader()
              }}
              data-tooltip={headerHidden ? t('showPaneHeader') : t('hidePaneHeader')}
              aria-label={headerHidden ? t('showPaneHeader') : t('hidePaneHeader')}
            >
              <Icon name={headerHidden ? 'eye' : 'eyeOff'} size={13} />
            </button>
            <span
              className="term-pane-close"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation()
                closePane(leaf.id)
              }}
              title="Close pane"
            >
              ×
            </span>
            {sessionDockerLogTabs
              .filter((dt) => !isOverlayFloated(dt.tabId))
              .map((dt) => (
                <div
                  key={dt.tabId}
                  className={`term-pane-file-tab${sv === `dockerlog:${dt.tabId}` ? ' active' : ''}`}
                  onClick={(e) => {
                    e.stopPropagation()
                    if (leaf.tabId != null) setShellViewFor(leaf.tabId, `dockerlog:${dt.tabId}`)
                  }}
                  title={`${t('dockerLogs')}: ${dt.containerName}`}
                >
                  <span className="term-pane-file-tab-name">📋 {dt.containerName}</span>
                  <span
                    className="term-pane-file-tab-float"
                    onClick={(e) => {
                      e.stopPropagation()
                      // Float the docker log overlay directly (explicit kind), so
                      // it doesn't depend on the global shellView / focus state.
                      void floatPane(leaf.id, { kind: 'dockerLog', dockerLogTabId: dt.tabId })
                    }}
                    title={t('floatPane')}
                  >
                    ⤢
                  </span>
                  <span
                    className="term-pane-file-tab-close"
                    onClick={(e) => {
                      e.stopPropagation()
                      closeDockerLogTab(dt.tabId)
                    }}
                  >
                    ×
                  </span>
                </div>
              ))}
          </PaneTabsStrip>
          {(tab?.tabType === 'vnc' || tab?.tabType === 'spice') && leaf.tabId != null && (
            // Console actions (PNG / USB / Keys / Paste) are portaled here by
            // `VncCanvas` at the far right; the Terminal / float / close chips
            // keep their original position next to the title.
            <span className="term-pane-console-tools" data-console-tools={leaf.tabId} />
          )}
        </div>
        <div
          className="term-pane-body"
          style={{
            flexDirection:
              leaf.tabId != null && showAiByTab[leaf.tabId] && aiFloatingTabId !== leaf.tabId
                ? (() => {
                    const s = aiDockSideByTab[leaf.tabId]
                    return s === 'top' || s === 'bottom' ? 'column' : 'row'
                  })()
                : 'row',
          }}
        >
          {/* Terminal surface — stays mounted even while the file editor is
              shown on the focused pane, so switching tabs never reconnects.
              Hidden entirely (incl. its status bar) when a non-floated overlay
              takes over, so the editor gets the full pane width. */}
          <div
            style={{
              flex: 1,
              minWidth: 0,
              minHeight: 0,
              display: overlayVisible ? 'none' : 'flex',
              flexDirection: 'column',
            }}
          >
            <div
              className="term-pane-term"
              ref={getPaneBodyRef(leaf.id)}
              style={{
                flex: 1,
                minWidth: 0,
                minHeight: 0,
                overflow: 'hidden',
                // Hide the terminal only when a non-floated overlay is active;
                // a floated overlay renders exclusively in its floating window,
                // so the shell stays visible here.
                display: overlayVisible ? 'none' : 'flex',
                flexDirection: 'column',
              }}
            >
              {leaf.tabId == null && (
                <div className="terminal-placeholder">
                  <div className="icon">
                    <Icon name="desktop" />
                  </div>
                  <div>{t('selectConnectionToStart')}</div>
                </div>
              )}
            </div>
            <div className="term-pane-statusbar">
              <div className="tsb-left">
                <span
                  className={`tsb-dot ${tab?.status ?? 'disconnected'}`}
                  title={tab?.status ?? 'disconnected'}
                />
              </div>
              <div className="tsb-right">
                {leaf.tabId != null && (
                  <PaneCommandHistory
                    tabItems={cmdHistoryByTab[leaf.tabId] ?? []}
                    globalItems={globalCmdHistory}
                    open={historyOpenLeaf === leaf.id}
                    onOpenChange={(open) => setHistoryOpenLeaf(open ? leaf.id : null)}
                    onPick={(cmd) => {
                      pasteToTerminal(leaf.tabId as number, cmd)
                      focusTerminal(leaf.tabId as number)
                      setHistoryOpenLeaf(null)
                    }}
                    onForget={(cmd) => forgetCommand(leaf.tabId as number, cmd)}
                    label={`⌃ ${t('termCmdHistory')}`}
                    title={t('termCmdHistoryTitle')}
                    emptyLabel={t('termCmdHistoryEmpty')}
                    tabLabel={t('termCmdHistoryCurrent')}
                    globalLabel={t('termCmdHistoryGlobal')}
                    deleteLabel={t('termCmdHistoryDelete')}
                  />
                )}
                {leaf.tabId != null && (
                  <PaneAppearanceToggle
                    settingKey="terminal.tailRoom"
                    label={`⬓ ${t('termTailRoom')}`}
                    title={t('termTailRoomTitle')}
                    override={tailRoomByPane[leaf.id] ?? null}
                    onChange={(on) => setTailRoomByPane((prev) => ({ ...prev, [leaf.id]: on }))}
                  />
                )}
                {leaf.tabId != null && (
                  <PaneAppearanceToggle
                    settingKey="terminal.lineNumbers"
                    label={`# ${t('termLineNumbers')}`}
                    title={t('termLineNumbersTitle')}
                    override={lineNumbersByPane[leaf.id] ?? null}
                    onChange={(on) => setLineNumbersByPane((prev) => ({ ...prev, [leaf.id]: on }))}
                  />
                )}
                {termSizes[leaf.id]?.cols > 0 && (
                  <span className="tsb-size" title="SSH terminal width × height">
                    {termSizes[leaf.id].cols} × {termSizes[leaf.id].rows}
                  </span>
                )}
              </div>
            </div>
          </div>
          {/* Docked AI chat attached to this pane's shell tab. Hidden while the
              pane is showing a file editor / docker log overlay so the AI panel
              doesn't follow along next to the editor. */}
          {(tab?.tabType === 'terminal' ||
            tab?.tabType === 'localShell' ||
            tab?.tabType === 'telnet' ||
            tab?.tabType === 'serial' ||
            tab?.tabType === 'bmc') &&
            leaf.tabId != null &&
            activeProfile &&
            sv === 'terminal' &&
            showAiByTab[leaf.tabId] &&
            aiFloatingTabId !== leaf.tabId &&
            (() => {
              const tid = leaf.tabId as number
              const side = aiDockSideByTab[tid] ?? 'right'
              const isVertical = side === 'top' || side === 'bottom'
              // Default size is half of the pane; once the user drags the
              // divider the explicit px size takes over (persisted per tab).
              const hasExplicitSize = aiDockSizeByTab[tid] != null
              const size = aiDockSizeByTab[tid] ?? (isVertical ? 220 : 340)
              const dockFlex = hasExplicitSize ? `0 0 ${size}px` : '0 0 50%'
              // Switch dock side (top/bottom = stacked above/below; left/right = beside).
              const setDockSide = (s: 'left' | 'top' | 'right' | 'bottom') =>
                setAiDockSideByTab((prev) => ({ ...prev, [tid]: s }))
              // The terminal/dock separation is a real gap (`.term-pane-body { gap }`)
              // plus a border on the terminal-facing edge. The border comes from the
              // base `.ai-dock-pane` rule (1px solid all round) — no side is
              // overridden to `none` here, so every edge (including the shared one) is
              // framed.
              const dockStyle: React.CSSProperties = isVertical
                ? {
                    height: hasExplicitSize ? size : undefined,
                    flex: dockFlex,
                    minWidth: 0,
                    minHeight: 0,
                    display: 'flex',
                    flexDirection: 'column',
                    order: side === 'top' ? -1 : 0,
                    width: '100%',
                  }
                : {
                    width: hasExplicitSize ? size : undefined,
                    flex: dockFlex,
                    minWidth: 0,
                    minHeight: 0,
                    display: 'flex',
                    flexDirection: 'column',
                    order: side === 'left' ? -1 : 0,
                  }
              // Resize handle sits on the edge adjacent to the terminal.
              const startDockResize = (e: React.MouseEvent) => {
                e.preventDefault()
                e.stopPropagation()
                // Capture the workspace element now — `e.currentTarget` is only
                // valid during dispatch, so it would be null inside onUp.
                const ws = (e.currentTarget as HTMLElement).closest(
                  '.term-workspace',
                ) as HTMLElement | null
                // Without an explicit size the dock renders at 50% — seed the
                // drag baseline with the actual 50% of the workspace so the
                // first drag starts from the on-screen size, not the px fallback.
                const seedSize = hasExplicitSize
                  ? size
                  : ws
                    ? isVertical
                      ? Math.round(ws.clientHeight / 2)
                      : Math.round(ws.clientWidth / 2)
                    : size
                aiDockResizeRef.current = {
                  dir: side,
                  sx: e.clientX,
                  sy: e.clientY,
                  sSize: seedSize,
                }
                const onMove = (ev: MouseEvent) => {
                  const r = aiDockResizeRef.current
                  if (!r) return
                  // Dragging away from the terminal grows the dock.
                  const delta =
                    r.dir === 'right'
                      ? r.sx - ev.clientX
                      : r.dir === 'left'
                        ? ev.clientX - r.sx
                        : r.dir === 'bottom'
                          ? r.sy - ev.clientY
                          : ev.clientY - r.sy
                  const next = Math.max(MIN_DOCK, Math.min(MAX_DOCK, r.sSize + delta))
                  setAiDockSizeByTab((prev) => ({ ...prev, [tid]: next }))
                }
                const onUp = () => {
                  aiDockResizeRef.current = null
                  window.removeEventListener('mousemove', onMove)
                  window.removeEventListener('mouseup', onUp)
                  // Restore normal interaction / cursor.
                  document.body.classList.remove('resizing-h', 'resizing-v', 'resizing-dock')
                  document.body.style.userSelect = ''
                  if (ws) ws.classList.remove('dock-resizing')
                  try {
                    getCurrentWindow().setResizable(true)
                  } catch {
                    /* ignore */
                  }
                }
                // While dragging, block the terminal (xterm) and chat from
                // receiving the mouse so the drag resizes the panes instead of
                // scrolling/selecting content inside them.
                document.body.classList.add(
                  isVertical ? 'resizing-v' : 'resizing-h',
                  'resizing-dock',
                )
                document.body.style.userSelect = 'none'
                if (ws) ws.classList.add('dock-resizing')
                window.addEventListener('mousemove', onMove)
                window.addEventListener('mouseup', onUp)
                try {
                  getCurrentWindow().setResizable(false)
                } catch {
                  /* ignore — internal resize must still work even if window lock fails */
                }
              }
              // For vertical docks the handle is horizontal (top/bottom edge);
              // for horizontal docks it is vertical (left/right edge).
              const resizeHandleStyle: React.CSSProperties = isVertical
                ? {
                    position: 'absolute',
                    left: 0,
                    right: 0,
                    // Sit entirely in the gap between panes so it never overlaps
                    // the chat's top/bottom edge (which would occlude content).
                    [side === 'top' ? 'bottom' : 'top']: -DOCK_GAP,
                    height: DOCK_GAP,
                    cursor: 'ns-resize',
                    zIndex: 5,
                  }
                : {
                    position: 'absolute',
                    top: 0,
                    bottom: 0,
                    [side === 'left' ? 'right' : 'left']: -DOCK_GAP,
                    width: DOCK_GAP,
                    cursor: 'ew-resize',
                    zIndex: 5,
                  }
              // Clear, grouped side buttons: docking position + pop-out/close.
              const sideTitle: Record<'left' | 'top' | 'right' | 'bottom', string> = {
                left: t('aiChatDockLeft'),
                top: t('aiChatDockTop'),
                right: t('aiChatDockRight'),
                bottom: t('aiChatDockBottom'),
              }
              const sideBtn = (
                s: 'left' | 'top' | 'right' | 'bottom',
                icon: 'panelLeft' | 'panelTop' | 'panelRight' | 'panelBottom',
              ) => (
                <button
                  key={s}
                  className={'ai-dock-side-btn' + (side === s ? ' active' : '')}
                  onClick={() => setDockSide(s)}
                  title={sideTitle[s]}
                >
                  <Icon name={icon} size={12} />
                </button>
              )
              return (
                <div className="ai-dock-pane" style={{ ...dockStyle, position: 'relative' }}>
                  <div className="ai-dock-bar" style={{ position: 'relative', zIndex: 6 }}>
                    <span className="ai-dock-bar-title">{t('aiChatTitle')}</span>
                    <div className="ai-dock-sides">
                      {sideBtn('left', 'panelLeft')}
                      {sideBtn('top', 'panelTop')}
                      {sideBtn('right', 'panelRight')}
                      {sideBtn('bottom', 'panelBottom')}
                    </div>
                    <button
                      className="ai-dock-bar-btn"
                      onClick={() => setAiFloatingTabId(tid)}
                      title={t('aiChatPopOut')}
                    >
                      ⤢
                    </button>
                    <button
                      className="ai-dock-bar-btn"
                      onClick={() => setShowAiByTab((prev) => ({ ...prev, [tid]: false }))}
                      title={t('aiChatClose')}
                    >
                      ×
                    </button>
                  </div>
                  <div
                    style={{
                      flex: 1,
                      minHeight: 0,
                      overflow: 'hidden',
                      display: 'flex',
                      flexDirection: 'column',
                    }}
                  >
                    <AiChatPanel
                      tabId={tid}
                      isLocal={connFlagsForType(tab?.tabType).isLocal}
                      isSerial={connFlagsForType(tab?.tabType).isSerial}
                      isTelnet={connFlagsForType(tab?.tabType).isTelnet}
                      config={activeProfile}
                      profiles={aiConfig?.profiles ?? []}
                      onSelectProfile={handleSelectAiProfile}
                      onSelectModel={handleSelectAiModel}
                      conv={getAiConv(tid)}
                      setConv={(u) => setAiConv(tid, u)}
                      floating={false}
                      onToggleFloat={() => setAiFloatingTabId(tid)}
                      onClose={() => setShowAiByTab((prev) => ({ ...prev, [tid]: false }))}
                      onAddCommandSnippet={handleAddCommandSnippet}
                      inputHeight={aiInputHeight > 0 ? aiInputHeight : undefined}
                      onInputHeightChange={handleAiInputHeightChange}
                      onOpenSettings={handleOpenAiSettings}
                      defaultMode={aiConfig?.defaultMode ?? 'command'}
                      defaultMaxAgentRounds={aiConfig?.maxAgentRounds ?? 200}
                    />
                  </div>
                  <div
                    // The gradient highlight has to know which way the seam runs
                    // (see `.ai-dock-resize` in `_ai.scss`): `isVertical` means
                    // the dock is top/bottom, which gets a horizontal handle.
                    className={`ai-dock-resize ${isVertical ? 'is-horizontal' : 'is-vertical'}`}
                    onMouseDown={startDockResize}
                    style={resizeHandleStyle}
                  />
                </div>
              )
            })()}
          {/* Docker log view replaces the terminal surface of its owning pane.
              Skipped when floated — renders only in the floating window.
              Follows the pane's own shellView, not focus. */}
          {sessionDockerLogTabs.some((dt) => sv === `dockerlog:${dt.tabId}`) &&
            (() => {
              const dl = sessionDockerLogTabs.find((dt) => sv === `dockerlog:${dt.tabId}`)
              if (!dl || isOverlayFloated(dl.tabId)) return null
              return (
                <div
                  style={{
                    flex: 1,
                    minWidth: 0,
                    minHeight: 0,
                    overflow: 'hidden',
                    display: 'flex',
                    flexDirection: 'column',
                  }}
                >
                  {/* `key` per docker-log tab (set in `renderLogHost`): without it
                      React reuses the same instance when the pane's shellView
                      switches from `dockerlog:<A>` to `dockerlog:<B>` (same tree
                      position, only props change) — and since DockerLogViewer's
                      initial load lives in a mount-only effect (`[]`), the header
                      would show B while the body still held A's logs and A's live
                      stream (BUGS.md B35). Remounting also stops the old stream
                      via its unmount cleanup. */}
                  {renderLogHost(dl)}
                </div>
              )
            })()}
        </div>
        {/* VS Code-style drop mask: the whole target pane is highlighted as a
            droppable region the moment the cursor enters it (base mask), and a
            stronger overlay shows the exact landing area (left/right/top/
            bottom/center). The move is applied on mouse-up (onDragEnd). */}
        {dropPos && (
          <>
            <div className="drop-mask drop-mask-base" />
            <div className={`drop-mask drop-mask-${dropPos}`} />
          </>
        )}
      </div>
    )
  }

  const renderWorkspacePanes = (
    node: SplitNode,
    focusedLeafIdForRoot: string | null,
  ): React.ReactElement[] => {
    const out: React.ReactElement[] = []
    const walk = (n: SplitNode, rect: PaneRect) => {
      if (n.type === 'leaf') {
        out.push(renderPane(n, focusedLeafIdForRoot, rect))
        return
      }
      const total = n.sizes.reduce((a, b) => a + b, 0) || 1
      let offset = 0
      for (let i = 0; i < n.children.length; i++) {
        const frac = (n.sizes[i] || 0) / total
        const childRect: PaneRect =
          n.dir === 'row'
            ? {
                left: rect.left + offset * rect.width,
                top: rect.top,
                width: frac * rect.width,
                height: rect.height,
              }
            : {
                left: rect.left,
                top: rect.top + offset * rect.height,
                width: rect.width,
                height: frac * rect.height,
              }
        if (i > 0) {
          const pct =
            (n.dir === 'row' ? rect.left + offset * rect.width : rect.top + offset * rect.height) *
            100
          out.push(
            <div
              key={`${n.id}-div-${i}`}
              className={`term-split-divider ${n.dir === 'row' ? 'divider-row' : 'divider-col'}`}
              style={
                n.dir === 'row'
                  ? {
                      position: 'absolute',
                      left: `${pct}%`,
                      top: `${rect.top * 100}%`,
                      height: `${rect.height * 100}%`,
                      transform: 'translateX(-50%)',
                      cursor: 'col-resize',
                      zIndex: 11,
                    }
                  : {
                      position: 'absolute',
                      left: `${rect.left * 100}%`,
                      top: `${pct}%`,
                      width: `${rect.width * 100}%`,
                      transform: 'translateY(-50%)',
                      cursor: 'row-resize',
                      zIndex: 11,
                    }
              }
              onMouseDown={(e) => handleSplitDividerMouseDown(e, n, i)}
            />,
          )
        }
        walk(n.children[i], childRect)
        offset += frac
      }
    }
    walk(node, { left: 0, top: 0, width: 1, height: 1 })
    return out
  }

  // The file the tab bar currently selects, if any. Docked, it takes the whole
  // main area (no workspace is shown); floated, it hands the area back to the
  // session the file came from, so `shownRootId` is that session.
  const activeFileTab = activeTerminalTab?.tabType === 'fileEditor' ? activeTerminalTab : null
  const activeFile = activeFileTab
    ? editorTabs.find((et) => et.key === activeFileTab.editorKey)
    : undefined
  const fileFloated = !!activeFile && isOverlayFloated(activeFile.key)
  const editorActive = !!activeFile && !fileFloated
  const ownerSessionTab = tabs.find((t) => t.tabId === activeFile?.sshTabId)
  const shownRootId = activeFileTab
    ? fileFloated
      ? (ownerSessionTab?.tabId ?? null)
      : null
    : activeTabId
  // The status bar reads out a *connection*. A file has no connection state of
  // its own, so it borrows the session that owns it — otherwise selecting a file
  // would make the bar claim "Connected /etc/nginx/nginx.conf".
  const statusBarTab = activeFileTab ? ownerSessionTab : activeTerminalTab
  // A container log opened while no session tab existed has no pane to sit in, so
  // it is a plain tab-bar entry that takes the main area. `shownRootId` is its own
  // id, which already hides every workspace behind it.
  const activeLogTab =
    activeTerminalTab?.tabType === 'dockerLog' && !activeTerminalTab.embedded
      ? activeTerminalTab
      : null
  // A Kubernetes log / manifest / Helm view is the same kind of entry: no pane
  // tree behind it, so it takes the whole main area while it is selected.
  const activeK8sTab =
    activeTerminalTab != null && K8S_TAB_TYPES.has(activeTerminalTab.tabType)
      ? activeTerminalTab
      : null

  // Portals keep each terminal instance mounted (preserving its SSH session and
  // scrollback) while placing its DOM into the correct pane body, or into the
  // hidden pool when it isn't shown in any pane.
  // A floated terminal pane is NOT torn down — its SAME TerminalComponent instance
  // stays mounted and we simply re-route its DOM into the floating window's body
  // (instead of unmounting it and mounting a fresh one, which would discard the
  // scrollback/output). Map tabId -> floating-body pane id used as the portal dest.
  const floatingTerminalDest = new Map<number, string>()
  for (const fi of floatingItems) {
    // An OS-window float has no body in this window: its terminal must be unmounted
    // here (output is polled per session, so only one window may own it).
    if (fi.os) continue
    if (fi.kind === 'terminal' && fi.tabId != null) {
      floatingTerminalDest.set(fi.tabId, `floatbody-${fi.floatId}`)
    }
  }
  const terminalPortals = tabs
    .filter((t) => isSessionTab(t) || (t.tabType === 'settings' && settingsActive))
    .map((tab) => {
      if (tab.tabType === 'settings') {
        return settingsOverlayRef.current
          ? createPortal(
              renderTerminalForTab(tab, false),
              settingsOverlayRef.current,
              String(tab.tabId),
            )
          : null
      }
      // Route each terminal into the leaf that shows it within its own workspace,
      // or into the floating window's body when the pane is popped out. Every
      // workspace container is always mounted (only visibility toggles), so the
      // portal destination never changes on tab switch — sessions stay mounted
      // and never reconnect.
      const floatLeaf = floatingTerminalDest.get(tab.tabId)
      const leafId = floatLeaf ?? allTabToLeaf.get(tab.tabId)
      const dest = leafId ? paneBodyRefs.current.get(leafId) : null
      if (!leafId || !dest) return null
      // A popped-out terminal is always the focused/active surface within its window.
      // Scoped to the anchor workspace rather than `activeTabId`, because a file or
      // Settings tab is selected while its session keeps its focus.
      const isFocused = floatLeaf != null || (workspaceAnchorId != null && leafId === focusedLeafId)
      // Only the workspace currently shown polls for output; a hidden workspace's
      // terminals keep their scrollback but stop the 100 ms/400 ms loop until
      // they are shown again. A floated pane is always visible.
      const rootId = tab.embedded ? workspaceRootOf(splitTrees, tabs, tab.tabId) : tab.tabId
      const isVisible =
        floatLeaf != null || (!settingsActive && !homeActive && rootId === shownRootId)
      // Stable key: without it, removing one tab shifts the others' array
      // index, making React remount the surviving terminal — which re-runs
      // its connection (looks like the "other pane reconnected").
      // The wrapper's onMouseDown focuses this pane even though the terminal is
      // portaled (React events don't bubble through a portal to the pane div),
      // so clicking a shell window marks its tab as the active/focused one.
      return createPortal(
        <div style={{ height: '100%', width: '100%' }} onMouseDown={() => setFocusedLeafId(leafId)}>
          {renderTerminalForTab(tab, isFocused, leafId, isVisible)}
        </div>,
        dest,
        String(tab.tabId),
      )
    })

  // Top-level terminal tabs (workspaces): each renders its own split layout
  // inside an always-mounted container. Only the active workspace is visible;
  // switching toggles visibility (never remounts), so sessions persist.
  const rootTabs = tabs.filter((t) => isWorkspaceTab(t))

  // The Home page, whoever is showing it: unpinned it is what stands behind an
  // empty stage, pinned it is the body of the tab. One builder for both, so the
  // two mount points cannot drift apart.
  const renderWelcome = () => (
    <WelcomePage
      connections={connections}
      localTerminals={localTerminals}
      activeWorkspaceId={activeWorkspaceId}
      alwaysShowHome={alwaysShowHome}
      onAlwaysShowChange={setHomePinned}
      onOpenConnection={handleSelectConnection}
      onNewConnection={requestNewConnection}
      onOpenLocalTerminal={(entry) =>
        void handleOpenLocalTerminal(
          entry?.cwd,
          entry?.shell,
          entry?.name,
          entry?.distro,
          entry?.id,
        )
      }
      onOpenFiles={() => changeRailMode('files')}
      onOpenNetTools={() => openRailMode('nettools')}
      onOpenCommandList={() => setCommandListOpen(true)}
      onScanNetwork={() =>
        updateLayout((l) => ({
          ...l,
          inspector: { ...l.inspector, visible: true, tab: 'network' },
        }))
      }
    />
  )

  const terminalContent = (
    <div className="terminal-wrapper">
      <div className="terminal-split-root" style={{ position: 'relative' }}>
        {rootTabs.map((root) => {
          const tree = splitTrees[root.tabId] ?? makeLeaf(`leaf-${root.tabId}`, root.tabId)
          const workspaceHidden =
            settingsActive || homeActive || activeK8sTab != null || root.tabId !== shownRootId
          return (
            <div
              key={root.tabId}
              className="term-workspace"
              style={{
                position: 'absolute',
                inset: 0,
                display: workspaceHidden ? 'none' : 'flex',
                flexDirection: 'column',
                minWidth: 0,
                minHeight: 0,
              }}
              onDragOver={(e) => {
                // Accept the pane drag anywhere inside the workspace so the
                // cursor never shows the "no-drop" (prohibited) icon over gaps,
                // the source pane, or the terminal surface — the per-pane
                // onDragOver still decides where the mask lands.
                if (paneDrag.source) {
                  e.preventDefault()
                  e.dataTransfer.dropEffect = 'move'
                }
              }}
            >
              {renderWorkspacePanes(tree, focusedLeafByRoot[root.tabId] ?? null)}
            </div>
          )
        })}

        {/* Floating (pop-out) panes: draggable overlays rendered inside the
              same window. Each mirrors a pane currently removed from the split
              tree; closing one restores the pane to its original spot. */}
        {floatingItems
          .filter((item) => !item.os)
          .map((item) => (
            <FloatingWindow
              key={item.floatId}
              item={item}
              t={t}
              onClose={() => closeFloating(item.floatId)}
              onFocus={() => bringFloatingToFront(item.floatId)}
              onMove={(x, y) => moveFloating(item.floatId, x, y)}
              onResize={(w, h) => resizeFloating(item.floatId, w, h)}
            >
              {/* Terminal floats reuse the SAME mounted TerminalComponent instance
                  (routed into this body by terminalPortals), so its scrollback and
                  output survive the pop-out. Overlay floats (file editor / docker
                  log) render their own content here as before. */}
              <div
                ref={getPaneBodyRef(`floatbody-${item.floatId}`)}
                style={{
                  position: 'absolute',
                  inset: 0,
                  display: 'flex',
                  flexDirection: 'column',
                  overflow: 'hidden',
                }}
              >
                {item.kind === 'terminal' ? null : renderFloatingContent(item)}
              </div>
            </FloatingWindow>
          ))}
        <div
          ref={settingsOverlayRef}
          className="settings-overlay"
          style={{
            position: 'absolute',
            inset: 0,
            overflow: 'auto',
            display: settingsActive ? 'block' : 'none',
          }}
        />
        {/* The pinned Home tab's body. Mounted only while selected — it keeps
            nothing a trip to a terminal would lose (unlike a Monaco buffer), and a
            hidden copy would still hold its recency read open. */}
        {homeActive && <div className="welcome-overlay">{renderWelcome()}</div>}
        {/* The open file, at the full main-area surface. Always mounted and only
            toggled, so Monaco keeps its models — and the scroll position inside
            them — across a trip to the terminal and back. */}
        <div className="editor-overlay" style={{ display: editorActive ? 'flex' : 'none' }}>
          {renderEditorHost(activeFile?.key ?? null, () => {
            if (activeFile) floatEditor(activeFile.key)
          })}
        </div>
        {/* A pane-free container log. Mounted only while selected: the viewer's
            unmount cleanup stops its own follow stream. */}
        {activeLogTab && <div className="dockerlog-overlay">{renderLogHost(activeLogTab)}</div>}
        {/* Kubernetes logs / manifests / Helm views as tab bodies. Mounted only
            while selected: the log viewer's unmount cleanup stops its own follow
            stream, and a text tab re-reads only when a different object is opened. */}
        {activeK8sTab?.k8sHost && (
          <div className="k8s-tab-overlay">
            {activeK8sTab.tabType === 'k8sLog' && activeK8sTab.k8sRef && (
              <K8sLogTab
                key={activeK8sTab.tabId}
                host={activeK8sTab.k8sHost}
                target={activeK8sTab.k8sRef}
                onAskAi={handleOpenAiChat}
              />
            )}
            {activeK8sTab.tabType === 'k8sYaml' && activeK8sTab.k8sRef && (
              <K8sYamlTab
                key={activeK8sTab.tabId}
                host={activeK8sTab.k8sHost}
                target={activeK8sTab.k8sRef}
                draft={k8sYamlDrafts[activeK8sTab.tabId] ?? null}
                onDraftChange={(draft) => setK8sYamlDraft(activeK8sTab.tabId, draft)}
                onDirtyChange={(dirty) => setK8sYamlTabDirty(activeK8sTab.tabId, dirty)}
              />
            )}
            {activeK8sTab.tabType === 'k8sHelmValues' && activeK8sTab.k8sHelm && (
              <K8sHelmValuesTab
                key={activeK8sTab.tabId}
                host={activeK8sTab.k8sHost}
                helm={activeK8sTab.k8sHelm}
              />
            )}
            {activeK8sTab.tabType === 'k8sHelmHistory' && activeK8sTab.k8sHelm && (
              <K8sHelmHistoryTab
                key={activeK8sTab.tabId}
                host={activeK8sTab.k8sHost}
                helm={activeK8sTab.k8sHelm}
              />
            )}
          </div>
        )}
        {/* The dual-pane file view (v8-P5). Mounted only while open: both sides
            are real file panels, and a hidden one would keep listing directories
            and holding SFTP sessions for a view nobody is looking at. */}
        {dualPaneOpen && (
          <div className="dual-pane-overlay">
            <DualFilePane
              tabId={focusedLeafTabId ?? 0}
              remoteTarget={fileTarget}
              fileMode={fileMode}
              onFileModeChange={setFileMode}
              onSelectTarget={setFileTarget}
              hasSession={tabs.some((t) => t.status === 'connected')}
              onEditFile={openInEditor}
              onClose={() => setDualPaneOpen(false)}
            />
          </div>
        )}
        {terminalPortals}
      </div>
      <div ref={terminalPoolRefCb} className="terminal-pool" />
    </div>
  )

  // Mode-panel body — reused for left or right placement. The activity rail owns
  // this column, so exactly ONE panel is mounted at a time; the old sidebar
  // stacked all of them, each with its own collapse switch to make room for the
  // others. One panel per mode is why that switch has nothing left to do.
  const modePanelBody = (() => {
    // Show the Files panel only when the focused pane's connection is connected.
    // In a split, focusedLeafTabId points at the focused pane's session, so the
    // panel tracks whichever connection you clicked into.
    const filesTab =
      focusedLeafTabId != null ? tabs.find((t) => t.tabId === focusedLeafTabId) : null
    // A BMC SOL console has no SFTP filesystem — keep the panel closed for it
    // (same as it would be for a bare serial console).
    const sessionConnected = filesTab?.status === 'connected' && filesTab?.tabType !== 'bmc'
    // A local container's files are read by spawning the CLI, so the panel has a
    // filesystem to show even with no session anywhere — the same reason the Docker
    // group can point at this machine without one, and why a local cluster's pod
    // target does too.
    const showFilePanel =
      sessionConnected || fileTarget?.kind === 'dockerLocal' || fileTarget?.kind === 'k8sPod'
    // Whether the single Docker group renders: it needs a reachable host, and when
    // that host is this machine the daemon has to be answering. (The retry line below
    // covers the installed-but-idle local case, which is the one the user can fix.)
    const panelDockerHost =
      !layout.sidebar.sections.docker.visible ||
      dockerHost == null ||
      (dockerHost.kind === 'local' && !localDocker?.serverRunning)
        ? null
        : dockerHost
    return (
      <>
        {railMode === 'hosts' && layout.sidebar.sections.connections.visible && (
          // The mode column mounts exactly one panel, so this soaks up whatever
          // height the filter row above it leaves — the modes that have one are
          // the only reason it is not `flex: 1` on the panel itself. It used to
          // share the column with other sections, each with its own pixel height.
          <div className="collapsible-section" style={{ flex: 1, overflow: 'hidden' }}>
            <ConnectionManager
              connections={connections}
              openConnectionIds={
                new Set(tabs.map((t) => t.connectionId).filter((id): id is string => id != null))
              }
              onConnect={(_config, _tabId) => {
                // Not used
              }}
              onTabClosed={closeTab}
              activeTabId={activeTabId}
              onConnectionChange={handleConnectionChange}
              onError={(text) => setToast({ kind: 'error', text })}
              onSelectConnection={handleSelectConnection}
              onScanNetwork={() =>
                updateLayout((l) => ({
                  ...l,
                  inspector: { ...l.inspector, visible: true, tab: 'network' },
                }))
              }
              onSplitRight={(conn) => handleOpenSplit(conn, 'row')}
              onSplitDown={(conn) => handleOpenSplit(conn, 'column')}
              sidebarWidth={sidebarWidth}
              localTerminals={localTerminals}
              localTerminalGroups={localTerminalGroups}
              onOpenLocalTerminal={(entry) =>
                handleOpenLocalTerminal(entry.cwd, entry.shell, entry.name, entry.distro, entry.id)
              }
              onOpenLocalSplit={(entry, direction) =>
                handleOpenLocalSplit(
                  entry.cwd,
                  entry.shell,
                  direction,
                  entry.name,
                  entry.distro,
                  entry.id,
                )
              }
              onOpenLocalDir={handleOpenLocalDir}
              onLocalTerminalsChanged={reloadLocalTerminals}
              collapsedGroups={activeCollapsedGroups}
              onCollapsedGroupsChange={handleCollapsedGroupsChange}
              groups={groups}
              filter={navFilter}
              onClearFilter={() => setNavQuery('')}
              onToast={(text) => setToast({ kind: 'success', text })}
              activeConnectionId={activeSnippetConnectionId}
              tunnels={tunnels}
              onStartTunnel={handleStartTunnel}
              onRemoveTunnel={handleRemoveTunnel}
              onTunnelsChanged={loadTunnels}
              openNewConnection={newConnectionRequested}
              onNewConnectionOpened={clearNewConnectionRequest}
            />
          </div>
        )}

        {railMode === 'files' && showFilePanel && layout.sidebar.sections.files.visible && (
          <>
            {/* Files section (session, or a jump/docker target) */}
            <div className="collapsible-section" style={{ flex: 1, overflow: 'hidden' }}>
              {(() => {
                // Server label shown in the file panel header: the SSH
                // connection of the focused tab (host:port), or a docker
                // target's container.
                const ftabId = focusedLeafTabId ?? 0
                const ftab = tabs.find((t) => t.tabId === ftabId)
                const fconn = ftab?.connectionId
                  ? connections.find((c) => c.id === ftab.connectionId)
                  : undefined
                // When the connection name equals the host (a common case),
                // drop the redundant name and show only host:port.
                const hostLabel = fconn
                  ? fconn.name === fconn.host
                    ? `${fconn.host}:${fconn.port}`
                    : `${fconn.name} (${fconn.host}:${fconn.port})`
                  : (ftab?.connectionName ?? undefined)
                // Docker targets: show BOTH the host machine and the container
                // name (e.g. "prod (10.0.0.5:22) → docker:nginx"). Pod targets say
                // the same thing for a cluster (`→ pod:apps/web-0`), WSL targets
                // show the distribution; other non-session targets (jump) use
                // their own targetLabel.
                const podLabel = (t: Extract<TargetRef, { kind: 'k8sPod' }>) =>
                  `pod:${t.namespace}/${t.pod}${t.container ? `:${t.container}` : ''}`
                const serverLabel = fileTarget
                  ? isDockerTarget(fileTarget)
                    ? // Only a jump-host container is reached *through* that session — a
                      // local container's files have no host to name.
                      hostLabel && fileTarget.kind === 'docker'
                      ? `${hostLabel} → docker:${fileTarget.container}`
                      : `docker:${fileTarget.container}`
                    : fileTarget.kind === 'k8sPod'
                      ? fileTarget.host.kind === 'ssh' && hostLabel
                        ? `${hostLabel} → ${podLabel(fileTarget)}`
                        : podLabel(fileTarget)
                      : fileTarget.kind === 'wsl'
                        ? fileTarget.distro
                          ? `WSL (${fileTarget.distro})`
                          : 'WSL'
                        : undefined
                  : hostLabel
                const fileConn = fileTarget
                  ? fileTarget.kind === 'session' ||
                    fileTarget.kind === 'local' ||
                    fileTarget.kind === 'wsl'
                    ? (() => {
                        const tId = fileTarget.tabId
                        const t = tabs.find((x) => x.tabId === tId)
                        return t?.connectionId
                          ? connections.find((c) => c.id === t.connectionId)
                          : undefined
                      })()
                    : fconn
                  : fconn
                const currentUser = fileTarget
                  ? fileTarget.kind === 'jumpRemote' || fileTarget.kind === 'dockerSsh'
                    ? fileTarget.auth.username
                    : fileTarget.kind === 'docker' || fileTarget.kind === 'dockerLocal'
                      ? (fileTarget.user ?? undefined)
                      : fileTarget.kind === 'k8sPod'
                        ? undefined
                        : fileConn?.username
                  : fileConn?.username
                return (
                  <FilePanel
                    key={fileTarget ? JSON.stringify(fileTarget) : 'session'}
                    ref={fileTreeRef}
                    tabId={ftabId}
                    isConnected={true}
                    hasSession={sessionConnected}
                    serverLabel={serverLabel}
                    currentUser={currentUser}
                    defaultPath={
                      isDockerTarget(fileTarget) || fileTarget?.kind === 'k8sPod'
                        ? '/'
                        : fileTarget?.kind === 'local' || fileTarget?.kind === 'wsl'
                          ? // Empty path resolves to the user's home directory
                            // in the backend (WSL: the distribution's $HOME);
                            // "/" would map to a Windows drive root instead.
                            (tabs.find((t) => t.tabId === fileTarget.tabId)?.localShellCwd ?? '')
                          : // Session target: open the file panel at the connection's
                            // startup directory (same directory the terminal cd's
                            // into on connect), falling back to home.
                            (() => {
                              const sTabId =
                                fileTarget?.kind === 'session' ? fileTarget.tabId : ftabId
                              const sTab = tabs.find((t) => t.tabId === sTabId)
                              const sConn = sTab?.connectionId
                                ? connections.find((c) => c.id === sTab.connectionId)
                                : undefined
                              // Prefer the Terminal-reported real cwd (follows `cd`)
                              // over the startup dir / '.' (which the backend resolves
                              // to the login $HOME and would mis-track the panel).
                              return cwdByTab[sTabId] ?? sConn?.startupDir ?? '.'
                            })()
                    }
                    targetRef={fileTarget ?? undefined}
                    fileMode={fileMode}
                    onFileModeChange={setFileMode}
                    onSelectTarget={setFileTarget}
                    syncEnabled={syncEnabled}
                    remoteCwd={cwdByTab[ftabId] ?? null}
                    onToggleSync={() => {
                      const next = !syncEnabled
                      setSyncEnabled(next)
                      try {
                        localStorage.setItem('wrolp-sync-enabled', next ? '1' : '0')
                      } catch {
                        // ignore localStorage errors
                      }
                    }}
                    onSetStartupDir={handleSetStartupDir}
                    onEditFile={openInEditor}
                  />
                )
              })()}
            </div>
          </>
        )}

        {/* One Docker group, whose host is whichever daemon the focused terminal can
            reach — see `dockerHost`. Splitting or switching panes swaps the container
            list along with the Files panel above it, and a machine with only a local
            daemon gets the same group with nothing connected. The head's metadata run
            is what names the host it is reading (`4 · docker 29.8.0` vs `0 · web:22`). */}
        {railMode === 'containers' &&
          (() => {
            const host = panelDockerHost
            if (!host) return null
            const isLocal = host.kind === 'local'
            return (
              <>
                <div className="collapsible-section" style={{ flex: 1, overflow: 'hidden' }}>
                  <DockerPanel
                    host={host}
                    refreshSignal={dockerRefreshKey}
                    serverLabel={
                      isLocal
                        ? localDocker?.serverVersion
                          ? `${localDocker.bin} ${localDocker.serverVersion}`
                          : undefined
                        : (() => {
                            const dt = tabs.find((t) => t.tabId === host.jumpTabId)
                            const dc = dt?.connectionId
                              ? connections.find((c) => c.id === dt.connectionId)
                              : undefined
                            return dc
                              ? dc.name === dc.host
                                ? `${dc.host}:${dc.port}`
                                : `${dc.name} (${dc.host}:${dc.port})`
                              : dt?.connectionName
                          })()
                    }
                    activeContainer={
                      isLocal
                        ? fileTarget?.kind === 'dockerLocal'
                          ? fileTarget.container
                          : null
                        : fileTarget?.kind === 'docker'
                          ? fileTarget.container
                          : null
                    }
                    filter={navFilter}
                    onOpenContainer={(c) => handleOpenContainer(host, c)}
                    onEnterShell={(c) => handleEnterContainerShell(host, c)}
                    onAnalyzeContainer={(c) => handleAnalyzeContainer(host, c)}
                    onViewLogs={(c) => handleViewContainerLogs(host, c)}
                    onRestartContainer={(c) => runDockerVerb(host, c, 'restart')}
                    onStopContainer={(c) => runDockerVerb(host, c, 'stop')}
                    onStartContainer={(c) => runDockerVerb(host, c, 'start')}
                    onDeleteContainer={(c) => runDockerVerb(host, c, 'rm')}
                    onDeleteImage={(imageRef) => runDockerImageRmi(host, imageRef)}
                    onExportImage={(imageRef) => runDockerImageExport(host, imageRef)}
                    onExportImageToHost={(imageRef, path) =>
                      runDockerImageExportToHost(host, imageRef, path)
                    }
                  />
                </div>
              </>
            )
          })()}
        {/* A CLI that is installed but has no daemon is the one case the user can fix
            themselves (start Docker Desktop), so it gets a retry line — but only while the
            group would actually be pointing here, not while an SSH session owns the head.
            No CLI at all stays silent — that row would be permanent noise on every machine
            without Docker. */}
        {railMode === 'containers' &&
          layout.sidebar.sections.docker.visible &&
          dockerHost?.kind === 'local' &&
          localDocker?.installed &&
          !localDocker.serverRunning && (
            <button
              type="button"
              className="docker-local-retry"
              title={localDocker.message || undefined}
              disabled={localDockerProbing}
              onClick={() => probeLocalDockerNow(true)}
            >
              {t('dockerLocalUnavailable')}
            </button>
          )}
        {/* Keep selections per host while remounting transient dialogs and streams. */}
        {railMode === 'k8s' && k8sHost && (
          <div className="collapsible-section" style={{ flex: 1, overflow: 'hidden' }}>
            <K8sPanel
              key={k8sScopeKey}
              host={k8sHost}
              scope={k8sScopes[k8sScopeKey] ?? DEFAULT_K8S_SCOPE}
              onScopeChange={updateK8sScope}
              filter={navFilter}
              activePod={fileTarget?.kind === 'k8sPod' ? fileTarget.pod : null}
              connectionId={k8sConnectionId}
              connectionName={k8sConnectionName}
              resolveRuleHost={resolveK8sRuleHost}
              onExecPod={(target) => void handleExecK8sPod(target)}
              onDebugPod={(target) => void handleDebugK8sPod(target)}
              onBrowsePod={handleBrowsePod}
              onOpenLogs={handleOpenK8sLogs}
              onOpenYaml={handleOpenK8sYaml}
              onOpenHelmValues={handleOpenK8sHelmValues}
              onOpenHelmHistory={handleOpenK8sHelmHistory}
            />
          </div>
        )}
        {railMode === 'git' && gitHost && (
          <div className="collapsible-section" style={{ flex: 1, overflow: 'hidden' }}>
            <GitPanel key={gitHostKey} host={gitHost} suggestedPath={gitSuggestedPath} />
          </div>
        )}
        {/* Sessions — recorded terminal sessions get their own column instead of
            being buried in the drawer. */}
        {railMode === 'sessions' && (
          <div className="collapsible-section" style={{ flex: 1, overflow: 'hidden' }}>
            <SessionListPanel
              connections={connections}
              onPlaySession={(session) => {
                setSessionToView(session)
                setLayout((l) => ({
                  ...l,
                  bottomPanel: { ...l.bottomPanel, shown: true, visible: true },
                }))
              }}
              // Command extraction lands in the drawer's command-set tab, so the
              // request is handed over the same way a replay is.
              onExtractCommands={(commands) => {
                setPrefillCommands(commands)
                setLayout((l) => ({
                  ...l,
                  bottomPanel: { ...l.bottomPanel, shown: true, visible: true },
                }))
              }}
            />
          </div>
        )}
        {/* Network file tools — the built-in FTP/HTTP/TFTP servers and the TFTP
            client. It used to be a modal; as a mode it can stay open beside a
            terminal instead of covering one. */}
        {railMode === 'nettools' && (
          <div className="collapsible-section" style={{ flex: 1, overflow: 'hidden' }}>
            <NetToolsPanel />
          </div>
        )}
      </>
    )
  })()

  // The rail's mode column. Still the sidebar in layout terms (same width, same
  // divider, same left/right placement) — it just holds one panel now.
  const sidebarEl = showSidebar ? (
    <div
      className="sidebar-container mode-panel"
      style={{ width: sidebarWidth, minWidth: sidebarWidth }}
      data-rail-mode={railMode}
    >
      {/* The filter belongs to whichever panel can use it: hosts and containers
          filter their list, files and sessions have their own controls. */}
      {(railMode === 'hosts' || railMode === 'containers' || railMode === 'k8s') && (
        <div className="nav-search">
          <Icon name="search" size={12} />
          <input
            type="text"
            value={navQuery}
            onChange={(e) => setNavQuery(e.target.value)}
            placeholder={t('navSearchPlaceholder')}
            aria-label={t('search')}
            spellCheck={false}
          />
          {navQuery && (
            <button
              type="button"
              className="nav-search-clear"
              onClick={() => setNavQuery('')}
              aria-label={t('clearSearch')}
              title={t('clearSearch')}
            >
              <Icon name="x" size={11} />
            </button>
          )}
        </div>
      )}
      {modePanelBody}
    </div>
  ) : null

  // ---- Titlebar tab strip ----
  // The workspace tabs used to own a `.tab-bar` row above the panes; they now ride
  // in the titlebar itself. App keeps the state and handlers, Titlebar owns the
  // slot and layout.
  const titlebarTabs = (
    <div className="tb-tab-scroll" ref={tabScrollRef} onWheel={handleTabWheel}>
      {tabs
        .filter((tab) => !tab.embedded)
        .map((tab, idx) => {
          // A file tab's unsaved marker comes from the buffer it points
          // at; the TabInfo itself never knows about edits.
          const file =
            tab.tabType === 'fileEditor'
              ? editorTabs.find((e) => e.key === tab.editorKey)
              : undefined
          // A file's tooltip says where it came from as well as what it is:
          // the same path can be open from two different boxes, and the tab
          // label alone cannot tell them apart.
          const origin = file ? describeFileOrigin(file.sshTabId, file.targetRef) : null
          return (
            <div
              key={tab.tabId}
              className={`tab-item ${tab.tabType === 'home' ? 'tab-home' : ''}${tab.tabId === activeTabId ? ' active' : ''}${tabDragIndex === idx ? ' drag-over' : ''}`}
              draggable={tab.tabType !== 'home'}
              title={
                file
                  ? origin
                    ? `${file.path}\n${t('openedFrom', { name: origin })}`
                    : file.path
                  : undefined
              }
              onClick={() => handleTabClick(tab.tabId)}
              onDragStart={(e) => handleTabDragStart(e, idx)}
              onDragOver={(e) => handleTabDragOver(e, idx)}
              onDrop={(e) => handleTabDrop(e, idx)}
              onDragEnd={handleTabDragEnd}
              onContextMenu={(e) => {
                e.preventDefault()
                e.stopPropagation()
                setTabContextMenu({ x: e.clientX, y: e.clientY, tab })
              }}
            >
              <Icon className="tab-icon" name={getTabIcon(tab)} size={13} />
              <span className="tab-label">{getTabLabel(tab)}</span>
              {file?.isDirty && <span className="tab-dirty" title={t('unsavedChanges')} />}
              <button
                type="button"
                className="tab-close"
                onClick={(e) => {
                  e.stopPropagation()
                  // An editor tab closes the file (with the unsaved-changes
                  // prompt), not the session it came from.
                  if (tab.tabType === 'fileEditor' && tab.editorKey)
                    requestCloseEditorTab(tab.editorKey)
                  else closeTab(tab.tabId)
                }}
                aria-label={tab.tabType === 'home' ? t('unpinHome') : t('closeTab')}
                title={tab.tabType === 'home' ? t('unpinHome') : undefined}
              >
                <Icon name="x" size={11} />
              </button>
            </div>
          )
        })}
    </div>
  )

  const titlebarTabsTrailing = (
    <>
      <span className="vdiv" />
      <button
        type="button"
        className="icon-btn"
        onClick={() => {
          // `hideInspector` rather than a bare visibility flip, so the
          // tab-bar control and the column's own ✕ leave the same state.
          if (inspectorOpen) {
            hideInspector()
            return
          }
          updateLayout((l) => ({
            ...l,
            inspector: { ...l.inspector, visible: true },
          }))
        }}
        aria-label={inspectorOpen ? t('closeInspector') : t('openInspector')}
        title={`${inspectorOpen ? t('closeInspector') : t('openInspector')} (${shortcutLabel('toggleInspector')})`}
        data-on={inspectorOpen ? 'true' : undefined}
      >
        <Icon name="inspector" size={14} />
      </button>
    </>
  )

  return (
    // Light theme always renders opaque (the matching slider is disabled in Settings).
    <div
      className="app-container"
      style={{ '--win-opacity': isLightTheme ? 1 : opacity } as React.CSSProperties}
    >
      {/* Custom titlebar. Unmounted in minimal mode along with every other band
          — `MinimalModeBar` is what takes over dragging the window there. */}
      {!minimalMode && (
        <Titlebar
          onSettings={handleOpenSettings}
          onAiChat={() => handleOpenAiChat()}
          onCommandList={() => setCommandListOpen((prev) => !prev)}
          onNetworkScan={() =>
            updateLayout((l) => ({
              ...l,
              inspector: { ...l.inspector, visible: true, tab: 'network' },
            }))
          }
          onCommandPalette={() => setPaletteOpen(true)}
          onMinimalMode={toggleMinimalMode}
          workspace={
            <WorkspaceSelector
              workspaces={workspaces}
              activeId={activeWorkspaceId}
              onSwitch={handleWorkspaceSwitch}
              onCreate={handleWorkspaceCreate}
              onDelete={handleWorkspaceDelete}
              onRename={handleWorkspaceRename}
            />
          }
          tabs={titlebarTabs}
          tabsTrailing={titlebarTabsTrailing}
        />
      )}

      {/* v8 shell: the rail is the window's mode switcher and always sits on the
          left edge, outside the sidebar's own left/right placement. */}
      <div className="app-body">
        {!minimalMode && (
          <ActivityRail
            mode={railMode}
            onModeChange={toggleRailMode}
            // Same test the Files section used to apply to itself: a connected
            // session, or a local container target (which needs no session).
            filesAvailable={
              tabs.some((tab) => tab.status === 'connected') ||
              fileTarget?.kind === 'dockerLocal' ||
              fileTarget?.kind === 'k8sPod'
            }
            containersAvailable={!!dockerHost}
            k8sAvailable={!!k8sHost}
            gitAvailable={!!gitHost}
            onSettings={handleOpenSettings}
          />
        )}

        {/* The three regions are ordered by which edge each column is docked to, not
          by DOM order — see the `order` rules on `.main-content`. */}
        <div
          className={`main-content ${layout.sidebar.side === 'left' ? 'nav-left' : 'nav-right'} ${
            layout.inspector.side === 'left' ? 'insp-left' : 'insp-right'
          }`}
        >
          {!minimalMode && layout.sidebar.side === 'left' && sidebarEl}
          {!minimalMode && layout.sidebar.side === 'left' && showSidebar && (
            <div className="panel-divider" onMouseDown={handleDividerMouseDown} />
          )}

          {/* Terminal area (right) */}
          <div
            className={`terminal-area ${layout.bottomPanel.pos === 'right' ? 'panel-right' : ''}`}
          >
            <div className="terminal-main">
              {/* Tab right-click context menu (SSH terminals + local shell tabs) */}
              {tabContextMenu &&
                ((tabContextMenu.tab.tabType === 'terminal' && tabContextMenu.tab.connectionId) ||
                  tabContextMenu.tab.tabType === 'localShell') && (
                  <div
                    ref={tabContextMenuRef}
                    className="tab-context-menu"
                    style={{ left: tabContextMenu.x, top: tabContextMenu.y }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    {tabContextMenu.tab.tabType === 'localShell' && (
                      <div
                        className="context-menu-item"
                        onClick={() => openLocalShellDir(tabContextMenu.tab)}
                      >
                        {t('openInFileManager')}
                      </div>
                    )}
                    <div
                      className="context-menu-item"
                      onClick={() => duplicateTab(tabContextMenu.tab, tabContextMenu.fromPane)}
                    >
                      {t('duplicateTab')}
                    </div>
                  </div>
                )}

              {/* Shell pane. The view tab bar (Terminal + open files) sits at the
              top; the content area below it shows EITHER the terminal split
              tree OR the file editor. `terminalContent` stays mounted in the
              same DOM position regardless of the active view so opening a file
              never remounts the TerminalComponent (which would trigger a fresh
              connect() and lose focus). */}
              <div className="shell-pane" style={{ flex: 1, minHeight: 0 }}>
                <div
                  className="shell-pane-body"
                  style={{ display: 'flex', flex: 1, minHeight: 0, flexDirection: 'row' }}
                >
                  <div
                    style={{
                      display: 'flex',
                      flex: 1,
                      minHeight: 0,
                      // `min-width: 0`: without it this flex item's automatic
                      // minimum is the welcome page's min-content, and a narrow
                      // window then clips the grid's right column instead of
                      // letting it reflow.
                      minWidth: 0,
                      flexDirection: 'column',
                    }}
                  >
                    {/* With no tab at all there is no terminal to show, and an empty
                      black rectangle is the least useful answer — so the stage
                      becomes the ways back in (`WelcomePage`). A Settings tab
                      counts as a tab and takes the stage as before; a pinned Home
                      tab is the same page with a bar entry of its own, drawn by the
                      overlay inside `terminalContent`. */}
                    {tabs.length === 0 ? renderWelcome() : terminalContent}
                  </div>
                </div>
              </div>
            </div>

            {/* Floating AI chat panel (popped out from a shell tab) */}
            {aiFloatingTabId !== null &&
              activeProfile &&
              (() => {
                const MIN_W = 280
                const MIN_H = 240
                const startResize = (e: React.MouseEvent, dir: string) => {
                  e.preventDefault()
                  e.stopPropagation()
                  aiFloatResizeRef.current = {
                    dir,
                    sx: e.clientX,
                    sy: e.clientY,
                    sw: aiFloatSize.w,
                    sh: aiFloatSize.h,
                  }
                  const onMove = (ev: MouseEvent) => {
                    const r = aiFloatResizeRef.current
                    if (!r) return
                    let { w, h } = { w: r.sw, h: r.sh }
                    let { x, y } = aiFloatPos
                    const dx = ev.clientX - r.sx
                    const dy = ev.clientY - r.sy
                    if (r.dir.includes('e')) w = Math.max(MIN_W, r.sw + dx)
                    if (r.dir.includes('s')) h = Math.max(MIN_H, r.sh + dy)
                    if (r.dir.includes('w')) {
                      w = Math.max(MIN_W, r.sw - dx)
                      x = aiFloatPos.x - (w - r.sw)
                    }
                    if (r.dir.includes('n')) {
                      h = Math.max(MIN_H, r.sh - dy)
                      y = aiFloatPos.y - (h - r.sh)
                    }
                    setAiFloatSize({ w, h })
                    setAiFloatPos({ x, y })
                  }
                  const onUp = () => {
                    aiFloatResizeRef.current = null
                    window.removeEventListener('mousemove', onMove)
                    window.removeEventListener('mouseup', onUp)
                  }
                  window.addEventListener('mousemove', onMove)
                  window.addEventListener('mouseup', onUp)
                }
                const resizeHandles: { dir: string; style: React.CSSProperties; cursor: string }[] =
                  [
                    {
                      dir: 'n',
                      style: { top: -3, left: 8, right: 8, height: 6 },
                      cursor: 'ns-resize',
                    },
                    {
                      dir: 's',
                      style: { bottom: -3, left: 8, right: 8, height: 6 },
                      cursor: 'ns-resize',
                    },
                    {
                      dir: 'w',
                      style: { left: -3, top: 8, bottom: 8, width: 6 },
                      cursor: 'ew-resize',
                    },
                    {
                      dir: 'e',
                      style: { right: -3, top: 8, bottom: 8, width: 6 },
                      cursor: 'ew-resize',
                    },
                    {
                      dir: 'nw',
                      style: { top: -3, left: -3, width: 10, height: 10 },
                      cursor: 'nwse-resize',
                    },
                    {
                      dir: 'ne',
                      style: { top: -3, right: -3, width: 10, height: 10 },
                      cursor: 'nesw-resize',
                    },
                    {
                      dir: 'sw',
                      style: { bottom: -3, left: -3, width: 10, height: 10 },
                      cursor: 'nesw-resize',
                    },
                    {
                      dir: 'se',
                      style: { bottom: -3, right: -3, width: 10, height: 10 },
                      cursor: 'nwse-resize',
                    },
                  ]
                return (
                  <div
                    className="ai-floating-panel"
                    style={{
                      position: 'fixed',
                      left: aiFloatPos.x,
                      top: aiFloatPos.y,
                      width: aiFloatSize.w,
                      height: aiFloatSize.h,
                      zIndex: 1000,
                      display: 'flex',
                      flexDirection: 'column',
                      boxShadow: '0 8px 30px rgba(0,0,0,0.5)',
                      borderRadius: 'var(--r-3)',
                      overflow: 'hidden',
                      background: 'var(--bg-secondary, #151a21)',
                      border: '1px solid var(--border, #232b36)',
                    }}
                  >
                    <div
                      className="ai-floating-header"
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        padding: '6px 10px',
                        cursor: 'move',
                        background: 'var(--bg-tertiary, #1b222c)',
                        borderBottom: '1px solid var(--border, #232b36)',
                        userSelect: 'none',
                      }}
                      onMouseDown={(e) => {
                        aiFloatDragRef.current = {
                          dx: e.clientX - aiFloatPos.x,
                          dy: e.clientY - aiFloatPos.y,
                        }
                        const onMove = (ev: MouseEvent) => {
                          setAiFloatPos({
                            x: ev.clientX - (aiFloatDragRef.current?.dx ?? 0),
                            y: ev.clientY - (aiFloatDragRef.current?.dy ?? 0),
                          })
                        }
                        const onUp = () => {
                          aiFloatDragRef.current = null
                          window.removeEventListener('mousemove', onMove)
                          window.removeEventListener('mouseup', onUp)
                        }
                        window.addEventListener('mousemove', onMove)
                        window.addEventListener('mouseup', onUp)
                      }}
                    >
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 4,
                          fontSize: 12,
                          color: 'var(--text-secondary, #aaa)',
                        }}
                      >
                        <Icon name="sparkles" size={12} /> {t('aiChatTitle')} ·{' '}
                        {tabs.find((t) => t.tabId === aiFloatingTabId)?.connectionName ||
                          t('shellTerminal')}
                      </span>
                      <button
                        className="ai-float-header-btn"
                        onClick={() => setAiFloatingTabId(null)}
                        title={t('aiChatDockBack')}
                      >
                        <Icon name="panelRight" size={12} /> {t('aiChatDock')}
                      </button>
                    </div>
                    <div
                      style={{
                        flex: 1,
                        minWidth: 0,
                        minHeight: 0,
                        display: 'flex',
                        flexDirection: 'column',
                      }}
                    >
                      <AiChatPanel
                        tabId={aiFloatingTabId}
                        isLocal={
                          connFlagsForType(tabs.find((t) => t.tabId === aiFloatingTabId)?.tabType)
                            .isLocal
                        }
                        isSerial={
                          connFlagsForType(tabs.find((t) => t.tabId === aiFloatingTabId)?.tabType)
                            .isSerial
                        }
                        isTelnet={
                          connFlagsForType(tabs.find((t) => t.tabId === aiFloatingTabId)?.tabType)
                            .isTelnet
                        }
                        config={activeProfile}
                        profiles={aiConfig?.profiles ?? []}
                        onSelectProfile={handleSelectAiProfile}
                        onSelectModel={handleSelectAiModel}
                        conv={getAiConv(aiFloatingTabId)}
                        setConv={(u) => setAiConv(aiFloatingTabId, u)}
                        floating
                        onToggleFloat={() => setAiFloatingTabId(null)}
                        onClose={() => {
                          setShowAiByTab((prev) => ({ ...prev, [aiFloatingTabId]: false }))
                          setAiFloatingTabId(null)
                        }}
                        inputHeight={aiInputHeight}
                        onInputHeightChange={handleAiInputHeightChange}
                        onOpenSettings={handleOpenAiSettings}
                        defaultMode={aiConfig?.defaultMode ?? 'command'}
                        defaultMaxAgentRounds={aiConfig?.maxAgentRounds ?? 200}
                        onAddCommandSnippet={handleAddCommandSnippet}
                      />
                    </div>
                    {resizeHandles.map((h) => (
                      <div
                        key={h.dir}
                        onMouseDown={(e) => startResize(e, h.dir)}
                        style={{
                          position: 'absolute',
                          ...h.style,
                          cursor: h.cursor,
                          zIndex: 1001,
                        }}
                      />
                    ))}
                  </div>
                )
              })()}

            {/* Bottom panel — session recordings & command sets. `shown` is the
                status bar's toggle: false unmounts the drawer entirely, header
                strip included, so the workspace gets the room back. */}
            {!minimalMode &&
              bottomPanelShown &&
              layout.bottomPanel.pos === 'right' &&
              bottomPanelExpanded && (
                <div className="panel-divider-v" onMouseDown={handlePanelDividerMouseDown} />
              )}
            {!minimalMode &&
              bottomPanelShown &&
              layout.bottomPanel.pos === 'bottom' &&
              bottomPanelExpanded && (
                <div className="panel-divider-h" onMouseDown={handleBottomDividerMouseDown} />
              )}
            {!minimalMode && bottomPanelShown && (
              <BottomPanel
                connections={connections}
                activeTabId={focusedLeafTabId}
                pendingSession={sessionToView}
                onPendingSessionConsumed={() => setSessionToView(null)}
                prefillCommands={prefillCommands}
                onPrefillConsumed={() => setPrefillCommands(null)}
                expanded={bottomPanelExpanded}
                pos={layout.bottomPanel.pos}
                size={layout.bottomPanel.size}
                onToggleExpanded={() =>
                  updateLayout((l) => ({
                    ...l,
                    bottomPanel: { ...l.bottomPanel, visible: !l.bottomPanel.visible },
                  }))
                }
              />
            )}
          </div>

          {/* Inspector — read-outs about the focused tab. Docked, it is placed
          before the right-docked sidebar so the sidebar stays flush with the
          window edge; floated, it leaves the row entirely (`position: fixed`), so
          the resizer goes with it and the workspace takes back the column's
          width. Same element in both states — see `InspectorPanel`. */}
          {!minimalMode && inspectorOpen && (
            <InspectorPanel
              connections={connections}
              activeTabId={focusedLeafTabId}
              width={layout.inspector.width}
              tab={layout.inspector.tab}
              side={layout.inspector.side}
              float={inspectorFloat}
              onTabChange={(tab) =>
                updateLayout((l) => ({ ...l, inspector: { ...l.inspector, tab } }))
              }
              onClose={hideInspector}
              onToggleFloat={toggleInspectorFloat}
              onDockSide={dockInspectorSide}
              onFloatMove={moveInspectorFloat}
              onFloatResize={resizeInspectorFloat}
              onFloatFocus={focusInspectorFloat}
              onColumnResizeStart={handleInspectorResizeMouseDown}
              dockerAnalysisTarget={dockerAnalysisTarget}
              onDockerAnalyzed={() => setDockerAnalysisTarget(null)}
              ai={aiPanelNode}
              network={networkPanelNode}
            />
          )}
          {!minimalMode && layout.sidebar.side === 'right' && showSidebar && (
            <div className="panel-divider" onMouseDown={handleDividerMouseDown} />
          )}
          {!minimalMode && layout.sidebar.side === 'right' && sidebarEl}
        </div>
      </div>

      {!minimalMode && showStatusBar && (
        <StatusBar
          tab={statusBarTab}
          termSize={focusedLeafId ? termSizes[focusedLeafId] : undefined}
          recording={focusedLeafTabId != null ? recordingByTab[focusedLeafTabId] : undefined}
          panelShown={bottomPanelShown}
          panelDock={layout.bottomPanel.pos}
          onTogglePanel={() =>
            updateLayout((l) => ({
              ...l,
              // `visible` is left alone: showing the drawer again puts it back the
              // way it was (expanded stays expanded), which is what a hide/show
              // toggle should restore.
              bottomPanel: { ...l.bottomPanel, shown: !l.bottomPanel.shown },
            }))
          }
          update={updateInfo && showUpdateBanner ? { ...updateInfo, state: updateState } : null}
          onDownloadUpdate={() => void handleDownloadUpdate()}
          onDismissUpdate={() => setShowUpdateBanner(false)}
        />
      )}

      {/* The way out of minimal mode. It is the only chrome the mode keeps — a
          strip on the top edge that reveals itself on hover and doubles as the
          window's drag handle once the titlebar is gone. */}
      {minimalMode && <MinimalModeBar onExit={toggleMinimalMode} fullscreen={minimalFullscreen} />}

      {/* Ctrl+K command palette — the shell's one entry point for "open this /
          do that". It is portalled to <body>, so DOM order here is irrelevant. */}
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        connections={connections}
        onOpenConnection={handleSelectConnection}
        onRunCommand={handleSendSnippetToTerminal}
        onOpenCommandList={() => setCommandListOpen(true)}
        onOpenDualPane={openDualPane}
        // Same action as Home's CTA: the form lives in the hosts panel, so the
        // palette parks the rail there and asks the panel to open it.
        onNewConnection={requestNewConnection}
        onScanNetwork={() =>
          updateLayout((l) => ({
            ...l,
            inspector: { ...l.inspector, visible: true, tab: 'network' },
          }))
        }
        onOpenSettings={handleOpenSettings}
        onOpenAi={() => handleOpenAiChat()}
      />

      {/* Screen readers announce the toast without stealing focus: errors
          interrupt (assertive), everything else waits for a pause (polite).
          Focus and hover both hold the auto-dismiss window so it cannot vanish
          while being read or while tabbing to the close button. */}
      {toast && (
        <div
          className={`toast toast-${toast.kind}`}
          role={toast.kind === 'error' ? 'alert' : 'status'}
          aria-live={toast.kind === 'error' ? 'assertive' : 'polite'}
          aria-atomic="true"
          onMouseEnter={() => setToastHeldFor(toast.text)}
          onMouseLeave={() => setToastHeldFor(null)}
          onFocus={() => setToastHeldFor(toast.text)}
          onBlur={() => setToastHeldFor(null)}
        >
          {toast.kind === 'progress' ? (
            <span className="toast-spinner" />
          ) : toast.kind === 'info' ? (
            <span className="toast-icon">ℹ</span>
          ) : (
            <span className="toast-icon">{toast.kind === 'success' ? '✓' : '✕'}</span>
          )}
          <span className="toast-text">{toast.text}</span>
          {/* Only the ✕ dismisses. The whole strip used to be a click target, which
              meant a message you were reading closed itself the moment you
              mis-clicked inside it — and it left no keyboard-reachable way to
              dismiss at all. */}
          <button
            type="button"
            className="toast-close"
            onClick={() => setToast(null)}
            aria-label={t('close')}
            title={t('close')}
          >
            ✕
          </button>
        </div>
      )}

      {/* Floating command list (command snippets) */}
      <CommandListPanel
        open={commandListOpen}
        onClose={() => setCommandListOpen(false)}
        activeTabId={focusedLeafTabId}
        connections={connections}
        activeConnectionId={activeSnippetConnectionId}
        onSendToTerminal={handleSendSnippetToTerminal}
        reloadKey={commandListReloadKey}
      />

      {/* Ask before closing an editor tab with unsaved changes */}
      {pendingCloseEditorKey && (
        <ConfirmDialog
          title={t('unsavedChanges')}
          message={t('closeEditorConfirmMessage')}
          saveLabel={t('saveAndClose')}
          confirmLabel={t('discardAndClose')}
          danger
          onSave={() => void confirmCloseSave()}
          onConfirm={confirmCloseDiscard}
          onCancel={confirmCloseCancel}
        />
      )}

      {/* A pod image with no shell at all (distroless / scratch): `kubectl exec` can
          only fail, so offer the ephemeral container instead. */}
      {noShellTarget != null && (
        <ConfirmDialog
          title={t('k8sNoShellTitle')}
          message={t('k8sNoShellMessage', { pod: noShellTarget.pod })}
          confirmLabel={t('k8sDebugShell')}
          cancelLabel={t('cancel')}
          onConfirm={() => {
            const target = noShellTarget
            setNoShellTarget(null)
            void handleDebugK8sPod(target)
          }}
          onCancel={() => setNoShellTarget(null)}
        />
      )}

      {/* Ask before closing a manifest tab whose edits were never applied. The tab
          may have gone with its session while the dialog was up — then there is
          nothing left to ask about. */}
      {pendingCloseK8sYaml != null && tabs.some((tab) => tab.tabId === pendingCloseK8sYaml) && (
        <ConfirmDialog
          title={t('unsavedChanges')}
          message={t('k8sYamlDiscardMessage')}
          confirmLabel={t('k8sYamlDiscard')}
          cancelLabel={t('cancel')}
          danger
          onConfirm={() => {
            const id = pendingCloseK8sYaml
            setPendingCloseK8sYaml(null)
            void closeTab(id, { force: true })
          }}
          onCancel={() => setPendingCloseK8sYaml(null)}
        />
      )}

      {/* Ask before closing a terminal / pane that still has open files */}
      {pendingClose && (
        <ConfirmDialog
          title={
            pendingClose.dirtyKeys.length > 0
              ? t('unsavedChanges')
              : t('closeTerminalWithFilesTitle')
          }
          message={
            pendingClose.dirtyKeys.length > 0
              ? t('closeTerminalDirtyMessage', {
                  name: pendingClose.label,
                  count: pendingClose.fileCount,
                })
              : t('closeTerminalWithFilesMessage', {
                  name: pendingClose.label,
                  count: pendingClose.fileCount,
                })
          }
          saveLabel={pendingClose.dirtyKeys.length > 0 ? t('saveAllAndClose') : undefined}
          onSave={
            pendingClose.dirtyKeys.length > 0 ? () => void confirmPendingCloseSave() : undefined
          }
          confirmLabel={
            pendingClose.dirtyKeys.length > 0 ? t('discardAllAndClose') : t('closeFilesAndTerminal')
          }
          danger
          onConfirm={confirmPendingCloseDiscard}
          onCancel={cancelPendingClose}
        />
      )}

      {/* Tunnel auto-stopped because the server refused forwarding */}
      {tunnelFatalInfo && (
        <ConfirmDialog
          title={t('tunnelStoppedTitle')}
          message={t('tunnelStoppedMessage', {
            host: tunnelFatalInfo.host,
            port: tunnelFatalInfo.port,
          })}
          confirmLabel={t('ok')}
          onConfirm={() => setTunnelFatalInfo(null)}
          onCancel={() => setTunnelFatalInfo(null)}
        />
      )}

      {/* Tray → Quit asks first: the close button only hides to the tray, so
          this is the one action that really ends the app — and it takes every
          live session with it. */}
      {trayQuitConfirm && (
        <ConfirmDialog
          title={t('trayQuitTitle')}
          message={t('trayQuitMessage')}
          confirmLabel={t('trayQuit')}
          cancelLabel={t('cancel')}
          danger
          onConfirm={() => {
            setTrayQuitConfirm(false)
            void quitApp()
          }}
          onCancel={() => setTrayQuitConfirm(false)}
        />
      )}

      {/* Tray → Hide Tray Icon asks first: once the icon is gone the close
          button quits, and the way back is the Settings switch. */}
      {trayHideConfirm && (
        <ConfirmDialog
          title={t('trayHideTrayTitle')}
          message={t('trayHideTrayMessage')}
          confirmLabel={t('trayHideTrayConfirm')}
          cancelLabel={t('cancel')}
          onConfirm={() => {
            setTrayHideConfirm(false)
            try {
              // Persisting the choice is what hides the icon: the settings
              // subscription pushes `set_tray_visible(false)`, and the switch
              // in Settings → Appearance shows it off from now on.
              applySettingChanges({ 'ui.showTray': false }, 'user')
            } catch (err) {
              console.error('Failed to persist the hidden tray:', err)
            }
          }}
          onCancel={() => setTrayHideConfirm(false)}
        />
      )}
    </div>
  )
}
