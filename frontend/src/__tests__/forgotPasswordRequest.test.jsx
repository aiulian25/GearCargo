// FIX-002 (authentication review): a request that was not confirmed is retryable, and an accepted one promises no delivery.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import toast from 'react-hot-toast'
import ForgotPassword from '../pages/auth/ForgotPassword'
import { authApi } from '../services/api'
import { translations } from '../i18n/translations'

vi.mock('../services/api', () => ({ authApi: { requestPasswordReset: vi.fn() } }))
vi.mock('react-hot-toast', () => ({ default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }))
let language = 'en'
vi.mock('../contexts/LanguageContext', () => ({ useLanguage: () => ({
  t: key => key.split('.').reduce((value, part) => value?.[part], translations[language]),
}) }))

const ADDRESS = 'driver@example.invalid'
const OTHER_ADDRESS = 'nobody@example.invalid'
const FAILURES = {
  offline: Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' }),
  timeout: Object.assign(new Error('timeout of 30000ms exceeded'), { code: 'ECONNABORTED' }),
  unavailable: Object.assign(new Error('Service Unavailable'), { response: { status: 503, data: {} } }),
}

afterEach(cleanup)
beforeEach(() => { vi.clearAllMocks(); language = 'en' })

const text = () => translations[language].auth
const field = () => screen.getByLabelText(text().emailAddress)
const send = () => screen.getByRole('button', { name: text().sendResetLink })

async function request(address = ADDRESS) {
  fireEvent.change(field(), { target: { value: address } })
  await act(async () => { fireEvent.click(send()) })
}

const open = () => render(<MemoryRouter><ForgotPassword /></MemoryRouter>)

describe.each(Object.keys(FAILURES))('a request that fails (%s)', kind => {
  it('keeps the form, says it could not be confirmed and claims no e-mail', async () => {
    authApi.requestPasswordReset.mockRejectedValueOnce(FAILURES[kind])
    open()
    await request()
    expect(screen.getByRole('alert').textContent).toBe(text().resetRequestUnconfirmed)
    expect(field().value).toBe(ADDRESS)
    expect(screen.queryByText(text().resetRequestReceived)).toBeNull()
    expect(screen.queryByText(text().resetEmailInstructions)).toBeNull()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('can be tried again and then shows the accepted answer', async () => {
    authApi.requestPasswordReset.mockRejectedValueOnce(FAILURES[kind]).mockResolvedValueOnce({ data: {} })
    open()
    await request()
    await act(async () => { fireEvent.click(send()) })
    expect(authApi.requestPasswordReset).toHaveBeenCalledTimes(2)
    expect(screen.getByText(text().resetRequestReceived)).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('an accepted request', () => {
  it.each([ADDRESS, OTHER_ADDRESS])('gives the same conditional answer for %s, with no delivery promise', async address => {
    authApi.requestPasswordReset.mockResolvedValueOnce({ data: {} })
    open()
    await request(address)
    const page = document.body.textContent
    for (const key of ['resetRequestReceived', 'resetEmailSentTo', 'resetEmailInstructions', 'resetEmailNotArriving']) {
      expect(page).toContain(text()[key])
    }
    expect(page).toContain(address)
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('shows the button as busy while the answer is awaited', async () => {
    const pending = Promise.withResolvers()
    authApi.requestPasswordReset.mockReturnValueOnce(pending.promise)
    open()
    fireEvent.change(field(), { target: { value: ADDRESS } })
    fireEvent.click(send())
    await waitFor(() => expect(document.querySelector('button[type="submit"]').disabled).toBe(true))
    await act(async () => { pending.resolve({ data: {} }) })
    expect(screen.getByText(text().resetRequestReceived)).toBeTruthy()
  })
})

it.each(['en', 'ro', 'es'])('has the wording in %s and no unconditional "sent" message', async chosen => {
  language = chosen
  expect(text().resetEmailSent).toBeUndefined()
  expect(text().checkEmail).toBeUndefined()
  authApi.requestPasswordReset.mockRejectedValueOnce(FAILURES.offline).mockResolvedValueOnce({ data: {} })
  open()
  await request()
  expect(screen.getByRole('alert').textContent).toBe(text().resetRequestUnconfirmed)
  await act(async () => { fireEvent.click(send()) })
  expect(document.body.textContent).toContain(text().resetEmailNotArriving)
})
