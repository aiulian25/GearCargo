import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { commitReceiptExpense } from '../swReceiptQueue'
import { saveExpenseWithReceipt } from '../utils/receiptExpense'
import { getBoundIdentity, requireCurrentIdentity, workerMessage } from '../utils/offlineIdentity'
import { mutationOptions } from '../utils/mutationProtocol'

vi.mock('../utils/offlineIdentity', () => ({
  getBoundIdentity: vi.fn(), requireCurrentIdentity: vi.fn(), workerMessage: vi.fn(),
}))

const identity = { owner_key: 'original-owner' }
const payload = { vehicle_id: 1, notes: 'Fuel' }
const config = mutationOptions(4)
const input = { resource: 'fuel', editId: 12, payload, config, attachmentId: 23 }

beforeEach(() => {
  getBoundIdentity.mockReturnValue(identity)
  requireCurrentIdentity.mockResolvedValue(identity)
})
afterEach(() => {
  vi.resetAllMocks()
  vi.restoreAllMocks()
})

it('uses one message and reports a local save only after the worker replies', async () => {
  const ack = Promise.withResolvers()
  workerMessage.mockReturnValueOnce(ack.promise)
  const close = vi.fn()
  const saving = saveExpenseWithReceipt(input).then(close)
  await Promise.resolve()
  expect(requireCurrentIdentity).toHaveBeenCalledWith(identity)
  expect(workerMessage).toHaveBeenCalledWith('SAVE_RECEIPT_EXPENSE', {
    identity, online: true,
    parent: { method: 'PUT', path: '/api/fuel/12', payload, headers: config.headers },
    receipt: expect.objectContaining({ blob: null, attachmentId: 23 }),
  })
  expect(close).not.toHaveBeenCalled()
  ack.resolve({ success: true, handlesReplay: true })
  await saving
  expect(close).toHaveBeenCalledWith({ receiptPending: true })
  expect(workerMessage).toHaveBeenCalledOnce()
})

it.each([true, false])('keeps an older worker compatible without waiting on its replay, online=%s', async online => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online)
  const replay = Promise.withResolvers()
  workerMessage.mockResolvedValueOnce({ success: true }).mockReturnValueOnce(replay.promise)
  const file = new File(['%PDF-receipt'], 'fuel.pdf')
  await expect(saveExpenseWithReceipt({ ...input, file, attachmentId: null })).resolves.toEqual({ receiptPending: true })
  expect(workerMessage.mock.calls[0][1].receipt.blob).toBe(file)
  expect(workerMessage.mock.calls.map(([type]) => type)).toEqual(
    online ? ['SAVE_RECEIPT_EXPENSE', 'FORCE_SYNC'] : ['SAVE_RECEIPT_EXPENSE'])
  if (online) {
    expect(workerMessage).toHaveBeenLastCalledWith('FORCE_SYNC', { identity })
    replay.reject(new Error('Network unavailable'))
  }
})

it('keeps the form open on a missing worker, negative acknowledgement or storage error', async () => {
  workerMessage.mockResolvedValueOnce(null).mockResolvedValueOnce({ success: false })
    .mockRejectedValueOnce(new Error('Quota exceeded'))
  await expect(saveExpenseWithReceipt(input)).rejects.toThrow('Reload online')
  await expect(saveExpenseWithReceipt(input)).rejects.toThrow('Reload online')
  await expect(saveExpenseWithReceipt(input)).rejects.toThrow('Quota exceeded')
  expect(workerMessage.mock.calls.map(([type]) => type)).toEqual(Array(3).fill('SAVE_RECEIPT_EXPENSE'))
})

function worker(online) {
  return {
    accountQueue: { enqueueReceipt: vi.fn(), replay: vi.fn() },
    request: {}, receipt: { attachmentId: 23 }, state: { identity, revision: 'bound' },
    port: { postMessage: vi.fn() }, online, scheduleSync: vi.fn(), notifyClients: vi.fn(),
  }
}

it.each([true, false])('replies before waiting for registration, notification and replay, online=%s', async online => {
  const options = worker(online)
  const transaction = Promise.withResolvers()
  const registration = Promise.withResolvers()
  const replay = Promise.withResolvers()
  const { accountQueue, port, scheduleSync, notifyClients } = options
  accountQueue.enqueueReceipt.mockReturnValue(transaction.promise)
  scheduleSync.mockReturnValue(registration.promise)
  notifyClients.mockRejectedValue(new Error('Client closed'))
  accountQueue.replay.mockReturnValue(replay.promise)
  const done = vi.fn()
  const lifetime = commitReceiptExpense(options).then(done)
  expect(accountQueue.enqueueReceipt).toHaveBeenCalledWith(options.request, options.receipt, 'bound')
  expect(port.postMessage).not.toHaveBeenCalled()
  expect(scheduleSync).not.toHaveBeenCalled()
  expect(accountQueue.replay).not.toHaveBeenCalled()
  transaction.resolve(true)
  await Promise.resolve()
  expect(port.postMessage).toHaveBeenCalledWith({ success: true, handlesReplay: true })
  expect(port.postMessage).toHaveBeenCalledBefore(scheduleSync)
  expect(notifyClients).toHaveBeenCalledWith({ type: 'SYNC_QUEUED' })
  expect(done).not.toHaveBeenCalled()
  registration.reject(new Error('SyncManager unavailable'))
  if (online) {
    expect(accountQueue.replay).toHaveBeenCalledWith(identity)
    replay.reject(new Error('Network unavailable'))
  } else expect(accountQueue.replay).not.toHaveBeenCalled()
  await lifetime
  expect(port.postMessage).toHaveBeenCalledOnce()
})

it('never announces or schedules a rejected transaction', async () => {
  const options = worker(true)
  options.accountQueue.enqueueReceipt.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('Quota exceeded'))
  await expect(commitReceiptExpense(options)).rejects.toThrow('could not be saved')
  await expect(commitReceiptExpense(options)).rejects.toThrow('Quota exceeded')
  expect(options.port.postMessage).not.toHaveBeenCalled()
  expect(options.scheduleSync).not.toHaveBeenCalled()
  expect(options.notifyClients).not.toHaveBeenCalled()
  expect(options.accountQueue.replay).not.toHaveBeenCalled()
})

it.each([[null, 'POST', ''], [12, 'PUT', '/12']])('passes a scoped charging receipt and the original identity for edit %s', async (editId, method, suffix) => {
  const original = { owner_key: 'displayed-account' }
  workerMessage.mockResolvedValue({ success: true, handlesReplay: true })
  const options = { ...mutationOptions(editId ? 95 : null), _receiptIdentity: original }
  const data = { vehicle_id: 2, billed_total: '0.00', receipt_attachment_id: 23, receipt_revision: 9 }
  await saveExpenseWithReceipt({ resource: 'charging', editId, payload: data, attachmentId: 23, config: options })
  expect(requireCurrentIdentity).toHaveBeenCalledWith(original)
  expect(workerMessage).toHaveBeenCalledWith('SAVE_RECEIPT_EXPENSE', {
    identity: original, online: true,
    parent: { method, path: '/api/vehicles/2/charging' + suffix, payload: data, headers: options.headers },
    receipt: expect.objectContaining({ blob: null, attachmentId: 23 }),
  })
})
