import { useTranslation } from '../../contexts/LanguageContext'
import { ocrLabel } from '../../utils/ocrStatus'

function message(scan, t, banner) {
  switch (scan?.status) {
    case 'ready': return t('ocrQueue.complete')
    case 'empty': return t('attachments.ocrEmpty')
    case 'retrying': return t('attachments.ocrRetrying')
    case 'paused': return t('ocrQueue.paused')
    case 'error': return t('ocrQueue.readError')
    case 'failed':
    case 'unavailable':
      return banner ? `${t('ocrQueue.saved')} ${ocrLabel(scan, t)}. ${t('ocrQueue.retryDocuments')}` : ocrLabel(scan, t)
    case 'processing': return ocrLabel(scan, t)
    default: return t('ocrQueue.checking')
  }
}

export default function ReceiptScanStatus({ scan, actOnScan, banner = false }) {
  const { t } = useTranslation()
  const check = scan?.status === 'paused' || scan?.status === 'error'
  const warning = scan?.status === 'error' || ['failed', 'unavailable'].includes(scan?.status)
  const busy = !scan || ['checking', 'retrying', 'processing'].includes(scan.status)
  return (
    <div className={`flex flex-wrap items-center gap-2 text-sm ${banner
      ? 'mt-3 rounded-xl border border-(--color-border) bg-(--color-bg-tertiary) px-3 py-2 text-(--color-text-primary)'
      : 'text-gray-200'}`}>
      {busy && <span aria-hidden="true" className="size-4 rounded-full border-2 border-current border-t-transparent motion-safe:animate-spin" />}
      <div className="flex-1 min-w-32" role={warning || scan?.retryError ? 'alert' : 'status'} aria-atomic="true">
        <p>{message(scan, t, banner)}</p>
        {scan?.retryError && <p>{t(scan.retryError)}</p>}
      </div>
      {(check || scan?.canRetry) && (
        <button type="button" onClick={actOnScan}
          className={`min-h-11 rounded-lg px-3 font-medium underline underline-offset-4 touch-manipulation focus-visible:outline-2 focus-visible:outline-offset-2 ${banner ? 'text-(--color-text-primary)' : 'text-cyan-300'}`}>
          {t(check ? 'ocrQueue.check' : 'attachments.ocrRetry')}
        </button>
      )}
    </div>
  )
}
