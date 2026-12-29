import { mutationDb } from '../db/mutationQueue'
import { getBoundIdentity } from './offlineIdentity'
import { sameIdentity } from './offlinePolicy'
import { privateSessionValid } from './privateStorage'
import { receiptResources } from './receiptProtocol'

const localSave = 'receipt-saved-locally'

// The port reply can beat the worker's notification, and older workers only
// send a queue count. The local acknowledgement never means server success.
export function announceReceiptSave(identity, resource, vehicleId, operationId) {
  window.dispatchEvent(new CustomEvent(localSave, { detail: {
    stage: 'saved', id: `${identity.owner_key}:${operationId}`, identity, resource, vehicleId, local: true,
  } }))
}

export function subscribeReceiptProgress(listener) {
  const receive = event => {
    if (event.type === 'message' && event.data?.type !== 'RECEIPT_PROGRESS') return
    const update = event.type === 'message' ? event.data : event.detail
    if (!sameIdentity(getBoundIdentity(), update?.identity)
        || typeof update.id !== 'string' || !update.id.startsWith(`${update.identity.owner_key}:`)
        || !receiptResources.includes(update.resource) || !Number.isSafeInteger(update.vehicleId) || update.vehicleId <= 0) return
    if (['parent', 'linked', 'charge'].includes(update.stage) && !(Number.isSafeInteger(update.parentId) && update.parentId > 0)) return
    listener(update)
  }
  window.addEventListener(localSave, receive)
  navigator.serviceWorker?.addEventListener('message', receive)
  return () => {
    window.removeEventListener(localSave, receive)
    navigator.serviceWorker?.removeEventListener('message', receive)
  }
}

// Only read an owner's status, never export files or bypass online review.
// A quarantined parent no longer has a pending row. Its receipt alone may
// still say waiting_parent, even though replay needs a decision.
export function receiptSnapshot(identity) {
  const { state, receipts, pending } = mutationDb
  return mutationDb.transaction('r', state, receipts, pending, async () => {
    const active = await state.get('active')
    if (!privateSessionValid(active) || !sameIdentity(identity, active.identity)) return new Map()
    const rows = await receipts.where('ownerKey').equals(identity.owner_key).toArray()
    const ids = rows.filter(row => !row.parentId).map(row => row.id)
    const waiting = new Set(ids.length ? await pending.where('id').anyOf(ids).primaryKeys() : [])
    return new Map(rows.map(row => {
      const automatic = row.parentId ? ['pending', 'retry'].includes(row.status) : waiting.has(row.id)
      return [row.id, automatic ? 'saved' : 'action']
    }))
  })
}
