// FIX-265: a deletion that conflicts with a newer version shows that version before it can go.
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import OfflineDraftReview from '../components/PWA/OfflineDraftReview'
import { LanguageProvider } from '../contexts/LanguageContext'
import { translations } from '../i18n/translations'

const text = translations.en.pwa.sync.recovery
const changedTask = { id: 1, revision: 12, vehicle_id: 4, title: 'Replace the timing belt', description: 'Booked for Friday', priority: 'high' }
const pausedDeletion = {
  id: 'pending', version: 'v2', timestamp: Date.now(), recoverable: true, path: '/api/todos/1', method: 'DELETE', body: null,
  reason: 'mutation_conflict', error: { httpStatus: 409, code: 'REVISION_CONFLICT' }, current: changedTask,
}

async function review(lists) {
  const reviewPaused = vi.fn(async request => (request === 'list' ? { entries: lists.length > 1 ? lists.shift() : lists[0] } : {}))
  localStorage.setItem('language', 'en')
  render(<LanguageProvider><OfflineDraftReview reviewPaused={reviewPaused} /></LanguageProvider>)
  fireEvent.click(await screen.findByRole('button', { name: text.reviewDraft }))
  return reviewPaused
}
const repairs = reviewPaused => reviewPaused.mock.calls.map(([request]) => request).filter(request => request.type === 'repair')
afterEach(() => { cleanup(); localStorage.clear() })

it('shows the changed record and deletes it only after that version is confirmed', async () => {
  const reviewPaused = await review([[pausedDeletion], []])

  expect(screen.getByRole('cell', { name: changedTask.title })).toBeTruthy()
  expect(screen.getByRole('cell', { name: changedTask.description })).toBeTruthy()
  expect(screen.queryByRole('button', { name: text.apply })).toBeNull()

  fireEvent.click(screen.getByRole('button', { name: text.deleteThisVersion }))
  expect(repairs(reviewPaused)).toEqual([])
  fireEvent.click(screen.getByRole('button', { name: translations.en.common.confirm }))

  await waitFor(() => expect(repairs(reviewPaused)).toHaveLength(1))
  expect(repairs(reviewPaused)[0]).toMatchObject({ id: 'pending', version: 'v2', currentRevision: changedTask.revision })
})

it('deletes nothing when the confirmation is cancelled', async () => {
  const reviewPaused = await review([[pausedDeletion]])

  fireEvent.click(screen.getByRole('button', { name: text.deleteThisVersion }))
  fireEvent.click(screen.getByRole('button', { name: translations.en.common.cancel }))

  expect(repairs(reviewPaused)).toEqual([])
  expect(screen.getByRole('cell', { name: changedTask.title })).toBeTruthy()
})

it.each([
  ['is missing', null],
  ['holds nothing a person can recognise', { id: 1, revision: 12 }],
])('offers no deletion when the saved record %s', async (_case, current) => {
  const reviewPaused = await review([[{ ...pausedDeletion, current }]])

  expect(screen.getByRole('alert').textContent).toBe(text.deleteUnseen)
  expect(screen.queryByRole('button', { name: text.deleteThisVersion })).toBeNull()
  expect(screen.queryByRole('button', { name: text.apply })).toBeNull()
  expect(screen.getByRole('button', { name: text.discard })).toBeTruthy()
  expect(repairs(reviewPaused)).toEqual([])
})

it('asks again with the newer version when the record changed once more', async () => {
  const changedAgain = { ...changedTask, revision: 13, title: 'Replace the timing belt and the water pump' }
  const reviewPaused = await review([[pausedDeletion], [{ ...pausedDeletion, version: 'v3', current: changedAgain }]])
  fireEvent.click(screen.getByRole('button', { name: text.deleteThisVersion }))
  fireEvent.click(screen.getByRole('button', { name: translations.en.common.confirm }))
  await waitFor(() => expect(repairs(reviewPaused)).toHaveLength(1))

  fireEvent.click(await screen.findByRole('button', { name: text.reviewDraft }))

  expect(screen.getByRole('cell', { name: changedAgain.title })).toBeTruthy()
  expect(screen.queryByRole('button', { name: translations.en.common.confirm })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: text.deleteThisVersion }))
  fireEvent.click(screen.getByRole('button', { name: translations.en.common.confirm }))
  await waitFor(() => expect(repairs(reviewPaused)).toHaveLength(2))
  expect(repairs(reviewPaused)[1]).toMatchObject({ version: 'v3', currentRevision: 13 })
})

it('still compares and queues an edit as before', async () => {
  const edit = { ...pausedDeletion, method: 'PUT', body: JSON.stringify({ title: 'My title' }) }
  const reviewPaused = await review([[edit], []])

  expect(screen.getByRole('cell', { name: 'My title' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: text.apply }))

  await waitFor(() => expect(repairs(reviewPaused)).toHaveLength(1))
})
