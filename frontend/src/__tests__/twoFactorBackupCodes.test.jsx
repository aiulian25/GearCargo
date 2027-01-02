import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import TwoFactorSetup from '../components/settings/TwoFactorSetup'
import { translations } from '../i18n/translations'

const { api, auth, loadJsPDF } = vi.hoisted(() => ({
  api: { post: vi.fn() },
  auth: { refreshUser: vi.fn(), confirmTwoFactorEnabled: vi.fn() },
  loadJsPDF: vi.fn(),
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
vi.mock('../utils/loadJsPDF', () => ({ loadJsPDF }))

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

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
  delete auth.user
})
beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Logo unavailable')))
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

const button = name => screen.getByRole('button', { name })
const download = () => button(en.twoFactor.downloadPDF)

// Exercise the actual PDF writer, replacing only the native download.
async function pdfRecorder() {
  const { jsPDF } = await import('jspdf')
  const save = vi.fn()
  function PDF() {
    const doc = new jsPDF()
    doc.save = save
    return doc
  }
  return { PDF, save }
}

it('loads the PDF only on demand, ignores repeated clicks and keeps Copy available', async () => {
  const { PDF, save } = await pdfRecorder()
  const pending = Promise.withResolvers()
  loadJsPDF.mockReturnValueOnce(pending.promise)
  const writeText = vi.fn()
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  await submitWith(AUTHENTICATOR_CODE)
  expect(loadJsPDF).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()

  const action = download()
  action.focus()
  fireEvent.click(action)
  fireEvent.click(action)
  expect(loadJsPDF).toHaveBeenCalledTimes(1)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(action.getAttribute('aria-disabled')).toBe('true')
  expect(screen.getByRole('status').textContent).toBe(en.twoFactor.preparingPDF)
  expect(document.activeElement).toBe(action)
  fireEvent.click(button(en.common.copy))
  expect(writeText).toHaveBeenCalledWith(ISSUED_CODES.join('\n'))
  expect(save).not.toHaveBeenCalled()

  await act(async () => { pending.resolve(PDF) })
  expect(screen.queryByRole('status')).toBeNull()
  expect(download().getAttribute('aria-disabled')).toBe('false')
  expect(save).toHaveBeenCalledExactlyOnceWith('GearCargo_backup_codes.pdf')
  const bytes = save.mock.contexts[0].output()
  for (const code of ISSUED_CODES) expect(bytes.match(new RegExp(code, 'g'))).toHaveLength(1)
})

it('downloads the codes even when the cached logo is unreadable', async () => {
  const { PDF, save } = await pdfRecorder()
  loadJsPDF.mockResolvedValueOnce(PDF)
  fetch.mockResolvedValueOnce(new Response('Invalid image'))
  await submitWith(AUTHENTICATOR_CODE)
  await clickAndSettle(download())
  expect(save).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('alert')).toBeNull()
})

it('retries failed loading and saving with the same codes and only completes after a save', async () => {
  api.post.mockResolvedValueOnce({ data: { qr_code: 'data:image/png;base64,AAAA', secret: 'fixture' } })
  await act(async () => { render(<TwoFactorSetup isOpen onClose={vi.fn()} />) })
  await clickAndSettle(button(en.common.next))
  typeInto(screen.getByLabelText(en.auth.twoFactorCode), AUTHENTICATOR_CODE)
  typeInto(passwordField(), PASSWORD)
  await clickAndSettle(button(en.common.verify))
  expect(loadJsPDF).not.toHaveBeenCalled()
  const complete = button(en.twoFactor.complete)
  expect(complete.disabled).toBe(true)

  const { PDF, save } = await pdfRecorder()
  loadJsPDF.mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce(PDF).mockResolvedValueOnce(PDF)
  save.mockImplementationOnce(() => { throw new Error('Save failed') })
  await clickAndSettle(download())
  expect(save).not.toHaveBeenCalled()
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(screen.getByRole('alert').textContent).toBe(en.twoFactor.pdfFailed)
    expect(complete.disabled).toBe(true)
    for (const code of ISSUED_CODES) expect(screen.getByText(code)).toBeTruthy()
    await clickAndSettle(button(en.twoFactor.retryPDF))
  }
  expect(save).toHaveBeenCalledTimes(2)
  expect(api.post).toHaveBeenCalledTimes(2)
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByText(en.twoFactor.codesSaved)).toBeTruthy()
  expect(complete.disabled).toBe(false)
})

it('does not download stale codes if the user closes the dialog while loading', async () => {
  const { PDF, save } = await pdfRecorder()
  const pending = Promise.withResolvers()
  loadJsPDF.mockReturnValueOnce(pending.promise)
  await submitWith(AUTHENTICATOR_CODE)
  fireEvent.click(download())
  fireEvent.click(button(en.common.done))
  // FIX-001: unsaved codes are only dropped after an explicit choice.
  fireEvent.click(button(en.twoFactor.closeWithoutSaving))
  await act(async () => { pending.resolve(PDF) })
  expect(save).not.toHaveBeenCalled()
})

// FIX-001 (authentication review): verification turns two-factor sign-in on before the codes are saved.
const VERIFY_ENDPOINT = '/auth/2fa/verify'
const SIGNED_IN_USER = { id: 1, two_factor_enabled: true }
const verifications = () => api.post.mock.calls.filter(([endpoint]) => endpoint === VERIFY_ENDPOINT)
const codesShown = () => ISSUED_CODES.every(code => screen.queryByText(code))

async function activate(props = {}) {
  const handlers = { onClose: vi.fn(), onSuccess: vi.fn() }
  api.post.mockResolvedValueOnce({ data: { qr_code: 'data:image/png;base64,AAAA', secret: 'fixture' } })
  auth.refreshUser.mockResolvedValue(SIGNED_IN_USER)
  let view
  await act(async () => { view = render(<TwoFactorSetup isOpen {...handlers} {...props} />) })
  await clickAndSettle(button(en.common.next))
  typeInto(screen.getByLabelText(en.auth.twoFactorCode), AUTHENTICATOR_CODE)
  typeInto(passwordField(), PASSWORD)
  await clickAndSettle(button(en.common.verify))
  expect(codesShown()).toBe(true)
  return { ...handlers, view }
}

it('cancelling before verification closes at once and activates nothing', async () => {
  const onClose = vi.fn()
  api.post.mockResolvedValueOnce({ data: { qr_code: 'data:image/png;base64,AAAA', secret: 'fixture' } })
  await act(async () => { render(<TwoFactorSetup isOpen onClose={onClose} />) })
  await clickAndSettle(button(en.common.close))
  expect(onClose).toHaveBeenCalledTimes(1)
  expect(verifications()).toHaveLength(0)
  expect(auth.refreshUser).not.toHaveBeenCalled()
  expect(screen.queryByRole('alertdialog')).toBeNull()
})

it('closing on the code screen says sign-in is already on and lets the person stay', async () => {
  const { onClose } = await activate()
  await clickAndSettle(button(en.common.close))
  expect(screen.getByRole('alertdialog').textContent).toContain(en.twoFactor.exitActivatedWarning)
  expect(codesShown()).toBe(true)
  expect(onClose).not.toHaveBeenCalled()

  await clickAndSettle(button(en.twoFactor.keepCodesOpen))
  expect(screen.queryByRole('alertdialog')).toBeNull()
  expect(codesShown()).toBe(true)
  expect(onClose).not.toHaveBeenCalled()
  expect(auth.refreshUser).not.toHaveBeenCalled()
})

it('an explicit early exit refreshes the account before closing, with one verification', async () => {
  const { onClose, onSuccess } = await activate()
  await clickAndSettle(button(en.common.close))
  await clickAndSettle(button(en.twoFactor.closeWithoutSaving))
  expect(auth.refreshUser).toHaveBeenCalledTimes(1)
  expect(onSuccess).toHaveBeenCalledTimes(1)
  expect(onClose).toHaveBeenCalledTimes(1)
  expect(verifications()).toHaveLength(1)
})

it('keeps the code screen when the parent reports the account as enabled meanwhile', async () => {
  const { view, onClose, onSuccess } = await activate()
  await act(async () => { view.rerender(<TwoFactorSetup isOpen isEnabled onClose={onClose} onSuccess={onSuccess} />) })
  expect(codesShown()).toBe(true)
  expect(screen.getByText(en.twoFactor.saveBackupCodes)).toBeTruthy()
  expect(screen.queryByText(en.twoFactor.newBackupCodes)).toBeNull()
  expect(screen.queryByRole('button', { name: en.twoFactor.regenerateBackup })).toBeNull()
})

it('closing after a download needs no warning and still refreshes the account', async () => {
  const { PDF } = await pdfRecorder()
  loadJsPDF.mockResolvedValueOnce(PDF)
  const { onClose, onSuccess } = await activate()
  await clickAndSettle(download())
  await clickAndSettle(button(en.common.close))
  expect(screen.queryByRole('alertdialog')).toBeNull()
  expect(auth.refreshUser).toHaveBeenCalledTimes(1)
  expect(onSuccess).toHaveBeenCalledTimes(1)
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('the normal finish shows the confirmation, then refreshes and closes once', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  try {
    const { PDF } = await pdfRecorder()
    loadJsPDF.mockResolvedValueOnce(PDF)
    const { onClose, onSuccess } = await activate()
    await clickAndSettle(download())
    await clickAndSettle(button(en.twoFactor.complete))
    expect(screen.getByText(en.twoFactor.setupComplete)).toBeTruthy()
    expect(onClose).not.toHaveBeenCalled()
    await act(async () => { await vi.runAllTimersAsync() })
    expect(auth.refreshUser).toHaveBeenCalledTimes(1)
    expect(onSuccess).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(verifications()).toHaveLength(1)
  } finally {
    vi.useRealTimers()
  }
})

it('says the status could not be refreshed, and a retry finishes the exit', async () => {
  const { onClose, onSuccess } = await activate()
  auth.refreshUser.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
  await clickAndSettle(button(en.common.close))
  await clickAndSettle(button(en.twoFactor.closeWithoutSaving))
  expect(screen.getByRole('alert').textContent).toContain(en.twoFactor.statusUnconfirmed)
  expect(onClose).not.toHaveBeenCalled()
  expect(codesShown()).toBe(false)

  await clickAndSettle(button(en.common.retry))
  expect(screen.getByRole('alert').textContent).toContain(en.twoFactor.statusUnconfirmed)
  expect(onClose).not.toHaveBeenCalled()

  await clickAndSettle(button(en.common.retry))
  expect(auth.refreshUser).toHaveBeenCalledTimes(3)
  expect(onSuccess).toHaveBeenCalledTimes(1)
  expect(onClose).toHaveBeenCalledTimes(1)
  expect(verifications()).toHaveLength(1)
})

it('regenerated codes also ask before they are dropped unsaved', async () => {
  await submitWith(AUTHENTICATOR_CODE)
  await clickAndSettle(button(en.common.done))
  expect(screen.getByRole('alertdialog').textContent).toContain(en.twoFactor.exitUnsavedWarning)
  expect(codesShown()).toBe(true)
  await clickAndSettle(button(en.twoFactor.keepCodesOpen))
  expect(codesShown()).toBe(true)
})

it('has the exit wording in every language', () => {
  for (const language of ['en', 'ro', 'es']) {
    for (const key of ['exitActivatedWarning', 'exitUnsavedWarning', 'keepCodesOpen', 'closeWithoutSaving', 'statusUnconfirmed']) {
      expect(translations[language].twoFactor[key]).toBeTruthy()
    }
  }
})

// FIX-099: closing the warning after a failed account read keeps the activation shown as on, so
// reopening manages two-factor instead of starting a second setup.
it('closing the unconfirmed-status warning records the activation and reopening starts no setup', async () => {
  const { onClose, view } = await activate()
  auth.refreshUser.mockResolvedValueOnce(null)
  await clickAndSettle(button(en.common.close))
  await clickAndSettle(button(en.twoFactor.closeWithoutSaving))
  const warning = screen.getByRole('alert')
  expect(warning.textContent).toContain(en.twoFactor.statusUnconfirmed)

  await clickAndSettle(within(warning).getByRole('button', { name: en.common.close }))

  expect(auth.confirmTwoFactorEnabled).toHaveBeenCalledTimes(1)
  expect(onClose).toHaveBeenCalledTimes(1)
  const setupsBefore = api.post.mock.calls.filter(([url]) => url === '/auth/2fa/setup').length
  await act(async () => { view.rerender(<TwoFactorSetup isOpen={false} isEnabled onClose={onClose} />) })
  api.post.mockResolvedValue({ data: {} })
  await act(async () => { view.rerender(<TwoFactorSetup isOpen isEnabled onClose={onClose} />) })
  expect(api.post.mock.calls.filter(([url]) => url === '/auth/2fa/setup')).toHaveLength(setupsBefore)
  expect(verifications()).toHaveLength(1)
})

// FIX-098: the PDF names the signed-in account, never a stored or example address.
it.each([
  ['the signed-in account', { email: 'first.owner@example.test' }, 'first.owner@example.test'],
  ['another account despite stale stored values', { email: 'second.owner@example.test' }, 'second.owner@example.test'],
  ['no account address', null, null],
])('labels the PDF with %s', async (_case, user, shown) => {
  localStorage.setItem('userEmail', 'stale.owner@example.test')
  localStorage.setItem('username', 'stale')
  auth.user = user
  const { PDF, save } = await pdfRecorder()
  loadJsPDF.mockResolvedValueOnce(PDF)
  await submitWith(AUTHENTICATOR_CODE)
  await clickAndSettle(download())

  expect(save).toHaveBeenCalledExactlyOnceWith('GearCargo_backup_codes.pdf')
  const bytes = save.mock.contexts[0].output()
  expect(bytes).not.toContain('stale')
  expect(bytes).not.toContain('user@example.com')
  if (shown) expect(bytes).toContain(`Email: ${shown}`)
  else expect(bytes).not.toContain('Email:')
  for (const code of ISSUED_CODES) expect(bytes).toContain(code)
})
