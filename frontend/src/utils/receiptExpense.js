import { getBoundIdentity, requireCurrentIdentity, workerMessage } from './offlineIdentity'
import { receiptUploadKey } from './receiptProtocol'
import { announceReceiptSave } from './receiptProgress'

// The worker commits parent JSON and the receipt Blob in one local transaction
// before either request is sent. Navigation is safe only after this reply.
export async function saveExpenseWithReceipt({ resource, editId, payload, config, file, attachmentId }) {
  const identity = config._offlineIdentity || config._receiptIdentity || getBoundIdentity()
  await requireCurrentIdentity(identity)
  const collection = resource === 'charging' ? `/api/vehicles/${payload.vehicle_id}/charging` : `/api/${resource}`
  const saved = await workerMessage('SAVE_RECEIPT_EXPENSE', { identity, online: navigator.onLine,
    parent: { path: editId ? `${collection}/${editId}` : collection, method: editId ? 'PUT' : 'POST', payload, headers: config.headers },
    receipt: { blob: file || null, name: file?.name, uploadKey: file ? receiptUploadKey(file) : null, attachmentId },
  })
  if (saved?.success !== true) throw new Error('Reload online to enable receipt storage before saving this expense.')
  announceReceiptSave(identity, resource, payload.vehicle_id, config.headers['Idempotency-Key'])
  // A page can be updated before its controlling worker. Older workers only
  // register Background Sync, so keep their foreground fallback nonblocking.
  if (!saved.handlesReplay && navigator.onLine) {
    void workerMessage('FORCE_SYNC', { identity }).catch(() => {})
  }
  return { receiptPending: true }
}
