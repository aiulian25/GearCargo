import { useEffect, useMemo, useRef, useState } from 'react'
import { attachmentApi } from '../services/api'
import { getBoundIdentity } from '../utils/offlineIdentity'
import { sameIdentity } from '../utils/offlinePolicy'
import { ocrFailed } from '../utils/ocrStatus'

const POLL_LIMIT = 12
const POLL_MS = 3000

// Upload metadata deliberately omits the full text. Only a completed response
// from the OCR endpoint can supply a draft, never a snippet or a pending scan.
function snapshot(attachmentId, status, data, text = '') {
  return {
    attachmentId, status, text,
    canRetry: ['empty', 'failed', 'unavailable'].includes(status),
    ocr_state: data?.ocr_state, ocr_error: data?.ocr_error,
  }
}

function fromResponse(id, data) {
  if (ocrFailed(data)) return snapshot(id, data.ocr_state, data)
  if (['queued', 'running', 'retry', 'pending'].includes(data?.ocr_state)) {
    return snapshot(id, 'processing', data)
  }
  if (data?.ocr_processed || data?.ocr_state === 'done') {
    if (data.has_text && typeof data.ocr_text !== 'string') return snapshot(id, 'error', data)
    const text = typeof data.ocr_text === 'string' ? data.ocr_text : ''
    if (text.trim()) return snapshot(id, 'ready', data, text)
    return snapshot(id, 'empty', data)
  }
  return snapshot(id, data?.ocr_processed === false ? 'processing' : 'error', data)
}

/**
 * Observe one saved attachment. Opening an existing file or checking its status
 * only reads /ocr. A user action on a terminal result is the sole retry POST.
 */
export default function useReceiptScan(attachmentId, upload, vehicleId) {
  const source = useMemo(() => ({ attachmentId, upload, vehicleId }), [attachmentId, upload, vehicleId])
  const [result, setResult] = useState(null)
  const action = useRef(null)

  useEffect(() => {
    const { attachmentId, upload } = source
    if (!attachmentId) {
      setResult(null)
      return
    }
    const controller = new AbortController()
    const identity = getBoundIdentity()
    let timer, attempts = 0
    const stop = () => {
      controller.abort()
      clearTimeout(timer)
      action.current = null
    }
    const identityChanged = () => {
      const now = getBoundIdentity()
      if (identity !== now && !sameIdentity(identity, now)) {
        stop()
        setResult(null)
      }
    }
    window.addEventListener('offline-identity-changed', identityChanged)

    function publish(scan) {
      if (controller.signal.aborted) return
      setResult({ source, scan })
      action.current = null
      if (scan.status === 'processing') {
        timer = setTimeout(() => {
          attempts++
          read()
        }, POLL_MS)
      } else if (scan.canRetry || ['error', 'paused'].includes(scan.status)) {
        action.current = () => {
          action.current = null
          attempts = 0
          if (scan.canRetry) retry(scan)
          else {
            publish(snapshot(attachmentId, 'checking'))
            read()
          }
        }
      }
    }

    async function read() {
      if (controller.signal.aborted) return
      try {
        const { data } = await attachmentApi.getOcr(attachmentId, controller.signal)
        const scan = fromResponse(attachmentId, data)
        publish(scan.status === 'processing' && attempts >= POLL_LIMIT
          ? snapshot(attachmentId, 'paused', data) : scan)
      } catch {
        publish(snapshot(attachmentId, 'error'))
      }
    }

    async function retry(previous) {
      publish(snapshot(attachmentId, 'retrying'))
      try {
        const { data } = await attachmentApi.retryOcr(attachmentId)
        publish(fromResponse(attachmentId, data))
      } catch (error) {
        const { status, data } = error.response || {}
        if (ocrFailed(data)) publish(fromResponse(attachmentId, data))
        else publish({ ...previous, retryError: status === 429 ? 'attachments.ocrRetryRateLimited' : 'attachments.ocrRetryError' })
      }
    }

    if (ocrFailed(upload)) {
      publish(fromResponse(attachmentId, upload))
    } else if (upload && !upload.ocr_processed && upload.ocr_state !== 'done') {
      publish(snapshot(attachmentId, 'processing', upload))
    } else {
      // An already-finished upload and a reopened document need the full GET.
      // Defer until after React's development-only mount/cleanup replay.
      Promise.resolve().then(read)
    }
    return () => {
      window.removeEventListener('offline-identity-changed', identityChanged)
      stop()
    }
  }, [source])

  // Do not expose the previous file for even one render while effects restart.
  const scan = result?.source === source ? result.scan : null
  return { scan, actOnScan: () => action.current?.() }
}
