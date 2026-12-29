import { useLayoutEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useTranslation } from '../../contexts/LanguageContext'
import { useUnsavedChanges } from '../../hooks/useUnsavedChanges'
import useUnsavedExit from '../../hooks/useUnsavedExit'
import { attachmentApi, vehicleApi } from '../../services/api'
import { getBoundIdentity } from '../../utils/offlineIdentity'
import { sameIdentity } from '../../utils/offlinePolicy'
import { receiptUploadKey } from '../../utils/receiptProtocol'
import { receiptReviewPath } from '../../utils/receiptReview'
import ReceiptUpload from '../ReceiptUpload'

export default function QuickScan({ vehicle, onCancel, onUnavailable }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [owner] = useState(getBoundIdentity)
  const [online, setOnline] = useState(navigator.onLine)
  const [file, setFile] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const pending = useRef(null)
  const staleVehicle = useRef(false)
  const markSaved = useUnsavedChanges(file)
  const confirmExit = useUnsavedExit()
  const expired = error === 'auth.sessionExpired'

  useLayoutEffect(() => {
    const connection = () => setOnline(navigator.onLine)
    const checkOwner = () => {
      if (!sameIdentity(owner, getBoundIdentity())) {
        pending.current = null
        setFile(null)
        setBusy(false)
        setError('auth.sessionExpired')
      }
    }
    checkOwner()
    window.addEventListener('offline-identity-changed', checkOwner)
    window.addEventListener('online', connection)
    window.addEventListener('offline', connection)
    return () => {
      pending.current = null
      window.removeEventListener('offline-identity-changed', checkOwner)
      window.removeEventListener('online', connection)
      window.removeEventListener('offline', connection)
    }
  }, [owner])

  const select = next => {
    setError(null)
    setFile(next)
  }

  const cancel = async () => {
    if (file && !await confirmExit()) return
    if (staleVehicle.current && sameIdentity(owner, getBoundIdentity())) onUnavailable?.()
    onCancel()
  }

  const unavailable = () => {
    // Refresh the picker after the user leaves, without replacing their open draft.
    staleVehicle.current = true
    setError('dashboardLayout.vehicleUnavailable')
  }

  const save = async () => {
    if (pending.current || !file || !navigator.onLine || !sameIdentity(owner, getBoundIdentity())) return
    pending.current = file
    const current = () => pending.current === file && sameIdentity(owner, getBoundIdentity())
    setBusy(true)
    setError(null)
    try {
      // The dashboard may have been open since this vehicle was archived or renamed.
      const { data: header } = await vehicleApi.getHeader(vehicle.id)
      if (!current() || !navigator.onLine) return
      if (header?.id !== vehicle.id || header.archived || header.name !== vehicle.name
        || (vehicle.license_plate && header.license_plate !== vehicle.license_plate)) {
        return unavailable()
      }
      staleVehicle.current = false
      // A retry after a lost response reuses this exact file's upload intent.
      const { data } = await attachmentApi.upload(file, {
        vehicleId: vehicle.id, identity: owner, category: 'receipt', operationKey: receiptUploadKey(file),
      })
      if (!current()) return
      const saved = data?.attachment
      if (!Number.isSafeInteger(saved?.id) || saved.id <= 0 || saved.vehicle_id !== vehicle.id) {
        throw new Error('Invalid receipt attachment')
      }
      if (markSaved()) navigate(receiptReviewPath(vehicle.id, saved.id))
    } catch (err) {
      if (!current()) return
      if (err.response?.status === 404) return unavailable()
      setError('vehicleDocuments.uploadError')
    } finally {
      if (pending.current === file) {
        pending.current = null
        setBusy(false)
      }
    }
  }

  return (
    <section className="card mx-auto max-w-xl space-y-4 p-4" aria-labelledby="quick-scan-heading">
      <h1 id="quick-scan-heading" className="text-xl font-bold">{t('dashboardLayout.scanReceipt')}</h1>
      {!expired && <>
        <p className="wrap-anywhere">
          {t('common.vehicle')} · <strong>{vehicle.name}</strong>{vehicle.license_plate && ` · ${vehicle.license_plate}`}
        </p>
        <ReceiptUpload selectedFile={file} onFileSelect={select} onFileRemove={() => select(null)}
          disabled={busy} optional={false} />
        {!online && <p role="status" className="text-sm text-(--color-text-secondary)">{t('dashboardLayout.scanOffline')}</p>}
      </>}
      {error && <p role="alert" className="text-sm text-red-700 dark:text-red-300">{t(error)}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className="btn btn-secondary min-h-11" disabled={busy} onClick={cancel}>
          {t('common.cancel')}
        </button>
        {!expired && <button type="button" className="btn btn-primary min-h-11" disabled={busy || !file || !online}
          onClick={save} aria-live="polite">
          {t(busy ? 'receipt.scanBannerUploading' : 'shareTarget.scanButton')}
        </button>}
      </div>
    </section>
  )
}
