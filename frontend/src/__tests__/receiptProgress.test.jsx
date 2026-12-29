import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import ReceiptProgress from '../components/PWA/ReceiptProgress'
import ReceiptDraftReview from '../components/PWA/ReceiptDraftReview'
import { mutationDb } from '../db/mutationQueue'
import { LanguageProvider } from '../contexts/LanguageContext'
import { getBoundIdentity } from '../utils/offlineIdentity'
import { saveExpenseWithReceipt } from '../utils/receiptExpense'
import { receiptResources } from '../utils/receiptProtocol'
import { translations } from '../i18n/translations'

vi.mock('../utils/offlineIdentity', () => ({
  getBoundIdentity: vi.fn(), requireCurrentIdentity: vi.fn(),
  workerMessage: vi.fn(async () => ({ success: true, handlesReplay: true })),
}))

const owner = { owner_id: 1, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) }
const second = { ...owner, owner_id: 2, owner_key: 'c'.repeat(64) }
const id = owner.owner_key + ':first'
const other = owner.owner_key + ':other'
const state = { identity: owner, privateUntil: Date.now() + 60000 }
let rows, waiting

beforeEach(() => {
  vi.useFakeTimers()
  rows = []
  waiting = []
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: new EventTarget() })
  getBoundIdentity.mockReturnValue(owner)
  vi.spyOn(mutationDb, 'transaction').mockImplementation((...args) => args.at(-1)())
  vi.spyOn(mutationDb.state, 'get').mockResolvedValue(state)
  vi.spyOn(mutationDb.receipts, 'where').mockImplementation(key => ({ equals: value => ({
    toArray: () => rows.filter(row => row[key] === value),
  }) }))
  vi.spyOn(mutationDb.pending, 'where').mockImplementation(() => ({ anyOf: ids => ({
    primaryKeys: () => waiting.filter(key => ids.includes(key)),
  }) }))
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
  localStorage.removeItem('language')
  delete navigator.serviceWorker
})

const mount = async (language = 'en') => {
  localStorage.setItem('language', language)
  await act(async () => {
    render(<MemoryRouter><LanguageProvider><ReceiptProgress /></LanguageProvider></MemoryRouter>)
  })
}

const show = stage => expect(screen.getByRole('status').querySelector('[data-receipt-status]')
  ?.dataset.receiptStatus).toBe(stage)

function send(stage, details = {}) {
  act(() => navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: {
    type: 'RECEIPT_PROGRESS', id, identity: owner, resource: 'fuel', vehicleId: 7, parentId: 8, stage, ...details,
  } })))
}

it.each(receiptResources)('shows the local commit and waits for a verified link for %s', async resource => {
  await mount()
  await act(async () => {
    await saveExpenseWithReceipt({ resource, payload: { vehicle_id: 7 }, attachmentId: 9,
      config: { headers: { 'Idempotency-Key': 'first' } } })
  })
  show('saved')
  expect(document.activeElement).toBe(screen.getByRole('link'))
  document.activeElement.blur()
  send('syncing', { resource })
  show('syncing')
  expect(document.activeElement).toBe(document.body)
  send('parent', { resource })
  show('saved')
  send('linked', { resource, parentId: null })
  show('saved')
  send('linked', { resource })
  show('synced')
  expect(screen.queryByRole('link')).toBeNull()
  act(() => vi.advanceTimersByTime(5000))
  show(undefined)
})

it.each(['en', 'ro', 'es'])('announces translated recovery and success in %s', async language => {
  await mount(language)
  const labels = translations[language].pwa.sync
  for (const stage of ['saved', 'syncing', 'action', 'linked']) {
    send(stage)
    const live = screen.getByRole('status')
    expect(live.getAttribute('aria-live')).toBe('polite')
    expect(live.textContent).toContain(labels.receipts.progress[stage === 'linked' ? 'synced' : stage])
    if (stage !== 'linked') {
      expect(screen.getByRole('link', { name: labels.syncStatus }).getAttribute('href')).toBe('/settings#offline-changes')
    }
  }
})

it('restores paused parents separately from pending writes and never treats removal as success', async () => {
  rows = [id, other].map(key => ({ id: key, ownerKey: owner.owner_key, status: 'waiting_parent' }))
  waiting = [other]
  await mount()
  show('action')
  send('syncing', { id: other })
  send('linked', { id: other })
  show('action')
  send('removed')
  show(undefined)
})

it('keeps the document accessible and clears the action notice when its paused fuel draft is discarded', async () => {
  rows = [{ id, ownerKey: owner.owner_key, reviewed: true, resource: 'fuel', vehicleId: 7,
    attachmentId: 9, status: 'waiting_parent' }]
  await mount()
  show('action')
  await act(async () => {
    render(<LanguageProvider><ReceiptDraftReview count={1} online
      reviewReceipts={async () => ({ entries: rows })} /></LanguageProvider>)
  })
  expect(screen.getByRole('link', { name: translations.en.pwa.sync.receipts.uploadedFile })
    .getAttribute('href')).toBe('/vehicles/7/search?open=9')
  expect(screen.queryByRole('button')).toBeNull()
  rows = []
  await act(async () => {
    navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'SYNC_QUEUE_UPDATED' } }))
  })
  show(undefined)
})

it('preserves other paused receipts while new events arrive during the initial read', async () => {
  const opening = Promise.withResolvers()
  mutationDb.state.get.mockReturnValueOnce(opening.promise)
  rows = [{ id, ownerKey: owner.owner_key, status: 'rejected', parentId: 8 },
    { id: other, ownerKey: owner.owner_key, status: 'mutation_conflict', parentId: 11 }]
  await mount()
  send('linked', { id: other })
  await act(async () => opening.resolve(state))
  show('action')
  send('removed')
  show(undefined)
})

it('clears progress at logout and ignores messages and late reads from a previous session', async () => {
  await mount()
  send('saved')
  const opening = Promise.withResolvers()
  mutationDb.state.get.mockReturnValueOnce(opening.promise)
  navigator.serviceWorker.dispatchEvent(new Event('controllerchange'))
  rows = [{ id, ownerKey: owner.owner_key, status: 'retry', parentId: 8 }]
  getBoundIdentity.mockReturnValue(null)
  act(() => window.dispatchEvent(new Event('offline-identity-changed')))
  show(undefined)
  getBoundIdentity.mockReturnValue(second)
  await act(async () => window.dispatchEvent(new Event('offline-identity-changed')))
  await act(async () => opening.resolve(state))
  send('action')
  send('linked', { identity: second })
  show(undefined)
  getBoundIdentity.mockReturnValue({ ...owner, generation: 'd'.repeat(64) })
  send('linked')
  show(undefined)
})

it('does not infer success from an empty list or a failed read', async () => {
  await mount()
  send('saved')
  const reconcile = () => act(async () => {
    navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'SYNC_QUEUE_UPDATED' } }))
  })
  mutationDb.state.get.mockRejectedValueOnce(new Error('Storage unavailable'))
  await reconcile()
  show('saved')
  await reconcile()
  show(undefined)
})
