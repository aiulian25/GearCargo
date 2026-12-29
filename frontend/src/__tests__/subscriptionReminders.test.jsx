import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import toast from 'react-hot-toast'
import SubscriptionReminders from '../components/settings/SubscriptionReminders'
import { calendarApi } from '../services/api'
import { translations } from '../i18n/translations'

vi.mock('../services/api', () => ({ calendarApi: { getSyncStatus: vi.fn(), syncAll: vi.fn() } }))
vi.mock('react-hot-toast', () => ({ default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }))
vi.mock('../contexts/LanguageContext', () => ({ useTranslation: () => ({
  t: (key, values) => Object.entries(values || {}).reduce(
    (text, [name, value]) => text.replace(`{${name}}`, value),
    key.split('.').reduce((value, part) => value?.[part], translations.en) || key),
}) }))

const status = (inSubscription, canBeAdded) => ({ data: { in_subscription: inSubscription, can_be_added: canBeAdded } })
afterEach(cleanup)
beforeEach(() => vi.clearAllMocks())

it('shows how many reminders the subscription has and adds the pending ones on request (FIX-016)', async () => {
  calendarApi.getSyncStatus.mockResolvedValueOnce(status(1, 3)).mockResolvedValue(status(4, 0))
  calendarApi.syncAll.mockResolvedValue({ data: { updated: 3 } })
  render(<SubscriptionReminders />)
  expect(await screen.findByText('Reminders in the subscription: 1')).toBeTruthy()
  expect(calendarApi.syncAll).not.toHaveBeenCalled()

  fireEvent.click(screen.getByRole('button', { name: 'Add 3 pending reminders' }))
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Reminders added to the subscription: 3'))
  expect(await screen.findByText('Reminders in the subscription: 4')).toBeTruthy()
  expect(screen.queryByRole('button')).toBeNull()
  expect(calendarApi.syncAll).toHaveBeenCalledTimes(1)
})

it('offers nothing to add when every pending reminder is already in', async () => {
  calendarApi.getSyncStatus.mockResolvedValue(status(2, 0))
  render(<SubscriptionReminders />)
  expect(await screen.findByText('Reminders in the subscription: 2')).toBeTruthy()
  expect(screen.queryByRole('button')).toBeNull()
})

it('says so when adding fails and keeps the offer', async () => {
  calendarApi.getSyncStatus.mockResolvedValue(status(0, 2))
  calendarApi.syncAll.mockRejectedValue(new Error('offline'))
  render(<SubscriptionReminders />)
  fireEvent.click(await screen.findByRole('button', { name: 'Add 2 pending reminders' }))
  await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
  expect(screen.getByRole('button', { name: 'Add 2 pending reminders' }).disabled).toBe(false)
})

it('has the subscription strings in every language', () => {
  for (const language of ['en', 'ro', 'es']) {
    for (const key of ['subscribeHint', 'subscriptionCount', 'subscriptionAddAll', 'subscriptionAdded']) {
      expect(translations[language].calendar[key]).toBeTruthy()
    }
    expect(translations[language].reminderDelivery.calendar).toBeTruthy()
  }
})
