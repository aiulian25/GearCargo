// @vitest-environment node
import { expect, it, vi } from 'vitest'
import { createAccountQueue } from '../swAccountQueue'
import { commitReceiptExpense, createReceiptProgress, createReceiptQueue } from '../swReceiptQueue'
import { durableQueue, mutationDb } from '../db/mutationQueue'
import { mutationOptions } from '../utils/mutationProtocol'

const origin = 'https://gearcargo.example'
const identity = { owner_id: 1, owner_key: 'a'.repeat(64), generation: '1'.repeat(64) }
const operation = 'receipt-operation-key'
const id = `${identity.owner_key}:${operation}`

function harness() {
  const state = { identity, revision: 'session', privateUntil: Date.now() + 60000 }
  const row = { id, identity, bindingRevision: 'session', ownerKey: identity.owner_key, parentId: null,
    resource: 'fuel', vehicleId: 3, attachmentId: 9, linkRevision: 1, parentChecked: true, linkKey: 'receipt-link-operation',
    name: 'private.pdf', blob: new Blob(['receipt bytes']), status: 'waiting_parent', createdAt: Date.now() }
  const messages = []
  const oldTab = vi.fn()
  const clients = { matchAll: async () => [
    { id: 'closing', postMessage: () => { throw new Error('closed') } },
    { id: 'old', postMessage: oldTab },
    { id: 'owner', postMessage: message => messages.push(message) },
  ] }
  let receipt = row
  const db = {
    receipts: { get: async key => key === id ? receipt : null },
    state: { bulkGet: async keys => keys.map(key => key === 'active' ? state
      : { revision: key === 'private-client:old' ? 'old-session' : state.revision }) },
  }
  const notifyReceipt = createReceiptProgress({ clients, db })
  const fetchFn = vi.fn(async req => Response.json(req.method === 'POST'
    ? { entry: { vehicle_id: 3, id: 5, revision: 6 } } : { attachment: { vehicle_id: 3, entry_id: 5, id: 9 } }))
  const getState = async () => state
  const getIdentity = async () => state.identity
  const store = {
    list: async () => receipt ? [{ ...receipt }] : [],
    save: async next => { receipt = next },
    complete: vi.fn(async () => { receipt = null }),
    remove: async () => { receipt = null },
    parentExists: async () => true,
  }
  const receipts = createReceiptQueue({ store, getState, getIdentity, fetchFn, notifyReceipt, origin })
  const request = new Request(origin + '/api/fuel', { method: 'POST', headers: mutationOptions(null, operation).headers, body: '{}' })
  let parent = { request, timestamp: Date.now(), metadata: { id, version: 3, identity, revision: 'session', operationId: operation } }
  const queue = {
    getAll: async () => parent ? [parent] : [],
    pushRequest: async next => { parent = next },
    claim: async () => (parent ? 'attempt' : null),
    retryLater: async (_entry, _attempt, changes) => { parent = { ...parent, metadata: { ...parent.metadata, ...changes } }; return true },
    complete: vi.fn(async (_, result) => {
      receipt = { ...receipt, parentId: result.data.entry.id, parentRevision: result.data.entry.revision, status: 'pending' }
      parent = null
    }),
  }
  const accountQueue = createAccountQueue({ queue, getIdentity, fetchFn, notifyClients: vi.fn(), notifyReceipt, origin,
    store: { getState, replayReceipts: receipts.replay, lastCommit: async () => null, count: async () => 0,
      quarantine: async () => { parent = null }, receiptCount: async () => Number(!!receipt) } })
  return { state, row, messages, oldTab, notifyReceipt, fetchFn, store, receipts, request, queue, accountQueue,
    stages: () => messages.map(message => message.stage), parent, receipt: () => receipt }
}

it('acknowledges first, exposes only routing fields to matching tabs and ignores stale sessions', async () => {
  const h = harness()
  const postMessage = vi.fn(() => expect(h.messages).toEqual([]))
  await commitReceiptExpense({ accountQueue: { enqueueReceipt: async () => true }, request: h.request,
    state: h.state, receipt: h.row, online: false, port: { postMessage }, notifyReceipt: h.notifyReceipt,
    scheduleSync: vi.fn(), notifyClients: vi.fn() })
  expect(postMessage).toHaveBeenCalledOnce()
  expect(h.messages).toEqual([{ type: 'RECEIPT_PROGRESS', stage: 'saved', id, identity, vehicleId: 3, resource: 'fuel', parentId: null }])
  h.state.revision = 'new-session'
  await h.notifyReceipt('syncing', h.row)
  h.state.revision = 'session'
  h.state.identity = { ...identity, generation: '2'.repeat(64) }
  await h.notifyReceipt('syncing', h.row)
  h.state.identity = identity
  h.state.privateUntil = Date.now() - 1
  await h.notifyReceipt('syncing', h.row)
  expect(h.stages()).toEqual(['saved'])
  expect(h.oldTab).not.toHaveBeenCalled()
})

it('waits for each durable commit and keeps the original draft ID after parent repair', async () => {
  const h = harness()
  h.parent.metadata.operationId = 'different-after-repair'
  for (const [target, stages] of [[h.queue, ['syncing']], [h.store, ['syncing', 'parent', 'syncing']]]) {
    const commit = target.complete.getMockImplementation()
    target.complete.mockImplementation(async (...args) => {
      expect(h.stages()).toEqual(stages)
      await commit(...args)
    })
  }
  await h.accountQueue.replay(identity)
  expect(h.stages()).toEqual(['syncing', 'parent', 'syncing', 'linked'])
  expect(h.messages.every(message => message.id === id)).toBe(true)
  expect(h.messages.map(message => message.parentId)).toEqual([null, 5, 5, 5])
  expect(h.receipt()).toBeNull()
})

it.each([[409, 'action'], [503, 'saved'], ['lost', 'saved']])('leaves active replay without confirming parent on %s', async (status, stage) => {
  const h = harness()
  if (status === 'lost') h.fetchFn.mockRejectedValueOnce(new Error('connection lost'))
  else h.fetchFn.mockResolvedValueOnce(new Response('{}', { status }))
  await h.accountQueue.replay(identity)
  expect(h.stages()).toEqual(['syncing', stage])
  expect(h.receipt().parentId).toBeNull()
})

it.each([[409, 'action'], [503, 'saved'], [204, 'saved'], [200, 'action']])('never reports synced for an unconfirmed link (%s)', async (status, stage) => {
  const h = harness()
  h.fetchFn.mockResolvedValueOnce(Response.json({ entry: { id: 5, revision: 6 } }))
    .mockResolvedValueOnce(new Response(status === 204 ? null : '{"attachment":{"id":9,"vehicle_id":3,"entry_id":77}}', { status }))
  await h.accountQueue.replay(identity)
  expect(h.stages()).toEqual(['syncing', 'parent', 'syncing', stage])
  expect(h.receipt().parentId).toBe(5)
  expect(h.store.complete).not.toHaveBeenCalled()
})

it('retains a confirmed link for retry if the local completion transaction aborts', async () => {
  const h = harness()
  h.store.complete.mockRejectedValueOnce(new Error('transaction aborted'))
  await h.accountQueue.replay(identity)
  expect(h.stages()).toEqual(['syncing', 'parent', 'syncing', 'saved'])
  expect(h.receipt().status).toBe('retry')
})

it('keeps an edited parent pending on a response for a different expense on the same vehicle', async () => {
  const h = harness()
  try {
    vi.spyOn(mutationDb, 'transaction').mockImplementation((...args) => args.at(-1)())
    vi.spyOn(mutationDb.pending, 'get').mockResolvedValue({ metadata: h.parent.metadata, method: 'PUT', path: '/api/fuel/6' })
    vi.spyOn(mutationDb.receipts, 'get').mockResolvedValue(h.row)
    const update = vi.spyOn(mutationDb.receipts, 'update').mockResolvedValue(1)
    const remove = vi.spyOn(mutationDb.pending, 'delete').mockResolvedValue()
    h.queue.complete = durableQueue(origin).complete
    await h.accountQueue.replay(identity)
    expect(h.stages()).toEqual(['syncing', 'saved'])
    expect(update).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
  } finally {
    vi.restoreAllMocks()
  }
})

it('removes a quarantined draft for the reauthenticated owner without reporting a link', async () => {
  const h = harness()
  h.state.revision = 'new-session'
  h.state.identity = { ...identity, generation: '3'.repeat(64) }
  await h.receipts.review(h.state.identity, { type: 'remove', id, version: h.row.version })
  expect(h.receipt()).toBeNull()
  expect(h.stages()).toEqual(['removed'])
  expect(h.messages[0].identity).toEqual(h.state.identity)
})
