import { useTranslation } from '../../contexts/LanguageContext'

/**
 * Inline "service unavailable / retry" affordance.
 *
 * Shown in place of a widget when an optional external service (fuel prices,
 * …) fails, instead of leaving a silently-empty placeholder. Accessible
 * (role="status"), dismissible, with a Retry action.
 * All copy is passed/looked-up via i18n — nothing hardcoded.
 *
 * Props:
 *   title     localized heading (e.g. "Fuel prices unavailable").
 *   onRetry   handler for the Retry button (omit to hide it).
 *   retrying  shows a spinner + disables Retry while a retry is in flight.
 *   onDismiss handler for the dismiss (×) button (omit to hide it).
 *   className extra classes for layout.
 */
export default function ServiceUnavailable({ title, onRetry, retrying = false, onDismiss, className = '' }) {
  const { t } = useTranslation()
  return (
    <div
      className={`rounded-xl border border-(--color-border) bg-(--color-bg-tertiary) p-4 ${className}`}
      role="status"
      aria-live="polite"
    >
      <div className="flex items-start gap-3">
        <svg className="size-6 shrink-0 text-(--color-text-muted)" aria-hidden="true" viewBox="0 0 24 24"
          fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3 3l18 18M6 6a7 7 0 0 0-1 5 4 4 0 0 0 1 8h11M10 4a7 7 0 0 1 9 7 4 4 0 0 1 2 6" />
        </svg>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-medium">{title || t('serviceError.title') || 'Service unavailable'}</p>
          <p className="text-2xs text-(--color-text-secondary) mt-0.5 leading-relaxed">
            {t('serviceError.desc') || 'We couldn’t load this right now.'}
          </p>
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              disabled={retrying}
              className="btn btn-secondary mt-2 min-h-11 disabled:opacity-50"
            >
              <svg className={`size-4 shrink-0 ${retrying ? 'animate-spin' : ''}`} aria-hidden="true" viewBox="0 0 24 24"
                fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M20 11a8 8 0 1 0-2 7M20 5v6h-6" />
              </svg>
              {retrying ? (t('serviceError.retrying') || 'Retrying…') : (t('serviceError.retry') || 'Retry')}
            </button>
          )}
        </div>
        {onDismiss && (
          <button
            type="button"
            onClick={onDismiss}
            aria-label={t('common.dismiss') || 'Dismiss'}
            className="btn-icon grid size-11 shrink-0 place-items-center text-(--color-text-muted)"
          >
            <svg className="size-5" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              strokeWidth="2" strokeLinecap="round"><path d="M6 6l12 12M6 18 18 6" /></svg>
          </button>
        )}
      </div>
    </div>
  )
}
