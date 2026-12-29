import { useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import toast from 'react-hot-toast'
import { useTranslation } from '../../contexts/LanguageContext'
import { useMutationIntent } from '../../hooks/useMutationIntent'
import { vehicleApi } from '../../services/api'
import { discardPrivateNavigationState, readPrivateNavigationState } from '../../utils/privateNavigation'
import { getBoundIdentity } from '../../utils/offlineIdentity'
import { sameIdentity } from '../../utils/offlinePolicy'
import { receiptReviewPath, validReceiptParam } from '../../utils/receiptReview'

async function loadPolicies(vehicleId, getPolicies, optionalOffline) {
  if (!getPolicies) return
  try {
    const { data } = await getPolicies(vehicleId)
    if (!Array.isArray(data?.policies)) throw new Error('Incomplete insurance data')
    return data.policies
  } catch (error) {
    // A new tax has no existing policy link to preserve. Distinguish an
    // offline cache miss from an empty list, a failed session or an edit.
    if (optionalOffline && !navigator.onLine && !error.response && error.code === 'ERR_NETWORK') return null
    throw error
  }
}

async function loadVehicle(vehicleId, dashboardState) {
  if (dashboardState) {
    // Consume the private handoff even if another read fails or the user leaves.
    const snapshot = readPrivateNavigationState(dashboardState)?.dashboardVehicle
    discardPrivateNavigationState(dashboardState)
    if (!navigator.onLine) {
      if (snapshot) return snapshot
      // A reload loses the handoff. The dashboard caches the account's active
      // list, whereas this vehicle's header may be absent or predate archival.
      const { data } = await vehicleApi.getAll()
      return data.vehicles.find(vehicle => String(vehicle.id) === vehicleId)
    }
  }
  return (await vehicleApi.getHeader(vehicleId)).data
}

async function loadRecord(vehicleId, editId, getRecord, getPolicies, { reviewed, dashboardState }) {
  const owner = dashboardState && getBoundIdentity()
  const [vehicle, record, insurancePolicies] = await Promise.all([
    loadVehicle(vehicleId, dashboardState),
    editId ? getRecord(editId) : null,
    loadPolicies(vehicleId, getPolicies, reviewed || !!dashboardState),
  ])
  const wrongVehicle = String(vehicle?.id) !== vehicleId
  if (dashboardState) {
    if (!sameIdentity(owner, getBoundIdentity())) return { expired: true, message: 'auth.sessionExpired' }
    if (wrongVehicle || !Number.isSafeInteger(vehicle?.id) || vehicle.id < 1 || vehicle.archived ||
        typeof vehicle.name !== 'string' || !vehicle.name.trim()) {
      return { expired: true, message: 'dashboardLayout.vehicleUnavailable' }
    }
    return { vehicle, insurancePolicies, owner }
  }
  const entry = record?.data
  const wrongRecord = editId && (
    String(entry?.id) !== editId ||
    (entry?.vehicle_id != null && String(entry.vehicle_id) !== vehicleId) ||
    !Number.isSafeInteger(entry?.revision) || entry.revision < 1
  )
  if (wrongVehicle || wrongRecord) {
    throw new Error('Incomplete or mismatched vehicle form data')
  }
  return { vehicle, entry, insurancePolicies }
}

// A new route owns its reads, form defaults, selected files and save revision.
// Keep the editor unmounted until every required response has arrived.
export default function VehicleRecordForm({ editId: pathEditId, ...props }) {
  const { id } = useParams()
  const [searchParams] = useSearchParams()
  const editId = pathEditId ?? searchParams.get('edit')
  const { key, state } = useLocation()
  const receiptId = props.acceptReceipt && !editId ? searchParams.get('receipt') : null
  return <RecordLoader key={`${id}:${editId}:${key}`} vehicleId={id} editId={editId} receiptId={receiptId} state={state} {...props} />
}

function RecordLoader({ vehicleId, editId, receiptId, acceptReceipt, state, getRecord, getPolicies, form: Form }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const mutation = useMutationIntent()
  const pending = useRef(null)
  const [data, setData] = useState(null)
  const dashboardState = state?.dashboardEntry === true && editId === null && receiptId === null ? state : null

  useEffect(() => {
    if (data) return
    let active = true
    // Strict Mode can restart this effect while the same route is loading.
    pending.current ??= loadRecord(vehicleId, editId, getRecord, getPolicies, {
      reviewed: receiptId !== null, dashboardState,
    })
    pending.current.then(result => {
      if (!active) return
      if (dashboardState) {
        setData(result)
        return
      }
      if (editId) mutation.capture(result.entry)
      const prefill = editId ? null : readPrivateNavigationState(state)?.prefill
      const receipt = prefill?.receipt
      if (receipt || receiptId !== null) {
        // Never replay a reviewed draft on Back, or on a different form.
        if (receipt) discardPrivateNavigationState(state)
        // Only the original fuel handoff predates the explicit expense kind.
        if (!receipt || (receipt.kind ?? 'fuel') !== acceptReceipt ||
            !validReceiptParam(receiptId) || String(receipt.vehicleId) !== vehicleId ||
            String(receipt.attachmentId) !== receiptId || result.vehicle.archived ||
            !Number.isSafeInteger(receipt.revision) || receipt.revision < 1) {
          setData({ expired: true })
          return
        }
        setData({ ...result, prefill, owner: getBoundIdentity() })
      } else {
        setData({ ...result, prefill })
      }
    }).catch(error => {
      if (!active) return
      if (dashboardState) {
        const message = error?.response?.status === 404 ? 'dashboardLayout.vehicleUnavailable' : 'common.failedToLoad'
        setData({ expired: true, message })
        return
      }
      if (receiptId !== null && validReceiptParam(vehicleId)) {
        discardPrivateNavigationState(state)
        setData({ expired: true, unavailable: true })
        return
      }
      toast.error(t('common.failedToLoad'))
      navigate('/vehicles')
    })
    return () => { active = false }
  }, [vehicleId, editId, receiptId, acceptReceipt, state, dashboardState, getRecord, getPolicies, mutation, navigate, t, data])

  useEffect(() => {
    if (!data?.owner) return
    const check = () => {
      if (!sameIdentity(data.owner, getBoundIdentity())) setData({ expired: true })
    }
    window.addEventListener('offline-identity-changed', check)
    check()
    return () => window.removeEventListener('offline-identity-changed', check)
  }, [data])

  if (data?.expired) {
    if (dashboardState) {
      return (
        <div className="card m-4 space-y-3">
          <p role="alert">{t(data.message ?? 'auth.sessionExpired')}</p>
          <button type="button" className="btn btn-primary min-h-11" onClick={() => navigate('/', { replace: true })}>
            {t('nav.home')}
          </button>
        </div>
      )
    }
    const valid = validReceiptParam(receiptId)
    return (
      <div className="card m-4 space-y-3">
        <p role="alert">{t(data.unavailable ? 'receiptReview.unavailable' : 'receiptReview.expired')}</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn btn-secondary min-h-11"
            onClick={() => navigate(`/vehicles/${vehicleId}/search${valid ? '?open=' + receiptId : ''}`, { replace: true })}>
            {t('shareTarget.viewDocuments')}
          </button>
          {valid && <button type="button" className="btn btn-primary min-h-11"
            onClick={() => navigate(receiptReviewPath(vehicleId, receiptId), { replace: true })}>
            {t('receiptReview.title')}
          </button>}
        </div>
      </div>
    )
  }

  if (!data) {
    return (
      <div className="p-4" role="status" aria-label={t('common.loading')}>
        <div className="skeleton h-12 rounded-xl mb-4" />
        <div className="skeleton h-40 rounded-xl mb-4" />
        <div className="skeleton h-40 rounded-xl" />
      </div>
    )
  }

  return <Form {...data} vehicleId={vehicleId} editId={editId} mutation={mutation} />
}
