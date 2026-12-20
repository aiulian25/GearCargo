import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import TwoFactorSetup from '../components/settings/TwoFactorSetup'
import { translations } from '../i18n/translations'

// Finding acf_af50475e: the server turns 2FA on only for the password
// (backend/tests/test_totp_enrolment_step_up.py), so the verify step asks for it with the code.
const { api, auth } = vi.hoisted(() => ({
  api: { post: vi.fn() },
  auth: { refreshUser: vi.fn() },
}))
vi.mock('../services/api', () => ({ default: api }))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => auth }))
vi.mock('../contexts/LanguageContext', () => {
  const t = (key) => {
    const value = key.split('.').reduce((item, part) => item?.[part], translations.en)
    return typeof value === 'string' ? value : undefined
  }
  return { useTranslation: () => ({ t }) }
})
vi.mock('../hooks/useDateFormat', () => ({
  useDateFormat: () => ({ formatDate: String, formatDateTime: String }),
}))
vi.mock('jspdf', () => ({ jsPDF: vi.fn() }))

const en = translations.en
const SETUP_ENDPOINT = '/auth/2fa/setup'
const VERIFY_ENDPOINT = '/auth/2fa/verify'
const STAGED = { qr_code: 'data:image/png;base64,AAAA', secret: 'JBSWY3DPEHPK3PXP' }
const PASSWORD = 'StrongPass123!'
const AUTHENTICATOR_CODE = '123456'
const ISSUED_CODES = ['1A2B3C4D', '5E6F7A8B']

afterEach(cleanup)
beforeEach(() => {
  vi.clearAllMocks()
  api.post.mockImplementation((endpoint) => Promise.resolve(
    { data: endpoint === SETUP_ENDPOINT ? STAGED : { backup_codes: ISSUED_CODES } }))
})

const typeInto = (element, value) => fireEvent.change(element, { target: { value } })
const verifyButton = () => screen.getByRole('button', { name: en.common.verify })

async function openVerifyStep() {
  await act(async () => { render(<TwoFactorSetup isOpen isEnabled={false} onClose={vi.fn()} />) })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: en.common.next })) })
  typeInto(screen.getByLabelText(en.auth.twoFactorCode), AUTHENTICATOR_CODE)
}

it('does not turn 2FA on with the code alone', async () => {
  await openVerifyStep()

  expect(verifyButton().disabled).toBe(true)
})

it('sends the password with the code', async () => {
  await openVerifyStep()
  typeInto(screen.getByLabelText(en.common.password), PASSWORD)

  await act(async () => { fireEvent.click(verifyButton()) })

  expect(api.post).toHaveBeenCalledWith(VERIFY_ENDPOINT, { code: AUTHENTICATOR_CODE, password: PASSWORD })
})
