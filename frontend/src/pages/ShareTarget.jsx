/**
 * ShareTarget — Web Share Target landing page.
 *
 * The service worker stashes a shared receipt image (from the OS share sheet)
 * in CacheStorage and redirects here. We read it once (then delete it from the
 * cache for privacy), let the user pick a vehicle, and reuse ScanReceiptBanner
 * to save it among that vehicle's documents, where its text is recognised.
 */

import { useState, useEffect } from 'react'
import { Navigate, useNavigate, useSearchParams } from 'react-router-dom'
import { vehicleApi } from '../services/api'
import { receiptReviewPath, validReceiptParam } from '../utils/receiptReview'
import { useTranslation } from '../contexts/LanguageContext'
import ScanReceiptBanner from '../components/ui/ScanReceiptBanner'

import { workerMessage } from '../utils/offlineIdentity'
import { sharedReceiptRequest } from '../utils/sharedReceipt'

export default function ShareTarget() {
  const [params] = useSearchParams()
  // The worker hands over the original file only once. A reload after saving
  // must open that saved file, without consuming another incoming share.
  const [savedPath] = useState(() => {
    const id = params.get('vehicle')
    const attachmentId = params.get('receipt')
    return validReceiptParam(id) && validReceiptParam(attachmentId)
      ? `/vehicles/${id}/search?open=${attachmentId}` : null
  })
  return savedPath ? <Navigate to={savedPath} replace /> : <SharedReceipt />
}

// Reading the shared file is its own step: the vehicle list says nothing about whether the file has arrived.
const READING = 'reading', READ_FAILED = 'failed', READ_DONE = 'done'

function SharedReceipt() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [params] = useSearchParams()
  // The redirect that brought the file here names it, so this page reads that file and no other.
  const [{ handle: sharedHandle, refused }] = useState(() => sharedReceiptRequest(params))
  const [reading, setReading] = useState(refused ? READ_DONE : READING)
  const [readAttempt, setReadAttempt] = useState(0)

  const [file, setFile] = useState(null)
  const [previewUrl, setPreviewUrl] = useState(null)
  const [vehicles, setVehicles] = useState([])
  const [vehicleId, setVehicleId] = useState('')
  const [started, setStarted] = useState(false)
  // Recognition stays on this account's mounted page. Only the ID goes to Documents.
  const [draft, setDraft] = useState(null)
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  // Read the shared file the SW stashed, then remove it from cache (privacy).
  useEffect(() => {
    let objectUrl
    let cancelled = false
    ;(async () => {
      try {
        // The worker consumes this handoff once. Let StrictMode's first cleanup
        // run before the surviving mount asks for the shared file.
        await Promise.resolve()
        if (cancelled || refused) return
        const result = await workerMessage('TAKE_SHARED_RECEIPT', { handle: sharedHandle })
        const receipt = result?.receipt
        if (cancelled) return
        if (receipt?.blob?.size) {
          setFile(new File([receipt.blob], receipt.name, { type: receipt.blob.type || 'image/jpeg' }))
          objectUrl = URL.createObjectURL(receipt.blob)
          setPreviewUrl(objectUrl)
        }
        setReading(READ_DONE)
      } catch {
        // The worker did not answer or refused. The file may still be waiting, so reading can be tried again.
        if (!cancelled) setReading(READ_FAILED)
      }
    })()
    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [sharedHandle, refused, readAttempt])

  // Load the user's vehicles; auto-select when there is only one.
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const res = await vehicleApi.getAll()
        const list = res.data.vehicles.filter(v => !v.archived)
        if (!cancelled) {
          setVehicles(list)
          if (list.length === 1) setVehicleId(String(list[0].id))
        }
      } catch {
        if (!cancelled) setLoadFailed(true)
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => { cancelled = true }
  }, [attempt])

  const selectedVehicle = vehicles.find((v) => String(v.id) === String(vehicleId))

  if (reading === READING) {
    return (
      <div className="p-4 pb-24 max-w-lg mx-auto">
        <h1 className="text-lg font-semibold mb-2">{t('shareTarget.title')}</h1>
        <p role="status" className="card text-center py-10 text-sm text-(--color-text-muted)">{t('shareTarget.reading')}</p>
      </div>
    )
  }

  if (reading === READ_FAILED) {
    return (
      <div className="p-4 pb-24 max-w-lg mx-auto">
        <h1 className="text-lg font-semibold mb-2">{t('shareTarget.title')}</h1>
        <div role="alert" className="card text-center py-10">
          <p className="text-sm mb-4">{t('shareTarget.readFailed')}</p>
          <button type="button" className="btn btn-primary min-h-11" onClick={() => {
            setReading(READING)
            setReadAttempt(n => n + 1)
          }}>{t('common.retry')}</button>
        </div>
      </div>
    )
  }

  // Nothing to show: the share was refused, or nothing was shared (direct navigation, or after a reload).
  if (!file) {
    return (
      <div className="p-4 pb-24 max-w-lg mx-auto">
        <h1 className="text-lg font-semibold mb-2">{t('shareTarget.title')}</h1>
        <div className="card text-center py-10">
          <p role={refused ? 'alert' : undefined} className="text-sm text-(--color-text-muted) mb-4">
            {refused ? t(`shareTarget.refused.${refused}`) : t('shareTarget.noReceiptDesc')}
          </p>
          <button onClick={() => navigate('/vehicles')} className="btn btn-primary">
            {t('shareTarget.browseVehicles')}
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="p-4 pb-24 max-w-lg mx-auto">
      <h1 className="text-lg font-semibold mb-1">{t('shareTarget.title')}</h1>
      <p className="text-sm text-(--color-text-muted) mb-4">{t('shareTarget.description')}</p>

      {/* Receipt preview */}
      {previewUrl && (
        <div className="card mb-4 overflow-hidden">
          <img
            src={previewUrl}
            alt={t('shareTarget.title')}
            className="w-full max-h-64 object-contain rounded-lg bg-(--color-bg-tertiary)"
          />
        </div>
      )}

      {/* No vehicles yet */}
      {loadFailed && (
        <div role="alert" className="card flex flex-wrap items-center justify-between gap-2">
          <p>{t('common.failedToLoad')}</p>
          <button type="button" className="btn btn-secondary min-h-11" onClick={() => {
            setLoadFailed(false)
            setLoading(true)
            setAttempt(n => n + 1)
          }}>{t('common.retry')}</button>
        </div>
      )}
      {!loading && !loadFailed && vehicles.length === 0 && (
        <div className="bg-amber-500/10 border border-amber-500/20 text-amber-600 dark:text-amber-400 px-4 py-3 rounded-xl text-sm mb-4">
          {t('validation.addVehicleFirst') || 'You need to add a vehicle first.'}
        </div>
      )}

      {/* Vehicle picker + scan */}
      {vehicles.length > 0 && (
        <div className="card space-y-4">
          <div>
            <label htmlFor="share-vehicle" className="block text-xs text-(--color-text-muted) mb-1">
              {t('common.vehicle') || 'Vehicle'} *
            </label>
            <select
              id="share-vehicle"
              value={vehicleId}
              onChange={(e) => setVehicleId(e.target.value)}
              disabled={started}
              className="input disabled:opacity-60"
            >
              <option value="">{t('common.selectVehicle') || 'Select vehicle'}</option>
              {vehicles.map((v) => (
                <option key={v.id} value={v.id}>{v.name}</option>
              ))}
            </select>
          </div>

          {!started ? (
            <button
              type="button"
              onClick={() => setStarted(true)}
              disabled={!vehicleId}
              className="btn btn-primary w-full disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {t('shareTarget.scanButton')}
            </button>
          ) : (
            <ScanReceiptBanner
              receiptFile={file}
              vehicleId={parseInt(vehicleId, 10)}
              onUploadComplete={attachmentId => {
                setDraft({ attachmentId })
                navigate(`/share-target?vehicle=${vehicleId}&receipt=${attachmentId}`, { replace: true })
              }}
              onScanChange={setDraft}
            />
          )}

          {/* Saved confirmation */}
          {draft?.attachmentId && (
            <div className="border-t border-(--color-border) pt-4 space-y-3">
              <p role="status" className="text-sm text-green-700 dark:text-green-400">
                {selectedVehicle
                  ? (t('shareTarget.savedFor') || 'Receipt saved to {vehicle}.').replace('{vehicle}', selectedVehicle.name)
                  : t('shareTarget.saved')}
              </p>

              <button type="button" className="btn btn-primary w-full min-h-11"
                onClick={() => navigate(receiptReviewPath(vehicleId, draft.attachmentId))}>
                {t('receiptReview.createExpense')}
              </button>
              <button
                type="button"
                onClick={() => navigate(`/vehicles/${vehicleId}/search?open=${draft.attachmentId}`)}
                className="btn btn-secondary w-full min-h-11"
              >
                {t('shareTarget.viewDocuments')}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
