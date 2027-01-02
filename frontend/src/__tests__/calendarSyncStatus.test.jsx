import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import CalendarSyncStatus from '../components/settings/CalendarSyncStatus'
import { calendarApi } from '../services/api'
import { translations } from '../i18n/translations'

vi.mock('../services/api', () => ({ calendarApi: { getSyncJobStatus: vi.fn(), retrySync: vi.fn() } }))
vi.mock('../contexts/LanguageContext', () => ({ useTranslation: () => ({ t: key => key.split('.').reduce((value, part) => value?.[part], translations.en) || key }) }))
afterEach(() => { cleanup(); vi.restoreAllMocks() })
beforeEach(() => {
  vi.clearAllMocks()
  calendarApi.getSyncJobStatus.mockResolvedValue({ data: { sources: [
    { id: 'offline', name: 'Offline calendar', enabled: true, pending: 0, synced: 2, retrying: 1, failed: 0, paused: 0, next_attempt_at: '2028-01-01T12:00:00' },
    { id: 'working', name: 'Working calendar', enabled: true, pending: 0, synced: 3, retrying: 0, failed: 0, paused: 0 },
  ] } })
  calendarApi.retrySync.mockResolvedValue({ data: { queued: true } })
})

it('shows independent source progress and retries only the selected source', async () => {
  render(<CalendarSyncStatus />)
  expect(await screen.findByText('Offline calendar')).toBeTruthy()
  expect(screen.getByText('Working calendar')).toBeTruthy()
  expect(screen.getByText('Changes applied: 3 · Waiting: 0')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Retry changes' }))
  await waitFor(() => expect(calendarApi.retrySync).toHaveBeenCalledWith('offline'))
  await waitFor(() => expect(calendarApi.getSyncJobStatus).toHaveBeenCalledTimes(2))
})

it('makes disabled/paused work visible without offering a misleading retry', async () => {
  calendarApi.getSyncJobStatus.mockResolvedValue({ data: { sources: [
    { id: 'paused', name: 'Disabled calendar', enabled: false, pending: 0, synced: 0, retrying: 0, failed: 0, paused: 2 },
  ] } })
  render(<CalendarSyncStatus />)
  expect(await screen.findByText('Sync is disabled for this source.')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Retry changes' }).disabled).toBe(true)
})

it('reports a status failure without rendering provider exception text or credentials', async () => {
  calendarApi.getSyncJobStatus.mockRejectedValueOnce(new Error('https://user:secret@private.example.invalid'))
  render(<CalendarSyncStatus />)
  expect((await screen.findByRole('alert')).textContent).toBe(translations.en.calendarQueue.unavailable)
  expect(document.body.textContent).not.toContain('secret')
})

it('has queue status text in all supported languages', () => {
  for (const lang of ['ro', 'es']) expect(Object.keys(translations[lang].calendarQueue).sort()).toEqual(Object.keys(translations.en.calendarQueue).sort())
})

// FIX-071: the next retry time is parsed once, whether it carries its zone or not, and left out when absent.
it.each([
  ['UTC', '2028-01-01T12:00:00Z'],
  ['offset', '2028-01-01T14:00:00+02:00'],
  ['legacy without a zone', '2028-01-01T12:00:00'],
])('shows the next retry for a %s time', async (_name, sent) => {
  calendarApi.getSyncJobStatus.mockResolvedValue({ data: { sources: [
    { id: 'offline', name: 'Offline calendar', enabled: true, pending: 0, synced: 0, retrying: 5, failed: 0, paused: 0, next_attempt_at: sent },
  ] } })
  render(<CalendarSyncStatus />)
  const label = translations.en.calendarQueue.nextRetry
  const line = await screen.findByText(text => text.startsWith(`${label}:`))
  expect(line.textContent).toBe(`${label}: ${new Date(Date.UTC(2028, 0, 1, 12)).toLocaleString()}`)
  expect(line.textContent).not.toContain('Invalid Date')
})

it('leaves the next retry line out when there is no time', async () => {
  calendarApi.getSyncJobStatus.mockResolvedValue({ data: { sources: [
    { id: 'offline', name: 'Offline calendar', enabled: true, pending: 5, synced: 0, retrying: 0, failed: 0, paused: 0, next_attempt_at: null },
  ] } })
  render(<CalendarSyncStatus />)
  await screen.findByText('Offline calendar')
  expect(screen.queryByText(text => text.startsWith(`${translations.en.calendarQueue.nextRetry}:`))).toBeNull()
})

// FIX-261: an older poll that answers after a newer one changes nothing, whether it succeeded or failed.
describe('polls that answer out of order', () => {
  const waitingSource = { id: 'offline', name: 'Offline calendar', enabled: true, pending: 5, synced: 0, retrying: 0, failed: 0, paused: 0 }
  const retryingSource = { ...waitingSource, pending: 0, retrying: 5 }

  it.each([
    ['a success', older => older.resolve({ data: { sources: [retryingSource] } })],
    ['a failure', older => older.reject(new Error('offline'))],
  ])('keeps the newest answer when an older poll returns %s last', async (_name, finishOlder) => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const older = Promise.withResolvers()
      calendarApi.getSyncJobStatus.mockReturnValueOnce(older.promise)
        .mockResolvedValue({ data: { sources: [waitingSource] } })
      render(<CalendarSyncStatus />)
      await act(async () => { await vi.advanceTimersByTimeAsync(10000) })
      expect(await screen.findByText('Changes applied: 0 · Waiting: 5')).toBeTruthy()

      await act(async () => { finishOlder(older) })

      expect(screen.getByText('Changes applied: 0 · Waiting: 5')).toBeTruthy()
      expect(screen.queryByRole('button', { name: 'Retry changes' })).toBeNull()
      expect(screen.queryByRole('alert')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})
