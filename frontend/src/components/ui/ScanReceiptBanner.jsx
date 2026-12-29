import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { receiptUploadKey } from '../../utils/receiptProtocol'
import { getBoundIdentity } from '../../utils/offlineIdentity'
import { sameIdentity } from '../../utils/offlinePolicy'
import { attachmentApi } from '../../services/api'
import { useTranslation } from '../../contexts/LanguageContext'
import useReceiptScan from '../../hooks/useReceiptScan'
import ReceiptScanStatus from './ReceiptScanStatus'

const isScannable = file => file && (file.type.startsWith('image/') || file.type === 'application/pdf'
  || /\.(jpe?g|png|gif|webp|heic|heif|pdf)$/i.test(file.name))

/**
 * A file starts a single upload. A saved attachmentId takes precedence and
 * opens read-only. Expense forms can link the upload immediately, while a draft
 * receives { attachmentId, status, text, canRetry } separately as OCR progresses.
 */
export default function ScanReceiptBanner({ receiptFile, vehicleId, attachmentId, onUploadComplete, onScanChange }) {
  const { t } = useTranslation()
  const [upload, setUpload] = useState(null)
  const [attempt, setAttempt] = useState(0)
  const callbacks = useRef({})
  useLayoutEffect(() => { callbacks.current = { onUploadComplete, onScanChange } })

  const file = !attachmentId && isScannable(receiptFile) ? receiptFile : null
  useEffect(() => {
    setUpload(null)
    if (!file) return
    const identity = getBoundIdentity()
    let active = true
    const isCurrent = () => active && (identity === getBoundIdentity() || sameIdentity(identity, getBoundIdentity()))
    // StrictMode replays effects on mount. Only the surviving effect may POST.
    Promise.resolve().then(async () => {
      if (!isCurrent()) return
      let attachment
      try {
        const { data } = await attachmentApi.upload(file, { vehicleId, operationKey: receiptUploadKey(file), identity })
        attachment = data?.attachment
        if (!Number.isSafeInteger(attachment?.id) || attachment.id <= 0
          || (attachment.vehicle_id != null && attachment.vehicle_id !== Number(vehicleId))) {
          throw new Error('Invalid receipt attachment')
        }
      } catch {
        if (isCurrent()) setUpload({ file, vehicleId, failed: true })
        return
      }
      if (!isCurrent()) return
      setUpload({ file, vehicleId, attachment })
      callbacks.current.onUploadComplete?.(attachment.id)
    })
    return () => { active = false }
  }, [file, vehicleId, attempt])

  const current = upload?.file === file && upload.vehicleId === vehicleId ? upload : null
  const id = attachmentId || current?.attachment?.id
  const { scan, actOnScan } = useReceiptScan(id, current?.attachment, vehicleId)
  useEffect(() => { callbacks.current.onScanChange?.(scan) }, [scan])

  if (id) return <ReceiptScanStatus scan={scan} actOnScan={actOnScan} banner />
  if (!receiptFile) return null
  if (!file || current?.failed) return (
    <div role="alert" className="mt-3 text-sm text-red-700 dark:text-red-300">
      {file ? t('vehicleDocuments.uploadError') : t('receipt.invalidType')}
      {file && <button type="button" className="btn btn-secondary ml-2" onClick={() => setAttempt(n => n + 1)}>
        {t('common.retry')}
      </button>}
    </div>
  )
  return <p role="status" className="mt-3 text-sm text-(--color-text-secondary)">{t('receipt.scanBannerUploading')}</p>
}
