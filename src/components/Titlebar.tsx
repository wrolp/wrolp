import { useState, useEffect, useLayoutEffect, useRef } from 'react'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { useI18n } from '../i18n'
import { Icon, type IconName } from './Icon'
import { useShortcutLabel } from '../hooks/useShortcuts'

interface TitlebarProps {
  onSettings?: () => void
  onAiChat?: () => void
  /** Toggle the floating command list (command *snippets* — not the palette). */
  onCommandList?: () => void
  /** Open the Ctrl+K command palette. */
  onCommandPalette?: () => void
  /** Hide every panel and give the whole window to the terminal. */
  onMinimalMode?: () => void
  /** Open the subnet scan in the inspector column. */
  onNetworkScan?: () => void
  /**
   * The workspace pill. It lives here rather than at the top of the mode panel
   * because it describes the whole window, not the panel — and the panel can be
   * hidden, which used to hide the workspace switcher with it.
   * The caller renders the element so this file stays free of app state.
   */
  workspace?: React.ReactNode
  /** The scrollable tab strip; App renders it so state and handlers stay there. */
  tabs?: React.ReactNode
  /** Fixed trailing controls for the tab region (the inspector toggle). */
  tabsTrailing?: React.ReactNode
}

type ActionId = 'palette' | 'ai' | 'commandList' | 'networkScan' | 'pin' | 'settings'

interface ActionItem {
  id: ActionId
  enabled: boolean
  label: string
  title: string
  icon: IconName
  run?: () => void
}

const ACTION_FALLBACK_WIDTH: Record<ActionId, number> = {
  palette: 84,
  ai: 20,
  commandList: 20,
  networkScan: 20,
  pin: 20,
  settings: 20,
}

// Rightmost / least-critical actions fold into the overflow menu first. Minimal
// mode and the window controls never fold.
const COLLAPSE_ORDER: ActionId[] = [
  'settings',
  'pin',
  'networkScan',
  'commandList',
  'ai',
  'palette',
]

/** Keep room for at least a few tab items rather than letting the controls eat
 *  the strip down to zero before any of them collapses. */
const MIN_TAB_WIDTH = 200

const sameList = (a: readonly ActionId[], b: readonly ActionId[]) =>
  a.length === b.length && a.every((id, i) => id === b[i])

export const Titlebar: React.FC<TitlebarProps> = ({
  onSettings,
  onAiChat,
  onCommandList,
  onCommandPalette,
  onNetworkScan,
  onMinimalMode,
  workspace,
  tabs,
  tabsTrailing,
}) => {
  const { t } = useI18n()
  // The trigger quotes the palette's combo, so it has to follow a rebind.
  const paletteKeys = useShortcutLabel('togglePalette')
  // Same for the minimal-mode entry: it names the key that gets you back out.
  const minimalKeys = useShortcutLabel('toggleMinimalMode')
  const [isMaximized, setIsMaximized] = useState(false)
  const [alwaysOnTop, setAlwaysOnTop] = useState(false)
  const [hiddenActions, setHiddenActions] = useState<ActionId[]>([])
  const [menuOpen, setMenuOpen] = useState(false)
  const titlebarRef = useRef<HTMLDivElement>(null)
  const leftRef = useRef<HTMLDivElement>(null)
  const controlsRef = useRef<HTMLDivElement>(null)
  const windowControlsRef = useRef<HTMLDivElement>(null)
  const minimalBtnRef = useRef<HTMLButtonElement>(null)
  const tabsRef = useRef<HTMLDivElement>(null)
  const moreRef = useRef<HTMLDivElement>(null)
  const moreBtnRef = useRef<HTMLButtonElement>(null)
  const actionRefs = useRef<Partial<Record<ActionId, HTMLButtonElement | null>>>({})
  const actionWidths = useRef<Partial<Record<ActionId, number>>>({})
  const hiddenRef = useRef<ActionId[]>([])
  hiddenRef.current = hiddenActions
  const appWindow = getCurrentWindow()

  const toggleAlwaysOnTop = async () => {
    const next = !alwaysOnTop
    await appWindow.setAlwaysOnTop(next)
    setAlwaysOnTop(next)
  }

  const actionItems: ActionItem[] = [
    {
      id: 'palette',
      enabled: !!onCommandPalette,
      label: t('commandPalette'),
      title: `${t('commandPalette')} (${paletteKeys})`,
      icon: 'search',
      run: onCommandPalette,
    },
    {
      id: 'ai',
      enabled: !!onAiChat,
      label: t('titlebarAi'),
      title: t('titlebarAi'),
      icon: 'sparkles',
      run: onAiChat,
    },
    {
      id: 'commandList',
      enabled: !!onCommandList,
      label: t('commandList'),
      title: t('commandList'),
      icon: 'terminal',
      run: onCommandList,
    },
    {
      id: 'networkScan',
      enabled: !!onNetworkScan,
      label: t('scanNetwork'),
      title: t('scanNetwork'),
      icon: 'scan',
      run: onNetworkScan,
    },
    {
      id: 'pin',
      enabled: true,
      label: alwaysOnTop ? t('alwaysOnTopOn') : t('alwaysOnTop'),
      title: alwaysOnTop ? t('alwaysOnTopOn') : t('alwaysOnTop'),
      icon: 'pin',
      run: () => void toggleAlwaysOnTop(),
    },
    {
      id: 'settings',
      enabled: !!onSettings,
      label: t('titlebarSettings'),
      title: t('titlebarSettings'),
      icon: 'settings',
      run: onSettings,
    },
  ]
  const enabledItems = actionItems.filter((item) => item.enabled)
  const hiddenSet = new Set(hiddenActions)
  const hiddenItems = enabledItems.filter((item) => hiddenSet.has(item.id))

  /**
   * Fit the trailing actions into whatever width is left after the workspace,
   * minimal button, window controls and a tab-strip allowance. The inspector
   * toggle ("view" button) is hidden by CSS first; once it is gone the action
   * buttons fold into the overflow menu one by one.
   */
  const recompute = () => {
    const bar = titlebarRef.current
    const right = controlsRef.current
    if (!bar || !right) return
    const leftW = leftRef.current?.offsetWidth ?? 0
    const controlsW = windowControlsRef.current?.offsetWidth ?? 132
    const gap = parseFloat(getComputedStyle(right).columnGap || getComputedStyle(right).gap) || 0
    for (const item of enabledItems) {
      const el = actionRefs.current[item.id]
      if (el) {
        const w = el.offsetWidth
        if (w > 0) actionWidths.current[item.id] = w
      }
      if (!actionWidths.current[item.id]) {
        actionWidths.current[item.id] = ACTION_FALLBACK_WIDTH[item.id]
      }
    }
    const moreW = moreBtnRef.current?.offsetWidth || 20
    const minimalW = onMinimalMode ? minimalBtnRef.current?.offsetWidth || 20 : 0
    const rightWidth = (hiddenNow: ReadonlySet<ActionId>): number => {
      let total = 0
      let children = 0
      for (const item of enabledItems) {
        if (hiddenNow.has(item.id)) continue
        total += actionWidths.current[item.id] ?? ACTION_FALLBACK_WIDTH[item.id]
        children += 1
      }
      // Reserve the More trigger even while nothing is hidden. Otherwise the
      // first hidden action is replaced by the trigger at the same width and
      // several buttons have to fold at once to buy any space.
      total += moreW
      children += 1
      if (onMinimalMode) {
        total += minimalW
        children += 1
      }
      total += 1 + controlsW
      children += 2
      if (children > 1) total += gap * (children - 1)
      return total
    }
    const trailing = bar.querySelector<HTMLElement>('.tb-tabs-trailing')
    const trailingShown = !!trailing && trailing.offsetParent !== null
    const reserve = MIN_TAB_WIDTH + (trailingShown ? trailing.offsetWidth + 6 : 0)
    const barW = bar.clientWidth

    const hiddenNow = new Set<ActionId>()
    if (barW - leftW - rightWidth(hiddenNow) < reserve) {
      for (const id of COLLAPSE_ORDER) {
        if (!enabledItems.some((item) => item.id === id)) continue
        hiddenNow.add(id)
        if (barW - leftW - rightWidth(hiddenNow) >= reserve) break
      }
    }
    const next = COLLAPSE_ORDER.filter((id) => hiddenNow.has(id))
    if (!sameList(next, hiddenRef.current)) {
      hiddenRef.current = next
      setHiddenActions(next)
    }
  }
  const recomputeRef = useRef(recompute)
  recomputeRef.current = recompute

  // Recompute after every render (the state change re-renders once and settles),
  // and whenever the titlebar width changes.
  useLayoutEffect(() => {
    recomputeRef.current()
  })
  useEffect(() => {
    const bar = titlebarRef.current
    if (!bar) return
    const ro = new ResizeObserver(() => recomputeRef.current())
    ro.observe(bar)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    if (hiddenActions.length === 0 && menuOpen) setMenuOpen(false)
  }, [hiddenActions.length, menuOpen])

  useEffect(() => {
    if (!menuOpen) return
    const onDown = (e: MouseEvent) => {
      if (!moreRef.current?.contains(e.target as Node)) setMenuOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false)
    }
    document.addEventListener('mousedown', onDown, true)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown, true)
      document.removeEventListener('keydown', onKey)
    }
  }, [menuOpen])

  useEffect(() => {
    const checkMaximized = async () => {
      setIsMaximized(await appWindow.isMaximized())
    }
    checkMaximized()

    const unlisten = appWindow.onResized(async () => {
      setIsMaximized(await appWindow.isMaximized())
    })

    return () => {
      unlisten.then((fn) => fn())
    }
  }, [])

  // Double-click on titlebar → toggle maximize
  // Window dragging is handled natively via data-tauri-drag-region attribute.
  useEffect(() => {
    const el = titlebarRef.current
    if (!el) return

    const DOUBLE_CLICK_MS = 350
    let lastClickTime = 0

    const handleMouseDown = (e: MouseEvent) => {
      if (e.button !== 0) return
      if (controlsRef.current?.contains(e.target as Node)) return
      // A double click on a tab (or its close button) is a tab action, not a
      // window maximize.
      if (tabsRef.current?.contains(e.target as Node)) return

      const now = Date.now()
      if (now - lastClickTime < DOUBLE_CLICK_MS) {
        lastClickTime = 0
        appWindow.toggleMaximize()
        return
      }
      lastClickTime = now
    }

    el.addEventListener('mousedown', handleMouseDown)
    return () => {
      el.removeEventListener('mousedown', handleMouseDown)
    }
  }, [])

  const setActionRef = (id: ActionId) => (el: HTMLButtonElement | null) => {
    actionRefs.current[id] = el
  }

  return (
    <div className="titlebar" ref={titlebarRef} data-tauri-drag-region>
      <div className="tb-left" ref={leftRef}>
        {workspace}
        <span className="vdiv" />
      </div>

      {tabs && (
        <div className="tb-tabs" ref={tabsRef}>
          {tabs}
          {tabsTrailing && <div className="tb-tabs-trailing">{tabsTrailing}</div>}
        </div>
      )}

      <div className="tb-right" ref={controlsRef}>
        {onCommandPalette && !hiddenSet.has('palette') && (
          <button
            type="button"
            ref={setActionRef('palette')}
            className="cmd-trigger"
            onClick={onCommandPalette}
            title={`${t('commandPalette')} (${paletteKeys})`}
            aria-label={t('commandPalette')}
          >
            <Icon name="search" size={14} />
            {/* The chip spaces its chips — `Ctrl K`, not `Ctrl+K` — because it is a
                picture of the keys, while the tooltip above spells the combo out. */}
            <kbd>{paletteKeys.replace(/\+/g, ' ')}</kbd>
          </button>
        )}
        {onAiChat && !hiddenSet.has('ai') && (
          <button
            className="titlebar-btn ai-chat-btn"
            ref={setActionRef('ai')}
            onClick={onAiChat}
            title={t('titlebarAi')}
            aria-label={t('titlebarAi')}
          >
            <Icon name="sparkles" size={15} />
          </button>
        )}
        {onCommandList && !hiddenSet.has('commandList') && (
          <button
            className="titlebar-btn cmd-list-btn"
            ref={setActionRef('commandList')}
            onClick={onCommandList}
            title={t('commandList')}
          >
            <svg
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              {/* terminal — command list */}
              <polyline points="4 17 10 11 4 5" />
              <line x1="12" y1="19" x2="20" y2="19" />
            </svg>
          </button>
        )}
        {onNetworkScan && !hiddenSet.has('networkScan') && (
          <button
            className="titlebar-btn scan-btn"
            ref={setActionRef('networkScan')}
            onClick={onNetworkScan}
            title={t('scanNetwork')}
            aria-label={t('scanNetwork')}
          >
            <Icon name="scan" size={14} />
          </button>
        )}
        {!hiddenSet.has('pin') && (
          <button
            className={`titlebar-btn pin-btn${alwaysOnTop ? ' active' : ''}`}
            ref={setActionRef('pin')}
            onClick={toggleAlwaysOnTop}
            title={alwaysOnTop ? t('alwaysOnTopOn') : t('alwaysOnTop')}
          >
            <Icon name="pin" size={14} />
          </button>
        )}
        {onSettings && !hiddenSet.has('settings') && (
          <button
            className="titlebar-btn settings-btn"
            ref={setActionRef('settings')}
            onClick={onSettings}
            title={t('titlebarSettings')}
          >
            <Icon name="settings" size={14} />
          </button>
        )}
        {hiddenActions.length > 0 && (
          <div className="tb-more" ref={moreRef}>
            <button
              type="button"
              className="titlebar-btn tb-more-btn"
              ref={moreBtnRef}
              onClick={() => setMenuOpen((open) => !open)}
              title={t('titlebarMore')}
              aria-label={t('titlebarMore')}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
            >
              <Icon name="more" size={16} />
            </button>
            {menuOpen && (
              <div className="tb-more-menu" role="menu">
                {hiddenItems.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="menuitem"
                    className="tb-more-item"
                    onClick={() => {
                      setMenuOpen(false)
                      item.run?.()
                    }}
                  >
                    <Icon name={item.icon} size={14} />
                    <span>{item.label}</span>
                    {item.id === 'palette' && (
                      <kbd className="tb-more-kbd">{paletteKeys.replace(/\+/g, ' ')}</kbd>
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {onMinimalMode && (
          <button
            className="titlebar-btn minimal-btn"
            ref={minimalBtnRef}
            onClick={onMinimalMode}
            title={`${t('shortcutToggleMinimalMode')} (${minimalKeys})`}
            aria-label={t('shortcutToggleMinimalMode')}
          >
            <Icon name="minimal" size={14} />
          </button>
        )}
        <span className="vdiv" />
        <div className="titlebar-controls" ref={windowControlsRef}>
          <button
            className="titlebar-btn"
            onClick={() => appWindow.minimize()}
            title={t('minimize')}
          >
            <svg width="12" height="12" viewBox="0 0 12 12">
              <rect x="1" y="5.5" width="10" height="1" fill="currentColor" />
            </svg>
          </button>
          <button
            className="titlebar-btn"
            onClick={() => appWindow.toggleMaximize()}
            title={isMaximized ? t('restore') : t('maximize')}
          >
            {isMaximized ? (
              <svg width="12" height="12" viewBox="0 0 12 12">
                <rect
                  x="3"
                  y="0"
                  width="9"
                  height="9"
                  rx="1"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1"
                />
                <rect x="0" y="3" width="9" height="9" rx="1" fill="currentColor" />
                <rect x="1" y="4" width="7" height="7" rx="0.5" fill="#252526" />
              </svg>
            ) : (
              <svg width="12" height="12" viewBox="0 0 12 12">
                <rect
                  x="1"
                  y="1"
                  width="10"
                  height="10"
                  rx="1"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1"
                />
              </svg>
            )}
          </button>
          <button
            className="titlebar-btn titlebar-close"
            onClick={() => appWindow.close()}
            title={t('close')}
          >
            <svg width="12" height="12" viewBox="0 0 12 12">
              <line x1="1" y1="1" x2="11" y2="11" stroke="currentColor" strokeWidth="1.5" />
              <line x1="11" y1="1" x2="1" y2="11" stroke="currentColor" strokeWidth="1.5" />
            </svg>
          </button>
        </div>
      </div>
    </div>
  )
}
