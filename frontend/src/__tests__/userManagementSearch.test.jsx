// FIX-096: a new user search starts at page one, and an older answer arriving last is ignored.
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import UserManagement from '../components/admin/UserManagement'
import { adminApi } from '../services/api'

vi.mock('../contexts/LanguageContext', () => ({ useTranslation: () => ({ t: key => key }) }))
vi.mock('../hooks/useDateFormat', () => ({ useDateFormat: () => ({ formatDate: value => value, formatDateTime: value => value, formatDateShort: value => value }) }))
vi.mock('../services/api', () => ({ adminApi: { getStats: vi.fn(async () => ({ data: {} })), getUsers: vi.fn() } }))
afterEach(() => { cleanup(); vi.clearAllMocks() })

const people = (...names) => ({ data: { users: names.map((name, index) => ({ id: index + 1, username: name, email: `${name}@example.invalid` })), pages: 2 } })
const field = container => container.querySelector('input[placeholder="admin.searchUsers"]')

it('asks for page one when the query changes on page two', async () => {
  adminApi.getUsers.mockResolvedValue(people('first'))
  const { container } = render(<UserManagement />)
  await screen.findByText('first')
  fireEvent.click(screen.getByRole('button', { name: 'expensePages.next' }))
  await waitFor(() => expect(adminApi.getUsers).toHaveBeenLastCalledWith(2, 10, ''))

  fireEvent.change(field(container), { target: { value: 'one' } })

  await waitFor(() => expect(adminApi.getUsers).toHaveBeenLastCalledWith(1, 10, 'one'))
})

it('shows the answer to the latest query when an earlier one answers last', async () => {
  adminApi.getUsers.mockResolvedValueOnce(people('everyone'))
  const { container } = render(<UserManagement />)
  await screen.findByText('everyone')
  const earlier = Promise.withResolvers(), later = Promise.withResolvers()
  adminApi.getUsers.mockReturnValueOnce(earlier.promise).mockReturnValueOnce(later.promise)
  fireEvent.change(field(container), { target: { value: 'a' } })
  await waitFor(() => expect(adminApi.getUsers).toHaveBeenCalledTimes(2))
  fireEvent.change(field(container), { target: { value: 'ab' } })
  await waitFor(() => expect(adminApi.getUsers).toHaveBeenCalledTimes(3))

  await act(async () => later.resolve(people('ab-match')))
  await act(async () => earlier.resolve(people('a-first')))

  expect(screen.getByText('ab-match')).toBeTruthy()
  expect(screen.queryByText('a-first')).toBeNull()
})
