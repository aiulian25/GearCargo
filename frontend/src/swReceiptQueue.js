import { sameIdentity, identityHeaders } from './utils/offlinePolicy'
import { privateSessionValid } from './utils/privateStorage'
import { matchesChargingEntry, mutationOptions } from './utils/mutationProtocol'
import { replayQueuedRequest } from './swSync'

// Keep progress in the worker's delivery order, never in the durable queue.
// An absent/closed client must not turn a committed mutation into a retry.
export function createReceiptProgress({ clients, db }) {
  let tail = Promise.resolve()
  return (stage, draft, scope) => {
    tail = tail.then(async () => {
      const row = typeof draft === 'string' ? await db.receipts.get(draft) : draft
      if (!row || (stage === 'parent' && !row.parentId)) return
      const identity = scope?.identity ?? row.identity
      const revision = scope?.revision ?? row.bindingRevision
      if (!revision || row.ownerKey !== identity?.owner_key) return
      const windows = await clients.matchAll({ type: 'window' })
      if (!windows.length) return
      const [state, ...bindings] = await db.state.bulkGet(['active', ...windows.map(client => `private-client:${client.id}`)])
      if (!privateSessionValid(state) || state.revision !== revision || !sameIdentity(identity, state.identity)) return
      // Only share routing information with tabs bound to this session. In
      // particular, never forward a Blob, name, server error or operation body.
      const { id, resource, vehicleId, parentId } = row
      const { owner_id, owner_key, generation } = identity
      const message = { type: 'RECEIPT_PROGRESS', stage, id, resource, vehicleId, parentId,
        identity: { owner_id, owner_key, generation } }
      windows.forEach((client, index) => {
        if (bindings[index]?.revision === revision) {
          try { client.postMessage(message) } catch { /* another tab may still be listening */ }
        }
      })
    }).catch(() => { /* progress is best-effort, the durable draft is authoritative */ })
    return tail
  }
}

// The message event keeps this promise alive across navigation. Only the
// transaction decides the reply. Registration and replay can fail separately.
export async function commitReceiptExpense({ accountQueue, request, receipt, state, port, online, scheduleSync, notifyClients, notifyReceipt }) {
  if (!(await accountQueue.enqueueReceipt(request, receipt, state.revision))) {
    throw new Error('This expense and receipt could not be saved on this device.')
  }
  port?.postMessage({ success: true, handlesReplay: true })
  await Promise.allSettled([
    notifyReceipt?.('saved', `${state.identity.owner_key}:${request.headers.get('Idempotency-Key')}`, state),
    scheduleSync(),
    notifyClients({ type: 'SYNC_QUEUED' }),
    // Background Sync is optional and may be delayed even when available.
    online && accountQueue.replay(state.identity),
  ])
}

// The server's side of FIX-264: its answer when a parent is not the acknowledged one, and how it
// says that it checks at all.
const PARENT_CHANGED_CODE = 'RECEIPT_PARENT_CHANGED'
const PARENT_CHECK_FIELD = 'link_checks_parent_revision'

// Runs under the same worker/IDB lock as parent replay. Neither upload nor link
// removes the Blob until the final link is acknowledged by the server.
export function createReceiptQueue({ store, getState, getIdentity, fetchFn, origin, notifyReceipt, now = Date.now }) {
  const patch = async (row, changes) => {
    const next = { ...row, ...changes, version: crypto.randomUUID() }
    await store.save(next, row.version)
    Object.assign(row, next)
    if (changes.status) {
      const canReplay = ['pending', 'retry'].includes(changes.status)
      await notifyReceipt?.(canReplay ? 'saved' : 'action', row)
    }
  }
  const request = (row, path, method, body, key, revision) => new Request(new URL(path, origin), {
    method, body, credentials: 'same-origin', cache: 'no-store',
    headers: { ...identityHeaders(row.identity), ...(key ? mutationOptions(revision, key).headers : {}),
      ...(typeof body === 'string' ? { 'Content-Type': 'application/json' } : {}) },
  })
  async function outcome(row, req, response) {
    const result = await replayQueuedRequest({ request: req }, { fetchFn: response ? async () => response : fetchFn, now })
    if (result.status === 'success') {
      if (!result.data) throw new Error('Missing receipt confirmation')
      return result.data
    }
    // A charging link is a guarded edit of the charge, not of the attachment.
    // Never substitute the charge's current revision for a file revision.
    if (row.resource === 'charging' && req.method === 'PUT' && result.error.code === 'RECEIPT_PARENT_MISMATCH'
        && row.uploadFilename) {
      // OCR may have advanced this upload's revision. On explicit retry,
      // re-read the same unlinked file, retaining the original charge guard.
      await patch(row, { status: 'mutation_conflict', error: result.error })
    } else if (result.error.code === PARENT_CHANGED_CODE) {
      // The parent was edited or replaced since it was acknowledged. Keep the file and ask.
      await patch(row, { status: 'parent_conflict', error: result.error })
    } else if (row.resource === 'charging' && req.method === 'PUT' &&
        (result.status === 'mutation_conflict' || result.error.httpStatus === 404)) {
      await patch(row, { status: 'parent_conflict', error: result.error })
    } else {
      await patch(row, { status: result.status, error: result.error, retryAt: result.retryAt || 0, current: result.current || null })
    }
    return null
  }
  return {
    replay: async deadline => {
      for (const row of await store.list()) {
        if (now() >= deadline) break
        if (!row.parentId) {
          if (row.status !== 'parent_missing' && !(await store.parentExists(row.id))) await patch(row, { status: 'parent_missing' })
          continue
        }
        if (!['pending', 'retry'].includes(row.status) || row.retryAt > now()) continue
        const state = await getState()
        if (!sameIdentity(row.identity, state.identity) || row.bindingRevision !== state.revision) {
          await patch(row, { status: 'identity_changed' }); continue
        }
        if (now() - (row.reviewedAt || row.createdAt) > 86400000) {
          await patch(row, { status: 'retention_expired' }); continue
        }
        try {
          await notifyReceipt?.('syncing', row)
          if (!sameIdentity(row.identity, await getIdentity()) || (await getState()).revision !== state.revision) {
            await patch(row, { status: 'sign_in_required' }); continue
          }
          const charging = row.resource === 'charging'
          // A draft queued before revisions were recorded has no proof of its parent: a person reviews it.
          if (!Number.isSafeInteger(row.parentRevision) || row.parentRevision < 1) {
            await patch(row, { status: 'parent_conflict' }); continue
          }
          if (!row.attachmentId) {
            const form = new FormData()
            form.append('file', row.blob, row.name)
            form.append('vehicle_id', String(row.vehicleId))
            if (charging) form.append('category', 'receipt')
            const uploaded = await outcome(row, request(row, '/api/attachments', 'POST', form, row.uploadKey))
            if (!uploaded) continue
            const id = uploaded.attachment?.id
            if (!Number.isSafeInteger(id) || id < 1) throw new Error('Missing upload result')
            if (charging && uploaded.attachment.vehicle_id !== row.vehicleId) {
              await patch(row, { status: 'parent_conflict' }); continue
            }
            await patch(row, { attachmentId: id, ...(charging && { uploadFilename: uploaded.attachment.filename }) })
          }
          // The budget is for starting requests, and one receipt has up to three of them. Each
          // finished stage is already saved on the draft, so stopping here loses nothing: the
          // draft stays ready and the next replay continues from this stage (FIX-268).
          if (now() >= deadline) break
          if (!row.linkRevision || (!charging && !row.parentChecked)) {
            const response = await fetchFn(request(row, `/api/attachments/${row.attachmentId}`, 'GET'))
            if (!response.ok) { await outcome(row, request(row, `/api/attachments/${row.attachmentId}`, 'GET'), response); continue }
            const attachment = await response.json()
            if (charging && (attachment.id !== row.attachmentId || attachment.expense_link !== null ||
                attachment.entry_id != null || (!attachment.is_image && !attachment.is_pdf) ||
                (row.blob && (!row.uploadFilename || attachment.filename !== row.uploadFilename || attachment.category !== 'receipt')))) {
              await patch(row, { status: 'parent_conflict' }); continue
            }
            if (attachment.vehicle_id !== row.vehicleId || (attachment.entry_id && (row.resource === 'insurance' || attachment.entry_id !== row.parentId))) {
              await patch(row, { status: 'parent_conflict' }); continue
            }
            if (!Number.isSafeInteger(attachment.revision) || attachment.revision < 1) throw new Error('Missing attachment revision')
            // A server that does not check the parent's revision would link to whatever has that number now.
            if (!charging && attachment[PARENT_CHECK_FIELD] !== true) {
              await patch(row, { status: 'parent_conflict' }); continue
            }
            await patch(row, { linkRevision: attachment.revision, parentChecked: true })
          }
          if (now() >= deadline) break
          if ((await getState()).revision !== state.revision) { await patch(row, { status: 'identity_changed' }); continue }
          if (charging) {
            const target = { vehicleId: row.vehicleId, id: row.parentId }
            const path = `/api/vehicles/${row.vehicleId}/charging/${row.parentId}`
            const body = JSON.stringify({ vehicle_id: row.vehicleId, receipt_attachment_id: row.attachmentId, receipt_revision: row.linkRevision })
            const result = await outcome(row, request(row, path, 'PUT', body, row.linkKey, row.parentRevision))
            if (!result) continue
            if (!matchesChargingEntry(target, result.entry) || !result.entry.attachments?.some(file =>
              file.id === row.attachmentId && file.vehicle_id === row.vehicleId && file.entry_id === row.parentId)) {
              await patch(row, { status: 'parent_conflict' }); continue
            }
            await store.complete(row)
            await notifyReceipt?.('linked', row)
            continue
          }
          const payload = {
            ...(row.resource === 'insurance'
              ? { insurance_id: row.parentId, category: 'insurance_document' }
              : { entry_id: row.parentId, category: 'receipt' }),
            parent_revision: row.parentRevision,
          }
          const linked = await outcome(row, request(row, `/api/attachments/${row.attachmentId}`, 'PUT', JSON.stringify(payload), row.linkKey, row.linkRevision))
          if (linked) {
            const attachment = linked.attachment
            const parentMatches = row.resource === 'insurance' ? linked.insurance_id === row.parentId : attachment?.entry_id === row.parentId
            if (attachment?.id !== row.attachmentId || attachment.vehicle_id !== row.vehicleId || !parentMatches) {
              await patch(row, { status: 'parent_conflict' })
            } else {
              await store.complete(row)
              await notifyReceipt?.('linked', row)
            }
          }
        } catch {
          await patch(row, { status: 'retry', retryAt: now() + 30000, error: { code: 'NETWORK' } })
        }
      }
    },
    review: async (identity, action) => {
      const rows = (await store.list()).filter(row => row.ownerKey === identity.owner_key)
      if (action.type === 'list') return { entries: rows.map(({ blob, identity: _identity, bindingRevision: _revision, uploadKey: _upload, uploadFilename: _filename, linkKey: _link, ...row }) => ({ ...row, hasFile: !!blob })) }
      const row = rows.find(row => row.id === action.id && row.version === action.version)
      if (!row) throw new Error('This receipt changed. Refresh the list.')
      if (action.type === 'download') {
        if (!row.blob) throw new Error('This receipt was already uploaded. Open it from vehicle documents.')
        return { blob: row.blob, name: row.name }
      }
      if (action.type === 'remove') {
        if (row.reviewed && await store.parentExists(row.id)) throw new Error('Discard this reviewed receipt with its expense.')
        const state = await getState()
        if (!sameIdentity(identity, state.identity)) throw new Error('Sign-in changed during review.')
        await store.remove(row)
        await notifyReceipt?.('removed', row, state)
        return { success: true }
      }
      if (action.type !== 'retry' || !row.parentId || ['parent_missing', 'parent_conflict'].includes(row.status)) throw new Error('Resolve the expense or parent conflict before retrying this receipt.')
      const state = await getState()
      if (!sameIdentity(identity, state.identity) || !sameIdentity(identity, await getIdentity())) throw new Error('Sign in to the original account before retrying.')
      if (row.status === 'sign_in_required' && sameIdentity(row.identity, identity)) throw new Error('Sign in again to the original account before retrying.')
      const changes = { identity, bindingRevision: state.revision, status: 'pending', retryAt: 0, reviewedAt: now(), error: null }
      if (row.status === 'mutation_conflict' && row.resource === 'charging') {
        if (!row.uploadFilename || row.error?.code !== 'RECEIPT_PARENT_MISMATCH') throw new Error('Review the charge and document before linking.')
        changes.linkRevision = null
        changes.linkKey = crypto.randomUUID()
      } else if (row.status === 'mutation_conflict') {
        if (row.error?.code !== 'REVISION_CONFLICT' || !Number.isSafeInteger(row.current?.revision)
            || row.current.vehicle_id !== row.vehicleId || (row.current.entry_id && row.current.entry_id !== row.parentId)) {
          throw new Error('This attachment has another parent or an unknown conflict. Download or remove the local draft and review vehicle documents.')
        }
        changes.linkRevision = row.current.revision
        changes.linkKey = crypto.randomUUID()
      }
      if ((await getState()).revision !== state.revision) throw new Error('Sign-in changed during review.')
      await patch(row, changes)
      return { success: true }
    },
  }
}
