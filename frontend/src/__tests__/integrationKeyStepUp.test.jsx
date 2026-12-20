import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import IntegrationSettings from '../components/settings/IntegrationSettings'
import { widgetApi } from '../services/api'
import { translations } from '../i18n/translations'

// Finding acf_67fc45e5: the widget API key outlives every session, so the server issues it only against
// the password (and the 2FA code); the screen asks for them before it asks for a key.
const auth = vi.hoisted(() => ({ user: null }))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => auth }))
vi.mock('../contexts/LanguageContext', () => {
  const t = (key) => {
    const value = key.split('.').reduce((item, part) => item?.[part], translations.en)
    return typeof value === 'string' ? value : undefined
  }
  return { useLanguage: () => ({ t }), useTranslation: () => ({ t, language: 'en' }) }
})
vi.mock('../services/api', () => ({
  widgetApi: { getApiKey: vi.fn(), generateApiKey: vi.fn(), revokeApiKey: vi.fn() },
}))
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }))

const en = translations.en
const PASSWORD = 'Current-password-1'
const TOTP_CODE = '123456'
const ISSUED_KEY = 'a'.repeat(64)
const PREFIX_LENGTH = 8

beforeEach(() => {
  vi.clearAllMocks()
  auth.user = { id: 1, two_factor_enabled: false }
  widgetApi.getApiKey.mockResolvedValue({ data: { has_key: false, prefix: null } })
  widgetApi.generateApiKey.mockResolvedValue({ data: { raw_key: ISSUED_KEY, prefix: ISSUED_KEY.slice(0, PREFIX_LENGTH) } })
})
afterEach(cleanup)

async function openVerification() {
  render(<IntegrationSettings />)
  fireEvent.click(await screen.findByRole('button', { name: en.integrations.generate }))
  await screen.findByText(en.profile.verifyIdentity)
}

function confirmWith(password, totpCode) {
  fireEvent.change(screen.getByLabelText(en.profile.currentPassword), { target: { value: password } })
  if (totpCode) {
    fireEvent.change(screen.getByLabelText(en.profile.twoFactorCode), { target: { value: totpCode } })
  }
  fireEvent.click(screen.getByRole('button', { name: en.common.confirm }))
}

it('asks for the password before it asks for a key, and sends it', async () => {
  await openVerification()
  expect(widgetApi.generateApiKey).not.toHaveBeenCalled()

  confirmWith(PASSWORD)

  await waitFor(() => expect(widgetApi.generateApiKey).toHaveBeenCalledWith({ password: PASSWORD, totp_code: undefined }))
  expect(await screen.findByText(ISSUED_KEY)).toBeTruthy()
})

it('asks for the 2FA code as well when two-factor sign-in is on', async () => {
  auth.user = { id: 1, two_factor_enabled: true }
  await openVerification()

  confirmWith(PASSWORD, TOTP_CODE)

  await waitFor(() => expect(widgetApi.generateApiKey).toHaveBeenCalledWith({ password: PASSWORD, totp_code: TOTP_CODE }))
})
