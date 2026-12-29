import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from '../../contexts/LanguageContext'
import { attachmentApi } from '../../services/api'

// Use the generated copy's MIME type, never the uploaded name or a URL.
const names = { 'image/jpeg': 'attachment.jpg', 'image/png': 'attachment.png', 'application/pdf': 'attachment.pdf' }
const errorLabels = { 415: 'cleanUnsupported', 422: 'cleanInvalid', 503: 'cleanUnavailable' }

function canShare(file) {
  try {
    return typeof navigator.share === 'function' && navigator.canShare?.({ files: [file] }) === true
  } catch {
    return false
  }
}

function saveFile(blob, name) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.rel = 'noreferrer'
  document.body.appendChild(link)
  try {
    link.click()
  } finally {
    link.remove()
    // Mobile browsers can start reading the blob after the click returns.
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
  }
}

// Keyed by the viewer so navigation discards any prepared file immediately.
export default function AttachmentExport({ attachment }) {
  const { t } = useTranslation()
  const pending = useRef(null)
  const [busy, setBusy] = useState(false)
  const [retryFile, setRetryFile] = useState(null)
  const [error, setError] = useState(null)
  useLayoutEffect(() => () => pending.current?.abort(), [])

  const type = attachment.file_type
  const image = type?.startsWith('image/')
  const expectedType = !image ? 'application/pdf' : ['image/jpeg', 'image/heic', 'image/heif'].includes(type) ? 'image/jpeg' : 'image/png'
  const showShare = useMemo(() => typeof File === 'function' &&
    canShare(new File([' '], names[expectedType], { type: expectedType })), [expectedType])

  const exportFile = async share => {
    if (pending.current) return
    const request = new AbortController()
    pending.current = request
    setBusy(true)
    setError(null)
    setRetryFile(null)
    try {
      const blob = retryFile || (await attachmentApi.downloadClean(attachment.id, request.signal)).data
      if (request.signal.aborted) return
      if (!blob?.size || !Object.hasOwn(names, blob.type)) throw new Error('Invalid attachment response')
      if (!share) {
        saveFile(blob, names[blob.type])
        return
      }
      const file = retryFile || new File([blob], names[blob.type], { type: blob.type, lastModified: 0 })
      if (!canShare(file)) {
        setError('shareFailed')
        return
      }
      // A slow conversion can outlast the browser's user gesture. Keep only
      // this copy for a second tap, which calls share synchronously.
      if (!retryFile && navigator.userActivation?.isActive === false) {
        setRetryFile(file)
        return
      }
      try {
        await navigator.share({ files: [file] })
      } catch (err) {
        if (request.signal.aborted || err.name === 'AbortError') return
        if (!retryFile && err.name === 'NotAllowedError') setRetryFile(file)
        else setError('shareFailed')
      }
    } catch (err) {
      if (!request.signal.aborted) setError(errorLabels[err.response?.status] || 'cleanFailed')
    } finally {
      pending.current = null
      if (!request.signal.aborted) setBusy(false)
    }
  }

  const notice = image ? 'cleanImage' : 'cleanPdf'
  const status = busy ? 'preparing' : retryFile ? 'shareReady' : notice
  return (
    <div className="shrink-0 flex flex-col sm:flex-row items-center gap-2 sm:gap-4 p-3 sm:px-4 border-t border-white/10">
      <p role="status" className={`sm:flex-1 text-center sm:text-left text-xs sm:text-sm ${error ? 'text-amber-300' : 'text-gray-300'}`}>
        {t(`attachments.${error || status}`)}
      </p>
      <div className="flex w-full sm:w-auto gap-2">
        <button type="button" onClick={() => exportFile(false)} disabled={busy}
          className="btn min-h-11 flex-1 sm:flex-auto bg-cyan-400 text-gray-950 hover:bg-cyan-300 focus:ring-cyan-400 focus:ring-offset-gray-950">
          <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>
          </svg>
          {t('common.download')}
        </button>
        {showShare && (
          <button type="button" onClick={() => exportFile(true)} disabled={busy}
            className="btn min-h-11 flex-1 sm:flex-auto bg-gray-800 text-white hover:bg-gray-700 ring-1 ring-inset ring-white/15 focus:ring-cyan-400 focus:ring-offset-gray-950">
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/>
              <path d="m8.6 10.5 6.8-4m-6.8 7 6.8 4"/>
            </svg>
            {t('attachments.shareFile')}
          </button>
        )}
      </div>
    </div>
  )
}
