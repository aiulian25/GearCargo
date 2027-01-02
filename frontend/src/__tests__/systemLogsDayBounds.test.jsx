// FIX-095: the log panel asks for the chosen days on this browser's clock, the end day included whole.
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import SystemLogs from '../components/admin/SystemLogs'
import { adminApi } from '../services/api'
import { localDayStart, NEXT_DAY } from '../utils/dateFormat'

vi.mock('../contexts/LanguageContext', () => ({ useTranslation: () => ({ t: key => key }) }))
vi.mock('../services/api', () => ({
  adminApi: {
    getLogs: vi.fn(async () => ({ data: { logs: [], total: 0, pages: 0, current_page: 1 } })),
    getLogStats: vi.fn(async () => ({ data: {} })),
    getLogCountries: vi.fn(async () => ({ data: { countries: [] } })),
  },
}))
afterEach(() => { cleanup(); vi.clearAllMocks() })

it('sends the start of the first day and the start of the day after the last one', async () => {
  const { container } = render(<SystemLogs />)
  await waitFor(() => expect(adminApi.getLogs).toHaveBeenCalled())
  fireEvent.click(screen.getByText('common.filter').closest('button'))

  fireEvent.change(container.querySelector('#logs-start-date'), { target: { value: '2026-03-29' } })
  fireEvent.change(container.querySelector('#logs-end-date'), { target: { value: '2026-03-29' } })

  await waitFor(() => expect(adminApi.getLogs).toHaveBeenLastCalledWith(expect.objectContaining({
    startDate: new Date(2026, 2, 29).toISOString(), endBefore: new Date(2026, 2, 30).toISOString(),
  })))
  expect(adminApi.getLogs.mock.calls.at(-1)[0].endDate).toBeUndefined()
})

it('starts a day with a clock change at its own midnight', () => {
  const day = localDayStart('2026-03-29')
  const next = localDayStart('2026-03-29', NEXT_DAY)
  expect([day.getHours(), next.getHours(), next.getDate()]).toEqual([0, 0, 30])
})

// FIX-096: a search is sent from page one, Clear removes it from the request, and late answers are ignored.
it('clears a submitted search from the next request', async () => {
  const { container } = render(<SystemLogs />)
  await waitFor(() => expect(adminApi.getLogs).toHaveBeenCalledTimes(1))
  const field = container.querySelector('input[placeholder="admin.searchLogs"]')
  fireEvent.change(field, { target: { value: 'report' } })
  fireEvent.submit(field.closest('form'))
  await waitFor(() => expect(adminApi.getLogs).toHaveBeenLastCalledWith(expect.objectContaining({ search: 'report', page: 1 })))
  expect(adminApi.getLogs).toHaveBeenCalledTimes(2)

  fireEvent.click(screen.getByText('common.filter').closest('button'))
  fireEvent.click(screen.getByText('common.clearFilters'))

  await waitFor(() => expect(adminApi.getLogs).toHaveBeenCalledTimes(3))
  expect(adminApi.getLogs.mock.calls.at(-1)[0].search).toBeUndefined()
  expect(field.value).toBe('')
})
