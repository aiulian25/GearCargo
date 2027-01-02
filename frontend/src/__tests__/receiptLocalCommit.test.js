// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { discardEntries, durableQueue, mutationDb, restoreEntry, resumeEntry } from '../db/mutationQueue'
import { receiptStore } from '../db/receiptDrafts'
import { createAccountQueue } from '../swAccountQueue'
import { createReceiptQueue } from '../swReceiptQueue'
import { identityHeaders } from '../utils/offlinePolicy'
import { mutationOptions } from '../utils/mutationProtocol'

const origin = 'https://gearcargo.example'
const identity = { owner_id: 1, owner_key: 'a'.repeat(64), generation: '1'.repeat(64) }
const state = { identity, revision: 'bound' }
const key = 'fuel-operation-001'
const id = `${identity.owner_key}:${key}`
const uploaded = { attachmentId: 4 }

function request(operation = key, fields = {}, resource = 'fuel') {
  return new Request(origin + '/api/' + resource, {
    method: 'POST', body: JSON.stringify({ vehicle_id: 2, ...fields }),
    headers: { 'Content-Type': 'application/json', ...mutationOptions(null, operation).headers, ...identityHeaders(identity) },
  })
}

// Control the point after both writes when IndexedDB can still abort. Real
// IndexedDB persistence, browser restart and quota are covered by receiptRecovery.
function harness() {
  const queue = durableQueue(origin)
  const store = {
    getState: async () => state, withLock: vi.fn(work => work()),
    count: async () => 0, lastCommit: async () => null,
  }
  const fetchFn = vi.fn()
  const notifyClients = vi.fn()
  const notifyReceipt = vi.fn()
  const manager = createAccountQueue({ queue, store, origin, getIdentity: async () => identity, fetchFn, notifyClients, notifyReceipt })
  vi.spyOn(mutationDb.state, 'get').mockResolvedValue(state)
  vi.spyOn(mutationDb.state, 'put').mockResolvedValue('committed')
  vi.spyOn(mutationDb.quarantine, 'get').mockResolvedValue(undefined)
  vi.spyOn(mutationDb.quarantine, 'delete').mockResolvedValue(undefined)
  vi.spyOn(mutationDb.pending, 'get').mockResolvedValue(undefined)
  vi.spyOn(mutationDb.pending, 'put').mockResolvedValue(id)
  vi.spyOn(mutationDb.pending, 'delete').mockResolvedValue(undefined)
  vi.spyOn(mutationDb.receipts, 'get').mockResolvedValue(undefined)
  vi.spyOn(mutationDb.receipts, 'add').mockResolvedValue(id)
  vi.spyOn(mutationDb.receipts, 'update').mockResolvedValue(1)
  vi.spyOn(mutationDb.receipts, 'delete').mockResolvedValue(undefined)
  vi.spyOn(mutationDb.receipts, 'toArray').mockResolvedValue([])
  vi.spyOn(mutationDb, 'transaction').mockImplementation((...args) => args.at(-1)())
  const save = (receipt = uploaded, revision = state.revision) => manager.enqueueReceipt(request(), receipt, revision)
  return { queue, store, fetchFn, notifyClients, notifyReceipt, manager, save }
}

afterEach(() => vi.restoreAllMocks())

it('commits a receipt while replay holds the lease and an older network write is unresolved', async () => {
  const { queue, store, fetchFn, notifyClients, manager, save } = harness()
  const blocked = Promise.withResolvers()
  const started = Promise.withResolvers()
  const older = { request: request('another-operation-01'), timestamp: Date.now(), metadata: { ...state, version: 3 } }
  queue.getAll = vi.fn().mockResolvedValueOnce([older]).mockResolvedValueOnce([older]).mockResolvedValue([])
  queue.complete = vi.fn()
  // The older write is listed without a stored row here; its attempt is taken as claimed.
  queue.claim = vi.fn(async () => 'attempt')
  fetchFn.mockImplementation(() => { started.resolve(); return blocked.promise })
  const replay = manager.replay(identity)
  await started.promise
  try {
    const blob = new Blob(['%PDF-receipt'])
    expect(await save({ blob, name: 'fuel.pdf', uploadKey: 'upload-operation-01' })).toBe(true)
    expect(store.withLock).toHaveBeenCalledTimes(1)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(notifyClients).not.toHaveBeenCalled()
    expect(mutationDb.transaction).toHaveBeenCalledExactlyOnceWith('rw', mutationDb.pending, mutationDb.quarantine,
      mutationDb.state, mutationDb.receipts, expect.any(Function))
    expect(mutationDb.receipts.add).toHaveBeenCalledWith(expect.objectContaining({ id, blob, vehicleId: 2 }))
    expect(mutationDb.pending.put).toHaveBeenCalledWith(expect.objectContaining({
      id, path: '/api/fuel', metadata: expect.objectContaining({ ...state, operationId: key }),
    }))
  } finally {
    blocked.resolve(Response.json({}))
    await replay
  }
})

it('waits for transaction completion after staging both writes and propagates a late abort', async () => {
  const { save } = harness()
  const staged = Promise.withResolvers()
  const commit = Promise.withResolvers()
  mutationDb.transaction.mockImplementation(async (...args) => {
    await args.at(-1)()
    staged.resolve()
    await commit.promise
  })
  const acknowledged = vi.fn()
  const saving = save().then(acknowledged)
  await staged.promise
  expect(mutationDb.receipts.add).toHaveBeenCalledWith(expect.objectContaining({ id, attachmentId: 4, blob: null }))
  expect(mutationDb.pending.put).toHaveBeenCalledOnce()
  expect(acknowledged).not.toHaveBeenCalled()
  commit.reject(new Error('Quota exceeded'))
  await expect(saving).rejects.toThrow('Quota exceeded')
  expect(acknowledged).not.toHaveBeenCalled()
})

it('rejects missing receipts and stale bindings before a parent can be written', async () => {
  const { save } = harness()
  expect(await save(null)).toBe(false)
  await expect(save({})).rejects.toThrow('Select a receipt')
  expect(await save(uploaded, 'previous')).toBe(false)
  mutationDb.state.get.mockResolvedValue({ revision: 'signed-out', identity: null })
  await expect(save()).rejects.toThrow('Sign-in changed')
  expect(mutationDb.pending.put).not.toHaveBeenCalled()
  expect(mutationDb.receipts.add).not.toHaveBeenCalled()
})

it('retains retry state for a matching pair and never rewrites a changed or completed draft', async () => {
  const { save } = harness()
  await save()
  const parent = mutationDb.pending.put.mock.calls[0][0]
  parent.metadata.retryAt = Date.now() + 30000
  mutationDb.pending.get.mockResolvedValue(parent)
  const receipt = mutationDb.receipts.add.mock.calls[0][0]
  mutationDb.receipts.get.mockResolvedValue(receipt)
  expect(await save()).toBe(true)
  await expect(save({ attachmentId: 5 })).rejects.toThrow('different receipt')
  mutationDb.pending.get.mockResolvedValue(undefined)
  mutationDb.receipts.get.mockResolvedValue({ ...receipt, status: 'pending', parentId: 12 })
  await expect(save()).rejects.toThrow('draft has changed')
  expect(mutationDb.pending.put).toHaveBeenCalledOnce()
  expect(mutationDb.receipts.add).toHaveBeenCalledOnce()
})

const reviewed = { receipt_attachment_id: 4, receipt_revision: 7, total_cost: 70.07, liters: 41.24, currency: 'EUR', date: '2026-05-20' }
const link = { id: 4, entry_id: 25, vehicle_id: 2 }
const response = attachments => ({ data: { entry: { id: 25, revision: 9, vehicle_id: 2, attachments } } })

const invoice = { receipt_attachment_id: 4, receipt_revision: 7, total_cost: 120, service_types: ['oil_change'], currency: 'EUR', date: '2026-04-24' }
const repair = {
  receipt_attachment_id: 4, receipt_revision: 7, total_cost: 120, repair_types: ['brakes'], currency: 'EUR',
  date: '2026-04-24', description: 'Replace front pads', parts_cost: 37.5, labor_cost: 62.5,
}

const parking = {
  receipt_attachment_id: 4, receipt_revision: 7, amount: 12.5, parking_type: 'street', currency: 'EUR',
  date: '2026-04-24', location: 'Finch Quay', recurring: false,
}

const tax = {
  receipt_attachment_id: 4, receipt_revision: 7, amount: 12.5, tax_type: 'road_tax', currency: 'EUR',
  date: '2026-04-24', description: 'Vehicle licence', valid_until: '2027-04-24', recurring: false,
}

const insurance = {
  receipt_attachment_id: 4, receipt_revision: 7, provider: 'Finch Cover', premium: 12.5, currency: 'EUR',
  policy_type: 'comprehensive', payment_frequency: 'monthly', start_date: '2026-04-24', end_date: '2027-04-23',
}
const policy = { id: 25, revision: 9, vehicle_id: 2, document_attachment_id: 4, attachments: [{ ...link, entry_id: null }] }

const consumable = {
  receipt_attachment_id: 4, receipt_revision: 7, consumable_type: 'wipers', description: 'Front blades',
  date: '2026-04-24', quantity: 2, amount: 19.5, currency: 'EUR',
}

async function stageReviewed(resource = 'fuel', fields = reviewed) {
  const { queue, manager, fetchFn, notifyReceipt } = harness()
  const persist = operation => manager.enqueueReceipt(request(operation, fields, resource), uploaded, state.revision)
  expect(await persist(key)).toBe(true)
  const parent = mutationDb.pending.put.mock.calls[0][0]
  const receipt = mutationDb.receipts.add.mock.calls[0][0]
  // Replay marks the stored row with its attempt and reads it back, so the row kept here follows each write.
  let stored = parent
  mutationDb.pending.put.mockImplementation(async row => { stored = row; return row.id })
  mutationDb.pending.get.mockImplementation(async lookup => lookup === id ? stored : undefined)
  mutationDb.receipts.get.mockImplementation(async lookup => lookup === id ? receipt : undefined)
  mutationDb.receipts.toArray.mockResolvedValue([receipt])
  return { persist, queue, parent, receipt, manager, fetchFn, notifyReceipt }
}

it.each([
  ['missing ID', { receipt_attachment_id: undefined }],
  ['missing revision', { receipt_revision: undefined }],
  ['nonpositive revision', { receipt_revision: 0 }],
  ['fractional revision', { receipt_revision: 1.5 }],
  ['different document', { receipt_attachment_id: 5 }],
  ['new upload', {}, { ...uploaded, blob: new Blob(['new file']), name: 'new.pdf', uploadKey: 'upload-operation-01' }],
])('rejects a malformed reviewed fuel draft before writing either row (%s)', async (_, patch, info = uploaded) => {
  const { manager } = harness()
  await expect(manager.enqueueReceipt(request(key, { ...reviewed, ...patch }), info, state.revision)).rejects.toThrow('Invalid reviewed receipt reference')
  expect(mutationDb.pending.put).not.toHaveBeenCalled()
  expect(mutationDb.receipts.add).not.toHaveBeenCalled()
})

it('accepts a retry of the same reviewed intent and rejects another intent for the same pending file', async () => {
  const { persist, receipt } = await stageReviewed()
  expect(receipt).toMatchObject({ id, ownerKey: identity.owner_key, reviewed: true, attachmentId: 4, blob: null })
  expect(await persist(key)).toBe(true)
  await expect(persist('second-fuel-operation')).rejects.toThrow('RECEIPT_ALREADY_QUEUED')
  expect(mutationDb.pending.put).toHaveBeenCalledOnce()
  expect(mutationDb.receipts.add).toHaveBeenCalledOnce()
})

it('prevents a reviewed fuel expense from claiming the same invoice as a pending service', async () => {
  const { manager, parent } = await stageReviewed('services', invoice)
  expect(parent.path).toBe('/api/services')
  await expect(manager.enqueueReceipt(request('second-fuel-operation', reviewed), uploaded, state.revision))
    .rejects.toThrow('RECEIPT_ALREADY_QUEUED')
  expect(mutationDb.pending.put).toHaveBeenCalledOnce()
  expect(mutationDb.receipts.add).toHaveBeenCalledOnce()
})

it.each([
  ['services', invoice, 'repairs', repair], ['repairs', repair, 'services', invoice],
  ['parking', parking, 'repairs', repair],
  ['taxes', tax, 'parking', parking],
  ['insurance', insurance, 'taxes', tax],
  ['consumables', consumable, 'services', invoice],
])('prevents a pending %s document being queued in another category', async (resource, fields, other, payload) => {
  const { manager, persist } = await stageReviewed(resource, fields)
  expect(await persist(key)).toBe(true)
  await expect(manager.enqueueReceipt(request('other-reviewed-expense', payload, other), uploaded, state.revision))
    .rejects.toThrow('RECEIPT_ALREADY_QUEUED')
  expect(mutationDb.pending.put).toHaveBeenCalledOnce()
  expect(mutationDb.receipts.add).toHaveBeenCalledOnce()
})

it('rejects a reviewed receipt for a resource outside the supported expense types', async () => {
  const { manager } = harness()
  await expect(manager.enqueueReceipt(request(key, invoice, 'reminders'), uploaded, state.revision))
    .rejects.toThrow('Unsupported receipt parent')
  expect(mutationDb.pending.put).not.toHaveBeenCalled()
  expect(mutationDb.receipts.add).not.toHaveBeenCalled()
})

it('checks a pending attachment within its owner, independently of another account', async () => {
  const { manager } = harness()
  mutationDb.receipts.toArray.mockResolvedValue([{
    ownerKey: 'e'.repeat(64), attachmentId: 4, reviewed: true, size: 0, status: 'waiting_parent',
  }])
  expect(await manager.enqueueReceipt(request(key, reviewed), uploaded, state.revision)).toBe(true)
  expect(mutationDb.receipts.add).toHaveBeenCalledOnce()
})

it('finishes both rows together on a verified server-side link without scheduling a second link', async () => {
  const { queue, parent } = await stageReviewed()
  const linked = await queue.complete(restoreEntry(parent, origin), response([link]))
  expect(linked).toMatchObject({ id, parentId: 25, attachmentId: 4, vehicleId: 2 })
  expect(mutationDb.pending.delete).toHaveBeenCalledExactlyOnceWith(id)
  expect(mutationDb.receipts.delete).toHaveBeenCalledExactlyOnceWith(id)
  expect(mutationDb.receipts.update).not.toHaveBeenCalled()
  expect(mutationDb.state.put).toHaveBeenCalledWith(expect.objectContaining({ key: `committed:${identity.owner_key}` }))
})

it.each([
  ['fuel', reviewed], ['services', invoice], ['repairs', repair], ['parking', parking], ['taxes', tax], ['insurance', insurance],
  ['consumables', consumable],
])('publishes both %s confirmation stages after a lost response and replay', async (resource, fields) => {
  const { manager, queue, parent, fetchFn, notifyReceipt } = await stageReviewed(resource, fields)
  const entry = restoreEntry(parent, origin)
  queue.getAll = vi.fn().mockResolvedValue([entry])
  fetchFn.mockRejectedValueOnce(new Error('Connection dropped after commit'))
    .mockResolvedValueOnce(Response.json(resource === 'insurance' ? { policy } : response([link]).data))
  expect((await manager.replay(identity)).committedCount).toBe(0)
  expect(mutationDb.receipts.delete).not.toHaveBeenCalled()
  expect(mutationDb.pending.delete).not.toHaveBeenCalled()
  const [retry] = mutationDb.pending.put.mock.lastCall
  expect(retry.metadata.retryAt).toBeGreaterThan(Date.now())
  expect(notifyReceipt.mock.calls.map(([stage]) => stage)).toEqual(['syncing', 'saved'])
  const next = restoreEntry(retry, origin)
  next.metadata.retryAt = Date.now() - 1
  queue.getAll.mockResolvedValueOnce([next]).mockResolvedValueOnce([next]).mockResolvedValue([])
  expect((await manager.replay(identity)).committedCount).toBe(1)
  expect(fetchFn.mock.calls.map(([req]) => [req.method, req.url, req.headers.get('Idempotency-Key')]))
    .toEqual(Array(2).fill(['POST', origin + '/api/' + resource, key]))
  expect(notifyReceipt.mock.calls.slice(-2)).toEqual(['parent', 'linked'].map(stage => [
    stage, expect.objectContaining({ id, attachmentId: 4, parentId: 25 }), expect.objectContaining(state),
  ]))
  expect(mutationDb.pending.delete).toHaveBeenCalledOnce()
  expect(mutationDb.receipts.delete).toHaveBeenCalledOnce()
})

it.each([
  ['expense with the same ID', response([link]).data],
  ['expense link on document', { policy: { ...policy, attachments: [link] } }],
  ['missing parent detail', { policy: { ...policy, attachments: [{ id: 4, vehicle_id: 2 }] } }],
  ['wrong document', { policy: { ...policy, document_attachment_id: 7 } }],
  ['wrong vehicle', { policy: { ...policy, attachments: [{ ...link, vehicle_id: 3, entry_id: null }] } }],
  ['missing attachment', { policy: { ...policy, attachments: [] } }],
])('keeps the policy and document pending for an invalid acknowledgement (%s)', async (_, data) => {
  const { queue, parent } = await stageReviewed('insurance', insurance)
  await expect(queue.complete(restoreEntry(parent, origin), { data })).rejects.toThrow('could not be verified')
  expect(mutationDb.pending.delete).not.toHaveBeenCalled()
  expect(mutationDb.receipts.delete).not.toHaveBeenCalled()
})

it.each([
  ['missing list', undefined], ['empty list', []],
  ['wrong attachment', [{ ...link, id: 5 }]],
  ['wrong parent', [{ ...link, entry_id: 26 }]],
  ['wrong vehicle', [{ ...link, vehicle_id: 3 }]],
  ['split evidence', [{ ...link, entry_id: null }, { ...link, id: 5 }]],
])('keeps both reviewed rows retryable on an incomplete server acknowledgement (%s)', async (_, attachments) => {
  const { queue, parent } = await stageReviewed()
  await expect(queue.complete(restoreEntry(parent, origin), response(attachments))).rejects.toThrow('link could not be verified')
  expect(mutationDb.pending.delete).not.toHaveBeenCalled()
  expect(mutationDb.receipts.delete).not.toHaveBeenCalled()
  expect(mutationDb.receipts.update).not.toHaveBeenCalled()
  expect(mutationDb.state.put).not.toHaveBeenCalled()
})

async function repairReviewed(patch) {
  const { parent } = await stageReviewed()
  const row = { ...parent, reason: 'validation_failed', version: 'reviewed-version' }
  mutationDb.pending.put.mockClear()
  mutationDb.pending.get.mockResolvedValue(undefined)
  mutationDb.quarantine.get.mockResolvedValue(row)
  const operationId = 'repaired-fuel-operation'
  return resumeEntry(row, {
    metadata: { ...parent.metadata, operationId }, request: request(operationId, { ...reviewed, ...patch }),
  }, state.revision)
}

it.each([
  { receipt_attachment_id: 5 }, { receipt_revision: 8 },
  { receipt_attachment_id: undefined }, { receipt_revision: undefined },
])('keeps the reviewed document and revision fixed during repair (%j)', async patch => {
  await expect(repairReviewed(patch)).rejects.toThrow('different receipt')
  expect(mutationDb.pending.put).not.toHaveBeenCalled()
  expect(mutationDb.quarantine.delete).not.toHaveBeenCalled()
})

it('permits an explicit amount correction during repair with the original document and revision', async () => {
  await repairReviewed({ total_cost: 70.06 })
  const [row] = mutationDb.pending.put.mock.calls[0]
  expect(JSON.parse(row.body)).toMatchObject({ ...reviewed, total_cost: 70.06 })
  expect(mutationDb.quarantine.delete).toHaveBeenCalledWith(id)
})

it('discards the reviewed link with a quarantined parent while preserving recoverable upload blobs', async () => {
  harness()
  const ids = [id, 'original', 'ordinary', 'unpaired']
  vi.spyOn(mutationDb.receipts, 'bulkGet').mockResolvedValue([
    { id, reviewed: true, attachmentId: 4, blob: null },
    { id: 'original', blob: new Blob(['original.pdf']) },
    { id: 'ordinary', attachmentId: 7, reviewed: false },
    undefined,
  ])
  vi.spyOn(mutationDb.receipts, 'bulkDelete').mockResolvedValue(undefined)
  vi.spyOn(mutationDb.quarantine, 'bulkDelete').mockResolvedValue(undefined)
  await discardEntries(ids)
  expect(mutationDb.transaction).toHaveBeenCalledExactlyOnceWith('rw', mutationDb.quarantine, mutationDb.receipts, expect.any(Function))
  expect(mutationDb.receipts.bulkGet).toHaveBeenCalledExactlyOnceWith(ids)
  expect(mutationDb.receipts.bulkDelete).toHaveBeenCalledExactlyOnceWith([id])
  expect(mutationDb.quarantine.bulkDelete).toHaveBeenCalledExactlyOnceWith(ids)
})

it.each(['pending', 'quarantined'])('keeps a reviewed attachment paired with its %s expense', async status => {
  const { parent, receipt } = await stageReviewed()
  if (status === 'quarantined') {
    mutationDb.pending.get.mockResolvedValue(undefined)
    mutationDb.quarantine.get.mockResolvedValue(parent)
  }
  const store = { ...receiptStore, list: async () => [receipt] }
  const receipts = createReceiptQueue({ store, getState: async () => state })
  const remove = { id, type: 'remove', version: receipt.version }
  await expect(receipts.review(identity, remove)).rejects.toThrow('with its expense')
  expect(mutationDb.receipts.delete).not.toHaveBeenCalled()
})

const chargeFields = { vehicle_id: 2, date: '2026-05-20', billed_total: '0.00', currency: 'GBP', location_type: 'public' }
const chargeRecord = { id: 25, type: 'charging', vehicle_id: 2, revision: 7, attachments: [link] }
function chargeRequest(edit = false, fields = {}) {
  return new Request(origin + '/api/vehicles/2/charging' + (edit ? '/25' : ''), {
    method: edit ? 'PUT' : 'POST', body: JSON.stringify({ ...chargeFields, ...fields }),
    headers: { 'Content-Type': 'application/json', ...mutationOptions(edit ? 6 : null, key).headers, ...identityHeaders(identity) },
  })
}

async function stageCharge(edit, info, fields) {
  const { queue, manager, fetchFn, notifyReceipt, notifyClients } = harness()
  const req = chargeRequest(edit, fields)
  expect(await manager.enqueueReceipt(req, info, state.revision)).toBe(true)
  const [parent] = mutationDb.pending.put.mock.calls[0]
  const [receipt] = mutationDb.receipts.add.mock.calls[0]
  mutationDb.pending.get.mockResolvedValue(parent)
  mutationDb.receipts.get.mockResolvedValue(receipt)
  const pending = restoreEntry(parent, origin)
  queue.getAll = vi.fn().mockResolvedValueOnce([pending]).mockResolvedValueOnce([pending]).mockResolvedValue([])
  fetchFn.mockResolvedValue(Response.json({ entry: chargeRecord }))
  return { manager, queue, fetchFn, notifyReceipt, notifyClients, pending, receipt }
}

it.each([true, false])('confirms a charging parent and one reviewed receipt together on replay, edit %s', async edit => {
  const { manager, fetchFn, notifyReceipt, notifyClients, receipt } = await stageCharge(edit, uploaded,
    { receipt_attachment_id: 4, receipt_revision: 9 })
  expect(receipt).toMatchObject({ resource: 'charging', reviewed: true, attachmentId: 4, vehicleId: 2 })
  expect((await manager.replay(identity)).committedCount).toBe(1)
  expect(fetchFn).toHaveBeenCalledOnce()
  const [replayed] = fetchFn.mock.calls[0]
  expect(replayed.method).toBe(edit ? 'PUT' : 'POST')
  expect(replayed.url).toBe(origin + '/api/vehicles/2/charging' + (edit ? '/25' : ''))
  expect(replayed.headers.get('Idempotency-Key')).toBe(key)
  expect(replayed.headers.get('If-Match')).toBe(edit ? '"6"' : null)
  expect(await replayed.json()).toMatchObject({ ...chargeFields, receipt_attachment_id: 4, receipt_revision: 9 })
  expect(notifyReceipt.mock.calls.map(([stage]) => stage)).toEqual(['syncing', 'parent', 'linked'])
  expect(notifyClients).toHaveBeenCalledWith({ type: 'SYNC_SUCCESS' })
  expect(mutationDb.receipts.delete).toHaveBeenCalledExactlyOnceWith(id)
  expect(mutationDb.pending.delete).toHaveBeenCalledExactlyOnceWith(id)
  expect(mutationDb.receipts.update).not.toHaveBeenCalled()
})

it.each([uploaded, { blob: new Blob(['photo']), name: 'billing.jpg', uploadKey: 'upload-operation-01' }])(
  'carries a charging receipt over to the verified nested edit for linking', async info => {
    const { queue, pending, receipt } = await stageCharge(true, info)
    expect(receipt).toMatchObject({ resource: 'charging', reviewed: false, parentId: null, vehicleId: 2 })
    await queue.complete(pending, { data: { entry: { ...chargeRecord, attachments: [] } } })
    expect(mutationDb.receipts.update).toHaveBeenCalledWith(id, expect.objectContaining({ parentId: 25, parentRevision: 7, status: 'pending' }))
    expect(mutationDb.receipts.delete).not.toHaveBeenCalled()
  })

it.each([
  { id: 26 }, { vehicle_id: 7 }, { type: 'fuel' }, { type: undefined }, { revision: 0 }, { revision: Number.MAX_SAFE_INTEGER + 1 },
  { attachments: [] }, { attachments: [{ ...link, entry_id: 26 }] },
])('does not complete a charging receipt after a mismatched acknowledgement %j', async patch => {
  const { queue, pending } = await stageCharge(true, uploaded, { receipt_attachment_id: 4, receipt_revision: 9 })
  await expect(queue.complete(pending, { data: { entry: { ...chargeRecord, ...patch } } })).rejects.toThrow('could not be verified')
  expect(mutationDb.pending.delete).not.toHaveBeenCalled()
  expect(mutationDb.receipts.update).not.toHaveBeenCalled()
  expect(mutationDb.receipts.delete).not.toHaveBeenCalled()
})

it('refuses an unpaired reference, wrong vehicle and stale account before staging a charge', async () => {
  const { manager } = harness()
  expect(await manager.enqueue(chargeRequest(false, { receipt_attachment_id: 4, receipt_revision: 7 }))).toBe(false)
  expect(await manager.enqueueReceipt(chargeRequest(false, { vehicle_id: 1 }), uploaded, state.revision)).toBe(false)
  expect(await manager.enqueueReceipt(chargeRequest(), uploaded, 'previous-session')).toBe(false)
  await expect(manager.enqueueReceipt(chargeRequest(true, { receipt_attachment_id: 4 }), uploaded, state.revision))
    .rejects.toThrow('Invalid reviewed receipt reference')
  expect(mutationDb.pending.put).not.toHaveBeenCalled()
  expect(mutationDb.receipts.add).not.toHaveBeenCalled()
})

// FIX-264: every upload is bound to the revision of the parent the server acknowledged, not only a charge.
async function stageUpload() {
  const { queue, save } = harness()
  await save()
  const pending = mutationDb.pending.put.mock.calls[0][0]
  const receipt = mutationDb.receipts.add.mock.calls[0][0]
  mutationDb.pending.get.mockResolvedValue(pending)
  mutationDb.receipts.get.mockResolvedValue(receipt)
  return { queue, pending }
}

it('binds a fuel upload to the acknowledged revision of its expense', async () => {
  const { queue, pending } = await stageUpload()
  await queue.complete(pending, response([]))
  expect(mutationDb.receipts.update).toHaveBeenCalledWith(id, expect.objectContaining({ parentId: 25, parentRevision: 9, status: 'pending' }))
})

it.each([undefined, 0, 1.5, Number.MAX_SAFE_INTEGER + 1])(
  'does not promote an upload when the acknowledgement carries revision %s', async revision => {
    const { queue, pending } = await stageUpload()
    await expect(queue.complete(pending, { data: { entry: { id: 25, vehicle_id: 2, revision, attachments: [] } } }))
      .rejects.toThrow('could not be verified')
    expect(mutationDb.receipts.update).not.toHaveBeenCalled()
    expect(mutationDb.pending.delete).not.toHaveBeenCalled()
  })
