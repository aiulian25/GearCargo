import { incompleteCostLabel } from '../../utils/currencyFormat'
import FinancialTotalsStatus from '../../components/ui/FinancialTotalsStatus'
import VehiclePhoto from '../../components/vehicles/VehiclePhoto'
import { mutationOptions } from '../../utils/mutationProtocol'
import { useState, useEffect, useId, useRef } from 'react'
import { useParams, useNavigate, Link } from 'react-router-dom'
import { vehicleApi, externalApi } from '../../services/api'
import { ChargingIcon } from '../../components/vehicles/ChargingSummary'
import { useTranslation, useCurrency } from '../../contexts/LanguageContext'
import { useAuth } from '../../contexts/AuthContext'
import { useConfirm } from '../../components/ui/ConfirmDialog'
import { useDateFormat } from '../../hooks/useDateFormat'
import { mileageConfirmed, useReceiptRefresh } from '../../hooks/useReceiptConfirmation'
import { formatFuelEconomy, resolveFuelSystem, tankRange as rangePerTank } from '../../utils/fuelEconomy'
import { wholeNumber } from '../../utils/wholeNumber'

// F22 — map vehicle.fuel_type onto the fuel-price payload keys (hybrids fill
// with petrol; electric has no per-litre price, so the cost tile hides).
const FUEL_PRICE_KEY = {
  petrol: 'petrol',
  diesel: 'diesel',
  lpg: 'lpg',
  hybrid: 'petrol',
  plugin_hybrid: 'petrol',
}

// SVG Icons
const Icons = {
  arrowBack: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M19 12H5M12 19l-7-7 7-7"/>
    </svg>
  ),
  moreVert: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
      <circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/>
    </svg>
  ),
  edit: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
      <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
    </svg>
  ),
  archive: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="21 8 21 21 3 21 3 8"/><rect x="1" y="3" width="22" height="5"/><line x1="10" y1="12" x2="14" y2="12"/>
    </svg>
  ),
  delete: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
    </svg>
  ),
  car: (
    <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M14 16H9m10 0h3v-3.15a1 1 0 0 0-.84-.99L16 11l-2.7-3.6a1 1 0 0 0-.8-.4H5.24a2 2 0 0 0-1.8 1.1l-.8 1.63A6 6 0 0 0 2 12.42V16h2"/>
      <circle cx="6.5" cy="16.5" r="2.5"/><circle cx="16.5" cy="16.5" r="2.5"/>
    </svg>
  ),
  wallet: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M21 12V7H5a2 2 0 0 1 0-4h14v4"/><path d="M3 5v14a2 2 0 0 0 2 2h16v-5"/><path d="M18 12a2 2 0 0 0 0 4h4v-4z"/>
    </svg>
  ),
  calendar: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/>
    </svg>
  ),
  parking: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 17V7h4a3 3 0 0 1 0 6H9"/>
    </svg>
  ),
  fuel: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 22V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v17"/><path d="M15 22H3"/><path d="M15 11h3a2 2 0 0 1 2 2v4a2 2 0 0 0 4 0V8l-4-3"/>
      <rect x="6" y="6" width="6" height="5" rx="1"/>
    </svg>
  ),
  speedometer: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="10"/><path d="M12 6v2"/><path d="M16.24 7.76l-1.42 1.42"/><path d="M18 12h-2"/><path d="M12 18v-6"/><circle cx="12" cy="12" r="2"/>
    </svg>
  ),
  wrench: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>
    </svg>
  ),
  receipt: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1-2-1z"/>
      <path d="M16 8H8M16 12H8M10 16H8"/>
    </svg>
  ),
  gauge: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 20a8 8 0 1 0 0-16 8 8 0 0 0 0 16z"/><path d="M12 14l3.5-3.5"/><circle cx="12" cy="14" r="1"/>
    </svg>
  ),
  clock: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>
    </svg>
  ),
  tools: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 21h4L17.5 10.5a2.121 2.121 0 0 0-3-3L4 18v3z"/><path d="M14.5 5.5l4 4"/>
      <path d="M12 8L7 3 3 7l5 5"/>
    </svg>
  ),
  search: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="11" cy="11" r="8"/><path d="M21 21l-4.35-4.35"/>
    </svg>
  ),
  expenses: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <line x1="12" y1="1" x2="12" y2="23"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>
    </svg>
  ),
  timeline: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <line x1="12" y1="20" x2="12" y2="10"/><line x1="18" y1="20" x2="18" y2="4"/><line x1="6" y1="20" x2="6" y2="16"/>
    </svg>
  ),
  chart: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M18 20V10"/><path d="M12 20V4"/><path d="M6 20v-6"/>
    </svg>
  ),
  alert: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/>
      <line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>
    </svg>
  ),
  plus: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>
    </svg>
  ),
  bell: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>
    </svg>
  ),
  shield: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
    </svg>
  ),
  checkSquare: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>
    </svg>
  ),
  heart: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/>
    </svg>
  ),
  bookOpen: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/>
    </svg>
  ),
}

async function loadStats(id) {
  const { data } = await vehicleApi.getStats(id)
  if (data?.ytd_spent == null && data?.total_costs == null) throw new Error('Missing vehicle totals')
  return data
}

async function loadActivity(id) {
  const { data } = await vehicleApi.getRecentActivity(id)
  if (!Array.isArray(data?.entries)) throw new Error('Missing activity entries')
  return data.entries
}

function useVehiclePanel(id, load, refresh) {
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState(null)
  useEffect(() => {
    let active = true
    load(id).then(
      data => { if (active) setResult({ data }) },
      () => { if (active) setResult({ error: true }) },
    )
    return () => { active = false }
  }, [id, load, attempt, refresh])

  function retry() {
    setResult(null)
    setAttempt(value => value + 1)
  }
  return { ...result, retry }
}

function PanelStatus({ panel, loading, error }) {
  const { t } = useTranslation()
  const messageId = useId()
  return (
    <div className="flex flex-wrap items-center justify-center content-center gap-1 text-xs text-center text-(--color-text-secondary)">
      {panel.error ? (
        <>
          <p role="alert" id={messageId}>{error}</p>
          <button type="button" className="btn btn-secondary scroll-my-24" aria-describedby={messageId} onClick={panel.retry}>
            {t('common.retry')}
          </button>
        </>
      ) : <p role="status">{loading}</p>}
    </div>
  )
}

function DetailPhoto({ vehicle }) {
  const { t } = useTranslation()
  const dialog = useRef(null)
  const [status, setStatus] = useState('closed')
  const original = vehicle.photo_url || vehicle.photo
  return (
    <>
      <VehiclePhoto vehicle={vehicle} priority className="w-full h-full object-cover"
        fallback={(
          <div className="w-full h-full flex items-center justify-center text-(--color-text-muted)">
            {Icons.car}
          </div>
        )}
      />
      {original && (
        <>
          <button type="button"
            className="absolute top-3 right-3 flex items-center justify-center w-11 h-11 rounded-lg bg-black/70 text-white hover:bg-black/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
            aria-label={t('vehicleDetail.viewPhoto')} title={t('vehicleDetail.viewPhoto')}
            aria-haspopup="dialog"
            onClick={() => {
              setStatus('loading')
              dialog.current.showModal()
            }}
          >
            <svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M8 4H4v4M16 4h4v4M4 16v4h4M20 16v4h-4" />
            </svg>
          </button>
          <dialog ref={dialog} onClose={() => setStatus('closed')} aria-label={t('vehicleDetail.viewPhoto')}
            className="m-auto max-w-[95vw] max-h-[95dvh] rounded-xl bg-(--color-bg-card) text-(--color-text-primary) backdrop:bg-black/80">
            <div className="flex items-center justify-between gap-4 px-4 py-2">
              <span className="font-semibold truncate">{vehicle.name}</span>
              <button type="button" aria-label={t('common.close')} onClick={() => dialog.current.close()}
                className="flex items-center justify-center w-11 h-11 shrink-0 rounded-lg bg-(--color-bg-tertiary) focus-visible:outline-2 focus-visible:outline-(--color-text-primary)">
                <svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                  <path d="M6 6l12 12M6 18 18 6" />
                </svg>
              </button>
            </div>
            {status === 'loading' && <p className="p-4" role="status">{t('common.loading')}</p>}
            {status === 'failed' && <p className="p-4" role="alert">{t('vehicleDetail.photoUnavailable')}</p>}
            {(status === 'loading' || status === 'ready') && (
              <img src={original} alt={vehicle.name} hidden={status !== 'ready'}
                className="max-w-full max-h-[calc(95dvh-4rem)] object-contain"
                onLoad={() => setStatus('ready')} onError={() => setStatus('failed')} />
            )}
          </dialog>
        </>
      )}
    </>
  )
}

const REVISION_CONFLICT_CODE = 'REVISION_CONFLICT'

export default function VehicleDetail() {
  const { id } = useParams()
  // Reset the panels, vehicle and open dialogs together before showing a new route.
  return <VehicleDetailPage key={id} id={id} />
}

function VehicleDetailPage({ id }) {
  const { formatDate } = useDateFormat()
  const navigate = useNavigate()
  const { t } = useTranslation()
  const confirm = useConfirm()
  const { formatCurrency } = useCurrency()
  const { user } = useAuth()
  const [vehicle, setVehicle] = useState(null)
  const [showMenu, setShowMenu] = useState(false)
  
  // Mileage update modal state
  const [showMileageModal, setShowMileageModal] = useState(false)
  const [newMileage, setNewMileage] = useState('')
  // FIX-160: the reading the person had in front of them when they typed. The page's vehicle is
  // refreshed in the background (a receipt confirmation, another tab); a save must not move the
  // draft onto that newer revision unseen and overwrite the reading that arrived in between.
  const [reviewedReading, setReviewedReading] = useState(null)
  const [mileageError, setMileageError] = useState('')
  const [isSavingMileage, setIsSavingMileage] = useState(false)
  
  // A mileage being typed belongs to the vehicle it was opened on.
  useEffect(() => { setShowMileageModal(false) }, [id])

  // Manual lookup state
  const [manualLoading, setManualLoading] = useState(false)
  const [manualResult, setManualResult] = useState(null)
  const [showManualModal, setShowManualModal] = useState(false)

  // Confirming the expense changes the totals even when its receipt needs
  // recovery. A later attachment link changes none of these three reads.
  const totalsRefresh = useReceiptRefresh(id)
  const activityRefresh = useReceiptRefresh(id, event => event.stage === 'parent' && event.resource !== 'insurance')
  const mileageRefresh = useReceiptRefresh(id, mileageConfirmed)
  const [vehicleError, setVehicleError] = useState(false)
  useEffect(() => {
    let active = true
    vehicleApi.getById(id).then(({ data }) => {
      if (!active) return
      if (!data) throw new Error('Missing vehicle')
      setVehicle(current => current?.revision > data.revision ? current : data)
      setVehicleError(false)
    }).catch(() => {
      if (active) setVehicleError(true)
    })
    return () => { active = false }
  }, [id, mileageRefresh])

  useEffect(() => {
    if (vehicleError && !vehicle) navigate('/vehicles')
  }, [vehicleError, vehicle, navigate])

  const statsPanel = useVehiclePanel(id, loadStats, totalsRefresh)
  const activityPanel = useVehiclePanel(id, loadActivity, activityRefresh)
  const stats = statsPanel.data
  const timeline = activityPanel.data

  // F22 — national fuel prices for the full-tank cost tile. Fetched only when
  // the vehicle has a tank capacity and a priceable fuel type; silent failure
  // simply hides the cost tile (offline-safe, never blocks the page).
  const [tankPrices, setTankPrices] = useState(null)
  const tankFuelKey = FUEL_PRICE_KEY[(vehicle?.fuel_type || '').toLowerCase()]
  useEffect(() => {
    if (!vehicle?.tank_capacity || !tankFuelKey) return
    let cancelled = false
    externalApi.getFuelPrices(user?.country_preference || 'UK')
      .then(res => { if (!cancelled) setTankPrices(res.data) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [vehicle?.tank_capacity, tankFuelKey, user?.country_preference])

  const handleDelete = async () => {
    const name = vehicle?.name || `${vehicle?.make || ''} ${vehicle?.model || ''}`.trim()
    const ok = await confirm({
      title: t('confirm.deleteVehicleTitle') || 'Delete vehicle?',
      message: (t('confirm.deleteVehicleMessage') || 'Permanently delete “{name}” and all its data (fuel, services, repairs, taxes, insurance, attachments). This cannot be undone.').replace('{name}', name),
      confirmLabel: t('common.delete') || 'Delete',
      destructive: true,
    })
    if (ok) {
      try {
        await vehicleApi.delete(id, mutationOptions(vehicle))
        navigate('/vehicles')
      } catch (error) {
        console.error('Failed to delete:', error)
      }
    }
  }

  const handleArchive = async () => {
    const name = vehicle?.name || `${vehicle?.make || ''} ${vehicle?.model || ''}`.trim()
    const ok = await confirm(vehicle.archived
      ? {
          title: t('confirm.restoreVehicleTitle') || 'Restore vehicle?',
          message: (t('confirm.restoreVehicleMessage') || 'Restore “{name}”? Reminders and automatic entries resume from the saved schedules, including overdue work. Review insurance and recurring charges first; earlier cancellations are not undone.').replace('{name}', name),
          confirmLabel: t('archive.restore') || 'Restore',
          destructive: false,
        }
      : {
          title: t('confirm.archiveVehicleTitle') || 'Archive vehicle?',
          message: (t('confirm.archiveVehicleMessage') || 'Archive “{name}”? Its history and obligations are kept. GearCargo pauses reminders and automatic entries until you restore it. Insurance and recurring charges are not cancelled; use their separate cancellation actions.').replace('{name}', name),
          confirmLabel: t('vehicleDetail.archive') || 'Archive',
          destructive: false,
        })
    if (ok) {
      try {
        if (vehicle.archived) {
          await vehicleApi.unarchive(id, mutationOptions(vehicle))
          navigate('/') // Go to dashboard after restoring
        } else {
          await vehicleApi.archive(id, mutationOptions(vehicle))
          navigate('/') // Go to dashboard after archiving
        }
      } catch (error) {
        console.error('Failed to archive/unarchive:', error)
      }
    }
  }
  
  const readingOf = (current) => ({ revision: current.revision, mileage: current.current_mileage || 0 })

  const handleOpenMileageModal = () => {
    setReviewedReading(readingOf(vehicle))
    setNewMileage(vehicle?.current_mileage?.toString() || '0')
    setMileageError('')
    setShowMileageModal(true)
  }

  // Show the reading that arrived while the form was open and keep the draft. The next Save is then
  // a decision made with that reading in view.
  const askToReviewMileage = (current) => {
    setReviewedReading(readingOf(current))
    setMileageError(t('vehicles.mileageChangedReview', {
      mileage: (current.current_mileage || 0).toLocaleString(), unit: current.distance_unit || 'km',
    }))
  }
  
  const handleUpdateMileage = async () => {
    const mileageValue = wholeNumber(newMileage)

    if (mileageValue === null || Number.isNaN(mileageValue) || mileageValue < 0) {
      setMileageError(t('vehicles.invalidMileage') || 'Please enter a valid mileage')
      return
    }
    
    if (vehicle.revision !== reviewedReading.revision) {
      askToReviewMileage(vehicle)
      return
    }

    setIsSavingMileage(true)
    try {
      const response = await vehicleApi.updateMileage(id, mileageValue, mutationOptions(reviewedReading.revision))
      setVehicle(prev => ({ ...prev, current_mileage: mileageValue, revision: response.data.revision }))
      setShowMileageModal(false)
    } catch (error) {
      if (error.response?.data?.code === REVISION_CONFLICT_CODE) {
        const current = await vehicleApi.getById(id).then(({ data }) => data).catch(() => null)
        if (current) {
          setVehicle(current)
          askToReviewMileage(current)
          return
        }
      }
      const messageKey = error.response?.data?.message_key
      const apiError = error.response?.data?.error
      setMileageError((messageKey ? t(messageKey) : null) || apiError || t('common.errorOccurred') || 'An error occurred')
    } finally {
      setIsSavingMileage(false)
    }
  }
  
  // Check if vehicle is archived (read-only mode)
  const isArchived = vehicle?.archived === true
  
  const handleFindManual = async () => {
    setManualLoading(true)
    setManualResult(null)
    setShowManualModal(true)
    try {
      const res = await vehicleApi.getManual(id)
      setManualResult(res.data)
    } catch (error) {
      setManualResult({
        manual_url: null,
        source: null,
        fallback_search: `https://www.google.com/search?q=${encodeURIComponent((vehicle?.make || '') + ' ' + (vehicle?.model || '') + ' ' + (vehicle?.year || '') + ' owner manual PDF')}`,
        error: true,
      })
    } finally {
      setManualLoading(false)
    }
  }

  if (!vehicle) {
    return (
      <div className="p-4" role="status">
        <span className="sr-only">{t('common.loading')}</span>
        <div className="skeleton h-14 rounded-xl mb-4" />
        <div className="skeleton h-48 rounded-xl mb-4" />
        <div className="grid grid-cols-2 gap-3 mb-4">
          {[...Array(10)].map((_, i) => (
            <div key={i} className="skeleton h-20 rounded-xl" />
          ))}
        </div>
      </div>
    )
  }
  
  const fuelEconomyUnit = vehicle?.distance_unit || user?.distance_unit || 'km'
  // F16: UK vs US MPG follows the user's region (US gallon differs ~20%).
  const fuelSystem = resolveFuelSystem({ country: user?.country_preference, currency: user?.currency, volumeUnit: user?.volume_unit })
  const mpgLabel = t(fuelSystem === 'us' ? 'units.mpgUs' : 'units.mpgUk') || 'MPG'

  // Stats cards configuration
  // These money cards cover this year (or this month), while the default
  // conversion fields on the stats response describe the whole vehicle history.
  const cardRates = stats?.ytd_rate_status && stats.ytd_spent != null ? {
    rate_status: stats.ytd_rate_status,
    rates_as_of: stats.ytd_rates_as_of,
    fx_applied: stats.ytd_fx_applied,
    converted: stats.ytd_converted,
    unpriced_count: stats.ytd_unpriced_count,
    unpriced_fuel_count: stats.ytd_unpriced_fuel_count,
    cost_complete: stats.ytd_cost_complete,
    charging_converted: stats.ytd_charging_converted,
  } : stats
  const formatStatCost = (amount, coverage, category) => amount == null ? '—'
    : incompleteCostLabel(t, amount, coverage, category) ?? formatCurrency(amount, { currency: stats.display_currency })
  const serviceDueSoon = stats?.next_service_days != null && stats.next_service_days <= 7
  const statsCards = [
    { 
      id: 'ytdSpent',
      label: t('vehicleDetail.ytdSpent') || 'YTD Spent',
      value: formatStatCost(stats?.ytd_spent ?? stats?.total_costs, cardRates),
      icon: Icons.wallet,
      color: 'text-blue-500',
      bgColor: 'bg-blue-500/10',
      to: `/vehicles/${id}/expenses`
    },
    { 
      id: 'spentThisMonth',
      label: t('vehicleDetail.spentThisMonth') || 'Spent This Month',
      value: formatStatCost(stats?.costs_this_month, {
        unpriced_count: stats?.month_unpriced_count, cost_complete: stats?.month_cost_complete,
      }),
      icon: Icons.calendar,
      color: 'text-green-500',
      bgColor: 'bg-green-500/10',
      to: `/vehicles/${id}/expenses`
    },
    { 
      id: 'parkingExpense',
      label: t('vehicleDetail.parkingExpense') || 'YTD Parking',
      value: formatStatCost(stats?.parking_ytd_cost ?? stats?.parking_costs),
      icon: Icons.parking,
      color: 'text-purple-500',
      bgColor: 'bg-purple-500/10',
      to: `/vehicles/${id}/expenses?tab=parking`
    },
    { 
      id: 'totalFuelCost',
      label: t('vehicleDetail.totalFuelCost') || 'YTD Fuel Cost',
      value: formatStatCost(stats?.ytd_fuel_costs, cardRates, 'fuel'),
      icon: Icons.fuel,
      color: 'text-amber-500',
      bgColor: 'bg-amber-500/10',
      to: `/vehicles/${id}/expenses?tab=fuel`
    },
    ...(stats?.charging_count ? [{
      id: 'charging',
      label: t('financial.ytdCharging'),
      value: formatStatCost(stats.ytd_charging_costs, cardRates, 'charging'),
      icon: <ChargingIcon />,
      color: 'text-teal-500',
      bgColor: 'bg-teal-500/10',
      to: `/vehicles/${id}/expenses?tab=charging`
    }] : []),
    { 
      id: 'totalMileage',
      label: t('vehicleDetail.totalMileage') || 'Total Mileage',
      value: `${(vehicle.current_mileage || 0).toLocaleString()} ${vehicle.distance_unit || 'km'}`,
      icon: Icons.speedometer,
      color: 'text-cyan-500',
      bgColor: 'bg-cyan-500/10'
    },
    { 
      id: 'serviceRecords',
      label: t('vehicleDetail.serviceRecords') || 'Service Records',
      value: stats?.service_count ?? '—',
      icon: Icons.wrench,
      color: 'text-indigo-500',
      bgColor: 'bg-indigo-500/10',
      to: `/vehicles/${id}/expenses?tab=service`
    },
    { 
      id: 'taxExpenses',
      label: t('vehicleDetail.taxExpenses') || 'YTD Tax',
      value: formatStatCost(stats?.tax_costs),
      icon: Icons.receipt,
      color: 'text-rose-500',
      bgColor: 'bg-rose-500/10',
      to: `/vehicles/${id}/expenses?tab=tax`
    },
    { 
      id: 'insuranceExpenses',
      label: t('vehicleDetail.insuranceExpenses') || 'YTD Insurance',
      value: formatStatCost(stats?.insurance_costs),
      icon: Icons.shield,
      color: 'text-emerald-500',
      bgColor: 'bg-emerald-500/10',
      to: `/vehicles/${id}/expenses?tab=insurance`
    },
    { 
      id: 'fuelEconomy',
      label: t('vehicleDetail.fuelEconomy') || 'Fuel Economy',
      value: formatFuelEconomy(stats?.avg_consumption, fuelEconomyUnit, 1, { system: fuelSystem, mpgLabel }),
      icon: Icons.gauge,
      color: 'text-teal-500',
      bgColor: 'bg-teal-500/10',
      to: `/vehicles/${id}/health`
    },
    { 
      id: 'nextServiceDue',
      label: t('vehicleDetail.nextServiceDue') || 'Next Service Due',
      value: stats?.next_service 
        ? (stats.next_service_days !== null && stats.next_service_days !== undefined
            ? `${stats.next_service_days} ${t('common.days') || 'days'}`
            : formatDate(stats.next_service))
        : '-',
      subValue: stats?.next_service_title || null,
      icon: Icons.clock,
      color: serviceDueSoon ? 'text-red-500' : 'text-orange-500',
      bgColor: serviceDueSoon ? 'bg-red-500/10' : 'bg-orange-500/10',
      to: `/vehicles/${id}/expenses?tab=reminder`
    },
    { 
      id: 'repairRecords',
      label: t('vehicleDetail.repairRecords') || 'Repair Records',
      value: stats?.repair_count ?? '—',
      icon: Icons.tools,
      color: 'text-red-500',
      bgColor: 'bg-red-500/10',
      to: `/vehicles/${id}/expenses?tab=repair`
    },
  ]

  // Dimensions (F17) — only the values that are actually set; the block hides
  // entirely when none are present. Height is flagged for car-park clearance.
  const dimensionItems = [
    { id: 'height', label: t('vehicles.dimHeight') || 'Height', value: vehicle.vehicle_height_cm, unit: 'cm', highlight: true },
    { id: 'width', label: t('vehicles.dimWidth') || 'Width', value: vehicle.vehicle_width_cm, unit: 'cm' },
    { id: 'length', label: t('vehicles.dimLength') || 'Length', value: vehicle.vehicle_length_cm, unit: 'cm' },
    { id: 'weight', label: t('vehicles.dimWeight') || 'Weight', value: vehicle.vehicle_weight_kg, unit: 'kg' },
  ].filter(d => d.value != null && d.value !== '')

  // Tank figures (F22) — derived client-side from data already on the page.
  const tankPricePerL = (tankFuelKey && tankPrices?.prices?.[tankFuelKey] != null)
    ? tankPrices.prices[tankFuelKey] : null
  const fullTankCost = (vehicle.tank_capacity && tankPricePerL != null)
    ? tankPricePerL * vehicle.tank_capacity : null
  const tankRange = rangePerTank(vehicle.tank_capacity, stats?.avg_consumption, vehicle.distance_unit)

  // Action buttons configuration
  const actionButtons = [
    { id: 'search', label: t('vehicleDetail.search') || 'Search', icon: Icons.search, to: `/vehicles/${id}/search` },
    { id: 'expenses', label: t('vehicleDetail.viewExpenses') || 'View Expenses', icon: Icons.expenses, to: `/vehicles/${id}/expenses` },
    { id: 'timeline', label: t('vehicleDetail.timeline') || 'Timeline', icon: Icons.timeline, to: `/vehicles/${id}/timeline` },
    { id: 'charts', label: t('vehicleDetail.charts') || 'Charts', icon: Icons.chart, to: `/vehicles/${id}/charts` },
    { id: 'alerts', label: t('vehicleDetail.predictionAlerts') || 'Prediction Alerts', icon: Icons.alert, to: `/vehicles/${id}/alerts` },
    { id: 'health', label: t('vehicleDetail.vehicleHealth') || 'Vehicle Health', icon: Icons.heart, to: `/vehicles/${id}/health` },
    { id: 'consumables', label: t('vehicleDetail.consumables') || 'Consumables', icon: Icons.gauge, to: `/vehicles/${id}/consumables` },
  ]
  
  const addButtons = [
    { id: 'addFuel', label: t('vehicleDetail.addFuel') || 'Add Fuel', icon: Icons.fuel, to: `/vehicles/${id}/fuel/add`, color: 'bg-amber-500' },
    { id: 'addService', label: t('vehicleDetail.addService') || 'Add Service', icon: Icons.wrench, to: `/vehicles/${id}/service/add`, color: 'bg-blue-500' },
    { id: 'addInsurance', label: t('vehicleDetail.addInsurance') || 'Add Insurance', icon: Icons.shield, to: `/vehicles/${id}/insurance/add`, color: 'bg-emerald-500' },
    { id: 'addTax', label: t('vehicleDetail.addTax') || 'Add Tax', icon: Icons.receipt, to: `/vehicles/${id}/tax/add`, color: 'bg-rose-500' },
    { id: 'addParking', label: t('vehicleDetail.addParking') || 'Add Parking', icon: Icons.parking, to: `/vehicles/${id}/parking/add`, color: 'bg-purple-500' },
    { id: 'addRepair', label: t('vehicleDetail.addRepair') || 'Add Repair', icon: Icons.tools, to: `/vehicles/${id}/repair/add`, color: 'bg-red-500' },
    { id: 'addConsumable', label: t('vehicleDetail.addConsumable') || 'Add Consumable', icon: Icons.gauge, to: `/vehicles/${id}/consumable/add`, color: 'bg-cyan-500' },
    { id: 'addReminder', label: t('vehicleDetail.addReminder') || 'Add Reminder', icon: Icons.bell, to: `/vehicles/${id}/reminder/add`, color: 'bg-green-500' },
    { id: 'addTodo', label: t('vehicleDetail.addTodo') || 'Add Todo', icon: Icons.checkSquare, to: `/vehicles/${id}/todo/add`, color: 'bg-indigo-500' },
  ]
  
  // Get entry type icon and color
  const getEntryTypeStyle = (type) => {
    switch (type) {
      case 'charging':
        return { icon: <ChargingIcon />, color: 'text-teal-500', bgColor: 'bg-teal-500/10', label: t('financial.charging') }
      case 'fuel':
        return { icon: Icons.fuel, color: 'text-amber-500', bgColor: 'bg-amber-500/10', label: t('vehicleDetail.typeFuel') || 'Fuel' }
      case 'service':
        return { icon: Icons.wrench, color: 'text-blue-500', bgColor: 'bg-blue-500/10', label: t('vehicleDetail.typeService') || 'Service' }
      case 'repair':
        return { icon: Icons.tools, color: 'text-red-500', bgColor: 'bg-red-500/10', label: t('vehicleDetail.typeRepair') || 'Repair' }
      case 'tax':
        return { icon: Icons.receipt, color: 'text-rose-500', bgColor: 'bg-rose-500/10', label: t('vehicleDetail.typeTax') || 'Tax' }
      case 'parking':
        return { icon: Icons.parking, color: 'text-purple-500', bgColor: 'bg-purple-500/10', label: t('vehicleDetail.typeParking') || 'Parking' }
      case 'insurance':
        return { icon: Icons.shield, color: 'text-emerald-500', bgColor: 'bg-emerald-500/10', label: t('vehicleDetail.typeInsurance') || 'Insurance' }
      default:
        return { icon: Icons.wallet, color: 'text-gray-500', bgColor: 'bg-gray-500/10', label: type }
    }
  }
  
  return (
    <div className="pb-20">
      {/* Archived Banner */}
      {isArchived && (
        <div className="bg-amber-500/20 border-b border-amber-500/30 px-4 py-2">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-amber-600 dark:text-amber-400">
              {Icons.archive}
              <span className="text-sm font-medium">{t('archive.viewingArchived') || 'Viewing archived vehicle (read-only)'}</span>
            </div>
            <button
              onClick={handleArchive}
              className="text-xs font-medium text-amber-600 dark:text-amber-400 hover:underline"
            >
              {t('archive.restore') || 'Restore'}
            </button>
          </div>
        </div>
      )}
      
      {/* Header */}
      <div className="bg-(--color-bg-card) border-b border-(--color-border) px-4 py-3 sticky top-0 z-20">
        <div className="flex items-center gap-3">
          <button aria-label={t('common.back')} onClick={() => navigate(isArchived ? '/settings' : '/')} className="btn-icon">
            {Icons.arrowBack}
          </button>
          
          <div className="flex-1 min-w-0">
            <h1 className="text-lg font-bold truncate">{vehicle.name}</h1>
            {vehicleError && <p role="alert" className="text-sm text-red-500">{t('vehicles.loadFailed')}</p>}
            <p className="text-xs text-(--color-text-secondary)">
              {vehicle.make} {vehicle.model} {vehicle.year} • {vehicle.license_plate}
            </p>
          </div>
          
          {/* Only show menu for non-archived vehicles */}
          {!isArchived && (
            <div className="relative">
              <button aria-label={t('common.actions')} onClick={() => setShowMenu(!showMenu)} className="btn-icon">
                {Icons.moreVert}
              </button>
              
              {showMenu && (
                <>
                  <div className="fixed inset-0 z-40" onClick={() => setShowMenu(false)} />
                  <div className="absolute right-0 top-full mt-1 w-48 bg-(--color-bg-card) border border-(--color-border) rounded-xl shadow-xl z-50 overflow-hidden">
                    <Link 
                      to={`/vehicles/${id}/edit`}
                      className="flex items-center gap-3 px-4 py-3 text-sm hover:bg-(--color-bg-tertiary)"
                      onClick={() => setShowMenu(false)}
                    >
                      <span className="text-(--color-text-secondary)">{Icons.edit}</span>
                      {t('vehicleDetail.editVehicle') || 'Edit Vehicle'}
                    </Link>
                    <button 
                      onClick={() => { handleArchive(); setShowMenu(false); }}
                      className="flex items-center gap-3 px-4 py-3 text-sm hover:bg-(--color-bg-tertiary) w-full text-left"
                    >
                      <span className="text-(--color-text-secondary)">{Icons.archive}</span>
                      {t('vehicleDetail.archive') || 'Archive'}
                    </button>
                    <button 
                      onClick={() => { handleDelete(); setShowMenu(false); }}
                      className="flex items-center gap-3 px-4 py-3 text-sm text-red-500 hover:bg-(--color-bg-tertiary) w-full text-left"
                    >
                      {Icons.delete}
                      {t('vehicleDetail.delete') || 'Delete'}
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </div>
      
      {/* Main Content */}
      <div className="p-4 space-y-4">
        {/* Desktop: side-by-side | Mobile: stacked */}
        <div className="flex flex-col lg:flex-row lg:gap-4 gap-4">
          {/* Vehicle Photo Section */}
          <div className="card overflow-hidden lg:w-[380px] xl:w-[440px] lg:shrink-0 lg:self-start lg:sticky lg:top-[60px]">
            <div className="relative h-48 lg:h-auto lg:aspect-4/5 bg-linear-to-br from-(--color-bg-tertiary) to-(--color-bg-secondary)">
              <DetailPhoto vehicle={vehicle} />
              {/* Mileage Badge - Clickable */}
              <button
                onClick={handleOpenMileageModal}
                disabled={isArchived}
                className="absolute bottom-3 right-3 bg-black/70 backdrop-blur-xs text-white px-3 py-1.5 rounded-lg hover:bg-black/80 transition-colors group disabled:cursor-not-allowed"
                title={t('vehicles.updateMileage') || 'Update mileage'}
              >
                <div className="flex items-center gap-2">
                  <div className="flex items-baseline gap-1">
                    <span className="text-lg font-bold">{(vehicle.current_mileage || 0).toLocaleString()}</span>
                    <span className="text-xs opacity-80">{vehicle.distance_unit || 'km'}</span>
                  </div>
                  {!isArchived && (
                    <span className="opacity-60 group-hover:opacity-100 transition-opacity">
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
                        <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
                      </svg>
                    </span>
                  )}
                </div>
              </button>
            </div>
          </div>
          
          {/* Stats Cards Grid */}
          <div className="flex-1 min-w-0">
            {stats && <FinancialTotalsStatus data={cardRates} />}
            <div className="grid grid-cols-2 gap-3">
              {statsCards.map(stat => {
                const cardContent = (
                  <>
                    <div className={`w-10 h-10 rounded-lg ${stat.bgColor} flex items-center justify-center ${stat.color} shrink-0`}>
                      {stat.icon}
                    </div>
                    {/* Reserve the third line so a service title cannot move the actions. */}
                    <div className={`flex-1 min-w-0 ${stat.id === 'nextServiceDue' ? 'min-h-13 flex flex-col justify-center' : ''}`}>
                      <p className="text-xs text-(--color-text-muted) truncate">{stat.label}</p>
                      <p className="text-sm font-bold truncate">
                        {stats || stat.id === 'totalMileage' ? stat.value : statsPanel.error ? '—' : (
                          <span className="skeleton inline-block align-middle h-3 w-16 max-w-full" aria-hidden="true" />
                        )}
                      </p>
                      {stat.subValue && (
                        <p className="text-xs text-(--color-text-secondary) truncate">{stat.subValue}</p>
                      )}
                    </div>
                    {stat.to && (
                      <svg className={`w-3.5 h-3.5 shrink-0 ${stat.color} opacity-40`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M9 18l6-6-6-6"/>
                      </svg>
                    )}
                  </>
                )
                return stat.to ? (
                  <Link
                    key={stat.id}
                    to={stat.to}
                    className="card flex items-center gap-3 p-3 hover:bg-(--color-bg-tertiary) active:scale-[0.98] transition-all cursor-pointer"
                  >
                    {cardContent}
                  </Link>
                ) : (
                  <div key={stat.id} className="card flex items-center gap-3 p-3">
                    {cardContent}
                  </div>
                )
              })}
              {!stats && (
                <PanelStatus panel={statsPanel} loading={t('vehicleDetail.statsLoading')} error={t('vehicleDetail.statsError')} />
              )}
            </div>
          </div>
        </div>

        {/* Dimensions Section (F17) — hidden entirely when no values are set */}
        {dimensionItems.length > 0 && (
          <div className="card">
            <h3 className="text-base font-semibold mb-3">{t('vehicles.dimensions') || 'Dimensions'}</h3>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {dimensionItems.map(d => (
                <div
                  key={d.id}
                  className={`rounded-lg p-3 ${d.highlight ? 'bg-(--color-accent)/10' : 'bg-(--color-bg-tertiary)'}`}
                >
                  <p className="text-xs text-(--color-text-muted) truncate">{d.label}</p>
                  <p className="text-sm font-bold tabular-nums whitespace-nowrap">
                    {Number(d.value).toLocaleString()} <span className="font-medium text-(--color-text-secondary)">{d.unit}</span>
                  </p>
                  {d.highlight && (
                    <p className="text-2xs text-(--color-text-muted) truncate">
                      {t('vehicles.clearanceHint') || 'Car-park clearance'}
                    </p>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Tank Section (F22) — hidden entirely when no capacity is set */}
        {vehicle.tank_capacity != null && (
          <div className="card">
            <h3 className="text-base font-semibold mb-3">{t('tank.title') || 'Tank'}</h3>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              <div className="rounded-lg p-3 bg-(--color-bg-tertiary)">
                <p className="text-xs text-(--color-text-muted)">{t('tank.capacity') || 'Tank capacity'}</p>
                <p className="text-sm font-bold tabular-nums whitespace-nowrap">
                  {Number(vehicle.tank_capacity).toLocaleString()} <span className="font-medium text-(--color-text-secondary)">L</span>
                </p>
              </div>

              {fullTankCost != null && (
                <div className="rounded-lg p-3 bg-(--color-bg-tertiary)">
                  <p className="text-xs text-(--color-text-muted)">{t('tank.fullTankCost') || 'Full tank at national average'}</p>
                  <p className="text-sm font-bold tabular-nums whitespace-nowrap">
                    {formatCurrency(fullTankCost, { currency: tankPrices?.currency_code })}
                  </p>
                </div>
              )}

              {tankRange != null && (
                <div className="rounded-lg p-3 bg-(--color-bg-tertiary)">
                  <p className="text-xs text-(--color-text-muted)">{t('tank.estimatedRange') || 'Estimated range per tank'}</p>
                  <p className="text-sm font-bold tabular-nums whitespace-nowrap">
                    {Math.round(tankRange).toLocaleString()} <span className="font-medium text-(--color-text-secondary)">{vehicle.distance_unit || 'km'}</span>
                  </p>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Recent Activity Section */}
        <div className="card">
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-base font-semibold">{t('vehicleDetail.recentActivity') || 'Recent Activity'}</h3>
          </div>
          
          {/* Action Buttons */}
          <div className="flex flex-wrap gap-2 mb-4">
            {actionButtons.map(btn => (
              <Link
                key={btn.id}
                to={btn.to}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-(--color-bg-tertiary) hover:bg-(--color-bg-secondary) rounded-lg transition-colors"
              >
                <span className="text-(--color-text-secondary)">{btn.icon}</span>
                {btn.label}
              </Link>
            ))}
            <button
              onClick={handleFindManual}
              disabled={manualLoading}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-(--color-bg-tertiary) hover:bg-(--color-bg-secondary) rounded-lg transition-colors"
            >
              <span className="text-(--color-text-secondary)">{Icons.bookOpen}</span>
              {manualLoading
                ? (t('vehicleManual.loading') || 'Looking for manual...')
                : (t('vehicleDetail.vehicleManual') || 'Owner\'s Manual')}
            </button>
          </div>
          
          {/* Add Buttons - Hide for archived vehicles */}
          {!isArchived && (
            <div className="flex flex-wrap gap-2 mb-4">
              {addButtons.map(btn => (
                <Link
                  key={btn.id}
                  to={btn.to}
                  className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white ${btn.color} hover:opacity-90 rounded-lg transition-opacity scroll-my-24`}
                >
                  <span>{Icons.plus}</span>
                  {btn.label}
                </Link>
              ))}
            </div>
          )}
          
          {/* Activity Table */}
          {!timeline ? (
            <div className="py-8">
              <PanelStatus panel={activityPanel} loading={t('vehicleDetail.activityLoading')} error={t('vehicleDetail.activityError')} />
            </div>
          ) : timeline.length > 0 ? (
            <div className="overflow-x-auto -mx-4 px-4">
              <table className="w-full min-w-[400px]">
                <thead>
                  <tr className="border-b border-(--color-border)">
                    <th className="text-left text-xs font-medium text-(--color-text-muted) pb-2 pr-4">
                      {t('vehicleDetail.date') || 'Date'}
                    </th>
                    <th className="text-left text-xs font-medium text-(--color-text-muted) pb-2 pr-4">
                      {t('vehicleDetail.type') || 'Type'}
                    </th>
                    <th className="text-left text-xs font-medium text-(--color-text-muted) pb-2 pr-4">
                      {t('vehicleDetail.description') || 'Description'}
                    </th>
                    <th className="text-right text-xs font-medium text-(--color-text-muted) pb-2">
                      {t('vehicleDetail.cost') || 'Cost'}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {timeline.slice(0, 10).map(entry => {
                    const typeStyle = getEntryTypeStyle(entry.type)
                    return (
                      <tr key={entry.id} className="border-b border-(--color-border) last:border-0">
                        <td className="py-3 pr-4 text-xs text-(--color-text-secondary)">
                          {formatDate(entry.date)}
                        </td>
                        <td className="py-3 pr-4">
                          <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-2xs font-medium ${typeStyle.bgColor} ${typeStyle.color}`}>
                            {typeStyle.label}
                          </span>
                        </td>
                        <td className="py-3 pr-4 text-sm truncate max-w-[150px]">
                          {entry.description || '—'}
                        </td>
                        <td className="py-3 text-right text-sm font-medium">
                          {['fuel', 'charging'].includes(entry.type) && entry.cost == null ? t('financial.costUnknown')
                            : formatCurrency(entry.cost, { currency: entry.currency })}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="text-center py-8">
              <p className="text-sm text-(--color-text-secondary)">
                {t('vehicleDetail.noActivity') || 'No recent activity'}
              </p>
            </div>
          )}
        </div>
      </div>
      
      {/* Mileage Update Modal */}
      {showManualModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div 
            className="absolute inset-0 bg-black/60 backdrop-blur-xs"
            onClick={() => setShowManualModal(false)}
          />
          <div className="relative bg-(--color-bg-secondary) rounded-2xl shadow-xl w-full max-w-sm p-6 animate-scale-in">
            <h3 className="text-lg font-semibold mb-1 flex items-center gap-2">
              <span className="text-(--color-accent)">{Icons.bookOpen}</span>
              {t('vehicleManual.title') || "Owner's Manual"}
            </h3>
            {vehicle && (
              <p className="text-xs text-(--color-text-muted) mb-4">
                {vehicle.make} {vehicle.model} {vehicle.year}
              </p>
            )}

            {manualLoading && (
              <div className="flex items-center justify-center py-8">
                <div className="animate-spin rounded-full h-8 w-8 border-2 border-(--color-accent) border-t-transparent" />
                <span className="ml-3 text-sm text-(--color-text-secondary)">
                  {t('vehicleManual.loading') || 'Looking for manual...'}
                </span>
              </div>
            )}

            {!manualLoading && manualResult && manualResult.manual_url && (
              <div className="space-y-3">
                <div className="flex items-center gap-2">
                  <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-medium ${
                    manualResult.source === 'oem' 
                      ? 'bg-green-500/10 text-green-500' 
                      : 'bg-blue-500/10 text-blue-500'
                  }`}>
                    {manualResult.source === 'oem' 
                      ? (t('vehicleManual.sourceOem') || 'Official source')
                      : (t('vehicleManual.sourceAggregator') || 'Third-party source')}
                  </span>
                </div>
                <a
                  href={manualResult.manual_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn btn-primary w-full flex items-center justify-center gap-2"
                >
                  {t('vehicleManual.viewManual') || 'View Manual'}
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>
                  </svg>
                </a>
                <p className="text-[10px] text-(--color-text-muted) text-center">
                  {t('vehicleManual.openInNewTab') || 'Opens in a new tab'}
                </p>
              </div>
            )}

            {!manualLoading && manualResult && !manualResult.manual_url && (
              <div className="space-y-3">
                <p className="text-sm text-(--color-text-secondary)">
                  {t('vehicleManual.notFound') || 'Manual not found for this vehicle.'}
                </p>
                <p className="text-xs text-(--color-text-muted)">
                  {t('vehicleManual.notFoundHint') || "Try the manufacturer's website"}
                </p>
                {manualResult.fallback_search && (
                  <a
                    href={manualResult.fallback_search}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn btn-secondary w-full flex items-center justify-center gap-2"
                  >
                    {t('vehicleManual.searchOnline') || 'Search online'}
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>
                    </svg>
                  </a>
                )}
              </div>
            )}

            <button
              onClick={() => setShowManualModal(false)}
              className="btn btn-secondary w-full mt-4"
            >
              {t('common.close') || 'Close'}
            </button>
          </div>
        </div>
      )}

      {showMileageModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          {/* Backdrop */}
          <div 
            className="absolute inset-0 bg-black/60 backdrop-blur-xs"
            onClick={() => setShowMileageModal(false)}
          />
          
          {/* Modal */}
          <div className="relative bg-(--color-bg-secondary) rounded-2xl shadow-xl w-full max-w-sm p-6 animate-scale-in">
            <h3 className="text-lg font-semibold mb-4">
              {t('vehicles.updateMileage') || 'Update Mileage'}
            </h3>
            
            <div className="space-y-4">
              <div>
                <label htmlFor="new-mileage" className="block text-sm font-medium mb-2">
                  {t('vehicles.currentMileage') || 'Current Mileage'} ({vehicle?.distance_unit || 'km'})
                </label>
                <input
                  id="new-mileage"
                  type="number"
                  value={newMileage}
                  onChange={(e) => {
                    setNewMileage(e.target.value)
                    setMileageError('')
                  }}
                  className="input w-full text-lg font-mono"
                  min={0}
                  placeholder="0"
                  autoFocus
                />
                {mileageError && (
                  <p className="text-red-500 text-xs mt-1">{mileageError}</p>
                )}
                <p className="text-xs text-(--color-text-muted) mt-1">
                  {t('vehicles.previousMileage') || 'Previous'}: {(reviewedReading?.mileage || 0).toLocaleString()} {vehicle?.distance_unit || 'km'}
                </p>
              </div>
              
              <div className="flex gap-3">
                <button
                  onClick={() => setShowMileageModal(false)}
                  className="btn btn-secondary flex-1"
                  disabled={isSavingMileage}
                >
                  {t('common.cancel') || 'Cancel'}
                </button>
                <button
                  onClick={handleUpdateMileage}
                  className="btn btn-primary flex-1"
                  disabled={isSavingMileage}
                >
                  {isSavingMileage ? (t('common.saving') || 'Saving...') : (t('common.save') || 'Save')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
