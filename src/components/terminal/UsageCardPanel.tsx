import React, { useLayoutEffect, useRef } from 'react'
import { useI18n } from '../../i18n'
import type { CommandUsageDto } from '../../types'
import type { CdSuggestAnchor } from './CdSuggestPanel'

export interface UsageCardTarget {
  command: string
  subcommand: string
}

export interface UsageCardPanelProps {
  target: UsageCardTarget
  /** Cached/fetched body; null while fetching, failed, or local-only. */
  result: CommandUsageDto | null
  loading: boolean
  error: string | null
  /** Whether device lookup is allowed (`terminal.usageFetch`). */
  fetchOn: boolean
  anchor: CdSuggestAnchor
  /** Insert text at the caret without running it. */
  onInsert: (text: string) => void
  onClose: () => void
}

/**
 * Read-only command usage card (`Alt`+`?`). Presentational only: the Terminal
 * owns the shortcut, Escape handling, device fetching and insertion. It never
 * takes `Tab` / arrows / Enter, and clicking a flag chip only inserts text on
 * the input line — never executes it.
 */
export function UsageCardPanel({
  target,
  result,
  loading,
  error,
  fetchOn,
  anchor,
  onInsert,
  onClose,
}: UsageCardPanelProps) {
  const { t } = useI18n()
  const rootRef = useRef<HTMLDivElement | null>(null)
  const title = [target.command, target.subcommand].filter(Boolean).join(' ')

  useLayoutEffect(() => {
    const el = rootRef.current
    if (!el) return
    // Drop any previous max-height before measuring: the body is an internal
    // scroll area, so once max-height is applied root.scrollHeight only ever
    // reports the current (clipped) height. Measuring under the stale clamp
    // kept the card stuck at the loading row's height after the help arrived.
    el.style.maxHeight = ''
    const vh = window.innerHeight
    const vw = window.innerWidth
    const rowH = anchor.cellH || 18
    const belowTop = anchor.y + rowH
    const wanted = Math.min(360, el.scrollHeight || 240)
    const spaceBelow = vh - belowTop - 8
    const spaceAbove = anchor.y - 8
    const flip = spaceBelow < wanted && spaceAbove > spaceBelow
    const height = Math.min(wanted, Math.max(rowH * 3, flip ? spaceAbove : spaceBelow))
    el.style.maxHeight = `${height}px`
    el.style.top = `${flip ? Math.max(8, anchor.y - height) : belowTop}px`
    const left = Math.min(Math.max(8, anchor.x), Math.max(8, vw - el.offsetWidth - 8))
    el.style.left = `${left}px`
  }, [anchor, loading, error, result, fetchOn, target])

  const versionLabel = result?.version ? result.version : result ? t('usageCardVersionUnknown') : ''

  return (
    <div
      className="term-usage-card"
      ref={rootRef}
      role="dialog"
      aria-label={t('usageCardTitle')}
      // Keep focus on xterm while interacting with the card.
      onMouseDown={(e) => e.preventDefault()}
    >
      <div className="term-usage-head">
        <span className="term-usage-title">{title}</span>
        {versionLabel && <span className="term-usage-version">{versionLabel}</span>}
        {result && (
          <span className="term-usage-origin">
            {result.origin === 'local' ? t('usageCardOriginLocal') : t('usageCardOriginDevice')}
          </span>
        )}
        <button
          type="button"
          className="term-usage-close"
          aria-label={t('usageCardClose')}
          title={t('usageCardClose')}
          onClick={onClose}
        >
          ×
        </button>
      </div>

      <div className="term-usage-body">
        {loading && (
          <div className="term-usage-loading" role="status">
            {t('usageCardLoading', { command: title })}
          </div>
        )}
        {!loading && error && (
          <div className="term-usage-error" role="alert">
            {t('usageCardError', { err: error })}
          </div>
        )}
        {!loading && !error && !result && (
          <div className="term-usage-note">
            {fetchOn ? t('usageCardNoHelp', { command: title }) : t('usageCardLocalOnly')}
          </div>
        )}
        {!loading && !error && result && (
          <>
            {result.synopsis && (
              <div className="term-usage-synopsis">
                <span className="term-usage-section-label">{t('usageCardSynopsis')}</span>
                <code>{result.synopsis}</code>
              </div>
            )}
            {result.flags.length > 0 && (
              <div className="term-usage-flags">
                <span className="term-usage-section-label">{t('usageCardFlags')}</span>
                <div className="term-usage-flag-list">
                  {result.flags.map((flag) => (
                    <button
                      key={flag.token}
                      type="button"
                      className="term-usage-flag"
                      title={flag.description || flag.token}
                      onClick={() => onInsert(`${flag.token} `)}
                    >
                      <code>{flag.token}</code>
                      {flag.description && <span>{flag.description}</span>}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <pre className="term-usage-text">{result.text}</pre>
          </>
        )}
      </div>
    </div>
  )
}
