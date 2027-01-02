// FIX-100: the required password change shows the server's 0-100 score and three bands.
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { translations } from '../i18n/translations'
import { authApi } from '../services/api'
import ForcePasswordChange from '../pages/auth/ForcePasswordChange'

vi.mock('../services/api', () => ({ authApi: { validatePassword: vi.fn(), changePassword: vi.fn() } }))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 1 }, refreshUser: vi.fn(), logout: vi.fn() }) }))
vi.mock('../contexts/LanguageContext', () => ({ useTranslation: () => ({
  t: key => key.split('.').reduce((value, part) => value?.[part], translations.en),
}) }))

const labels = translations.en.profile
const FIRST_PASSWORD = 'first-long-passphrase'
const SECOND_PASSWORD = 'second-long-passphrase'

afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

const open = () => render(<MemoryRouter><ForcePasswordChange /></MemoryRouter>)
const type = value => act(async () => {
  fireEvent.change(screen.getByLabelText(labels.newPassword), { target: { value } })
})
const bar = () => document.querySelector('.h-2 > div')

it.each([
  [0, 'weak', labels.passwordWeak],
  [55, 'medium', labels.passwordMedium],
  [85, 'strong', labels.passwordStrong],
])('shows a score of %i as its width and the %s label', async (score, strength, label) => {
  authApi.validatePassword.mockResolvedValue({ data: { is_valid: true, errors: [], strength_score: score, strength } })
  open()
  await type(FIRST_PASSWORD)
  expect(bar().style.width).toBe(`${score}%`)
  expect(screen.getByText(label)).toBeTruthy()
})

it('shows no strength when the check fails', async () => {
  authApi.validatePassword.mockRejectedValue(new Error('offline'))
  open()
  await type(FIRST_PASSWORD)
  expect(bar()).toBeNull()
})

it('keeps the strength of the password now typed when an earlier check answers late', async () => {
  const earlier = Promise.withResolvers()
  authApi.validatePassword.mockReturnValueOnce(earlier.promise)
    .mockResolvedValueOnce({ data: { strength_score: 85, strength: 'strong' } })
  open()
  await type(FIRST_PASSWORD)
  await type(SECOND_PASSWORD)
  await act(async () => earlier.resolve({ data: { strength_score: 10, strength: 'weak' } }))
  expect(bar().style.width).toBe('85%')
  expect(screen.getByText(labels.passwordStrong)).toBeTruthy()
  expect(screen.queryByText(labels.passwordWeak)).toBeNull()
})
