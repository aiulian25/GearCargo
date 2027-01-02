import { useDateFormat } from '../hooks/useDateFormat'
import FinancialTotalsStatus from '../components/ui/FinancialTotalsStatus'
/**
 * GearCargo - Public Shared Report viewer (F05)
 *
 * Read-only, unauthenticated view of an expense report behind a signed,
 * expiring, revocable token. Renders only aggregate data returned by the
 * public API; no app shell / navigation (it is a standalone shareable page).
 */
import { useEffect, useState } from 'react'
import { useParams } from 'react-router-dom'
import { reportsApi } from '../services/api'
import { formatReportTotal } from '../utils/currencyFormat'
import { useTranslation, useCurrency } from '../contexts/LanguageContext'
import { ReportSharePrivacyNotice } from '../components/settings/ReportSharePreview'

const CATS = ['fuel', 'charging', 'service', 'repair', 'tax', 'parking', 'consumable', 'insurance']
const CAT_COLOR = {
  fuel: '#f59e0b', charging: '#06b6d4', service: '#3b82f6', repair: '#ef4444',
  tax: '#f43f5e', parking: '#a855f7', insurance: '#10b981',
}

// What the link itself says about its state; any other failure is temporary.
const LINK_STATES = {
  invalid: 'sharedReport.invalid', expired: 'sharedReport.expired',
  revoked: 'sharedReport.revoked', not_started: 'sharedReport.notStarted',
}
const TEMPORARY_FAILURE_KEY = 'sharedReport.temporarilyUnavailable'

export default function SharedReport() {
  const { formatDateShort } = useDateFormat()
  const { token } = useParams()
  const { t } = useTranslation()
  const { formatCurrency } = useCurrency()
  const [state, setState] = useState({ loading: true, data: null, error: null, status: null })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let active = true
    setState({ loading: true, data: null, error: null, status: null })
    reportsApi.getSharedReport(token)
      .then((res) => { if (active) setState({ loading: false, data: res.data, error: null, status: null }) })
      .catch((err) => {
        if (!active) return
        const status = err.response?.data?.status || (err.response?.status === 404 ? 'invalid' : 'error')
        setState({ loading: false, data: null, error: true, status })
      })
    return () => { active = false }
  }, [token, attempt])

  const fmtDate = iso => iso ? formatDateShort(iso) : ''

  // Themed container shared by all states.
  const Shell = ({ children }) => (
    <div className="min-h-screen bg-(--color-bg-primary) text-(--color-text-primary) px-4 py-8">
      <div className="max-w-2xl mx-auto">{children}</div>
    </div>
  )

  if (state.loading) {
    return (
      <Shell>
        <div className="flex items-center justify-center min-h-[60vh]" role="status" aria-label={t('common.loading') || 'Loading...'}>
          <div className="animate-spin rounded-full h-8 w-8 border-2 border-(--color-accent) border-t-transparent" />
        </div>
      </Shell>
    )
  }

  if (state.error) {
    // A read that failed for the server's reasons leaves the link valid: say so and offer Retry (FIX-282).
    const temporary = !LINK_STATES[state.status]
    const msg = t(temporary ? TEMPORARY_FAILURE_KEY : LINK_STATES[state.status])
    return (
      <Shell>
        <div className="flex flex-col items-center justify-center text-center min-h-[60vh] gap-3">
          <div className="w-16 h-16 rounded-2xl bg-(--color-bg-secondary) flex items-center justify-center text-3xl" aria-hidden="true">🔒</div>
          <h1 className="text-lg font-semibold">{t('sharedReport.unavailableTitle') || 'Report unavailable'}</h1>
          <p className="text-sm text-(--color-text-secondary) max-w-xs">{msg}</p>
          {temporary && (
            <button type="button" className="btn btn-secondary" onClick={() => setAttempt(value => value + 1)}>{t('common.retry')}</button>
          )}
        </div>
      </Shell>
    )
  }

  const d = state.data
  const cats = CATS.filter((k) => (d.totals?.[k] || 0) > 0 || (d.entry_counts?.[k] || 0) > 0)
  const formatTotal = key => formatReportTotal(d, key, t, formatCurrency, 0)

  return (
    <Shell>
      {/* Header */}
      <header className="mb-6">
        <p className="text-xs text-(--color-text-muted) uppercase tracking-wide">{d.app_name || 'GearCargo'}</p>
        <h1 className="text-xl font-bold mt-1">{d.label || (t('sharedReport.title') || 'Expense Report')}</h1>
        <p className="text-sm text-(--color-text-secondary) mt-1">
          {d.period_label} · {fmtDate(d.start_date)} – {fmtDate(d.end_date)}
        </p>
        <span className="inline-flex items-center gap-1.5 mt-2 px-2.5 py-1 rounded-full text-2xs bg-(--color-bg-tertiary) text-(--color-text-secondary)">
          {t('sharedReport.readOnly') || 'Read-only shared report'}
        </span>
      </header>

      {/* Grand total */}
      <div className="bg-(--color-bg-secondary) rounded-2xl p-6 mb-4">
        <p className="text-sm text-(--color-text-secondary) mb-1">{t('sharedReport.total') || 'Total expenses'}</p>
        <p className="text-3xl font-bold">{formatTotal('grand_total')}</p>
        <FinancialTotalsStatus data={d} />
        <p className="text-xs text-(--color-text-muted) mt-1">
          {(t('sharedReport.entriesVehicles') || '{entries} entries · {vehicles} vehicle(s)')
            .replace('{entries}', String(d.entry_counts?.total || 0))
            .replace('{vehicles}', String(d.vehicle_count || 0))}
        </p>
      </div>

      {/* By category */}
      {cats.length > 0 && (
        <div className="bg-(--color-bg-secondary) rounded-2xl p-6 mb-4">
          <h2 className="text-sm font-medium text-(--color-text-secondary) mb-3">{t('charts.byCategory') || 'By Category'}</h2>
          <ul className="space-y-2">
            {cats.map((k) => (
              <li key={k} className="flex items-center justify-between gap-3">
                <span className="flex items-center gap-2 min-w-0">
                  <span className="w-3 h-3 rounded-full shrink-0" style={{ backgroundColor: CAT_COLOR[k] }} />
                  <span className="text-sm truncate">{t(['insurance', 'consumable', 'charging'].includes(k) ? `financial.${k}` : `charts.${k}`) || k}</span>
                  <span className="text-2xs text-(--color-text-muted) shrink-0">({d.entry_counts?.[k] || 0})</span>
                </span>
                <span className="text-sm font-medium shrink-0">{formatTotal(k)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Vehicles */}
      {d.vehicles?.length > 0 && (
        <div className="bg-(--color-bg-secondary) rounded-2xl p-6 mb-4">
          <h2 className="text-sm font-medium text-(--color-text-secondary) mb-3">{t('sharedReport.vehicles') || 'Vehicles'}</h2>
          <ul className="flex flex-wrap gap-2">
            {d.vehicles.map((v, i) => (
              <li key={i} className="px-3 py-1.5 rounded-lg bg-(--color-bg-tertiary) text-sm">{v.name}</li>
            ))}
          </ul>
        </div>
      )}

      {/* PDF download. A link to all vehicles covers the ones active now; with none there is no PDF
          to download, so the page says so instead of offering a download that fails (FIX-272). */}
      {d.vehicles?.length > 0 ? (
        <>
          <div className="mb-4"><ReportSharePrivacyNotice /></div>
          <a
            href={reportsApi.sharedPdfUrl(token)}
            className="btn-primary w-full flex items-center justify-center gap-2"
            target="_blank" rel="noopener noreferrer"
          >
            {t('sharedReport.downloadPdf') || 'Download PDF'}
          </a>
        </>
      ) : (
        <p role="status" className="text-sm text-(--color-text-muted) text-center">{t('sharedReport.noVehicles')}</p>
      )}

      <p className="text-2xs text-(--color-text-muted) text-center mt-4">
        {d.expires_at
          ? (t('sharedReport.expiresOn') || 'This link expires on {date}').replace('{date}', fmtDate(d.expires_at))
          : ''}
      </p>
    </Shell>
  )
}
