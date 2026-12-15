import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import TwoFactorSetup from '../components/settings/TwoFactorSetup'
import { translations } from '../i18n/translations'

const { api, auth } = vi.hoisted(() => ({
  api: { post: vi.fn() },
  auth: { refreshUser: vi.fn() },
}))
vi.mock('../services/api', () => ({ default: api }))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => auth }))
vi.mock('../contexts/LanguageContext', () => {
  const t = (key) => {
    const value = key.split('.').reduce((item, part) => item?.[part], translations.en)
    if (typeof value !== 'string') throw new Error(`Missing translation: ${key}`)
    return value
  }
  return { useTranslation: () => ({ t }) }
})
vi.mock('../hooks/useDateFormat', () => ({
  useDateFormat: () => ({ formatDate: String, formatDateTime: String }),
}))
vi.mock('jspdf', () => ({ jsPDF: vi.fn() }))

const en = translations.en
// Audit N-02: the server issues new backup codes only for the password and a second factor
// (backend/tests/test_backup_code_regeneration_step_up.py).
const REGENERATE_ENDPOINT = '/auth/2fa/regenerate-backup'
const PASSWORD = 'StrongPass123!'
const AUTHENTICATOR_CODE = '123456'
const BACKUP_CODE = 'ABCD1234'
const BACKUP_CODE_AS_TYPED = ` ${BACKUP_CODE} `
const BLANK_CODE = '   '
const ISSUED_CODES = ['1A2B3C4D', '5E6F7A8B']
const FORBIDDEN_STATUS = 403
const CODE_REFUSAL = 'Invalid or missing 2FA code'

afterEach(cleanup)
beforeEach(() => {
  vi.clearAllMocks()
  api.post.mockResolvedValue({ data: { backup_codes: ISSUED_CODES } })
})

const clickAndSettle = async (element) => {
  await act(async () => { fireEvent.click(element) })
}
const typeInto = (element, value) => fireEvent.change(element, { target: { value } })
const passwordField = () => screen.getByLabelText(en.common.password)
const codeField = () => screen.getByLabelText(en.twoFactor.disableCodeLabel)
const openButton = () => screen.getByRole('button', { name: en.twoFactor.regenerateBackup })
const submitButton = () => screen.getByRole('button', { name: en.twoFactor.regenerate })

const openRegenerateForm = async () => {
  render(<TwoFactorSetup isOpen isEnabled onClose={vi.fn()} />)
  await clickAndSettle(openButton())
}

const submitWith = async (code) => {
  await openRegenerateForm()
  typeInto(passwordField(), PASSWORD)
  typeInto(codeField(), code)
  await clickAndSettle(submitButton())
}

it('asks for the password and an authentication code, and waits for both', async () => {
  await openRegenerateForm()

  expect(submitButton().disabled).toBe(true)
  typeInto(passwordField(), PASSWORD)
  expect(submitButton().disabled).toBe(true)
  typeInto(codeField(), BLANK_CODE)
  expect(submitButton().disabled).toBe(true)
  typeInto(codeField(), AUTHENTICATOR_CODE)
  expect(submitButton().disabled).toBe(false)
  expect(api.post).not.toHaveBeenCalled()
})

it('sends six digits as an authenticator code and shows the new codes', async () => {
  await submitWith(AUTHENTICATOR_CODE)

  expect(api.post).toHaveBeenCalledTimes(1)
  expect(api.post).toHaveBeenCalledWith(REGENERATE_ENDPOINT, { password: PASSWORD, totp_code: AUTHENTICATOR_CODE })
  for (const issuedCode of ISSUED_CODES) expect(screen.getByText(issuedCode)).toBeTruthy()
  expect(screen.queryByLabelText(en.common.password)).toBeNull()
})

it('sends anything else as a backup code, without the spaces around it', async () => {
  await submitWith(BACKUP_CODE_AS_TYPED)

  expect(api.post).toHaveBeenCalledWith(REGENERATE_ENDPOINT, { password: PASSWORD, backup_code: BACKUP_CODE })
})

it('keeps the form open and says why when the code is refused', async () => {
  api.post.mockRejectedValue({ response: { status: FORBIDDEN_STATUS, data: { error: CODE_REFUSAL } } })

  await submitWith(AUTHENTICATOR_CODE)

  expect(screen.getByText(CODE_REFUSAL)).toBeTruthy()
  expect(passwordField().value).toBe(PASSWORD)
  expect(codeField().value).toBe(AUTHENTICATOR_CODE)
  for (const issuedCode of ISSUED_CODES) expect(screen.queryByText(issuedCode)).toBeNull()
})

it('forgets the password and the code on Cancel', async () => {
  await openRegenerateForm()
  typeInto(passwordField(), PASSWORD)
  typeInto(codeField(), AUTHENTICATOR_CODE)

  await clickAndSettle(screen.getByRole('button', { name: en.common.cancel }))
  await clickAndSettle(openButton())

  expect(passwordField().value).toBe('')
  expect(codeField().value).toBe('')
  expect(api.post).not.toHaveBeenCalled()
})
