import { lazy, Suspense, useLayoutEffect, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useTranslation } from '../../contexts/LanguageContext'
import { needsVehicleList, quickActions } from '../../utils/dashboardLayout'
import { privateNavigationState } from '../../utils/privateNavigation'

const QuickScan = lazy(() => import('./QuickScan'))
const button = 'btn min-h-11 scroll-my-24 focus-visible:ring-(--color-accent)'
const icons = {
  add_fuel: 'M2 21h12M4 21V5a2 2 0 0 1 2-2h5a2 2 0 0 1 2 2v16M4 10h9m0 3h2a2 2 0 0 1 2 2v2a2 2 0 0 0 4 0V8l-4-4m1 1v4h3',
  scan_receipt: 'M3 8V5a2 2 0 0 1 2-2h3m8 0h3a2 2 0 0 1 2 2v3m0 8v3a2 2 0 0 1-2 2h-3m-8 0H5a2 2 0 0 1-2-2v-3M3 12h18M8 8h8m-8 8h5',
  add_service: 'M21 8a6 6 0 0 1-8 6L6 21a2.1 2.1 0 0 1-3-3l7-7a6 6 0 0 1 7-8l-4 4 4 4 4-4Z',
  add_repair: 'M14 3l7 7-3 3-3-3L5 21l-3-3L13 8l-3-3z',
  add_parking: 'M8 19V5h5a4 4 0 0 1 0 8H8',
  add_tax: 'M5 3l3 2 4-2 4 2 3-2v18l-3-2-4 2-4-2-3 2zM9 9h6m-6 4h4',
  add_insurance: 'M12 2l8 3v6q0 7-8 11-8-4-8-11V5zM8 12l3 3 5-6',
  add_consumable: 'M12 2C10 6 5 10 5 14a7 7 0 0 0 14 0c0-4-5-8-7-12zM9 14q0 3 3 3',
}

function vehicleLabel(vehicle) {
  return [vehicle.name, vehicle.license_plate].filter(Boolean).join(' · ')
}

function FleetStatus({ fleet }) {
  const { t } = useTranslation()
  if (fleet.loading || fleet.retrying) return <p role="status">{t('common.loading')}</p>
  if (fleet.error) return (
    <div className="flex flex-wrap items-center gap-3">
      <p role="alert">{t('common.failedToLoad')}</p>
      <button type="button" className={`${button} btn-secondary`} onClick={fleet.retry}>{t('common.tryAgain')}</button>
    </div>
  )
  if (!fleet.vehicles.length) return <p>{t('dashboard.noVehicles')}</p>
  return null
}

export function ActionEditor({ draft, setDraft, fleet, expanded, onToggle }) {
  const { t } = useTranslation()
  const pins = draft.pinned_actions
  const changePin = (id, checked) => {
    setDraft({ ...draft, pinned_actions: checked ? [...pins, id] : pins.filter(action => action !== id) })
  }
  const favourite = draft.favourite_vehicle_id
  const missing = favourite && !fleet.loading && !fleet.error && !fleet.vehicles.some(v => v.id === favourite)
  return (
    <details data-quick-editor="" className="card mt-4 py-1" open={expanded} onToggle={e => onToggle(e.currentTarget.open)}>
      <summary className="cursor-pointer scroll-my-24 py-3 font-semibold focus-visible:ring-2 focus-visible:ring-(--color-accent)">
        {t('dashboardLayout.quickActions')}
      </summary>
      {expanded && <div className="space-y-3 pb-3 text-sm">
        <div>
          <label htmlFor="dashboard-favourite" className="label">{t('dashboardLayout.favourite')}</label>
          <select id="dashboard-favourite" className="input min-h-11 scroll-my-24" value={favourite ?? ''}
            disabled={fleet.loading || fleet.error}
            onChange={e => setDraft({ ...draft, favourite_vehicle_id: Number(e.target.value) || null })}>
            <option value="">{t('dashboardLayout.askEachTime')}</option>
            {missing && <option value={favourite} disabled>{t('dashboardLayout.vehicleUnavailable')}</option>}
            {fleet.vehicles.map(vehicle => <option key={vehicle.id} value={vehicle.id}>{vehicleLabel(vehicle)}</option>)}
          </select>
          <FleetStatus fleet={fleet} />
        </div>
        <p className="text-(--color-text-secondary)">{t('dashboardLayout.actionsHelp')}</p>
        <div className="grid gap-2 sm:grid-cols-2">
          {Object.entries(quickActions).map(([id, { title }]) => {
            const index = pins.indexOf(id)
            return (
              <label key={id} className="flex min-h-11 cursor-pointer items-center gap-2 rounded-lg bg-(--color-bg-tertiary) px-3">
                <input type="checkbox" id={`pin-${id}`} checked={index >= 0} onChange={e => changePin(id, e.target.checked)}
                  className="size-5 shrink-0 scroll-my-24 accent-(--color-accent) focus-visible:ring-2 focus-visible:ring-(--color-accent)" />
                {t(title)}
                {index >= 0 && <span aria-hidden="true" className="ml-auto text-xs font-bold">{index + 1}</span>}
              </label>
            )
          })}
        </div>
      </div>}
    </details>
  )
}

export function ActionBar({ layout, fleet, onChoose, disabled }) {
  const { t } = useTranslation()
  if (!layout?.pinned_actions.length) return null
  const favourite = fleet.vehicles.find(vehicle => vehicle.id === layout.favourite_vehicle_id)
  // The garage or a feed already shows a retry for an unsuccessful first read.
  const showStatus = (fleet.error || fleet.loading) && (fleet.vehicles.length > 0 ||
    !layout.widgets.some(widget => widget.visible && needsVehicleList(widget)))
  return (
    <section aria-label={t('dashboardLayout.quickActions')} inert={!onChoose ? '' : undefined}
      aria-busy={fleet.loading} className="card mb-4 space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 className="font-semibold">{t('dashboardLayout.quickActions')}</h2>
        {!fleet.loading && !fleet.error && fleet.vehicles.length > 0 && (
          <span id="quick-vehicle" className="text-sm wrap-anywhere text-(--color-text-secondary)">
            {favourite ? t('dashboardLayout.forVehicle', { name: vehicleLabel(favourite) }) : t('dashboardLayout.askEachTime')}
          </span>
        )}
      </div>
      {showStatus && <FleetStatus fleet={fleet} />}
      <div className="flex flex-wrap gap-2">
        {layout.pinned_actions.map(id => (
          <button type="button" key={id} data-quick-action={id} onClick={() => onChoose?.(id, favourite)}
            aria-describedby={fleet.vehicles.length && !fleet.error ? 'quick-vehicle' : undefined}
            disabled={disabled || fleet.loading || fleet.error} className={`${button} btn-secondary grow sm:grow-0`}>
            <svg aria-hidden="true" className="size-5 shrink-0 text-(--color-accent)" viewBox="0 0 24 24"
              fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d={icons[id]} />
            </svg>
            {t(quickActions[id].title)}
          </button>
        ))}
      </div>
    </section>
  )
}

// Replace Home while picking or scanning so a draft receipt cannot be lost
// through another shortcut, layout edit or garage reorder.
export default function QuickActions({ layout, fleet, reordering, header, children }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [selection, setSelection] = useState(null)
  const entry = useRef(null)
  const restoreFocus = useRef(null)

  useLayoutEffect(() => {
    if (selection) entry.current.focus()
    else if (restoreFocus.current) {
      document.querySelector(`[data-quick-action="${restoreFocus.current}"]`)?.focus()
      restoreFocus.current = null
    }
  }, [selection])

  const choose = (id, vehicle) => {
    if (!vehicle || id === 'scan_receipt') {
      setSelection({ id, vehicle })
      return
    }
    const snapshot = navigator.onLine ? null : privateNavigationState({ dashboardVehicle: vehicle })
    navigate(`/vehicles/${vehicle.id}/${quickActions[id].kind}/add`, { state: { dashboardEntry: true, ...snapshot } })
  }
  const cancel = () => {
    restoreFocus.current = selection.id
    setSelection(null)
  }

  if (!selection) return (
    <>
      {header}
      <ActionBar layout={layout} fleet={fleet} onChoose={choose} disabled={reordering} />
      {children}
    </>
  )

  const { id, vehicle } = selection
  return (
    <div key={vehicle?.id ?? 'picker'} ref={entry} tabIndex={-1} className="scroll-my-24 focus:outline-hidden">
      {vehicle ? (
        <Suspense fallback={<p role="status">{t('common.loading')}</p>}>
          <QuickScan vehicle={vehicle} onCancel={cancel} onUnavailable={fleet.retry} />
        </Suspense>
      ) : (
        <section className="card mx-auto max-w-xl space-y-4" aria-labelledby="action-title">
          <h1 id="action-title" className="text-xl font-bold">{t(quickActions[id].title)}</h1>
          <FleetStatus fleet={fleet} />
          {fleet.vehicles.length ? (
            <>
              <h2 className="font-semibold">{t('common.selectVehicle')}</h2>
              <div className="grid gap-2">
                {fleet.vehicles.map(car => (
                  <button type="button" key={car.id} data-pick-vehicle={car.id} onClick={() => choose(id, car)}
                    className={`${button} btn-secondary justify-start text-left wrap-anywhere`}>
                    {vehicleLabel(car)}
                  </button>
                ))}
              </div>
            </>
          ) : !fleet.loading && !fleet.error && (
            <Link to="/vehicles/add" data-add-vehicle="" className={`${button} btn-primary`}>{t('dashboard.addVehicle')}</Link>
          )}
          <div><button type="button" className={`${button} btn-ghost`} onClick={cancel}>{t('common.cancel')}</button></div>
        </section>
      )}
    </div>
  )
}
