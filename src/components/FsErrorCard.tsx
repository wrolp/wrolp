import { Icon } from './Icon'
import { useI18n } from '../i18n'
import { classifyFsError } from '../lib/fsError'

interface FsErrorCardProps {
  /** The backend message, shown verbatim inside the folded details. */
  message: string
  /**
   * Manual retry. Omitted for failures that cannot heal by asking again (an image
   * without a shell), so the card does not offer a button that only fails.
   */
  onRetry?: () => void
}

/**
 * A filesystem-listing failure, as a card rather than a wall of red text: one
 * headline, one line of what it means, an explicit retry, and the raw daemon
 * message folded away. The panel used to print `Failed to list directory: …` in
 * full, centred, six lines tall — and the first-load retry cleared and re-set it
 * four times a second.
 */
export function FsErrorCard({ message, onRetry }: FsErrorCardProps) {
  const { t } = useI18n()
  const kind = classifyFsError(message)
  const title =
    kind === 'noShell'
      ? t('fsNoShellTitle')
      : kind === 'permission'
        ? t('fsPermissionTitle')
        : kind === 'connection'
          ? t('fsConnectionTitle')
          : t('fsErrorTitle')
  const hint =
    kind === 'noShell'
      ? t('fsNoShellHint')
      : kind === 'permission'
        ? t('fsPermissionHint')
        : kind === 'connection'
          ? t('fsConnectionHint')
          : t('fsErrorHint')

  return (
    <div className={`file-error-card ${kind}`}>
      <span className="file-error-badge" aria-hidden="true">
        <Icon name="x" size={9} />
      </span>
      <div className="file-error-main">
        <div className="file-error-title">{title}</div>
        <div className="file-error-hint">{hint}</div>
        <div className="file-error-actions">
          {onRetry && kind !== 'noShell' && (
            <button type="button" className="file-error-retry" onClick={onRetry}>
              <Icon name="refresh" size={11} />
              {t('retry')}
            </button>
          )}
          <details className="file-error-details">
            <summary>{t('fsErrorDetails')}</summary>
            <pre>{message}</pre>
          </details>
        </div>
      </div>
    </div>
  )
}
