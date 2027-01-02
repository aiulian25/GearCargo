// FIX-266: the bulk discard sends the drafts that were on screen when it was confirmed.
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import OfflineQueueReview from '../components/PWA/OfflineQueueReview'
import { LanguageProvider } from '../contexts/LanguageContext'
import { translations } from '../i18n/translations'

const text = translations.en.pwa.sync
const draft = (id, version, name) => ({ id, version, timestamp: Date.now(), recoverable: true, path: '/api/vehicles',
  method: 'POST', body: JSON.stringify({ name }), reason: 'validation_failed', error: { httpStatus: 422 } })
const CHANGED = 'The unsent changes are no longer as shown. Nothing was discarded. Review them and decide again.'

function mount(reviewPaused) {
  localStorage.setItem('language', 'en')
  render(<LanguageProvider><OfflineQueueReview pausedCount={1} legacyCount={0} pendingSyncCount={0} reviewPaused={reviewPaused} /></LanguageProvider>)
}
const discards = reviewPaused => reviewPaused.mock.calls.map(([request]) => request).filter(request => request?.type === 'discard')
afterEach(() => { cleanup(); localStorage.clear() })

it('discards the drafts and versions that were listed when the question was asked', async () => {
  const reviewPaused = vi.fn(async request => (request === 'list' ? { entries: [draft('a', 'v1', 'Original'), draft('b', 'v7', 'Other')] } : { success: true }))
  mount(reviewPaused)

  fireEvent.click(screen.getByRole('button', { name: text.discardPaused }))
  fireEvent.click(await screen.findByRole('button', { name: translations.en.common.confirm }))

  await waitFor(() => expect(discards(reviewPaused)).toHaveLength(1))
  expect(discards(reviewPaused)[0]).toEqual({ type: 'discard', rows: [{ id: 'a', version: 'v1' }, { id: 'b', version: 'v7' }] })
})

it('says so, discards nothing and shows the drafts as they are now when one changed meanwhile', async () => {
  let listed = [draft('a', 'v1', 'Original')]
  const reviewPaused = vi.fn(async request => {
    if (request === 'list') return { entries: listed }
    throw new Error(CHANGED)
  })
  mount(reviewPaused)
  fireEvent.click(screen.getByRole('button', { name: text.recovery.review }))
  fireEvent.click(await screen.findByRole('button', { name: text.recovery.reviewDraft }))
  expect(screen.getByDisplayValue('Original')).toBeTruthy()

  fireEvent.click(screen.getByRole('button', { name: text.discardPaused }))
  await screen.findByRole('button', { name: translations.en.common.confirm })
  listed = [draft('a', 'v2', 'Vehicle changed')]
  fireEvent.click(screen.getByRole('button', { name: translations.en.common.confirm }))

  expect((await screen.findByText(CHANGED))).toBeTruthy()
  expect(discards(reviewPaused)).toEqual([{ type: 'discard', rows: [{ id: 'a', version: 'v1' }] }])
  expect(screen.queryByRole('button', { name: translations.en.common.confirm })).toBeNull()
  fireEvent.click(await screen.findByRole('button', { name: text.recovery.reviewDraft }))
  expect(screen.getByDisplayValue('Vehicle changed')).toBeTruthy()
})

it('asks for nothing when the confirmation is cancelled', async () => {
  const reviewPaused = vi.fn(async () => ({ entries: [draft('a', 'v1', 'Original')] }))
  mount(reviewPaused)

  fireEvent.click(screen.getByRole('button', { name: text.discardPaused }))
  fireEvent.click(await screen.findByRole('button', { name: translations.en.common.cancel }))

  expect(discards(reviewPaused)).toEqual([])
})
