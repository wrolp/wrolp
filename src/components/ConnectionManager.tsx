import React, { useState, useCallback, useMemo, useRef, useEffect } from 'react'
import { createPortal } from 'react-dom'
import { v4 as uuidv4 } from 'uuid'
import { open } from '@tauri-apps/plugin-dialog'
import { listen } from '@tauri-apps/api/event'
import type {
  ConnectionConfig,
  LocalTerminalEntry,
  SerialPortView,
  BaudCandidate,
  TunnelConfig,
  TunnelInfo,
} from '../types'
import { isWslShell } from '../lib/pasteGuard'
import { OverlayScroll } from './OverlayScroll'
import { isDismissKey } from '../lib/keybindings'
import {
  saveConnection as saveConn,
  deleteConnection,
  reorderConnections,
  renameGroup,
  deleteGroup,
  getLocalTerminals,
  saveLocalTerminals,
  listWslDistros,
  addTunnel,
  updateTunnel,
  stopTunnel,
  listSerialPorts,
  detectSerialBaud,
} from '../commands'
import { useCustomScrollbar } from '../hooks/useCustomScrollbar'
import { Icon } from './Icon'
import { shellIconName } from '../lib/shellIcon'
import { useI18n } from '../i18n'
import type { TranslationKey } from '../i18n/en'
import { ClearableInput } from './ClearableInput'

/** BMC (IPMI 2.0 SOL) is implemented but has not been verified against real
 *  hardware yet, so its "create new" entry stays hidden in the connection
 *  editor until it is. The connection kind itself is still supported: saved
 *  BMC connections keep opening normally. */
const BMC_ENTRY_VISIBLE = false

interface ConnectionManagerProps {
  connections: ConnectionConfig[]
  /** Ids of connections that currently have an open tab — the edit modal's
   *  "Update & Open" button only shows for a connection that is NOT already open. */
  openConnectionIds?: Set<string>
  onConnect: (config: ConnectionConfig, tabId: number) => void
  onTabClosed: (tabId: number) => void
  activeTabId: number | null
  onConnectionChange: () => void
  /** Report a failure the sidebar cannot show inline (e.g. a failed save). */
  onError?: (text: string) => void
  onSelectConnection: (config: ConnectionConfig) => void
  /** Open the inspector's subnet-scan tab. The scan used to be a modal mounted
   * here; it is a column now, so this component only asks for it. */
  onScanNetwork: () => void
  onSplitRight: (config: ConnectionConfig) => void
  onSplitDown: (config: ConnectionConfig) => void
  sidebarWidth: number
  localTerminals?: LocalTerminalEntry[]
  onOpenLocalTerminal?: (entry: LocalTerminalEntry) => void
  onOpenLocalSplit?: (entry: LocalTerminalEntry, direction: 'row' | 'column') => void
  /** Open a local terminal entry's directory in the OS file manager. */
  onOpenLocalDir?: (entry: LocalTerminalEntry) => void
  onLocalTerminalsChanged?: () => void
  collapsedGroups?: string[]
  onCollapsedGroupsChange?: (value: string[]) => void
  /**
   * The nav column's single filter box. It narrows both the connection list and
   * the local-terminal entries; there was no text search on either before, which
   * is why the nav redesign puts one above the whole column instead of one per
   * panel. Raw text — matching is case-insensitive, display is not.
   */
  filter?: string
  /** Active SSH tunnels, used to mark saved definitions as running. */
  tunnels?: TunnelInfo[]
  /** Start a saved tunnel definition (opens/auto-connects a tab if needed). */
  onStartTunnel?: (connectionId: string, config: import('../types').TunnelConfig) => void
  /** Delete a saved tunnel definition (backend also stops it if running). */
  onRemoveTunnel?: (connectionId: string, tunnelId: string) => void
  onTunnelsChanged?: () => void
  /** A one-shot ask from the shell (Home's CTA, the palette) to open the
   *  new-connection form. The form is owned here, so the ask is a flag and the
   *  shell clears it via `onNewConnectionOpened` once the modal is up. */
  openNewConnection?: boolean
  onNewConnectionOpened?: () => void
}

// Built-in shell presets selectable for a local terminal entry.
const SHELL_PRESETS: { value: string; labelKey: TranslationKey }[] = [
  { value: 'cmd', labelKey: 'shellCmd' },
  { value: 'pwsh', labelKey: 'shellPwsh' },
  { value: 'powershell', labelKey: 'shellPowerShell' },
  { value: 'bash', labelKey: 'shellBash' },
  { value: 'wsl', labelKey: 'shellWsl' },
  { value: 'gitbash', labelKey: 'shellGitBash' },
]

const UNGROUPED = '__ungrouped__'

/**
 * The nav column's filter predicate. `q` is lower-cased by the caller so the
 * work is not redone per row.
 * `username` and `host` are in here because "root@build-04" is what a machine
 * actually is to someone with thirty of them, and `group` is matched so typing
 * a group name narrows to that group rather than hiding it — a group header is
 * only ever rendered from whatever survived.
 */
function matchesFilter(conn: ConnectionConfig, q: string): boolean {
  return [conn.name, conn.host, conn.username, conn.group].some((field) =>
    field?.toLowerCase().includes(q),
  )
}

export const ConnectionManager: React.FC<ConnectionManagerProps> = ({
  connections,
  openConnectionIds,
  onConnect,
  onTabClosed,
  activeTabId,
  onConnectionChange,
  onError,
  onSelectConnection,
  onScanNetwork,
  onSplitRight,
  onSplitDown,
  sidebarWidth,
  localTerminals = [],
  onOpenLocalTerminal,
  onOpenLocalSplit,
  onOpenLocalDir,
  onLocalTerminalsChanged,
  collapsedGroups = [],
  onCollapsedGroupsChange,
  filter = '',
  tunnels = [],
  onStartTunnel,
  onRemoveTunnel,
  onTunnelsChanged,
  openNewConnection = false,
  onNewConnectionOpened,
}) => {
  const { t } = useI18n()
  const [showModal, setShowModal] = useState(false)
  const [editing, setEditing] = useState<ConnectionConfig | null>(null)
  // `editing` doubles as the template when duplicating: the modal prefills every
  // field from it but saves under a fresh id, so near-identical connections don't
  // have to be re-typed.
  const [duplicating, setDuplicating] = useState(false)
  const [defaultGroup, setDefaultGroup] = useState<string>('')
  const [contextMenu, setContextMenu] = useState<{
    x: number
    y: number
    conn: ConnectionConfig
  } | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<{
    title: string
    message: string
    onConfirm: () => void | Promise<void>
  } | null>(null)
  const [groupContextMenu, setGroupContextMenu] = useState<{
    x: number
    y: number
    group: string
  } | null>(null)
  // In-app rename dialog (the native `window.prompt` looked like an OS popup in
  // the WebView and cannot be themed). `error` is a backend/validation message.
  const [groupRename, setGroupRename] = useState<{
    oldName: string
    value: string
    error: string
  } | null>(null)
  const [tunnelForm, setTunnelForm] = useState<ConnectionConfig | null>(null)
  // When set, the tunnel form edits the definition with this id instead of adding a new one.
  const [tunnelEditTarget, setTunnelEditTarget] = useState<{
    connId: string
    tunnelId: string
  } | null>(null)
  const [tunnelFormError, setTunnelFormError] = useState('')
  const [tfLocalPort, setTfLocalPort] = useState('')
  const [tfRemoteHost, setTfRemoteHost] = useState('')
  const [tfRemotePort, setTfRemotePort] = useState('')
  const [tfName, setTfName] = useState('')
  const [tunnelStarting, setTunnelStarting] = useState(false)

  // The shell's "new connection" ask (Home's CTA, the palette). The form lives
  // here, so the ask is a flag turned into the same modal the panel's own "+"
  // opens — a fresh form, no template. Cleared immediately so a later remount
  // of the panel cannot resurrect it.
  useEffect(() => {
    if (!openNewConnection) return
    setEditing(null)
    setDuplicating(false)
    setDefaultGroup('')
    setShowModal(true)
    onNewConnectionOpened?.()
  }, [openNewConnection, onNewConnectionOpened])

  // Drag-and-drop state
  const dragDataRef = useRef<{
    type: 'connection' | 'group'
    id?: string
    group: string
  } | null>(null)
  const [dragOverTarget, setDragOverTarget] = useState<{
    key: string // 'conn:<id>' | 'group:<key>' | 'group-end:<key>'
    position: 'before' | 'after'
  } | null>(null)

  const groupOf = (conn: ConnectionConfig) => conn.group?.trim() || UNGROUPED

  /**
   * Compute the new full order of connection IDs (and any group changes)
   * after a drag-and-drop operation, then persist via reorder_connections.
   */
  const handleDrop = useCallback(
    async (
      dropType: 'connection' | 'group' | 'group-end',
      dropConnId: string | undefined,
      dropGroup: string,
      dropPosition: 'before' | 'after',
    ) => {
      const drag = dragDataRef.current
      if (!drag) return

      const allConns = [...connections]
      const groupUpdates: Record<string, string> = {}

      if (drag.type === 'connection') {
        const dragConn = allConns.find((c) => c.id === drag.id)
        if (!dragConn) return

        // Remove dragged connection from the list
        const filtered = allConns.filter((c) => c.id !== drag.id)

        // If group changed, queue a group update
        if (drag.group !== dropGroup) {
          groupUpdates[drag.id!] = dropGroup === UNGROUPED ? '' : dropGroup
        }

        let insertIdx: number
        if (dropType === 'group') {
          // Drop on group header → add to end of that group
          const groupConns = filtered.filter((c) => groupOf(c) === dropGroup)
          if (groupConns.length === 0) {
            insertIdx = filtered.length // empty group → end of list
          } else {
            const lastInGroup = groupConns[groupConns.length - 1]
            insertIdx = filtered.findIndex((c) => c.id === lastInGroup.id) + 1
          }
        } else {
          // Drop on a connection item
          const dropIdx = filtered.findIndex((c) => c.id === dropConnId)
          if (dropIdx < 0) return
          insertIdx = dropPosition === 'after' ? dropIdx + 1 : dropIdx
        }

        filtered.splice(insertIdx, 0, dragConn)

        const orderedIds = filtered.map((c) => c.id)
        await reorderConnections(
          orderedIds,
          Object.keys(groupUpdates).length > 0 ? groupUpdates : undefined,
        )
      } else if (drag.type === 'group' && dropType === 'group') {
        // Reordering whole groups — move all of dragGroup before/after dropGroup
        if (drag.group === dropGroup) return

        const dragGroupConns = allConns.filter((c) => groupOf(c) === drag.group)
        if (dragGroupConns.length === 0) return

        const remaining = allConns.filter((c) => groupOf(c) !== drag.group)

        // Find the first connection of dropGroup in remaining
        const firstDropIdx = remaining.findIndex((c) => groupOf(c) === dropGroup)
        if (firstDropIdx < 0) {
          // Drop group doesn't exist in remaining → append to end
          remaining.push(...dragGroupConns)
          const orderedIds = remaining.map((c) => c.id)
          await reorderConnections(orderedIds)
        } else {
          const insertIdx = dropPosition === 'after' ? firstDropIdx + 1 : firstDropIdx
          const newOrder = [
            ...remaining.slice(0, insertIdx),
            ...dragGroupConns,
            ...remaining.slice(insertIdx),
          ]
          const orderedIds = newOrder.map((c) => c.id)
          await reorderConnections(orderedIds)
        }
      }

      dragDataRef.current = null
      setDragOverTarget(null)
      onConnectionChange()
    },
    [connections, onConnectionChange],
  )

  /** Determine before/after based on cursor Y relative to element center */
  const computeDropPosition = (e: React.DragEvent, el: HTMLElement): 'before' | 'after' => {
    const rect = el.getBoundingClientRect()
    return e.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
  }

  const {
    listRef,
    thumbHeight,
    thumbTop,
    showThumb,
    onScroll,
    onThumbMouseDown,
    onMouseEnter,
    onMouseLeave,
  } = useCustomScrollbar()

  // Group connections by `group` field, preserving insertion order
  const grouped = useMemo(() => {
    const q = filter.toLowerCase()
    const map = new Map<string, ConnectionConfig[]>()
    for (const conn of connections) {
      if (q && !matchesFilter(conn, q)) continue
      const key = conn.group?.trim() || UNGROUPED
      if (!map.has(key)) map.set(key, [])
      map.get(key)!.push(conn)
    }
    return Array.from(map.entries())
  }, [connections, filter])

  // While filtering, group collapse state is ignored: a hidden match is worse
  // than an unexpectedly open group, and the user's own collapse choices are
  // untouched the moment the box clears. Same rule the command drawer uses.
  const searching = filter.length > 0
  // The header count is what is actually in the list below it, so a filter that
  // halves the list halves the number instead of leaving "12" over three rows.
  const shownCount = grouped.reduce((n, [, conns]) => n + conns.length, 0)

  const toggleGroup = (key: string) => {
    const next = collapsedGroups.includes(key)
      ? collapsedGroups.filter((g) => g !== key)
      : [...collapsedGroups, key]
    onCollapsedGroupsChange?.(next)
  }

  const handleEdit = (conn: ConnectionConfig) => {
    setEditing(conn)
    setDuplicating(false)
    setShowModal(true)
  }

  const handleDuplicate = (conn: ConnectionConfig) => {
    setEditing(conn)
    setDuplicating(true)
    setShowModal(true)
  }

  const handleDelete = async (conn: ConnectionConfig) => {
    setConfirmDelete({
      title: t('deleteConnection'),
      message: t('deleteConnectionConfirm', { name: conn.name }),
      onConfirm: () => deleteConnection(conn.id).then(onConnectionChange),
    })
    setContextMenu(null)
  }

  const openTunnelForm = (conn: ConnectionConfig) => {
    setTunnelFormError('')
    setTfLocalPort('')
    setTfRemoteHost('')
    setTfRemotePort('')
    setTfName('')
    setTunnelEditTarget(null)
    setTunnelForm(conn)
  }

  const openTunnelEditForm = (conn: ConnectionConfig, def: TunnelConfig) => {
    setTunnelFormError('')
    setTfLocalPort(String(def.localPort))
    setTfRemoteHost(def.remoteHost)
    setTfRemotePort(String(def.remotePort))
    setTfName(def.name ?? '')
    setTunnelEditTarget({ connId: conn.id, tunnelId: def.id })
    setTunnelForm(conn)
  }

  // Save a new tunnel definition under the connection. It is not started here;
  // clicking the definition node in the tree starts it on demand.
  const handleSaveTunnel = async () => {
    if (!tunnelForm) return
    const localPort = Number(tfLocalPort)
    const remotePort = Number(tfRemotePort)
    if (!Number.isInteger(localPort) || localPort <= 0 || localPort > 65535) {
      setTunnelFormError(t('tunnelBadLocalPort'))
      return
    }
    if (!Number.isInteger(remotePort) || remotePort <= 0 || remotePort > 65535) {
      setTunnelFormError(t('tunnelBadRemotePort'))
      return
    }
    const remoteHost = tfRemoteHost.trim()
    if (!remoteHost) {
      setTunnelFormError(t('tunnelBadRemoteHost'))
      return
    }
    setTunnelStarting(true)
    setTunnelFormError('')
    try {
      if (tunnelEditTarget) {
        await updateTunnel(tunnelEditTarget.connId, tunnelEditTarget.tunnelId, {
          id: tunnelEditTarget.tunnelId,
          name: tfName.trim() || undefined,
          localAddr: undefined,
          localPort,
          remoteHost,
          remotePort,
        })
      } else {
        await addTunnel(tunnelForm.id, {
          id: uuidv4(),
          name: tfName.trim() || undefined,
          localAddr: undefined,
          localPort,
          remoteHost,
          remotePort,
        })
      }
      setTunnelForm(null)
      setTunnelEditTarget(null)
      onConnectionChange()
    } catch (e) {
      setTunnelFormError(String(e))
    } finally {
      setTunnelStarting(false)
    }
  }

  const handleStopTunnel = async (id: number) => {
    try {
      await stopTunnel(id)
      onTunnelsChanged?.()
    } catch (e) {
      console.error('Failed to stop tunnel:', e)
    }
  }

  const handleRemoveTunnel = async (connId: string, tunnelId: string) => {
    try {
      await onRemoveTunnel?.(connId, tunnelId)
    } catch (e) {
      console.error('Failed to remove tunnel:', e)
    }
  }

  const openGroupRename = (oldName: string) => {
    setGroupContextMenu(null)
    setGroupRename({ oldName, value: oldName, error: '' })
  }

  const submitGroupRename = async () => {
    if (!groupRename) return
    const newName = groupRename.value.trim()
    if (!newName) {
      setGroupRename({ ...groupRename, error: t('groupNameRequired') })
      return
    }
    if (newName === groupRename.oldName) {
      setGroupRename(null)
      return
    }
    try {
      await renameGroup(groupRename.oldName, newName)
      // Keep collapsed state in sync with the renamed group
      if (collapsedGroups.includes(groupRename.oldName)) {
        onCollapsedGroupsChange?.(
          collapsedGroups.filter((g) => g !== groupRename.oldName).concat(newName),
        )
      }
      setGroupRename(null)
      onConnectionChange()
    } catch (e) {
      setGroupRename({ ...groupRename, error: String(e) })
    }
  }

  useEffect(() => {
    if (!groupRename) return
    const onKey = (e: KeyboardEvent) => {
      if (isDismissKey(e)) {
        e.preventDefault()
        setGroupRename(null)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [groupRename])

  const handleDeleteGroup = async (groupName: string) => {
    if (confirm(t('deleteGroupConfirm', { group: groupName }))) {
      await deleteGroup(groupName)
      if (collapsedGroups.includes(groupName)) {
        onCollapsedGroupsChange?.(collapsedGroups.filter((g) => g !== groupName))
      }
      onConnectionChange()
    }
    setGroupContextMenu(null)
  }

  /** Saved tunnel definitions of a connection, rendered as tree children.
   *  Clicking a node toggles it: start when inactive, stop when running. */
  const renderTunnels = (conn: ConnectionConfig) => {
    const defs = conn.tunnels ?? []
    if (defs.length === 0) return null
    return (
      <div className="conn-tunnels">
        {defs.map((def) => {
          const active = tunnels.find(
            (tun) => tun.connectionId === conn.id && tun.configId === def.id,
          )
          const localAddr = active?.localAddr ?? `${def.localAddr ?? '127.0.0.1'}:${def.localPort}`
          return (
            <div
              className={`conn-tunnel${active ? ' active' : ''}`}
              key={def.id}
              title={
                active
                  ? `${t('stopTunnel')} — ${localAddr} → ${def.remoteHost}:${def.remotePort}`
                  : `${t('startTunnel')} — ${localAddr} → ${def.remoteHost}:${def.remotePort}`
              }
              onClick={() => {
                if (active) {
                  void handleStopTunnel(active.id)
                } else {
                  onStartTunnel?.(conn.id, def)
                }
              }}
            >
              <Icon name="link" size={11} className="conn-tunnel-icon" />
              {def.name && <span className="conn-tunnel-name">{def.name}</span>}
              <span className="conn-tunnel-local">{localAddr}</span>
              <span className="conn-tunnel-arrow">→</span>
              <span className="conn-tunnel-remote">
                {def.remoteHost}:{def.remotePort}
              </span>
              {/* Open/close toggle button */}
              {active ? (
                <span
                  className="conn-tunnel-toggle active"
                  title={t('stopTunnel')}
                  onClick={(e) => {
                    e.stopPropagation()
                    void handleStopTunnel(active.id)
                  }}
                >
                  <Icon name="pause" size={10} />
                </span>
              ) : (
                <span
                  className="conn-tunnel-toggle"
                  title={t('startTunnel')}
                  onClick={(e) => {
                    e.stopPropagation()
                    onStartTunnel?.(conn.id, def)
                  }}
                >
                  <Icon name="play" size={10} />
                </span>
              )}
              {/* Edit definition button */}
              <span
                className="conn-tunnel-edit"
                title={t('editTunnel')}
                onClick={(e) => {
                  e.stopPropagation()
                  openTunnelEditForm(conn, def)
                }}
              >
                <Icon name="edit" size={10} />
              </span>
              <span
                className="conn-tunnel-del"
                title={t('deleteTunnel')}
                onClick={(e) => {
                  e.stopPropagation()
                  void handleRemoveTunnel(conn.id, def.id)
                }}
              >
                <Icon name="trash" size={10} />
              </span>
            </div>
          )
        })}
      </div>
    )
  }

  return (
    <>
      <div className="sidebar">
        {/* The rail already answers "which panel is this column showing", so the
            head is a label row with the list's two verbs on it — no fold switch. */}
        <div className="panel-head sec">
          <span className="panel-title">{t('connections')}</span>
          <span className="cnt">{shownCount}</span>
          <button
            type="button"
            className="icon-btn"
            onClick={onScanNetwork}
            title={t('scanNetwork')}
            aria-label={t('scanNetwork')}
          >
            {/* Same glyph and size as the titlebar's scan button — the magnifier
                here read as "search the list", which the nav filter already does. */}
            <Icon name="scan" size={14} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => {
              setEditing(null)
              setDuplicating(false)
              setShowModal(true)
            }}
            title={t('newConnection')}
            aria-label={t('newConnection')}
          >
            <Icon name="plus" size={13} />
          </button>
        </div>
        <div
          className="sidebar-list-wrapper"
          onMouseEnter={onMouseEnter}
          onMouseLeave={onMouseLeave}
        >
          <div className="sidebar-list" ref={listRef} onScroll={onScroll}>
            <LocalTerminalsSection
              entries={localTerminals}
              filter={filter}
              collapsed={collapsedGroups.includes(LOCAL_TERMINALS_GROUP)}
              onToggleCollapsed={() => toggleGroup(LOCAL_TERMINALS_GROUP)}
              onOpen={onOpenLocalTerminal}
              onOpenSplit={onOpenLocalSplit}
              onOpenInFileManager={onOpenLocalDir}
              onChanged={onLocalTerminalsChanged}
            />
            {searching && grouped.length === 0 ? (
              // Distinct from "no connections yet": the list is not empty, the
              // query just found nothing in it, and the typed text is echoed
              // back so a stray paste is obvious at a glance.
              <div className="empty-state">
                <div>
                  <Icon name="search" />
                </div>
                <div>{t('navNoMatches', { query: filter })}</div>
              </div>
            ) : connections.length === 0 ? (
              <div className="empty-state">
                <div>
                  <Icon name="desktop" />
                </div>
                <div>{t('noConnectionsYet')}</div>
                <div style={{ fontSize: '12px', marginTop: '8px' }}>
                  {t('addSshConnectionHint')}
                </div>
              </div>
            ) : grouped.length === 1 && grouped[0][0] === UNGROUPED ? (
              // No groups — render flat list
              grouped[0][1].map((conn) => (
                <React.Fragment key={conn.id}>
                  <ConnectionItem
                    conn={conn}
                    onSelect={onSelectConnection}
                    onContextMenu={(e) => {
                      e.preventDefault()
                      setContextMenu({ x: e.clientX, y: e.clientY, conn })
                    }}
                    onDragStart={(e, c) => {
                      dragDataRef.current = { type: 'connection', id: c.id, group: groupOf(c) }
                      e.dataTransfer.effectAllowed = 'move'
                    }}
                    onDragOver={(e, c) => {
                      e.preventDefault()
                      const pos = computeDropPosition(e, e.currentTarget as HTMLElement)
                      setDragOverTarget({ key: `conn:${c.id}`, position: pos })
                    }}
                    onDragLeave={() => setDragOverTarget(null)}
                    onDrop={(e, c) => {
                      e.preventDefault()
                      const pos = computeDropPosition(e, e.currentTarget as HTMLElement)
                      handleDrop('connection', c.id, groupOf(c), pos)
                    }}
                    onDragEnd={() => {
                      dragDataRef.current = null
                      setDragOverTarget(null)
                    }}
                    isDragOver={
                      dragOverTarget?.key === `conn:${conn.id}` ? dragOverTarget.position : null
                    }
                    onEdit={(c) => handleEdit(c)}
                    onDuplicate={(c) => handleDuplicate(c)}
                    onDelete={(c) => handleDelete(c)}
                  />
                  {renderTunnels(conn)}
                </React.Fragment>
              ))
            ) : (
              // Grouped rendering
              grouped.map(([key, conns]) => {
                const isUngrouped = key === UNGROUPED
                const collapsed = !searching && collapsedGroups.includes(key)
                const isGroupDragOver = dragOverTarget?.key === `group:${key}`
                return (
                  <div key={key} className="conn-group">
                    <div
                      className={`conn-group-header${isGroupDragOver ? ' drag-over' : ''}`}
                      onClick={() => toggleGroup(key)}
                      onContextMenu={(e) => {
                        if (isUngrouped) return
                        e.preventDefault()
                        e.stopPropagation()
                        setGroupContextMenu({ x: e.clientX, y: e.clientY, group: key })
                      }}
                      draggable={!isUngrouped}
                      onDragStart={(e) => {
                        if (isUngrouped) return
                        dragDataRef.current = { type: 'group', group: key }
                        e.dataTransfer.effectAllowed = 'move'
                      }}
                      onDragOver={(e) => {
                        e.preventDefault()
                        // Only highlight if dragging a connection (to move into this group)
                        // or dragging a group (to reorder)
                        if (dragDataRef.current) {
                          const pos = computeDropPosition(e, e.currentTarget as HTMLElement)
                          setDragOverTarget({ key: `group:${key}`, position: pos })
                        }
                      }}
                      onDragLeave={() => {
                        if (dragOverTarget?.key === `group:${key}`) setDragOverTarget(null)
                      }}
                      onDrop={(e) => {
                        e.preventDefault()
                        if (!dragDataRef.current) return
                        const drag = dragDataRef.current
                        if (drag.type === 'connection') {
                          // Move connection into this group (end of group)
                          handleDrop('group', undefined, key, 'after')
                        } else if (drag.type === 'group') {
                          // Reorder groups
                          const pos = computeDropPosition(e, e.currentTarget as HTMLElement)
                          handleDrop('group', undefined, key, pos)
                        }
                      }}
                      onDragEnd={() => {
                        dragDataRef.current = null
                        setDragOverTarget(null)
                      }}
                    >
                      <span className={`collapse-chevron${collapsed ? '' : ' expanded'}`} />
                      <span className="conn-group-name">{isUngrouped ? t('ungrouped') : key}</span>
                      <span className="conn-group-count">{conns.length}</span>
                      <button
                        className="conn-group-add"
                        title={t('addConnectionTo', {
                          group: isUngrouped ? t('ungrouped') : key,
                        })}
                        onClick={(e) => {
                          e.stopPropagation()
                          setEditing(null)
                          setDuplicating(false)
                          setDefaultGroup(isUngrouped ? '' : key)
                          setShowModal(true)
                        }}
                      >
                        +
                      </button>
                    </div>
                    {!collapsed &&
                      conns.map((conn) => (
                        <React.Fragment key={conn.id}>
                          <ConnectionItem
                            conn={conn}
                            indent
                            onSelect={onSelectConnection}
                            onContextMenu={(e) => {
                              e.preventDefault()
                              setContextMenu({ x: e.clientX, y: e.clientY, conn })
                            }}
                            onDragStart={(e, c) => {
                              dragDataRef.current = {
                                type: 'connection',
                                id: c.id,
                                group: groupOf(c),
                              }
                              e.dataTransfer.effectAllowed = 'move'
                            }}
                            onDragOver={(e, c) => {
                              e.preventDefault()
                              const pos = computeDropPosition(e, e.currentTarget as HTMLElement)
                              setDragOverTarget({ key: `conn:${c.id}`, position: pos })
                            }}
                            onDragLeave={() => setDragOverTarget(null)}
                            onDrop={(e, c) => {
                              e.preventDefault()
                              const pos = computeDropPosition(e, e.currentTarget as HTMLElement)
                              handleDrop('connection', c.id, groupOf(c), pos)
                            }}
                            onDragEnd={() => {
                              dragDataRef.current = null
                              setDragOverTarget(null)
                            }}
                            isDragOver={
                              dragOverTarget?.key === `conn:${conn.id}`
                                ? dragOverTarget.position
                                : null
                            }
                            onEdit={(c) => handleEdit(c)}
                            onDuplicate={(c) => handleDuplicate(c)}
                            onDelete={(c) => handleDelete(c)}
                          />
                          {renderTunnels(conn)}
                        </React.Fragment>
                      ))}
                  </div>
                )
              })
            )}
          </div>

          {thumbHeight > 0 && (
            <div className={`sidebar-scrollbar${showThumb ? ' show' : ''}`}>
              <div
                className="sidebar-scrollbar-thumb"
                style={{ height: thumbHeight, top: thumbTop }}
                onMouseDown={onThumbMouseDown}
              />
            </div>
          )}
        </div>
      </div>

      {showModal && (
        <ConnectionModal
          connection={editing}
          duplicate={duplicating}
          defaultGroup={defaultGroup}
          connections={connections}
          connectionAlreadyOpen={editing != null && openConnectionIds?.has(editing.id) === true}
          existingGroups={Array.from(
            new Set(connections.map((c) => c.group?.trim()).filter((g): g is string => !!g)),
          )}
          onClose={() => {
            setShowModal(false)
            setEditing(null)
            setDuplicating(false)
            setDefaultGroup('')
          }}
          onSave={async (config, openAfter) => {
            // B15: saveConn is async (invoke save_connection -> backend mutates
            // in-memory list + persists to disk). Calling onConnectionChange()
            // (-> loadConnections -> list_connections) before the save resolves
            // reads the stale list, so the new connection doesn't appear until
            // a restart. Await the save first, then refresh.
            try {
              await saveConn(config)
            } catch (err) {
              console.error('Failed to save connection:', err)
              onError?.(t('connectionSaveFailed', { err: String(err) }))
              // Keep the modal open so the user can retry without retyping.
              return
            }
            onConnectionChange()
            setShowModal(false)
            setEditing(null)
            setDuplicating(false)
            setDefaultGroup('')
            // "Save & Open": connect right away using the freshly saved config
            // (it already carries its uuid, so the tab binds to the real entry).
            if (openAfter) onSelectConnection(config)
          }}
        />
      )}

      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          onSplitRight={() => {
            onSplitRight(contextMenu.conn)
            setContextMenu(null)
          }}
          onSplitDown={() => {
            onSplitDown(contextMenu.conn)
            setContextMenu(null)
          }}
          onAddTunnel={() => {
            openTunnelForm(contextMenu.conn)
            setContextMenu(null)
          }}
          onEdit={() => {
            handleEdit(contextMenu.conn)
            setContextMenu(null)
          }}
          onDuplicate={() => {
            handleDuplicate(contextMenu.conn)
            setContextMenu(null)
          }}
          onDelete={() => handleDelete(contextMenu.conn)}
          onClose={() => setContextMenu(null)}
        />
      )}

      {groupContextMenu && (
        <GroupContextMenu
          x={groupContextMenu.x}
          y={groupContextMenu.y}
          onRename={() => openGroupRename(groupContextMenu.group)}
          onDelete={() => handleDeleteGroup(groupContextMenu.group)}
          onClose={() => setGroupContextMenu(null)}
        />
      )}

      {confirmDelete && (
        <div className="modal-overlay">
          <div className="modal">
            <div className="modal-title">{confirmDelete.title}</div>
            <div className="modal-body" style={{ padding: '12px 20px' }}>
              {confirmDelete.message}
            </div>
            <div className="modal-actions">
              <button onClick={() => setConfirmDelete(null)}>{t('cancel')}</button>
              <button
                className="danger"
                onClick={() => {
                  const cb = confirmDelete.onConfirm
                  setConfirmDelete(null)
                  void cb()
                }}
              >
                {t('delete')}
              </button>
            </div>
          </div>
        </div>
      )}

      {groupRename && (
        <div className="modal-overlay">
          <form
            className="modal"
            onSubmit={(e) => {
              e.preventDefault()
              void submitGroupRename()
            }}
          >
            <div className="modal-title">{t('renameGroup')}</div>
            <div className="modal-body" style={{ padding: '12px 20px' }}>
              <div className="form-group">
                <label>{t('group')}</label>
                <input
                  autoFocus
                  value={groupRename.value}
                  onChange={(e) =>
                    setGroupRename({ ...groupRename, value: e.target.value, error: '' })
                  }
                  onFocus={(e) => e.currentTarget.select()}
                />
              </div>
              {groupRename.error && <div className="form-error">{groupRename.error}</div>}
            </div>
            <div className="modal-actions">
              <button type="button" onClick={() => setGroupRename(null)}>
                {t('cancel')}
              </button>
              <button type="submit" className="primary">
                {t('rename')}
              </button>
            </div>
          </form>
        </div>
      )}

      {tunnelForm && (
        <div className="modal-overlay">
          <div className="modal">
            <div className="modal-title">
              {tunnelEditTarget ? t('editTunnel') : t('addTunnel')} — {tunnelForm.name}
            </div>
            <div
              className="modal-body"
              style={{ padding: '12px 20px', display: 'flex', flexDirection: 'column', gap: 10 }}
            >
              <div className="form-group">
                <label>{t('tunnelLocalPort')}</label>
                <input
                  type="number"
                  min={1}
                  max={65535}
                  value={tfLocalPort}
                  onChange={(e) => setTfLocalPort(e.target.value)}
                  placeholder="8080"
                />
              </div>
              <div className="form-group">
                <label>{t('tunnelRemoteHost')}</label>
                <input
                  value={tfRemoteHost}
                  onChange={(e) => setTfRemoteHost(e.target.value)}
                  placeholder="localhost"
                />
              </div>
              <div className="form-group">
                <label>{t('tunnelRemotePort')}</label>
                <input
                  type="number"
                  min={1}
                  max={65535}
                  value={tfRemotePort}
                  onChange={(e) => setTfRemotePort(e.target.value)}
                  placeholder="3306"
                />
              </div>
              <div className="form-group">
                <label>{t('tunnelName')}</label>
                <input
                  value={tfName}
                  onChange={(e) => setTfName(e.target.value)}
                  placeholder={t('tunnelNamePlaceholder')}
                />
              </div>
              {tunnelFormError && <div className="form-error">{tunnelFormError}</div>}
            </div>
            <div className="modal-actions">
              <button onClick={() => setTunnelForm(null)}>{t('cancel')}</button>
              <button
                className="primary"
                disabled={tunnelStarting}
                onClick={() => void handleSaveTunnel()}
              >
                {tunnelStarting ? t('saving') : t('saveTunnel')}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

// ===== Local Terminals Section =====

/**
 * The collapsed-state key for the local-terminals section.
 *
 * The section is not a connection group, but its collapse state has to persist
 * with theirs (`window.json.collapsedGroups`) so it survives a restart. The NUL
 * prefix is a sentinel a real group name cannot be — `window.prompt` cannot
 * produce it — so the shared list never confuses the two.
 */
const LOCAL_TERMINALS_GROUP = '\u0000local-terminals'

interface LocalTerminalsSectionProps {
  entries: LocalTerminalEntry[]
  /** The nav column's filter box, shared with the connection list. */
  filter?: string
  /** Persisted collapse state, owned by the panel so it reaches `window.json`. */
  collapsed?: boolean
  onToggleCollapsed?: () => void
  onOpen?: (entry: LocalTerminalEntry) => void
  onOpenSplit?: (entry: LocalTerminalEntry, direction: 'row' | 'column') => void
  onOpenInFileManager?: (entry: LocalTerminalEntry) => void
  onChanged?: () => void
}

const LocalTerminalsSection: React.FC<LocalTerminalsSectionProps> = ({
  entries,
  filter = '',
  collapsed = false,
  onToggleCollapsed,
  onOpen,
  onOpenSplit,
  onOpenInFileManager,
  onChanged,
}) => {
  const { t } = useI18n()
  const [modalOpen, setModalOpen] = useState(false)
  const [editing, setEditing] = useState<LocalTerminalEntry | null>(null)
  const [name, setName] = useState('')
  const [cwd, setCwd] = useState('')
  const [shell, setShell] = useState('cmd')
  const [distro, setDistro] = useState('')
  // Installed WSL distributions for the distro dropdown: null = not loaded yet,
  // [] = unavailable (WSL missing / listing failed → fall back to text input).
  const [wslDistros, setWslDistros] = useState<string[] | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [localMenu, setLocalMenu] = useState<{
    x: number
    y: number
    entry: LocalTerminalEntry
  } | null>(null)

  const localMenuRef = useRef<HTMLDivElement>(null)
  // Close the local context menu on outside click / Escape.
  useEffect(() => {
    if (!localMenu) return
    const onDoc = (e: MouseEvent) => {
      const el = localMenuRef.current
      if (el && !el.contains(e.target as Node)) setLocalMenu(null)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLocalMenu(null)
    }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDoc)
      document.removeEventListener('keydown', onKey)
    }
  }, [localMenu])

  const openModal = (entry?: LocalTerminalEntry) => {
    setSaveError(null)
    if (entry) {
      setEditing(entry)
      setName(entry.name)
      setCwd(entry.cwd)
      setShell(entry.shell)
      setDistro(entry.distro ?? '')
    } else {
      setEditing(null)
      setName('')
      setCwd('')
      setShell('cmd')
      setDistro('')
    }
    setModalOpen(true)
  }

  // Lazily fetch the installed WSL distributions the first time the editor is
  // shown with a WSL shell. A failed/empty result disables the dropdown (the
  // field falls back to a free-text input).
  useEffect(() => {
    if (!modalOpen || !isWslShell(shell) || wslDistros !== null) return
    let active = true
    listWslDistros()
      .then((d) => {
        if (active) setWslDistros(d)
      })
      .catch(() => {
        if (active) setWslDistros([])
      })
    return () => {
      active = false
    }
  }, [modalOpen, shell, wslDistros])

  const pickDir = async () => {
    try {
      const picked = await open({
        directory: true,
        multiple: false,
        title: t('browseDir'),
      })
      if (typeof picked === 'string') setCwd(picked)
    } catch (err) {
      console.error(err)
    }
  }

  const persist = async (next: LocalTerminalEntry[]) => {
    try {
      await saveLocalTerminals(next)
      onChanged?.()
    } catch (err) {
      console.error(err)
      setSaveError(String(err))
    }
  }

  const handleSave = async () => {
    const wslMode = isWslShell(shell)
    // A WSL entry's directory is a Linux path and may be left empty (→ $HOME);
    // other shells need a real Windows directory.
    if (!wslMode && !cwd.trim()) {
      setSaveError(t('localTermFieldsRequired'))
      return
    }
    // Name is optional; fall back to the last path segment of the directory.
    const fallbackName =
      cwd
        .trim()
        .replace(/[\\/]+$/, '')
        .split(/[\\/]/)
        .pop() || cwd.trim()
    const finalName = name.trim() || (wslMode ? t('shellWsl') : fallbackName)
    const entryDistro = wslMode ? distro.trim() || undefined : undefined
    const current = await getLocalTerminals().catch(() => entries)
    let next: LocalTerminalEntry[]
    if (editing) {
      next = current.map((e) =>
        e.id === editing.id
          ? { ...e, name: finalName, cwd: cwd.trim(), shell, distro: entryDistro }
          : e,
      )
    } else {
      next = [
        ...current,
        {
          id: `lt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          name: finalName,
          cwd: cwd.trim(),
          shell,
          distro: entryDistro,
        },
      ]
    }
    await persist(next)
    setModalOpen(false)
  }

  const [confirmLocalDelete, setConfirmLocalDelete] = useState<LocalTerminalEntry | null>(null)
  const handleDelete = async (entry: LocalTerminalEntry) => {
    const current = await getLocalTerminals().catch(() => entries)
    await persist(current.filter((e) => e.id !== entry.id))
    setConfirmLocalDelete(null)
  }

  // Insert the copy directly below its source, so the two stay side by side in
  // the list instead of the copy landing at the end.
  const handleDuplicate = async (entry: LocalTerminalEntry) => {
    const current = await getLocalTerminals().catch(() => entries)
    const idx = current.findIndex((e) => e.id === entry.id)
    const copy: LocalTerminalEntry = {
      ...entry,
      id: `lt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      name: `${entry.name}${t('duplicateNameSuffix')}`,
    }
    const next = [...current]
    next.splice(idx < 0 ? current.length : idx + 1, 0, copy)
    await persist(next)
    setLocalMenu(null)
  }

  const shellLabel = (s: string) => {
    const preset = SHELL_PRESETS.find((p) => p.value === s)
    return preset ? t(preset.labelKey) : s
  }

  // `cwd` and `distro` are matchable because a saved entry is usually named
  // after neither ("repos", "work-wsl") but is found by where it lands.
  const q = filter.toLowerCase()
  const visible = q
    ? entries.filter((entry) =>
        [entry.name, entry.shell, entry.cwd, entry.distro].some((field) =>
          field?.toLowerCase().includes(q),
        ),
      )
    : entries
  // Same rule as the connection groups: searching forces the section open, and
  // an entry-less section is hidden outright rather than showing a zero count.
  if (q && visible.length === 0) return null
  const isCollapsed = q ? false : collapsed

  return (
    <div className="conn-group local-terminals-group">
      <div className="conn-group-header" onClick={() => onToggleCollapsed?.()}>
        <span className={`collapse-chevron${isCollapsed ? '' : ' expanded'}`} />
        <span className="conn-group-name">{t('localTerminals')}</span>
        <span className="conn-group-count">{visible.length}</span>
        <button
          className="conn-group-add"
          title={t('addLocalTerminal')}
          aria-label={t('addLocalTerminal')}
          onClick={(e) => {
            e.stopPropagation()
            openModal()
          }}
        >
          <Icon name="plus" size={11} />
        </button>
      </div>
      {!isCollapsed && (
        <div className="conn-group-items">
          {/* Default entry: opens a local terminal in the default directory/shell. */}
          <div
            className="conn-item local-term-item local-term-default"
            onClick={() =>
              onOpen?.({ id: '__default__', name: t('openLocalShell'), cwd: '', shell: '' })
            }
            title={t('openLocalShell')}
          >
            <span className="conn-item-icon">
              <Icon name="terminal" size={14} />
            </span>
            <span className="conn-item-label">
              <span className="conn-item-name">{t('openLocalShell')}</span>
              <span className="conn-item-sub">{t('openLocalShellHint')}</span>
            </span>
          </div>
          {visible.map((entry) => {
            const shellIcon = shellIconName(entry.shell)
            return (
              <div
                key={entry.id}
                className="conn-item local-term-item"
                onClick={() => onOpen?.(entry)}
                onContextMenu={(e) => {
                  e.preventDefault()
                  setLocalMenu({ x: e.clientX, y: e.clientY, entry })
                }}
                title={`${entry.cwd}  [${shellLabel(entry.shell)}]`}
              >
                <span className={`conn-item-icon shell-icon-${shellIcon}`}>
                  <Icon name={shellIcon} size={14} />
                </span>
                <span className="conn-item-label">
                  <span className="conn-item-name">{entry.name}</span>
                  <span className="conn-item-sub">{shellLabel(entry.shell)}</span>
                </span>
                <span
                  className="conn-item-edit"
                  title={t('editLocalTerminal')}
                  onClick={(e) => {
                    e.stopPropagation()
                    openModal(entry)
                  }}
                >
                  <Icon name="edit" size={12} />
                </span>
                <span
                  className="conn-item-copy"
                  title={t('duplicateLocalTerminal')}
                  onClick={(e) => {
                    e.stopPropagation()
                    void handleDuplicate(entry)
                  }}
                >
                  <Icon name="copy" size={12} />
                </span>
                <span
                  className="conn-item-del"
                  title={t('deleteLocalTerminal')}
                  onClick={(e) => {
                    e.stopPropagation()
                    setConfirmLocalDelete(entry)
                  }}
                >
                  ×
                </span>
              </div>
            )
          })}
        </div>
      )}

      {modalOpen && (
        <div className="modal-overlay">
          <div className="modal local-term-modal">
            <div className="modal-title">
              {editing ? t('editLocalTerminal') : t('addLocalTerminal')}
            </div>
            <div className="modal-body">
              <label className="modal-field">
                <span>{t('localTerminalName')}</span>
                <input
                  type="text"
                  value={name}
                  autoFocus
                  placeholder={t('localTerminalNamePlaceholder')}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <label className="modal-field">
                <span>{t('localTerminalDir')}</span>
                <div className="dir-row">
                  <input
                    type="text"
                    value={cwd}
                    placeholder={
                      isWslShell(shell) ? t('wslDirPlaceholder') : t('localTerminalDirPlaceholder')
                    }
                    onChange={(e) => setCwd(e.target.value)}
                  />
                  {!isWslShell(shell) && (
                    <button type="button" onClick={pickDir}>
                      {t('browseDir')}
                    </button>
                  )}
                </div>
              </label>
              <label className="modal-field">
                <span>{t('localTerminalShell')}</span>
                <select value={shell} onChange={(e) => setShell(e.target.value)}>
                  {SHELL_PRESETS.map((p) => (
                    <option key={p.value} value={p.value}>
                      {t(p.labelKey)}
                    </option>
                  ))}
                  {shell && !SHELL_PRESETS.some((p) => p.value === shell) && (
                    <option value={shell}>{shell}</option>
                  )}
                </select>
              </label>
              {isWslShell(shell) && (
                <label className="modal-field">
                  <span>{t('wslDistro')}</span>
                  {wslDistros && wslDistros.length > 0 ? (
                    <select value={distro} onChange={(e) => setDistro(e.target.value)}>
                      <option value="">{t('wslDistroDefault')}</option>
                      {wslDistros.map((d) => (
                        <option key={d} value={d}>
                          {d}
                        </option>
                      ))}
                      {/* Keep a stored value that is no longer installed selectable. */}
                      {distro && !wslDistros.includes(distro) && (
                        <option value={distro}>{distro}</option>
                      )}
                    </select>
                  ) : (
                    <input
                      type="text"
                      value={distro}
                      placeholder={t('wslDistroHint')}
                      onChange={(e) => setDistro(e.target.value)}
                    />
                  )}
                </label>
              )}
              {saveError && <div className="modal-error">{saveError}</div>}
            </div>
            <div className="modal-actions">
              <button onClick={() => setModalOpen(false)}>{t('cancel')}</button>
              <button className="primary" onClick={handleSave}>
                {t('save')}
              </button>
            </div>
          </div>
        </div>
      )}

      {localMenu && (
        <div
          className="context-menu"
          style={{ left: localMenu.x, top: localMenu.y }}
          ref={localMenuRef}
          onClick={(e) => e.stopPropagation()}
        >
          {onOpenSplit && (
            <>
              <div
                className="context-menu-item"
                onClick={() => {
                  onOpenSplit(localMenu.entry, 'row')
                  setLocalMenu(null)
                }}
              >
                {t('splitRight')}
              </div>
              <div
                className="context-menu-item"
                onClick={() => {
                  onOpenSplit(localMenu.entry, 'column')
                  setLocalMenu(null)
                }}
              >
                {t('splitDown')}
              </div>
            </>
          )}
          {onOpenInFileManager && localMenu.entry.cwd && (
            <div
              className="context-menu-item"
              onClick={() => {
                onOpenInFileManager(localMenu.entry)
                setLocalMenu(null)
              }}
            >
              {t('openInFileManager')}
            </div>
          )}
          <div className="context-menu-divider" />
          <div
            className="context-menu-item"
            onClick={() => {
              openModal(localMenu.entry)
              setLocalMenu(null)
            }}
          >
            <Icon name="edit" /> {t('edit')}
          </div>
          <div
            className="context-menu-item"
            onClick={() => {
              void handleDuplicate(localMenu.entry)
            }}
          >
            <Icon name="copy" /> {t('duplicateLocalTerminal')}
          </div>
          <div
            className="context-menu-item ctx-danger"
            onClick={() => {
              setConfirmLocalDelete(localMenu.entry)
              setLocalMenu(null)
            }}
          >
            <Icon name="trash" /> {t('delete')}
          </div>
        </div>
      )}

      {confirmLocalDelete && (
        <div className="modal-overlay">
          <div className="modal">
            <div className="modal-title">{t('deleteLocalTerminal')}</div>
            <div className="modal-body" style={{ padding: '12px 20px' }}>
              {t('deleteLocalTerminalConfirm', { name: confirmLocalDelete.name })}
            </div>
            <div className="modal-actions">
              <button onClick={() => setConfirmLocalDelete(null)}>{t('cancel')}</button>
              <button className="danger" onClick={() => handleDelete(confirmLocalDelete)}>
                {t('delete')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// ===== Connection Item =====

interface ConnectionItemProps {
  conn: ConnectionConfig
  indent?: boolean
  onSelect: (conn: ConnectionConfig) => void
  onContextMenu: (e: React.MouseEvent) => void
  onDragStart: (e: React.DragEvent, conn: ConnectionConfig) => void
  onDragOver: (e: React.DragEvent, conn: ConnectionConfig) => void
  onDragLeave: (e: React.DragEvent) => void
  onDrop: (e: React.DragEvent, conn: ConnectionConfig) => void
  onDragEnd: () => void
  isDragOver: 'before' | 'after' | null
  onEdit: (conn: ConnectionConfig) => void
  onDuplicate: (conn: ConnectionConfig) => void
  onDelete: (conn: ConnectionConfig) => void
}

const ConnectionItem: React.FC<ConnectionItemProps> = ({
  conn,
  indent,
  onSelect,
  onContextMenu,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop,
  onDragEnd,
  isDragOver,
  onEdit,
  onDuplicate,
  onDelete,
}) => {
  const { t } = useI18n()
  return (
    <div
      className={`connection-item${indent ? ' indented' : ''}${
        isDragOver === 'before' ? ' drag-over-before' : ''
      }${isDragOver === 'after' ? ' drag-over-after' : ''}`}
      title={conn.description || undefined}
      onClick={() => onSelect(conn)}
      onContextMenu={onContextMenu}
      draggable
      onDragStart={(e) => onDragStart(e, conn)}
      onDragOver={(e) => onDragOver(e, conn)}
      onDragLeave={onDragLeave}
      onDrop={(e) => onDrop(e, conn)}
      onDragEnd={onDragEnd}
    >
      {/* The tile's hue is this row's only "what kind of connection" cue, and `kind`
          comes from persisted JSON, so the class is mapped rather than interpolated.
          The letters are the protocol abbreviations themselves — identical in both
          locales — and they replace a generic link glyph that made an SSH row and a
          serial row indistinguishable at a glance. */}
      <span
        className={`conn-icon proto-${
          conn.kind === 'telnet' ||
          conn.kind === 'serial' ||
          conn.kind === 'bmc' ||
          conn.kind === 'vnc' ||
          conn.kind === 'spice'
            ? conn.kind
            : 'ssh'
        }`}
      >
        {conn.kind === 'telnet'
          ? 'TEL'
          : conn.kind === 'serial'
            ? 'COM'
            : conn.kind === 'bmc'
              ? 'BMC'
              : conn.kind === 'vnc'
                ? 'VNC'
                : conn.kind === 'spice'
                  ? 'SPICE'
                  : 'SSH'}
      </span>
      <div className="conn-info">
        <div className="conn-name">{conn.name}</div>
        {conn.description ? (
          <div className="conn-desc" title={conn.description}>
            {conn.description}
          </div>
        ) : (
          <div className="conn-host">
            {conn.kind === 'serial'
              ? `${conn.portName || 'Serial'}${conn.baudRate ? ' @ ' + conn.baudRate : ''}`
              : `${conn.host}:${conn.port}`}
          </div>
        )}
      </div>
      <div className="conn-item-actions">
        <span
          className="conn-item-edit"
          title={t('editConnection')}
          onClick={(e) => {
            e.stopPropagation()
            onEdit(conn)
          }}
        >
          <Icon name="edit" size={12} />
        </span>
        <span
          className="conn-item-copy"
          title={t('duplicateConnection')}
          onClick={(e) => {
            e.stopPropagation()
            onDuplicate(conn)
          }}
        >
          <Icon name="copy" size={12} />
        </span>
        <span
          className="conn-item-del"
          title={t('deleteConnection')}
          onClick={(e) => {
            e.stopPropagation()
            onDelete(conn)
          }}
        >
          ×
        </span>
      </div>
    </div>
  )
}

// ===== Connection Edit Modal =====

interface ConnectionModalProps {
  connection: ConnectionConfig | null
  /** Prefill from `connection` but save as a new connection (duplicate). */
  duplicate?: boolean
  defaultGroup?: string
  existingGroups: string[]
  /** All saved connections — the VNC "via tunnel" picker lists SSH ones. */
  connections: ConnectionConfig[]
  /** Whether the connection being edited already has an open tab. When true the
   *  "Update & Open" button is hidden — connecting again would just duplicate. */
  connectionAlreadyOpen?: boolean
  onClose: () => void
  /** `openAfter` is true when the user picked "Save & Open" instead of plain
   *  save — the parent connects right after persisting. */
  onSave: (config: ConnectionConfig, openAfter?: boolean) => void
}

/** Baud rates offered by the serial baud-rate dropdown.
 *
 *  74880 is the fixed rate of the ESP8266 ROM boot log. The rates above
 *  230400 need a USB-serial adapter that accepts arbitrary divisors
 *  (FTDI / CP210x / CH34x) — a real 16550 UART will not reach them.
 */
const COMMON_BAUD_RATES: { value: number; note?: string }[] = [
  { value: 1200 },
  { value: 2400 },
  { value: 4800 },
  { value: 9600, note: 'default' },
  { value: 14400 },
  { value: 19200 },
  { value: 28800 },
  { value: 38400 },
  { value: 57600 },
  { value: 74880, note: 'ESP8266 boot' },
  { value: 115200, note: 'most common' },
  { value: 128000 },
  { value: 230400 },
  { value: 256000 },
  { value: 460800 },
  { value: 500000 },
  { value: 921600 },
  { value: 1000000 },
  { value: 2000000 },
]

/** One-line label for the VNC "via tunnel" picker (also used for filtering). */
const vncViaOptionLabel = (c: ConnectionConfig) => `${c.name} (${c.username}@${c.host})`

export const ConnectionModal: React.FC<ConnectionModalProps> = ({
  connection,
  duplicate = false,
  defaultGroup = '',
  existingGroups,
  connections,
  connectionAlreadyOpen = false,
  onClose,
  onSave,
}) => {
  const { t } = useI18n()
  const [name, setName] = useState(
    connection?.name
      ? duplicate
        ? `${connection.name}${t('duplicateNameSuffix')}`
        : connection.name
      : '',
  )
  const [host, setHost] = useState(connection?.host || '')
  const [port, setPort] = useState(connection?.port || 22)
  const [username, setUsername] = useState(connection?.username || '')
  const [authType, setAuthType] = useState<'password' | 'key'>(
    connection?.keyPath ? 'key' : 'password',
  )
  const [password, setPassword] = useState(connection?.password || '')
  const [keyPath, setKeyPath] = useState(connection?.keyPath || '')
  const [passphrase, setPassphrase] = useState(connection?.passphrase || '')
  const [showPassword, setShowPassword] = useState(false)
  const [showPassphrase, setShowPassphrase] = useState(false)
  const [group, setGroup] = useState(connection?.group || defaultGroup)
  const [description, setDescription] = useState(connection?.description || '')
  const [startupDir, setStartupDir] = useState(connection?.startupDir || '')
  const [groupMode, setGroupMode] = useState<'select' | 'new'>(
    group && !existingGroups.includes(group) ? 'new' : 'select',
  )
  // Drag offset for this floating dialog. It is portaled to <body> so it can sit
  // above the floating command list; the transform keeps the flex centering as
  // the origin, so the window starts centred and follows the header afterwards.
  const [dialogPos, setDialogPos] = useState<{ x: number; y: number } | null>(null)
  const dialogDragRef = useRef<{
    startX: number
    startY: number
    origX: number
    origY: number
  } | null>(null)

  const startDialogDrag = (e: React.MouseEvent) => {
    // The ✕ is a span in the header — clicking it closes, not drags.
    if ((e.target as HTMLElement).closest('span')) return
    e.preventDefault()
    dialogDragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origX: dialogPos?.x ?? 0,
      origY: dialogPos?.y ?? 0,
    }
    const onMove = (ev: MouseEvent) => {
      const d = dialogDragRef.current
      if (!d) return
      setDialogPos({
        x: d.origX + (ev.clientX - d.startX),
        y: d.origY + (ev.clientY - d.startY),
      })
    }
    const onUp = () => {
      dialogDragRef.current = null
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
    }
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
  }

  // Serial-port connection fields
  const [kind, setKind] = useState<'ssh' | 'serial' | 'telnet' | 'bmc' | 'vnc' | 'spice'>(
    connection?.kind === 'serial'
      ? 'serial'
      : connection?.kind === 'telnet'
        ? 'telnet'
        : connection?.kind === 'bmc'
          ? 'bmc'
          : connection?.kind === 'vnc'
            ? 'vnc'
            : connection?.kind === 'spice'
              ? 'spice'
              : 'ssh',
  )
  // VNC via tunnel: an SSH connection carries the RFB stream inside a
  // `direct-tcpip` channel, so a loopback-only VNC server behind a jump host
  // is reachable without binding a local port. Empty id = direct TCP.
  const [vncViaConnectionId, setVncViaConnectionId] = useState(connection?.vncViaConnectionId || '')
  // Authentication preference. "auto" keeps the historical order (VNC Auth,
  // then VeNCrypt, then None); "vencrypt" puts TLS first, which is the only
  // way to use the X509 sub-types when a server also offers plain VNC Auth.
  const [vncAuthPref, setVncAuthPref] = useState<'auto' | 'vencrypt' | 'ra2' | 'macos' | 'none'>(
    connection?.vncAuthType === 'vencrypt' ||
      connection?.vncAuthType === 'ra2' ||
      connection?.vncAuthType === 'macos' ||
      connection?.vncAuthType === 'none'
      ? connection.vncAuthType
      : 'auto',
  )
  const [vncViewOnly, setVncViewOnly] = useState(connection?.vncViewOnly === true)
  const [vncColorDepth, setVncColorDepth] = useState<16 | 32>(
    connection?.vncColorDepth === 16 ? 16 : 32,
  )
  const [vncContinuousUpdates, setVncContinuousUpdates] = useState(
    connection?.vncContinuousUpdates === true,
  )
  const [vncTls, setVncTls] = useState(connection?.vncTls === true)
  const [spiceTls, setSpiceTls] = useState(connection?.spiceTls === true)
  const [spiceSharedFolder, setSpiceSharedFolder] = useState(connection?.spiceSharedFolder || '')
  const [spiceCompression, setSpiceCompression] = useState<'auto' | 'quality' | 'balanced' | 'low'>(
    connection?.spiceCompression === 'quality' ||
      connection?.spiceCompression === 'balanced' ||
      connection?.spiceCompression === 'low'
      ? connection.spiceCompression
      : 'auto',
  )
  const [spiceSmartcard, setSpiceSmartcard] = useState(connection?.spiceSmartcard === true)
  const [vncViaRemoteHost, setVncViaRemoteHost] = useState(
    connection?.vncViaRemoteHost || '127.0.0.1',
  )
  // Searchable picker state (same combobox pattern as the serial-port picker).
  const [vncViaSearch, setVncViaSearch] = useState('')
  const [showVncViaList, setShowVncViaList] = useState(false)
  // This field sits near the bottom of the modal, so the list opens on the
  // side with more room and is capped to it — a downward list would be cut
  // off by the modal's bottom edge.
  const vncViaComboRef = useRef<HTMLDivElement>(null)
  const [viaDropUp, setViaDropUp] = useState(false)
  const [viaListMaxH, setViaListMaxH] = useState(280)
  const measureViaList = useCallback(() => {
    const el = vncViaComboRef.current
    if (!el) return
    const r = el.getBoundingClientRect()
    // Clipping ancestor is the modal itself, not the viewport.
    const modal = el.closest('.conn-editor-modal') as HTMLElement | null
    const modalRect = modal?.getBoundingClientRect()
    const limitTop = Math.max(8, modalRect ? modalRect.top + 8 : 8)
    const limitBottom = Math.min(
      window.innerHeight - 8,
      modalRect ? modalRect.bottom - 8 : window.innerHeight - 8,
    )
    const above = r.top - limitTop
    const below = limitBottom - r.bottom
    const dropUp = below < 220 && above > below
    setViaDropUp(dropUp)
    // Taller than the serial picker: this list holds every SSH connection.
    setViaListMaxH(Math.max(160, Math.min(360, dropUp ? above : below)))
  }, [])
  // Group headers toggle their section; a search always shows its matches.
  const [collapsedViaGroups, setCollapsedViaGroups] = useState<Record<string, boolean>>({})
  // Every open starts at the top — the pinned same-host section lives there.
  const vncViaListRef = useRef<HTMLUListElement>(null)
  useEffect(() => {
    if (showVncViaList) vncViaListRef.current?.scrollTo({ top: 0 })
  }, [showVncViaList])
  const sshConnections = useMemo(
    () =>
      connections.filter(
        (c) =>
          (!c.kind || c.kind.toLowerCase() === 'ssh') &&
          // A record can't tunnel through itself, but a *duplicated* one is
          // saved under a new id — its template stays a valid jump host.
          (duplicate || c.id !== connection?.id),
      ),
    [connections, connection?.id, duplicate],
  )
  const filteredViaConnections = useMemo(() => {
    const q = vncViaSearch.trim().toLowerCase()
    if (!q) return sshConnections
    // Name / user@host / group / port — typing an IP still matches via host.
    return sshConnections.filter((c) =>
      `${vncViaOptionLabel(c)} ${c.group ?? ''} ${c.port}`.toLowerCase().includes(q),
    )
  }, [sshConnections, vncViaSearch])
  // SSH connections whose host equals the VNC target: pinned as their own
  // section at the top — the jump host is almost always the machine itself.
  const vncHostKey = host.trim().toLowerCase()
  const sameHostViaConnections = useMemo(
    () =>
      vncHostKey
        ? filteredViaConnections.filter((c) => c.host.trim().toLowerCase() === vncHostKey)
        : [],
    [filteredViaConnections, vncHostKey],
  )
  // Grouped presentation in the dropdown: named groups A→Z, ungrouped last.
  // Same-host entries appear only in their pinned section, not twice.
  const filteredViaGroups = useMemo(() => {
    const pinned = new Set(sameHostViaConnections.map((c) => c.id))
    const groups = new Map<string, ConnectionConfig[]>()
    for (const c of filteredViaConnections) {
      if (pinned.has(c.id)) continue
      const g = c.group?.trim() ?? ''
      const list = groups.get(g)
      if (list) list.push(c)
      else groups.set(g, [c])
    }
    return Array.from(groups.entries()).sort(([a], [b]) => {
      if (!a) return 1
      if (!b) return -1
      return a.localeCompare(b)
    })
  }, [filteredViaConnections, sameHostViaConnections])
  const selectedVia = sshConnections.find((c) => c.id === vncViaConnectionId)
  // Telnet: opt-in best-effort auto-login (`login:` / `Password:` prompt
  // matching). Off by default — Telnet is plaintext, so credentials are never
  // injected unless the user explicitly asks for it.
  const [autoLogin, setAutoLogin] = useState(connection?.autoLogin ?? false)
  const [portName, setPortName] = useState(connection?.portName || '')
  const [serialPorts, setSerialPorts] = useState<SerialPortView[]>([])
  const [baudRate, setBaudRate] = useState(connection?.baudRate || 9600)
  const [dataBits, setDataBits] = useState(connection?.dataBits || 8)
  const [stopBits, setStopBits] = useState(connection?.stopBits || 1)
  const [parity, setParity] = useState(connection?.parity || 'none')
  const [flowControl, setFlowControl] = useState(connection?.flowControl || 'none')
  // Baud-rate auto-detection. UART cannot report the peer's rate (no clock
  // line, no negotiation), so the backend brute-forces the common rates and
  // scores how much each one's received bytes look like real terminal text.
  const [detectingBaud, setDetectingBaud] = useState(false)
  const [baudProgress, setBaudProgress] = useState<{
    index: number
    total: number
    baud: number
  } | null>(null)
  const [baudCandidates, setBaudCandidates] = useState<BaudCandidate[] | null>(null)
  const [baudDetectError, setBaudDetectError] = useState<string | null>(null)
  // Custom baud-rate dropdown: the native <datalist> is not used for the same
  // reason as the port picker (unreliable label rendering across Chromium).
  const [showBaudList, setShowBaudList] = useState(false)
  const filteredBaudRates = useMemo(() => {
    const q = String(baudRate || '')
    if (!q) return COMMON_BAUD_RATES
    return COMMON_BAUD_RATES.filter((b) => String(b.value).includes(q))
  }, [baudRate])
  // Custom serial-port combobox: the native <datalist> does not render the
  // option `label`/description reliably across Chromium builds, so we render
  // our own suggestion list (port name + friendly description, both visible).
  const [showPortList, setShowPortList] = useState(false)
  const filteredSerialPorts = useMemo(() => {
    const q = portName.trim().toLowerCase()
    if (!q) return serialPorts
    return serialPorts.filter(
      (p) => p.name.toLowerCase().includes(q) || (p.description || '').toLowerCase().includes(q),
    )
  }, [serialPorts, portName])

  useEffect(() => {
    if (kind === 'serial') {
      listSerialPorts()
        .then(setSerialPorts)
        .catch(() => setSerialPorts([]))
    }
  }, [kind])

  const handleBrowseKey = async () => {
    try {
      const selected = await open({
        title: t('selectSshKey'),
      })
      if (selected) {
        setKeyPath(selected as string)
      }
    } catch (e) {
      console.error('File dialog error:', e)
    }
  }

  const handleDetectBaud = async () => {
    const port = portName.trim()
    if (!port || detectingBaud) return
    setDetectingBaud(true)
    setBaudDetectError(null)
    setBaudCandidates(null)
    setBaudProgress(null)
    let unlisten: (() => void) | undefined
    try {
      unlisten = await listen<{ index: number; total: number; baudRate: number }>(
        'baud-detect-progress',
        (ev) =>
          setBaudProgress({
            index: ev.payload.index,
            total: ev.payload.total,
            baud: ev.payload.baudRate,
          }),
      )
      const candidates = await detectSerialBaud({
        portName: port,
        dataBits,
        stopBits,
        parity,
        flowControl,
      })
      setBaudCandidates(candidates)
      // Only auto-apply a reasonably confident match; otherwise show the list
      // and let the user choose.
      const best = candidates[0]
      if (best && best.score >= 0.15) {
        setBaudRate(best.baudRate)
      }
    } catch (e) {
      setBaudDetectError(typeof e === 'string' ? e : String(e))
    } finally {
      unlisten?.()
      setDetectingBaud(false)
      setBaudProgress(null)
    }
  }

  const handleSave = (openAfter?: boolean) => {
    const isSerial = kind === 'serial'
    const isTelnet = kind === 'telnet'
    const isBmc = kind === 'bmc'
    const isVnc = kind === 'vnc'
    const isSpice = kind === 'spice'
    // Both remote-display kinds share the same connection fields: password
    // carries the VNC auth / SPICE ticket, vncVia* the jump-host tunnel.
    const isDisplay = isVnc || isSpice
    const finalName = name.trim() || (isSerial ? portName.trim() : host.trim()) || 'Unnamed'
    if (isSerial) {
      if (!portName.trim()) {
        alert('Please select a serial port')
        return
      }
    } else if (!host.trim()) {
      alert(t('fillHost'))
      return
    }
    const config: ConnectionConfig = {
      id: duplicate ? uuidv4() : connection?.id || uuidv4(),
      name: finalName,
      host: isSerial ? portName.trim() : host.trim(),
      // The port field can be cleared while typing; fall back to the kind's
      // default so no connection is ever saved with port 0.
      port: isSerial ? 0 : port || (isDisplay ? 5900 : isBmc ? 623 : isTelnet ? 23 : 22),
      username: isSerial ? '' : isVnc ? username.trim() : isSpice ? '' : username.trim() || 'root',
      // Telnet, BMC, VNC and SPICE are password-only (no SSH keys), so key
      // fields are cleared.
      password: isSerial
        ? undefined
        : isTelnet || isBmc || isDisplay || authType === 'password'
          ? password
          : undefined,
      keyPath:
        isSerial || isTelnet || isBmc || isDisplay
          ? undefined
          : authType === 'key'
            ? keyPath.trim() || '~/.ssh/id_rsa'
            : undefined,
      passphrase:
        isSerial || isTelnet || isBmc || isDisplay
          ? undefined
          : authType === 'key'
            ? passphrase || undefined
            : undefined,
      group: group.trim() || undefined,
      description: description.trim() || undefined,
      startupDir: isSerial || isBmc || isDisplay ? undefined : startupDir.trim() || undefined,
      kind: isSerial
        ? 'serial'
        : isTelnet
          ? 'telnet'
          : isBmc
            ? 'bmc'
            : isVnc
              ? 'vnc'
              : isSpice
                ? 'spice'
                : 'ssh',
      portName: isSerial ? portName.trim() : undefined,
      // The baud field can be cleared while typing; never persist 0.
      baudRate: isSerial ? baudRate || 9600 : undefined,
      dataBits: isSerial ? dataBits : undefined,
      stopBits: isSerial ? stopBits : undefined,
      parity: isSerial ? parity : undefined,
      flowControl: isSerial ? flowControl : undefined,
      autoLogin: isTelnet ? autoLogin : undefined,
      vncViaConnectionId: isDisplay ? vncViaConnectionId || undefined : undefined,
      vncAuthType: isVnc && vncAuthPref !== 'auto' ? vncAuthPref : undefined,
      vncViewOnly: isDisplay && vncViewOnly ? true : undefined,
      vncColorDepth: isVnc && vncColorDepth === 16 ? 16 : undefined,
      vncContinuousUpdates: isVnc && vncContinuousUpdates ? true : undefined,
      vncTls: isVnc && vncTls ? true : undefined,
      spiceTls: isSpice && spiceTls ? true : undefined,
      spiceSharedFolder: isSpice && spiceSharedFolder.trim() ? spiceSharedFolder.trim() : undefined,
      spiceCompression: isSpice && spiceCompression !== 'auto' ? spiceCompression : undefined,
      spiceSmartcard: isSpice && spiceSmartcard ? true : undefined,
      vncViaRemoteHost:
        isDisplay && vncViaConnectionId ? vncViaRemoteHost.trim() || '127.0.0.1' : undefined,
    }
    onSave(config, openAfter)
  }

  // One collapsible section of the tunnel picker (header row + entries).
  const renderViaGroup = (key: string, label: string, conns: ConnectionConfig[]) => {
    // While searching, matches stay visible regardless of how the user left
    // the section toggled.
    const collapsed = vncViaSearch.trim().length === 0 && !!collapsedViaGroups[key]
    const header = (
      <li
        key={`group:${key}`}
        className={`vnc-via-group${collapsed ? ' collapsed' : ''}`}
        onMouseDown={(e) => {
          e.preventDefault()
          setCollapsedViaGroups((prev) => ({ ...prev, [key]: !prev[key] }))
        }}
      >
        <span className="vnc-via-caret">{collapsed ? '▸' : '▾'}</span>
        <span className="vnc-via-group-name">{label}</span>
        <span className="vnc-via-count">{conns.length}</span>
      </li>
    )
    if (collapsed) return [header]
    return [
      header,
      ...conns.map((c) => (
        <li
          key={c.id}
          className="vnc-via-item"
          onMouseDown={(e) => {
            e.preventDefault()
            setVncViaConnectionId(c.id)
            setVncViaSearch('')
            setShowVncViaList(false)
          }}
        >
          <span className="port-name">{c.name}</span>
          <span className="port-desc">
            {c.username}@{c.host}
          </span>
        </li>
      )),
    ]
  }

  return createPortal(
    <div className="modal-overlay conn-editor-overlay">
      <div
        className="modal conn-editor-modal"
        style={
          dialogPos ? { transform: `translate(${dialogPos.x}px, ${dialogPos.y}px)` } : undefined
        }
      >
        <div className="modal-header" onMouseDown={startDialogDrag}>
          <h3>
            {duplicate
              ? t('duplicateConnection')
              : connection
                ? t('editConnection')
                : t('newConnection')}
          </h3>
          <span onClick={onClose} style={{ cursor: 'pointer', fontSize: '18px', color: '#888' }}>
            ✕
          </span>
        </div>
        <div className="conn-editor-kinds">
          {/* Connection type: SSH, Telnet or Serial */}
          <div className="auth-type-toggle">
            <label>
              <input type="radio" checked={kind === 'ssh'} onChange={() => setKind('ssh')} />
              SSH
            </label>
            <label>
              <input
                type="radio"
                checked={kind === 'telnet'}
                onChange={() => {
                  setKind('telnet')
                  // Nudge the port to the Telnet default, but only while the
                  // user hasn't edited it away from the SSH default.
                  if (port === 22) setPort(23)
                }}
              />
              Telnet
            </label>
            <label>
              <input type="radio" checked={kind === 'serial'} onChange={() => setKind('serial')} />
              Serial
            </label>
            {BMC_ENTRY_VISIBLE && (
              <label>
                <input
                  type="radio"
                  checked={kind === 'bmc'}
                  onChange={() => {
                    setKind('bmc')
                    // Nudge the port to the IPMI default, but only while the user
                    // hasn't edited it away from the SSH default.
                    if (port === 22) setPort(623)
                  }}
                />
                BMC
              </label>
            )}
            <label>
              <input
                type="radio"
                checked={kind === 'vnc'}
                onChange={() => {
                  setKind('vnc')
                  if (port === 22) setPort(5900)
                }}
              />
              VNC
            </label>
            <label>
              <input
                type="radio"
                checked={kind === 'spice'}
                onChange={() => {
                  setKind('spice')
                  if (port === 22) setPort(5900)
                }}
              />
              SPICE
            </label>
          </div>
        </div>
        <OverlayScroll className="modal-body conn-editor-body">
          {kind === 'serial' && (
            <>
              <div className="form-row">
                <div className="form-group">
                  <label>Port</label>
                  <div
                    className="serial-port-combo"
                    onBlur={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node)) {
                        setShowPortList(false)
                      }
                    }}
                  >
                    <input
                      className="form-input serial-port-input"
                      value={portName}
                      onChange={(e) => {
                        setPortName(e.target.value)
                        setShowPortList(true)
                      }}
                      onFocus={() => setShowPortList(true)}
                      placeholder="COM3 / /dev/ttyUSB0 …"
                      spellCheck={false}
                      autoComplete="off"
                    />
                    {portName && (
                      <button
                        type="button"
                        className="input-clear-btn"
                        title="Clear"
                        aria-label="Clear"
                        onMouseDown={(e) => {
                          e.preventDefault()
                          setPortName('')
                          setShowPortList(true)
                        }}
                      >
                        ✕
                      </button>
                    )}
                    {showPortList && filteredSerialPorts.length > 0 && (
                      <ul className="serial-port-suggestions">
                        {filteredSerialPorts.map((p) => (
                          <li
                            key={p.name}
                            onMouseDown={(e) => {
                              e.preventDefault()
                              setPortName(p.name)
                              setShowPortList(false)
                            }}
                          >
                            <span className="port-name">{p.name}</span>
                            {p.description && p.description !== p.name && (
                              <span className="port-desc">{p.description}</span>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
                <div className="form-group">
                  <label>Baud rate</label>
                  <div className="dir-row">
                    <div
                      className="baud-rate-combo"
                      onBlur={(e) => {
                        if (!e.currentTarget.contains(e.relatedTarget as Node)) {
                          setShowBaudList(false)
                        }
                      }}
                    >
                      <input
                        type="text"
                        inputMode="numeric"
                        value={baudRate ? String(baudRate) : ''}
                        onChange={(e) => {
                          const digits = e.target.value.replace(/\D/g, '')
                          setBaudRate(digits ? Number(digits) : 0)
                          setShowBaudList(true)
                        }}
                        onFocus={() => setShowBaudList(true)}
                        placeholder="9600"
                        spellCheck={false}
                        autoComplete="off"
                      />
                      {baudRate > 0 && (
                        <button
                          type="button"
                          className="input-clear-btn"
                          title="Clear"
                          aria-label="Clear"
                          onMouseDown={(e) => {
                            e.preventDefault()
                            setBaudRate(0)
                            setShowBaudList(true)
                          }}
                        >
                          ✕
                        </button>
                      )}
                      {showBaudList && filteredBaudRates.length > 0 && (
                        <ul className="baud-rate-suggestions">
                          {filteredBaudRates.map((b) => (
                            <li
                              key={b.value}
                              onMouseDown={(e) => {
                                e.preventDefault()
                                setBaudRate(b.value)
                                setShowBaudList(false)
                              }}
                            >
                              <span className="baud-value">{b.value.toLocaleString('en-US')}</span>
                              {b.note && <span className="baud-note">{b.note}</span>}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={handleDetectBaud}
                      disabled={detectingBaud || !portName.trim()}
                      title={
                        portName.trim()
                          ? 'Probe the common baud rates and score what the device sends'
                          : 'Select a port first'
                      }
                    >
                      {detectingBaud ? 'Detecting…' : 'Detect'}
                    </button>
                  </div>
                </div>
              </div>
              {(detectingBaud || baudDetectError || baudCandidates) && (
                <div className="baud-detect-result">
                  {detectingBaud && (
                    <div className="baud-detect-hint">
                      Probing {baudProgress?.total ?? 12} common rates…
                      {baudProgress
                        ? ` (${baudProgress.index + 1}/${baudProgress.total}: ${baudProgress.baud})`
                        : ''}
                    </div>
                  )}
                  {baudDetectError && <div className="baud-detect-error">{baudDetectError}</div>}
                  {!detectingBaud && baudCandidates && (
                    <>
                      {baudCandidates.every((c) => c.bytes === 0) ? (
                        <div className="baud-detect-hint">
                          No data received at any probed rate — the device may be silent, need a
                          specific handshake, or use a rate outside the probed list. Set it
                          manually.
                        </div>
                      ) : (
                        <>
                          <div className="baud-detect-hint">
                            Best match <strong>{baudCandidates[0].baudRate}</strong> (
                            {Math.round(baudCandidates[0].score * 100)}% confidence)
                            {baudCandidates[0].score >= 0.15
                              ? ' — applied.'
                              : ' — too weak to apply, pick one below.'}
                          </div>
                          <ul className="baud-candidate-list">
                            {baudCandidates.map((c) => (
                              <li
                                key={c.baudRate}
                                className={c.baudRate === baudRate ? 'active' : ''}
                                onClick={() => setBaudRate(c.baudRate)}
                                title={c.sample || 'No data received'}
                              >
                                <span className="baud-value">{c.baudRate}</span>
                                <span className="baud-bar">
                                  <span style={{ width: `${Math.round(c.score * 100)}%` }} />
                                </span>
                                <span className="baud-score">{Math.round(c.score * 100)}%</span>
                                <span className="baud-sample">{c.sample || '—'}</span>
                              </li>
                            ))}
                          </ul>
                        </>
                      )}
                    </>
                  )}
                </div>
              )}
              <div className="form-row">
                <div className="form-group">
                  <label>Data bits</label>
                  <select
                    className="form-select"
                    value={dataBits}
                    onChange={(e) => setDataBits(Number(e.target.value))}
                  >
                    {[5, 6, 7, 8].map((b) => (
                      <option key={b} value={b}>
                        {b}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="form-group">
                  <label>Stop bits</label>
                  <select
                    className="form-select"
                    value={stopBits}
                    onChange={(e) => setStopBits(Number(e.target.value))}
                  >
                    {[1, 2].map((b) => (
                      <option key={b} value={b}>
                        {b}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="form-group">
                  <label>Parity</label>
                  <select
                    className="form-select"
                    value={parity}
                    onChange={(e) => setParity(e.target.value)}
                  >
                    {['none', 'odd', 'even'].map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="form-group">
                  <label>Flow control</label>
                  <select
                    className="form-select"
                    value={flowControl}
                    onChange={(e) => setFlowControl(e.target.value)}
                  >
                    {['none', 'software', 'hardware'].map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </>
          )}
          {kind !== 'serial' && (
            <div className="form-row">
              <div className="form-group">
                <label>{t('host')}</label>
                <ClearableInput
                  value={host}
                  onValueChange={setHost}
                  placeholder="192.168.1.100"
                  spellCheck={false}
                  autoComplete="off"
                />
              </div>
              <div className="form-group">
                <label>{t('port')}</label>
                <ClearableInput
                  type="text"
                  inputMode="numeric"
                  value={port ? String(port) : ''}
                  onValueChange={(v) => setPort(Number(v.replace(/\D/g, '')) || 0)}
                  placeholder={kind === 'bmc' ? '623' : kind === 'telnet' ? '23' : '22'}
                  spellCheck={false}
                  autoComplete="off"
                />
              </div>
            </div>
          )}
          <div className="form-group">
            <label>{t('connectionName')}</label>
            <ClearableInput
              value={name}
              onValueChange={setName}
              placeholder={t('myServer')}
              spellCheck={false}
              autoComplete="off"
            />
          </div>
          {kind !== 'serial' && (
            <div className="form-group">
              <label>{t('username')}</label>
              <ClearableInput
                value={username}
                onValueChange={setUsername}
                placeholder="root"
                spellCheck={false}
                autoComplete="off"
              />
            </div>
          )}
          <div className="form-group">
            <label>
              {t('group')} ({t('default')})
            </label>
            <select
              className="form-select"
              value={groupMode === 'new' ? '__new__' : group}
              onChange={(e) => {
                const v = e.target.value
                if (v === '__new__') {
                  setGroupMode('new')
                  // A brand-new group starts empty. Carrying the currently
                  // selected name into the box would make "New Group…" save
                  // right back into the group the user is leaving.
                  setGroup('')
                } else {
                  setGroupMode('select')
                  setGroup(v)
                }
              }}
            >
              <option value="">{t('noGroup')}</option>
              {existingGroups.map((g) => (
                <option key={g} value={g}>
                  {g}
                </option>
              ))}
              <option value="__new__">{t('newGroup')}</option>
            </select>
            {groupMode === 'new' && (
              <ClearableInput
                wrapperStyle={{ marginTop: '6px' }}
                value={group}
                onValueChange={setGroup}
                placeholder={t('newGroupName')}
                spellCheck={false}
                autoComplete="off"
              />
            )}
          </div>
          <div className="form-group">
            <label>{t('description')}</label>
            <ClearableInput
              value={description}
              onValueChange={setDescription}
              placeholder={t('notes')}
              spellCheck={false}
              autoComplete="off"
            />
          </div>
          {kind === 'ssh' && (
            <div className="form-group">
              <label>{t('startupDir')}</label>
              <ClearableInput
                value={startupDir}
                onValueChange={setStartupDir}
                placeholder={t('startupDirPlaceholder')}
                spellCheck={false}
                autoComplete="off"
              />
            </div>
          )}

          {kind !== 'serial' && (
            <>
              {/* Telnet is password-only — no SSH-key toggle. */}
              {kind === 'ssh' && (
                <div className="auth-type-toggle">
                  <label>
                    <input
                      type="radio"
                      checked={authType === 'password'}
                      onChange={() => setAuthType('password')}
                    />
                    {t('authPassword')}
                  </label>
                  <label>
                    <input
                      type="radio"
                      checked={authType === 'key'}
                      onChange={() => setAuthType('key')}
                    />
                    {t('sshKey')}
                  </label>
                </div>
              )}

              {authType === 'password' ||
              kind === 'telnet' ||
              kind === 'bmc' ||
              kind === 'vnc' ||
              kind === 'spice' ? (
                <div className="form-group">
                  <label>{t('password')}</label>
                  <ClearableInput
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onValueChange={setPassword}
                    placeholder={t('password')}
                    autoComplete="off"
                    trailing={
                      <button
                        type="button"
                        className="input-icon-btn"
                        onClick={() => setShowPassword((v) => !v)}
                        aria-label={showPassword ? t('hidePassword') : t('showPassword')}
                        title={showPassword ? t('hidePassword') : t('showPassword')}
                      >
                        <Icon name={showPassword ? 'eyeOff' : 'eye'} size={16} />
                      </button>
                    }
                  />
                </div>
              ) : (
                <>
                  <div className="form-group">
                    <label>{t('keyPath')}</label>
                    <div className="dir-row">
                      <ClearableInput
                        value={keyPath}
                        onValueChange={setKeyPath}
                        placeholder="~/.ssh/id_rsa (default)"
                        spellCheck={false}
                        autoComplete="off"
                      />
                      <button type="button" onClick={handleBrowseKey}>
                        {t('browse')}
                      </button>
                    </div>
                  </div>
                  <div className="form-group">
                    <label>{t('passphrase')}</label>
                    <ClearableInput
                      type={showPassphrase ? 'text' : 'password'}
                      value={passphrase}
                      onValueChange={setPassphrase}
                      placeholder={t('passphrase')}
                      autoComplete="off"
                      trailing={
                        <button
                          type="button"
                          className="input-icon-btn"
                          onClick={() => setShowPassphrase((v) => !v)}
                          aria-label={showPassphrase ? 'Hide passphrase' : 'Show passphrase'}
                          title={showPassphrase ? 'Hide passphrase' : 'Show passphrase'}
                        >
                          <Icon name={showPassphrase ? 'eyeOff' : 'eye'} size={16} />
                        </button>
                      }
                    />
                  </div>
                </>
              )}

              {kind === 'telnet' && (
                <div className="form-group">
                  <label
                    style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 'normal' }}
                  >
                    <input
                      type="checkbox"
                      checked={autoLogin}
                      onChange={(e) => setAutoLogin(e.target.checked)}
                    />
                    Auto-login with the saved username / password
                  </label>
                  <div style={{ fontSize: 11, opacity: 0.7, marginTop: 4 }}>
                    Best-effort: matches <code>login:</code> / <code>Password:</code> prompts.
                    Telnet is unencrypted — credentials travel in plain text.
                  </div>
                </div>
              )}
            </>
          )}
          {(kind === 'vnc' || kind === 'spice') && (
            <>
              {kind === 'spice' && (
                <div className="form-group">
                  <label
                    style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 'normal' }}
                  >
                    <input
                      type="checkbox"
                      checked={spiceTls}
                      onChange={(e) => setSpiceTls(e.target.checked)}
                    />
                    {t('spiceTls')}
                  </label>
                  <div style={{ fontSize: 11, opacity: 0.7, marginTop: 4 }}>
                    {t('spiceTlsHelp')}
                  </div>
                </div>
              )}
              {kind === 'spice' && (
                <div className="form-group">
                  <label
                    style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 'normal' }}
                  >
                    <input
                      type="checkbox"
                      checked={spiceSmartcard}
                      onChange={(e) => setSpiceSmartcard(e.target.checked)}
                    />
                    {t('spiceSmartcard')}
                  </label>
                  <div style={{ fontSize: 11, opacity: 0.7, marginTop: 4 }}>
                    {t('spiceSmartcardHelp')}
                  </div>
                </div>
              )}
              {kind === 'spice' && (
                <div className="form-group">
                  <label>{t('spiceSharedFolder')}</label>
                  <ClearableInput
                    value={spiceSharedFolder}
                    onValueChange={setSpiceSharedFolder}
                    placeholder="C:/Shared"
                    spellCheck={false}
                    autoComplete="off"
                  />
                  <div style={{ fontSize: 11, opacity: 0.7, marginTop: 4 }}>
                    {t('spiceSharedFolderHelp')}
                  </div>
                </div>
              )}
              {kind === 'spice' && (
                <div className="form-group">
                  <label>{t('spiceCompression')}</label>
                  <select
                    className="form-select"
                    value={spiceCompression}
                    onChange={(e) =>
                      setSpiceCompression(e.target.value as 'auto' | 'quality' | 'balanced' | 'low')
                    }
                  >
                    <option value="auto">{t('spiceCompressionAuto')}</option>
                    <option value="quality">{t('spiceCompressionQuality')}</option>
                    <option value="balanced">{t('spiceCompressionBalanced')}</option>
                    <option value="low">{t('spiceCompressionLow')}</option>
                  </select>
                  <div style={{ fontSize: 11, opacity: 0.7, marginTop: 4 }}>
                    {t('spiceCompressionHelp')}
                  </div>
                </div>
              )}
              {kind === 'vnc' && (
                <div className="form-group">
                  <label>{t('vncAuthPref')}</label>
                  <select
                    className="form-select"
                    value={vncAuthPref}
                    onChange={(e) => setVncAuthPref(e.target.value as 'auto' | 'vencrypt' | 'none')}
                  >
                    <option value="auto">{t('vncAuthPrefAuto')}</option>
                    <option value="vencrypt">{t('vncAuthPrefVencrypt')}</option>
                    <option value="ra2">{t('vncAuthPrefRa2')}</option>
                    <option value="macos">{t('vncAuthPrefMacos')}</option>
                    <option value="none">{t('vncAuthPrefNone')}</option>
                  </select>
                  <div style={{ fontSize: 11, opacity: 0.7, marginTop: 4 }}>
                    {t('vncAuthPrefHelp')}
                  </div>
                </div>
              )}
              {kind === 'vnc' && (
                <div className="form-group">
                  <label>{t('vncUsername')}</label>
                  <input
                    className="form-input"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder={t('vncUsernamePlaceholder')}
                    autoComplete="off"
                  />
                  <div style={{ fontSize: 11, opacity: 0.7, marginTop: 4 }}>
                    {t('vncUsernameHelp')}
                  </div>
                </div>
              )}
              {kind === 'vnc' && (
                <>
                  <div className="form-group">
                    <label>{t('vncColorDepth')}</label>
                    <select
                      className="form-select"
                      value={vncColorDepth}
                      onChange={(e) => setVncColorDepth(Number(e.target.value) === 16 ? 16 : 32)}
                    >
                      <option value={32}>{t('vncColorDepth32')}</option>
                      <option value={16}>{t('vncColorDepth16')}</option>
                    </select>
                    <div style={{ fontSize: 11, opacity: 0.7, marginTop: 4 }}>
                      {t('vncColorDepthHelp')}
                    </div>
                  </div>
                  <div className="form-group">
                    <label
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                        fontWeight: 'normal',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={vncContinuousUpdates}
                        onChange={(e) => setVncContinuousUpdates(e.target.checked)}
                      />
                      {t('vncContinuousUpdates')}
                    </label>
                    <div style={{ fontSize: 11, opacity: 0.7, marginTop: 4 }}>
                      {t('vncContinuousUpdatesHelp')}
                    </div>
                  </div>
                  <div className="form-group">
                    <label
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                        fontWeight: 'normal',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={vncTls}
                        onChange={(e) => setVncTls(e.target.checked)}
                      />
                      {t('vncTls')}
                    </label>
                    <div style={{ fontSize: 11, opacity: 0.7, marginTop: 4 }}>
                      {t('vncTlsHelp')}
                    </div>
                  </div>
                </>
              )}
              {(kind === 'vnc' || kind === 'spice') && (
                <div className="form-group">
                  <label
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      fontWeight: 'normal',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={vncViewOnly}
                      onChange={(e) => setVncViewOnly(e.target.checked)}
                    />
                    {t('vncViewOnly')}
                  </label>
                  <div style={{ fontSize: 11, opacity: 0.7, marginTop: 4 }}>
                    {t('vncViewOnlyHelp')}
                  </div>
                </div>
              )}
              <div className="form-group">
                <label>{t('vncViaTunnel')}</label>
                <div
                  ref={vncViaComboRef}
                  className="vnc-via-combo"
                  onBlur={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node)) {
                      setShowVncViaList(false)
                      setVncViaSearch('')
                    }
                  }}
                >
                  <input
                    className="form-input vnc-via-input"
                    value={
                      showVncViaList
                        ? vncViaSearch
                        : selectedVia
                          ? vncViaOptionLabel(selectedVia)
                          : ''
                    }
                    placeholder={showVncViaList ? t('vncViaSearchPlaceholder') : t('vncViaNone')}
                    onChange={(e) => {
                      setVncViaSearch(e.target.value)
                      setShowVncViaList(true)
                      measureViaList()
                    }}
                    onFocus={() => {
                      measureViaList()
                      setShowVncViaList(true)
                      setVncViaSearch('')
                    }}
                    spellCheck={false}
                    autoComplete="off"
                  />
                  {vncViaConnectionId && (
                    <button
                      type="button"
                      className="input-clear-btn"
                      title="Clear"
                      aria-label="Clear"
                      onMouseDown={(e) => {
                        e.preventDefault()
                        setVncViaConnectionId('')
                        setVncViaSearch('')
                      }}
                    >
                      ✕
                    </button>
                  )}
                  {showVncViaList && (
                    <ul
                      ref={vncViaListRef}
                      className={`serial-port-suggestions vnc-via-suggestions${viaDropUp ? ' drop-up' : ''}`}
                      style={{ maxHeight: viaListMaxH }}
                    >
                      <li
                        className="vnc-via-none"
                        onMouseDown={(e) => {
                          e.preventDefault()
                          setVncViaConnectionId('')
                          setVncViaSearch('')
                          setShowVncViaList(false)
                        }}
                      >
                        {t('vncViaNone')}
                      </li>
                      {sameHostViaConnections.length > 0 &&
                        renderViaGroup(
                          '__same_host__',
                          t('vncViaSameHost', { host: host.trim() }),
                          sameHostViaConnections,
                        )}
                      {filteredViaGroups.flatMap(([g, conns]) =>
                        renderViaGroup(g || '__none__', g || t('ungrouped'), conns),
                      )}
                      {filteredViaConnections.length === 0 && (
                        <li className="vnc-via-empty">{t('vncViaNoMatch')}</li>
                      )}
                      {/* Sticky summary: the list scrolls (overlay scrollbars
                          leave no visible hint), so state the total size. */}
                      <li className="vnc-via-total">
                        {t('vncViaTotal', {
                          count: String(
                            vncViaSearch.trim()
                              ? filteredViaConnections.length
                              : sshConnections.length,
                          ),
                        })}
                      </li>
                    </ul>
                  )}
                </div>
                <div style={{ fontSize: 11, opacity: 0.7, marginTop: 4 }}>{t('vncViaHint')}</div>
              </div>
              {vncViaConnectionId && (
                <div className="form-group">
                  <label>{t('vncViaRemoteHost')}</label>
                  <ClearableInput
                    value={vncViaRemoteHost}
                    onValueChange={setVncViaRemoteHost}
                    placeholder="127.0.0.1"
                    spellCheck={false}
                    autoComplete="off"
                  />
                  <div style={{ fontSize: 11, opacity: 0.7, marginTop: 4 }}>
                    {t('vncViaRemoteHostHint')}
                  </div>
                </div>
              )}
            </>
          )}
        </OverlayScroll>
        <div className="modal-footer">
          <button className="btn-cancel" onClick={onClose}>
            {t('cancel')}
          </button>
          {/* Save-and-open makes sense for a brand-new entry and for editing a
              connection that has no open tab yet; when the edited connection is
              already open, connecting again would just duplicate it. */}
          {(!connection || duplicate || !connectionAlreadyOpen) && (
            <button className="btn-secondary" onClick={() => handleSave(true)}>
              {connection && !duplicate ? t('updateAndOpen') : t('saveAndOpen')}
            </button>
          )}
          <button className="btn-primary" onClick={() => handleSave()}>
            {connection && !duplicate ? t('update') : t('create')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}

// ===== Context Menu =====

interface ContextMenuProps {
  x: number
  y: number
  onSplitRight?: () => void
  onSplitDown?: () => void
  onAddTunnel?: () => void
  onEdit: () => void
  onDuplicate: () => void
  onDelete: () => void
  onClose: () => void
}

const ContextMenu: React.FC<ContextMenuProps> = ({
  x,
  y,
  onSplitRight,
  onSplitDown,
  onAddTunnel,
  onEdit,
  onDuplicate,
  onDelete,
  onClose,
}) => {
  const { t } = useI18n()
  const menuRef = useRef<HTMLDivElement>(null)
  React.useEffect(() => {
    // Close on ANY outside mousedown (left or right click) — using 'click'
    // alone would leave the menu open when another context menu opens via a
    // right-click elsewhere.
    const handler = (e: MouseEvent) => {
      const el = menuRef.current
      if (el && !el.contains(e.target as Node)) onClose()
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [onClose])

  return (
    <div className="context-menu" style={{ left: x, top: y }} ref={menuRef}>
      {onSplitRight && (
        <div className="context-menu-item" onClick={onSplitRight}>
          {t('splitRight')}
        </div>
      )}
      {onSplitDown && (
        <div className="context-menu-item" onClick={onSplitDown}>
          {t('splitDown')}
        </div>
      )}
      {(onSplitRight || onSplitDown) && <div className="context-menu-divider" />}
      {onAddTunnel && (
        <div className="context-menu-item" onClick={onAddTunnel}>
          <Icon name="link" /> {t('addTunnel')}
        </div>
      )}
      <div className="context-menu-item" onClick={onEdit}>
        <Icon name="edit" /> {t('edit')}
      </div>
      <div className="context-menu-item" onClick={onDuplicate}>
        <Icon name="copy" /> {t('duplicateConnection')}
      </div>
      <div className="context-menu-item ctx-danger" onClick={onDelete}>
        <Icon name="trash" /> {t('delete')}
      </div>
    </div>
  )
}

// ===== Group Context Menu =====

interface GroupContextMenuProps {
  x: number
  y: number
  onRename: () => void
  onDelete: () => void
  onClose: () => void
}

const GroupContextMenu: React.FC<GroupContextMenuProps> = ({
  x,
  y,
  onRename,
  onDelete,
  onClose,
}) => {
  const { t } = useI18n()
  const menuRef = useRef<HTMLDivElement>(null)
  React.useEffect(() => {
    const handler = (e: MouseEvent) => {
      const el = menuRef.current
      if (el && !el.contains(e.target as Node)) onClose()
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [onClose])

  return (
    <div className="context-menu" style={{ left: x, top: y }} ref={menuRef}>
      <div className="context-menu-item" onClick={onRename}>
        <Icon name="edit" /> {t('renameGroup')}
      </div>
      <div className="context-menu-item ctx-danger" onClick={onDelete}>
        <Icon name="trash" /> {t('deleteGroup')}
      </div>
    </div>
  )
}
