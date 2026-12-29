import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useTranslation } from '../../contexts/LanguageContext'
import { getBoundIdentity } from '../../utils/offlineIdentity'
import { receiptSnapshot, subscribeReceiptProgress } from '../../utils/receiptProgress'

const states = { saved: 'saved', syncing: 'syncing', parent: 'saved', action: 'action' }

// Track each operation separately. A success for one receipt must not dismiss
// another receipt's conflict, or imply that a removed file was linked.
function useReceiptProgress(focusOnSave) {
  const [status, setStatus] = useState(null)
  useEffect(() => {
    let drafts = new Map()
    let reading
    let timer
    const publish = linked => {
      if (drafts.size) {
        clearTimeout(timer)
        const values = [...drafts.values()]
        const stage = values.includes('action') ? 'action' : values.includes('syncing') ? 'syncing' : 'saved'
        setStatus({ stage, count: values.filter(value => value === stage).length })
      } else if (linked) {
        clearTimeout(timer)
        setStatus({ stage: 'synced', count: 1 })
        timer = setTimeout(() => setStatus(null), 5000)
      } else {
        setStatus(previous => previous?.stage === 'synced' ? previous : null)
      }
    }
    const read = async () => {
      const identity = getBoundIdentity()
      const changed = new Set()
      reading = changed
      if (!identity) return
      try {
        const snapshot = await receiptSnapshot(identity)
        if (reading !== changed || getBoundIdentity() !== identity) return
        // Preserve events received while opening the database, without losing
        // the rest of an account's backlog on a fast restart.
        for (const id of changed) {
          if (drafts.has(id)) snapshot.set(id, drafts.get(id))
          else snapshot.delete(id)
        }
        drafts = snapshot
        publish(false)
      } catch { /* A read failure is never evidence of a completed link. */ }
      finally { if (reading === changed) reading = null }
    }
    const reset = () => {
      clearTimeout(timer)
      focusOnSave.current = false
      drafts.clear()
      setStatus(null)
      read()
    }
    const unsubscribe = subscribeReceiptProgress(({ stage, id, local }) => {
      // The submitting control disappears on navigation. Give the person
      // who saved a direct route to recovery, even when a backlog exists.
      // Updates from other tabs and automatic retries never move focus.
      if (local && (document.activeElement === document.body || document.activeElement?.closest('form'))) {
        focusOnSave.current = true
      }
      // A late acknowledgement from the page must not overwrite live replay.
      if (!(local && drafts.has(id))) {
        if (stage === 'removed' || stage === 'linked') drafts.delete(id)
        else if (Object.hasOwn(states, stage)) drafts.set(id, states[stage])
        else return
      }
      reading?.add(id)
      publish(stage === 'linked')
    })
    const reconcile = ({ data }) => {
      if (data?.type === 'SYNC_QUEUE_UPDATED') read()
    }
    window.addEventListener('offline-identity-changed', reset)
    navigator.serviceWorker?.addEventListener('message', reconcile)
    navigator.serviceWorker?.addEventListener('controllerchange', read)
    read()
    return () => {
      reading = null
      clearTimeout(timer)
      unsubscribe()
      window.removeEventListener('offline-identity-changed', reset)
      navigator.serviceWorker?.removeEventListener('message', reconcile)
      navigator.serviceWorker?.removeEventListener('controllerchange', read)
    }
  }, [focusOnSave])
  return status
}

const colors = {
  saved: 'bg-sky-50 text-sky-900 dark:bg-sky-950 dark:text-sky-100',
  syncing: 'bg-sky-50 text-sky-900 dark:bg-sky-950 dark:text-sky-100',
  synced: 'bg-emerald-50 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-100',
  action: 'bg-amber-50 text-amber-950 dark:bg-amber-950 dark:text-amber-100',
}

export default function ReceiptProgress() {
  const { t } = useTranslation()
  const focusOnSave = useRef(false)
  const recovery = useRef(null)
  const status = useReceiptProgress(focusOnSave)
  useLayoutEffect(() => {
    if (focusOnSave.current) recovery.current?.focus({ preventScroll: true })
    focusOnSave.current = false
  }, [status])
  const stage = status?.stage
  return <div role="status" aria-live="polite" aria-atomic="true">
    {stage && <div data-receipt-status={stage} className={`flex items-center justify-center gap-x-3 gap-y-1 flex-wrap py-2 px-3 text-sm ${colors[stage]}`}>
      <span>
        {t('pwa.sync.receipts.label')} {status.count > 1 && `(${status.count}) `}·{' '}
        <strong className="font-semibold">{t(`pwa.sync.receipts.progress.${stage}`)}</strong>
      </span>
      {stage !== 'synced' && <Link ref={recovery} to="/settings#offline-changes"
        className="underline underline-offset-2 rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2">
        {t('pwa.sync.syncStatus')}
      </Link>}
    </div>}
  </div>
}
