import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import toast from 'react-hot-toast'
import { useAuth } from '../../contexts/AuthContext'
import { useTranslation } from '../../contexts/LanguageContext'
import { useUnsavedChanges } from '../../hooks/useUnsavedChanges'
import { defaultWidgets, needsVehicleList, resetWidgets, sameLayout, supportsLayout, widgetTitles } from '../../utils/dashboardLayout'
import QuickActions, { ActionBar, ActionEditor } from './QuickActions'
import WidgetOrder from './WidgetOrder'

const button = 'btn min-h-11 scroll-my-24 focus-visible:ring-(--color-accent)'

function Panels({ widgets, panels, retryGarage, loading, savedWidgets }) {
  const { t } = useTranslation()
  const preview = Boolean(savedWidgets)
  const visible = widgets.filter(widget => widget.visible)
  // The editor may show a widget that the owner has not enabled yet. Keep
  // its place in the preview without mounting controls, photos or timers.
  const pending = new Set(savedWidgets?.filter(w => !w.visible).map(w => w.id))
  const active = visible.filter(w => !pending.has(w.id))
  // Keep the same spacing and mounted controls while the vehicle list loads.
  // Prices and the forecast can settle independently of the garage.
  const garageIndex = visible.findIndex(w => w.id === 'garage' && !pending.has(w.id))
  const busy = new Set(loading ? active.filter(needsVehicleList).map(w => w.id) : [])
  // The row count is unknown until the vehicle list arrives. A feed placeholder
  // below a one-card skeleton would jump down several rows in a larger garage.
  const shown = visible.filter(({ id }, index) => pending.has(id) ||
    (panels[id] && !(busy.has(id) && garageIndex >= 0 && index > garageIndex)))
  // The feeds depend on the garage read even when the garage itself is hidden.
  const needsRetry = retryGarage && active.some(w => w.id === 'due_soon' || w.id === 'recent_transactions')
    && !active.some(w => w.id === 'garage')
  const emptyTitle = t(visible.length ? 'dashboardLayout.noContent' : 'dashboardLayout.empty')
  return (
    <>
      {busy.size > 0 && <span className="sr-only" role="status">{t('common.loading')}</span>}
      {preview && (
        <p className="sr-only" role="status">
          {shown.length ? shown.map(({ id }) => pending.has(id)
            ? `${t(widgetTitles[id])}. ${t('dashboardLayout.afterSave')}`
            : t(widgetTitles[id])).join(', ') : emptyTitle}
          {needsRetry && t('dashboard.startingUpMessage')}
        </p>
      )}
      <div inert={preview ? '' : undefined} className="space-y-6">
        {shown.map(({ id }) => (
          <div key={id} data-dashboard-widget={id} aria-busy={busy.has(id) || undefined}>
            {pending.has(id) ? (
              <div className="card border-dashed px-4 py-6">
                <h2 className="font-semibold">{t(widgetTitles[id])}</h2>
                <p className="mt-1 text-sm text-(--color-text-secondary)">{t('dashboardLayout.afterSave')}</p>
              </div>
            ) : panels[id]}
          </div>
        ))}
        {needsRetry && retryGarage}
        {!shown.length && !needsRetry && (
          <div className="card py-12 text-center">
            <h2 className="font-semibold">{emptyTitle}</h2>
            {!preview && <p className="mt-1 text-sm text-(--color-text-secondary)">{t('dashboardLayout.emptyHint')}</p>}
          </div>
        )}
      </div>
    </>
  )
}

function LayoutEditor({ layout, panels, retryGarage, fleet, onNeedVehicles, onFinish }) {
  const { t } = useTranslation()
  const { updateUser, refreshUser } = useAuth()
  // Keep the same base until cancel, reload or a confirmed save. Even a profile
  // refresh in this tab must not silently rebase the draft onto a newer layout.
  const [base] = useState(layout)
  const [draft, setDraft] = useState(base)
  const { widgets } = draft
  const [preview, setPreview] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [online, setOnline] = useState(navigator.onLine)
  const [pending, setPending] = useState(null)
  const [error, setError] = useState(null)
  const [announcement, setAnnouncement] = useState('')
  const heading = useRef(null)
  const dirty = !sameLayout(base, draft)
  const markSaved = useUnsavedChanges(dirty)
  const busy = Boolean(pending)
  const conflict = error === 'conflict' || error === 'reloadFailed'

  useLayoutEffect(() => { heading.current.focus() }, [preview])
  useEffect(() => {
    const change = () => setOnline(navigator.onLine)
    window.addEventListener('online', change)
    window.addEventListener('offline', change)
    return () => {
      window.removeEventListener('online', change)
      window.removeEventListener('offline', change)
    }
  }, [])

  const change = (next, message = '') => {
    setDraft({ ...draft, widgets: next })
    setAnnouncement(message)
  }

  const submit = async (reload = false) => {
    if (busy || !navigator.onLine) return
    setPending(reload ? 'reload' : 'save')
    try {
      const confirmed = reload
        ? await refreshUser()
        : await updateUser({ dashboard_layout: draft, expected_dashboard_layout: base })
      if (!supportsLayout(confirmed?.dashboard_layout)) throw new Error('Unconfirmed dashboard')
      if (markSaved()) onFinish(!reload)
    } catch (failure) {
      const stale = [409, 412].includes(failure.response?.status)
      setError(reload ? 'reloadFailed' : stale ? 'conflict' : 'failed')
      setPending(null)
    }
  }

  return (
    <section aria-labelledby="layout-title" className="space-y-4">
      <div className={preview ? 'space-y-3' : 'mx-auto max-w-2xl space-y-5'}>
        <div className="flex items-center justify-between gap-2">
          <h1 id="layout-title" ref={heading} tabIndex={-1} className="scroll-my-24 text-xl font-bold focus:outline-hidden">
            {t(preview ? 'dashboardLayout.preview' : 'dashboardLayout.customise')}
          </h1>
          {!preview && (
            <button type="button" className={`${button} btn-ghost shrink-0`} disabled={busy}
              onClick={() => change(resetWidgets(base.widgets), t('dashboardLayout.reset'))}>
              <svg className="size-4" aria-hidden="true" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3 4v6h6M3 10a9 9 0 1 1 2 8" />
              </svg>
              {t('common.reset')}
            </button>
          )}
        </div>
        <p className="text-sm text-(--color-text-secondary)">
          {t(preview ? 'dashboardLayout.previewHint' : 'dashboardLayout.help')}
        </p>
        {!preview && (
          <fieldset disabled={busy} className="min-w-0">
            <legend className="sr-only">{t('dashboardLayout.customise')}</legend>
            <WidgetOrder widgets={widgets} onChange={change} />
            <ActionEditor draft={draft} setDraft={setDraft} fleet={fleet}
              expanded={expanded} onToggle={open => {
                setExpanded(open)
                // Keep the list for preview even if the editor is collapsed.
                if (open) onNeedVehicles(true)
              }} />
          </fieldset>
        )}
        <p role="status" className="sr-only">{busy ? t(pending === 'save' ? 'common.saving' : 'common.loading') : announcement}</p>
        {!online && <p role="status" className="text-sm font-medium">{t('dashboardLayout.offline')}</p>}
        {error && (
          <div className="rounded-lg border border-amber-500 bg-amber-500/10 p-3 text-sm">
            <p role="alert">{t(`dashboardLayout.${error}`)}</p>
            <button type="button" className={`${button} btn-secondary mt-2`} disabled={busy || !online}
              onClick={() => submit(true)}>{t('dashboardLayout.reload')}</button>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" disabled={busy} className={`${button} btn-secondary mr-auto`}
            onClick={() => setPreview(!preview)}>
            {t(preview ? 'common.back' : 'dashboardLayout.preview')}
          </button>
          <button type="button" disabled={busy} className={`${button} btn-ghost`} onClick={() => onFinish(false)}>
            {t('common.cancel')}
          </button>
          <button type="button" disabled={busy || !online || !dirty || conflict} className={`${button} btn-primary`}
            onClick={() => submit()}>{t(pending === 'save' ? 'common.saving' : 'common.save')}</button>
        </div>
      </div>
      {preview && <ActionBar layout={draft} fleet={fleet} />}
      {preview && <Panels widgets={widgets} panels={panels} retryGarage={retryGarage} loading={fleet.loading} savedWidgets={layout.widgets} />}
    </section>
  )
}

export default function DashboardLayout({ layout, panels, retryGarage, reordering, fleet, onNeedVehicles }) {
  const { t } = useTranslation()
  const [editing, setEditing] = useState(false)
  const trigger = useRef(null)
  const returnFocus = useRef(false)
  const widgets = layout?.widgets ?? defaultWidgets

  useLayoutEffect(() => {
    if (!editing && returnFocus.current) {
      trigger.current?.focus()
      returnFocus.current = false
    }
  }, [editing])

  if (editing) {
    return <LayoutEditor layout={layout} fleet={fleet} onNeedVehicles={onNeedVehicles}
      panels={panels} retryGarage={retryGarage}
      onFinish={confirmed => {
        returnFocus.current = true
        if (confirmed) toast.success(t('dashboardLayout.saved'))
        onNeedVehicles(false)
        setEditing(false)
      }} />
  }

  return (
    <QuickActions layout={layout} fleet={fleet} reordering={reordering} header={
      layout && (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <h1 className="text-xl font-bold">{t('dashboardLayout.title')}</h1>
          <button type="button" ref={trigger} disabled={reordering} className={`${button} btn-secondary`}
            onClick={() => setEditing(true)}>
            <svg className="size-4 shrink-0" aria-hidden="true" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M3 7h4m4 0h10M3 17h10m4 0h4" /><circle cx="9" cy="7" r="2" /><circle cx="15" cy="17" r="2" />
            </svg>
            {t('dashboardLayout.customise')}
          </button>
        </div>
      )
    }>
      <Panels widgets={widgets} panels={panels} retryGarage={retryGarage} loading={fleet.loading} />
    </QuickActions>
  )
}
