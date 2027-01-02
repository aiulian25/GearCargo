// @vitest-environment node
import { it, expect, vi } from 'vitest'
import { createReceiptQueue } from '../swReceiptQueue'
import { prepareReceipt, receiptUploadKey } from '../utils/receiptProtocol'
import { mutationOptions } from '../utils/mutationProtocol'
const A = { owner_id: 1, owner_key: 'a'.repeat(64), generation: '1'.repeat(64) }
const B = { owner_id: 2, owner_key: 'b'.repeat(64), generation: '2'.repeat(64) }
const original = new Blob(['%PDF-original-receipt'], { type: 'application/pdf' })
// The revision of the expense or policy as the server acknowledged it when the draft was saved.
const ACKNOWLEDGED_REVISION = 41
function harness(extra = {}) {
  const rows = [{ id: 'draft', ownerKey: A.owner_key, identity: A, bindingRevision: 'bound', version: 'v1',
    createdAt: 100000, parentId: 12, parentRevision: ACKNOWLEDGED_REVISION, resource: 'fuel', vehicleId: 3, status: 'pending', name: 'receipt.pdf',
    blob: original, size: original.size, uploadKey: 'original-upload-operation', linkKey: 'original-link-operation', ...extra }]
  let state = { identity: A, revision: 'bound' }, now = 100001, parent = true
  const complete = vi.fn(async row => { rows.splice(rows.findIndex(x => x.id === row.id), 1) })
  const store = {
    list: async () => rows.map(row => ({ ...row })), parentExists: async () => parent,
    save: async (row, version) => { const at = rows.findIndex(x => x.id === row.id); expect(rows[at].version).toBe(version); rows[at] = { ...row } },
    complete, remove: complete,
  }
  const fetchFn = vi.fn(async req => new Response(JSON.stringify(req.method === 'POST'
    ? { attachment: { id: 8, revision: 1 } } : req.method === 'GET' ? { id: 8, vehicle_id: 3, entry_id: null, revision: 2, link_checks_parent_revision: true }
      : { attachment: { id: 8, entry_id: 12, vehicle_id: 3 }, insurance_id: 12 }), { status: req.method === 'POST' ? 201 : 200 }))
  const getIdentity = vi.fn(async () => state.identity)
  const manager = createReceiptQueue({ store, getState: async () => state, getIdentity, fetchFn, origin: 'https://test.invalid', now: () => now })
  return { manager, rows, fetchFn, getIdentity, complete, advance: ms => { now += ms },
    switch: identity => { state = { identity, revision: 'new-binding' } }, removeParent: () => { parent = false } }
}
it('uploads original bytes once, then links using its own persisted operation and captured revision', async () => {
  const h = harness()
  await h.manager.replay(Infinity)
  expect(h.rows).toHaveLength(0)
  const calls = h.fetchFn.mock.calls.map(([req]) => req)
  expect(calls.map(req => req.method)).toEqual(['POST', 'GET', 'PUT'])
  expect(await (await calls[0].formData()).get('file').text()).toBe(await original.text())
  expect(calls[0].headers.get('Idempotency-Key')).toBe('original-upload-operation')
  expect(calls[2].headers.get('Idempotency-Key')).toBe('original-link-operation')
  expect(calls[2].headers.get('If-Match')).toBe('"2"')
  expect(await calls[2].json()).toEqual({ entry_id: 12, category: 'receipt', parent_revision: ACKNOWLEDGED_REVISION })
})
it.each([413, 500])('HTTP %s retains the Blob and operation key', async status => {
  const h = harness()
  h.fetchFn.mockResolvedValue(new Response('{}', { status }))
  await h.manager.replay(Infinity)
  expect(h.rows).toHaveLength(1)
  expect(h.rows[0].blob).toBe(original)
  expect(h.rows[0].uploadKey).toBe('original-upload-operation')
  expect(h.rows[0].status).toBe(status === 500 ? 'retry' : 'rejected')
  expect(h.complete).not.toHaveBeenCalled()
})
it('does not re-upload after a link failure, including a restarted worker', async () => {
  const h = harness()
  const first = h.fetchFn.getMockImplementation()
  h.fetchFn.mockImplementation(req => req.method === 'PUT' ? Promise.resolve(new Response('{}', { status: 500 })) : first(req))
  await h.manager.replay(Infinity)
  expect(h.rows[0].attachmentId).toBe(8)
  expect(h.rows[0].blob).toBe(original)
  h.advance(31000)
  h.fetchFn.mockImplementation(first)
  await h.manager.replay(Infinity)
  expect(h.fetchFn.mock.calls.filter(([req]) => req.method === 'POST')).toHaveLength(1)
  expect(h.rows).toHaveLength(0)
})
it('link 409 preserves bytes and requires explicit review before a new link intent', async () => {
  const h = harness({ attachmentId: 8, linkRevision: 2 })
  h.fetchFn.mockResolvedValue(new Response(JSON.stringify({ code: 'REVISION_CONFLICT', current: { id: 8, vehicle_id: 3, entry_id: null, revision: 3 } }), { status: 409 }))
  await h.manager.replay(Infinity)
  await h.manager.replay(Infinity)
  expect(h.fetchFn).toHaveBeenCalledTimes(1)
  const row = h.rows[0]
  expect((await h.manager.review(A, { type: 'download', id: row.id, version: row.version })).blob).toBe(original)
  await h.manager.review(A, { type: 'retry', id: row.id, version: row.version })
  expect(h.rows[0].linkRevision).toBe(3)
  expect(h.rows[0].linkKey).not.toBe('original-link-operation')
  expect(h.rows[0].uploadKey).toBe('original-upload-operation')
})
it('cannot replay or disclose A receipts to B; A must explicitly resume after signing in again', async () => {
  const h = harness()
  h.switch(B)
  await h.manager.replay(Infinity)
  expect(h.fetchFn).not.toHaveBeenCalled()
  expect((await h.manager.review(B, { type: 'list' })).entries).toEqual([])
  const row = h.rows[0]
  await expect(h.manager.review(B, { type: 'retry', id: row.id, version: row.version })).rejects.toThrow()
  const next = { ...A, generation: '3'.repeat(64) }
  h.switch(next)
  await h.manager.review(next, { type: 'retry', id: row.id, version: row.version })
  await h.manager.replay(Infinity)
  expect(h.fetchFn.mock.calls[0][0].headers.get('X-GearCargo-Offline-Generation')).toBe(next.generation)
})
it('retention and a removed parent retain files until explicit removal', async () => {
  const h = harness()
  h.advance(86400001)
  await h.manager.replay(Infinity)
  expect(h.rows[0].status).toBe('retention_expired')
  expect(h.fetchFn).not.toHaveBeenCalled()
  const waiting = harness({ parentId: null, status: 'waiting_parent' })
  waiting.removeParent()
  await waiting.manager.replay(Infinity)
  const row = waiting.rows[0]
  expect(row.status).toBe('parent_missing')
  await waiting.manager.review(A, { type: 'remove', id: row.id, version: row.version })
  expect(waiting.rows).toHaveLength(0)
})
it('insurance links use a typed parent instead of a colliding expense ID', async () => {
  const h = harness({ resource: 'insurance' })
  await h.manager.replay(Infinity)
  expect(await h.fetchFn.mock.lastCall[0].json()).toEqual({ insurance_id: 12, category: 'insurance_document', parent_revision: ACKNOWLEDGED_REVISION })
})
it('rejects stale recovery commands and cross-vehicle uploaded files', async () => {
  const h = harness({ attachmentId: 8 })
  h.fetchFn.mockResolvedValue(new Response(JSON.stringify({ revision: 2, vehicle_id: 9, entry_id: null })))
  await h.manager.replay(Infinity)
  expect(h.rows[0].status).toBe('parent_conflict')
  await expect(h.manager.review(A, { type: 'remove', id: 'draft', version: 'v1' })).rejects.toThrow()
  expect(h.rows[0].blob).toBe(original)
})
it('validates parent scope and file quota before staging, and shares the OCR upload intent', async () => {
  const entry = { request: new Request('https://test.invalid/api/fuel', { method: 'POST', body: JSON.stringify({ vehicle_id: 3 }), headers: mutationOptions().headers }), metadata: { id: 'draft', identity: A, revision: 'bound' } }
  const key = receiptUploadKey(original)
  expect(receiptUploadKey(original)).toBe(key)
  const receipt = await prepareReceipt(entry, { blob: original, name: 'receipt.pdf', uploadKey: key })
  expect(receipt.parentId).toBeNull()
  expect(receipt.digest).toHaveLength(64)
  await expect(prepareReceipt(entry, { blob: new Blob([new Uint8Array(10 * 1024 * 1024 + 1)]), name: 'large.pdf', uploadKey: key })).rejects.toThrow('10 MB')
  await expect(prepareReceipt({ ...entry, request: new Request('https://test.invalid/api/todos', { method: 'POST', body: '{"vehicle_id":3}' }) }, { blob: original, name: 'receipt.pdf', uploadKey: key })).rejects.toThrow('Unsupported')
})

it('keeps the original file if a successful response does not confirm the intended parent', async () => {
  const h = harness({ attachmentId: 8, linkRevision: 2 })
  h.fetchFn.mockResolvedValue(new Response(JSON.stringify({ attachment: { id: 8, entry_id: null, vehicle_id: 3 } })))
  await h.manager.replay(Infinity)
  expect(h.rows[0].status).toBe('parent_conflict')
  expect(h.rows[0].blob).toBe(original)
})

const charge = { resource: 'charging', parentRevision: 16 }
const upload = { id: 8, vehicle_id: 3, entry_id: null, expense_link: null, filename: 'proof.pdf', revision: 5, category: 'receipt', is_pdf: true }
const linkedCharge = { type: 'charging', id: 12, vehicle_id: 3, revision: 17, attachments: [{ ...upload, entry_id: 12 }] }

it('reuses a charging upload and both revisions after losing the final link reply', async () => {
  const h = harness(charge)
  h.fetchFn.mockResolvedValueOnce(Response.json({ attachment: upload }, { status: 201 }))
    .mockResolvedValueOnce(Response.json(upload)).mockRejectedValueOnce(new Error('lost response'))
    .mockResolvedValueOnce(Response.json({ entry: linkedCharge }))
  await h.manager.replay(Infinity)
  expect(h.rows[0]).toMatchObject({ ...charge, attachmentId: 8, linkRevision: 5, blob: original, status: 'retry' })
  h.advance(31000)
  await h.manager.replay(Infinity)
  const calls = h.fetchFn.mock.calls.map(([req]) => req)
  expect(calls.map(req => req.method)).toEqual(['POST', 'GET', 'PUT', 'PUT'])
  expect((await calls[0].formData()).get('category')).toBe('receipt')
  for (const req of calls.slice(2)) {
    expect(req.url).toBe('https://test.invalid/api/vehicles/3/charging/12')
    expect(req.headers.get('If-Match')).toBe('"16"')
    expect(req.headers.get('Idempotency-Key')).toBe('original-link-operation')
    expect(await req.json()).toEqual({ vehicle_id: 3, receipt_attachment_id: 8, receipt_revision: 5 })
  }
  expect(h.rows).toHaveLength(0)
})

it('uses an existing eligible vehicle document without a second upload', async () => {
  const h = harness({ ...charge, attachmentId: 8, blob: null })
  h.fetchFn.mockResolvedValueOnce(Response.json({ ...upload, category: 'document' }))
    .mockResolvedValueOnce(Response.json({ entry: linkedCharge }))
  await h.manager.replay(Infinity)
  expect(h.fetchFn.mock.calls.map(([req]) => req.method)).toEqual(['GET', 'PUT'])
  expect(h.rows).toHaveLength(0)
})

it('only refreshes a changed file revision on explicit review and never changes the charge revision', async () => {
  const h = harness({ ...charge, attachmentId: 8, linkRevision: 4, uploadFilename: upload.filename })
  h.fetchFn.mockResolvedValueOnce(Response.json({ code: 'RECEIPT_PARENT_MISMATCH' }, { status: 409 }))
    .mockResolvedValueOnce(Response.json(upload)).mockResolvedValueOnce(Response.json({ entry: linkedCharge }))
  await h.manager.replay(Infinity)
  await h.manager.replay(Infinity)
  expect(h.fetchFn).toHaveBeenCalledOnce()
  const [row] = h.rows
  expect(row.status).toBe('mutation_conflict')
  await h.manager.review(A, { type: 'retry', id: row.id, version: row.version })
  await h.manager.replay(Infinity)
  expect(h.fetchFn.mock.calls.map(([req]) => req.method)).toEqual(['PUT', 'GET', 'PUT'])
  const [req] = h.fetchFn.mock.lastCall
  expect(req.headers.get('If-Match')).toBe('"16"')
  expect(req.headers.get('Idempotency-Key')).not.toBe('original-link-operation')
  expect((await req.json()).receipt_revision).toBe(5)
  expect(h.rows).toHaveLength(0)
})

it.each([{ vehicle_id: 4 }, { id: 9 }, { filename: 'different.pdf' }, { expense_link: { kind: 'insurance', id: 12 } },
  { entry_id: 12, expense_link: { kind: 'fuel', id: 12 } }])('keeps the file when the original upload changed %j', async patch => {
  const h = harness({ ...charge, attachmentId: 8, uploadFilename: upload.filename })
  h.fetchFn.mockResolvedValue(Response.json({ ...upload, ...patch }))
  await h.manager.replay(Infinity)
  expect(h.fetchFn.mock.calls.map(([req]) => req.method)).toEqual(['GET'])
  expect(h.rows[0]).toMatchObject({ status: 'parent_conflict', blob: original })
})

it.each([null, { type: 'fuel' }, { id: 13 }, { vehicle_id: 4 }, { attachments: [] },
  { attachments: [{ ...upload, entry_id: 11 }] }])('never treats a charge conflict or wrong link as success %j', async patch => {
  const h = harness({ ...charge, attachmentId: 8, linkRevision: 5 })
  h.fetchFn.mockResolvedValue(patch ? Response.json({ entry: { ...linkedCharge, ...patch } })
    : Response.json({ code: 'REVISION_CONFLICT', current: linkedCharge }, { status: 409 }))
  await h.manager.replay(Infinity)
  const [row] = h.rows
  expect(row).toMatchObject({ status: 'parent_conflict', blob: original, attachmentId: 8 })
  await expect(h.manager.review(A, { type: 'retry', id: row.id, version: row.version })).rejects.toThrow()
  await h.manager.replay(Infinity)
  expect(h.fetchFn).toHaveBeenCalledOnce()
})

// FIX-264: the link is for the parent as it was acknowledged, or it waits for a person.
it('holds a draft that carries no parent revision, as one queued by an earlier version does', async () => {
  const h = harness({ parentRevision: undefined })
  await h.manager.replay(Infinity)
  expect(h.rows[0]).toMatchObject({ status: 'parent_conflict', blob: original })
  expect(h.fetchFn).not.toHaveBeenCalled()
  expect(h.complete).not.toHaveBeenCalled()
})
it('holds the upload when the server does not check the parent revision, as an older server after a rollback', async () => {
  const h = harness()
  const current = h.fetchFn.getMockImplementation()
  h.fetchFn.mockImplementation(async req => (req.method === 'GET'
    ? new Response(JSON.stringify({ id: 8, vehicle_id: 3, entry_id: null, revision: 2 }), { status: 200 }) : current(req)))
  await h.manager.replay(Infinity)
  expect(h.rows[0]).toMatchObject({ status: 'parent_conflict', attachmentId: 8, blob: original })
  expect(h.fetchFn.mock.calls.map(([req]) => req.method)).toEqual(['POST', 'GET'])
})
it.each(['fuel', 'insurance'])('keeps the file and asks when the %s parent changed since it was acknowledged', async resource => {
  const h = harness({ resource })
  const current = h.fetchFn.getMockImplementation()
  h.fetchFn.mockImplementation(async req => (req.method === 'PUT'
    ? new Response(JSON.stringify({ error: 'changed', code: 'RECEIPT_PARENT_CHANGED' }), { status: 409 }) : current(req)))
  await h.manager.replay(Infinity)
  expect(h.rows[0]).toMatchObject({ status: 'parent_conflict', attachmentId: 8, blob: original })
  expect(h.complete).not.toHaveBeenCalled()
  h.advance(60000)
  await h.manager.replay(Infinity)
  expect(h.fetchFn.mock.calls.filter(([req]) => req.method === 'PUT')).toHaveLength(1)
})

// FIX-268: the budget for starting requests is checked between the stages of one receipt too.
const STAGE_MILLISECONDS = 1850
it('stops between stages when the budget runs out and finishes with one upload and one link', async () => {
  const h = harness()
  const answer = h.fetchFn.getMockImplementation()
  h.fetchFn.mockImplementation(async req => { h.advance(STAGE_MILLISECONDS); return answer(req) })
  const methods = () => h.fetchFn.mock.calls.map(([req]) => req.method)
  const budget = () => 100001 + h.fetchFn.mock.calls.length * STAGE_MILLISECONDS + STAGE_MILLISECONDS

  await h.manager.replay(budget())
  expect(methods()).toEqual(['POST'])
  expect(h.rows[0]).toMatchObject({ status: 'pending', attachmentId: 8, blob: original })

  await h.manager.replay(budget())
  expect(methods()).toEqual(['POST', 'GET'])
  expect(h.rows[0]).toMatchObject({ status: 'pending', linkRevision: 2 })

  await h.manager.replay(budget())
  expect(methods()).toEqual(['POST', 'GET', 'PUT'])
  expect(h.rows).toHaveLength(0)
  expect(h.complete).toHaveBeenCalledOnce()
})
