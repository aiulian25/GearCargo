import { createContext, createElement, useCallback, useContext, useEffect, useState } from 'react'
import { registerPeriodicReminderSync } from '../utils/pwaSync'
import { ACKNOWLEDGEMENT_TIMEOUT_CODE } from '../config/offlineStorage'
import { getBoundIdentity, workerMessage } from '../utils/offlineIdentity'

const initialStatus = { count: 0, pausedCount: 0, legacyCount: 0, available: false, lastSyncTime: null }
const RETRY_INTERVAL_MILLISECONDS = 30000
const REPLAY_ENDED_MESSAGE = 'SYNC_QUEUE_UPDATED'
const SharedSync = createContext(null)

// `active` is false for a consumer that reads the shell's controller: it must not listen or retry itself.
function useSyncController(active = true) {
  const [isOnline, setIsOnline] = useState(navigator.onLine)
  const [status, setStatus] = useState(initialStatus)
  const [isSyncing, setIsSyncing] = useState(false)
  const [syncError, setSyncError] = useState(null)
  const updatePendingCount = useCallback(async () => {
    const identity = getBoundIdentity()
    try {
      const result = await workerMessage('GET_PENDING_SYNC_COUNT', { identity })
      if (identity !== getBoundIdentity()) return
      if (!result) { setStatus(previous => ({ ...previous, available: false })); return }
      setStatus(result)
      if (result.available && !result.count && !result.pausedCount && !result.receiptCount && !result.legacyCount) setSyncError(null)
    } catch (error) {
      if (identity !== getBoundIdentity()) return
      // A count that waits behind a long replay says nothing about the storage: keep what is shown.
      if (error.code === ACKNOWLEDGEMENT_TIMEOUT_CODE) return
      setStatus(previous => ({ ...previous, available: false }))
      setSyncError(error.message)
    }
  }, [])
  const triggerSync = useCallback(async () => {
    // Read current connectivity; online events can precede React's next render.
    if (!navigator.onLine) return false
    const identity = getBoundIdentity()
    let workerStillReplaying = false
    setIsSyncing(true)
    try {
      const result = await workerMessage('FORCE_SYNC', { identity })
      if (identity !== getBoundIdentity()) return false
      if (!result) throw new Error('Reload online to enable offline storage.')
      await updatePendingCount()
      if (identity !== getBoundIdentity()) return false
      if (result.success !== true) throw new Error('Some changes are still waiting. Review unsent changes or try again later.')
      setSyncError(null)
      return true
    } catch (error) {
      // A worker that has not answered in time is still sending; nothing failed to save. Keep
      // showing the sync as running until the worker reports the queue, or the next retry ends.
      workerStillReplaying = error.code === ACKNOWLEDGEMENT_TIMEOUT_CODE
      if (identity === getBoundIdentity() && !workerStillReplaying) setSyncError(error.message)
      return false
    } finally {
      if (identity === getBoundIdentity() && !workerStillReplaying) setIsSyncing(false)
    }
  }, [updatePendingCount])
  useEffect(() => {
    if (!active) return undefined
    const online = () => { setIsOnline(true); triggerSync() }
    const offline = () => setIsOnline(false)
    window.addEventListener('online', online)
    window.addEventListener('offline', offline)
    return () => { window.removeEventListener('online', online); window.removeEventListener('offline', offline) }
  }, [active, triggerSync])
  useEffect(() => {
    if (!active) return undefined
    const message = event => {
      if (['SYNC_SUCCESS', 'SYNC_QUEUED', 'SYNC_QUEUE_UPDATED', 'SYNC_CONFLICT', 'SYNC_COMPLETE', 'OFFLINE_IDENTITY_SUSPENDED'].includes(event.data?.type)) updatePendingCount()
      // The worker sends this when a replay ends, also one whose answer came too late for the page.
      if (event.data?.type === REPLAY_ENDED_MESSAGE) setIsSyncing(false)
    }
    const change = () => {
      setStatus(initialStatus)
      setSyncError(null)
      setIsSyncing(false)
      updatePendingCount()
      if (navigator.onLine && getBoundIdentity()) triggerSync()
    }
    window.addEventListener('offline-identity-changed', change)
    navigator.serviceWorker?.addEventListener('message', message)
    navigator.serviceWorker?.addEventListener('controllerchange', change)
    registerPeriodicReminderSync()
    updatePendingCount()
    // Also retries when connectivity is nominally online but the server was
    // unavailable, including browsers without SyncManager.
    const interval = setInterval(() => { updatePendingCount(); if (navigator.onLine) triggerSync() }, RETRY_INTERVAL_MILLISECONDS)
    return () => {
      clearInterval(interval)
      window.removeEventListener('offline-identity-changed', change)
      navigator.serviceWorker?.removeEventListener('message', message)
      navigator.serviceWorker?.removeEventListener('controllerchange', change)
    }
  }, [active, updatePendingCount, triggerSync])
  const reviewPaused = useCallback(async action => {
    const identity = getBoundIdentity()
    const result = await workerMessage('REVIEW_OFFLINE_QUEUE', { identity, action })
    if (!result) throw new Error('Reload online to review unsent changes.')
    await updatePendingCount()
    if (identity !== getBoundIdentity()) throw new Error('Sign-in changed during review.')
    return result
  }, [updatePendingCount])
  const reviewReceipts = useCallback(async action => {
    const identity = getBoundIdentity()
    const result = await workerMessage('REVIEW_RECEIPTS', { identity, action })
    if (!result) throw new Error('Reload online to review receipt drafts.')
    await updatePendingCount()
    if (identity !== getBoundIdentity()) throw new Error('Sign-in changed during review.')
    return result
  }, [updatePendingCount])
  return { receiptVersion: status.receiptVersion || '', receiptCount: status.receiptCount || 0, reviewReceipts, isOnline, pendingSyncCount: status.count || 0, hasPendingSync: status.count > 0,
    pausedCount: status.pausedCount || 0, legacyCount: status.legacyCount || 0, statusAvailable: status.available,
    lastSyncTime: status.lastSyncTime ? new Date(status.lastSyncTime) : null, isSyncing, syncError,
    triggerSync, updatePendingCount, reviewPaused }
}

/**
 * The one controller of the signed-in shell. The header badge used to own the retries, and the
 * update and development badges replace it, so a waiting draft stayed local for as long as one of
 * them showed; Settings mounted a second controller and sent every signal twice (FIX-056).
 */
export function BackgroundSyncProvider({ children }) {
  return createElement(SharedSync.Provider, { value: useSyncController() }, children)
}

export function useBackgroundSync() {
  const shared = useContext(SharedSync)
  const own = useSyncController(!shared)
  return shared || own
}
export default useBackgroundSync
