import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { translations } from '../i18n/translations'

const api = { get: vi.fn(), post: vi.fn(), delete: vi.fn() }
const auth = { user: {}, refreshUser: vi.fn() }
const startRegistration = vi.fn()

vi.mock('../services/api', () => ({ default: api }))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => auth }))
vi.mock('@simplewebauthn/browser', () => ({
  startRegistration: (...args) => startRegistration(...args),
  browserSupportsWebAuthn: () => true,
}))
vi.mock('../contexts/LanguageContext', () => ({
  useTranslation: () => ({
    t: (key, params = {}) => {
      const value = key.split('.').reduce((item, part) => item?.[part], translations.en)
      if (typeof value !== 'string') throw new Error(`Missing translation: ${key}`)
      return value.replace(/\{(\w+)\}/g, (_, name) => params[name] ?? `{${name}}`)
    },
  }),
}))
vi.mock('../hooks/useDateFormat', () => ({
  useDateFormat: () => ({ formatDate: (value) => String(value).slice(0, 10) }),
}))
const confirmResult = { value: true }
vi.mock('../components/ui/ConfirmDialog', () => ({
  useConfirm: () => () => Promise.resolve(confirmResult.value),
}))

const { default: PasskeySettings } = await import('../components/settings/PasskeySettings')

afterEach(cleanup)
beforeEach(() => {
  api.get.mockReset()
  api.post.mockReset()
  api.delete.mockReset()
  startRegistration.mockReset()
  auth.user = { two_factor_enabled: false }
  auth.refreshUser.mockReset()
  confirmResult.value = true
})

const en = translations.en
const PASSWORD = 'correct horse battery staple'
const AUTHENTICATOR_CODE = '123456'
const BACKUP_CODE = 'DEAD-BEEF'
const FORBIDDEN_STATUS = 403
const TOO_MANY_REQUESTS_STATUS = 429

const clickAndSettle = async (element) => {
  await act(async () => { fireEvent.click(element) })
}

const addButton = () => screen.getByRole('button', { name: en.passkeys.add })
const continueButton = () => screen.getByRole('button', { name: en.common.continue })
const passwordField = () => screen.getByLabelText(en.common.password)
const codeField = () => screen.getByLabelText(en.twoFactor.disableCodeLabel)
const typeInto = (field, value) => fireEvent.change(field, { target: { value } })

const openIdentityForm = async () => {
  await waitFor(() => expect(screen.getByText(en.passkeys.empty)).toBeTruthy())
  await clickAndSettle(addButton())
}

const confirmIdentity = async ({ code } = {}) => {
  await openIdentityForm()
  typeInto(passwordField(), PASSWORD)
  if (code) typeInto(codeField(), code)
  await clickAndSettle(continueButton())
}

const refusal = (status, messageKey) => ({ response: { status, data: { message_key: messageKey } } })

const PASSKEY = {
  id: 7, name: 'Phone', backed_up: true,
  created_at: '2026-10-01T00:00:00Z', last_used_at: '2026-10-20T00:00:00Z',
  other_relying_party: null,
}

describe('passkey localization', () => {
  it('offers every passkey string in all supported languages', () => {
    const languages = ['en', 'ro', 'es']
    const keysOf = (language) => Object.keys(translations[language].passkeys ?? {}).sort()
    const expected = keysOf('en')

    expect(expected.length).toBeGreaterThan(0)
    for (const language of languages) {
      expect(keysOf(language), `${language} passkey keys`).toEqual(expected)
      for (const key of expected) {
        expect(typeof translations[language].passkeys[key], `${language}.${key}`).toBe('string')
        expect(translations[language].passkeys[key].trim()).not.toBe('')
      }
    }
  })

  it('keeps the refusal keys the server sends in step with the client', () => {
    // The backend answers with these exact keys; an unknown one would surface raw.
    const sentByServer = [
      'errorUnavailable', 'errorLimitReached',
      'errorNotAdded', 'errorRefused', 'errorNotFound',
      'errorPasswordInvalid', 'errorCodeInvalid',
    ]
    for (const key of sentByServer) {
      expect(Object.keys(translations.en.passkeys)).toContain(key)
    }
  })
})

describe('passkey settings panel', () => {
  it('explains why an address-only deployment cannot offer passkeys', async () => {
    api.get.mockResolvedValue({ data: { available: false, passkeys: [] } })
    render(<PasskeySettings />)

    await waitFor(() => expect(
      screen.getByText(translations.en.passkeys.unavailableHere)).toBeTruthy())
    expect(screen.getByRole('button', { name: translations.en.passkeys.add }).disabled).toBe(true)
  })

  it('lists a passkey and says when it was last used', async () => {
    api.get.mockResolvedValue({ data: { available: true, passkeys: [PASSKEY] } })
    render(<PasskeySettings />)

    await waitFor(() => expect(screen.getByText('Phone')).toBeTruthy())
    expect(screen.getByText(/Last used 2026-10-20/)).toBeTruthy()
  })

  it('marks a passkey made for another hostname as unusable here', async () => {
    api.get.mockResolvedValue({
      data: { available: true, passkeys: [{ ...PASSKEY, other_relying_party: 'old.example.net' }] },
    })
    render(<PasskeySettings />)

    await waitFor(() => expect(screen.getByText(/old\.example\.net/)).toBeTruthy())
  })

  it('asks the server for options, then hands the answer back to be stored', async () => {
    api.get.mockResolvedValue({ data: { available: true, passkeys: [] } })
    api.post
      .mockResolvedValueOnce({ data: { challenge: 'abc', rp: { id: 'cars.example.org' } } })
      .mockResolvedValueOnce({ data: { passkey: PASSKEY } })
    startRegistration.mockResolvedValue({ id: 'cred-1', response: {} })

    render(<PasskeySettings />)
    await confirmIdentity()

    await waitFor(() => expect(screen.getByText('Phone')).toBeTruthy())
    expect(api.post.mock.calls[0]).toEqual(['/auth/passkeys/options', { password: PASSWORD }])
    // The browser's answer is forwarded verbatim; the server re-verifies it.
    expect(startRegistration).toHaveBeenCalledWith({
      optionsJSON: { challenge: 'abc', rp: { id: 'cars.example.org' } },
    })
    expect(api.post.mock.calls[1]).toEqual(['/auth/passkeys', { credential: { id: 'cred-1', response: {} } }])
    expect(screen.queryByLabelText(en.common.password)).toBeNull()
  })

  it('asks the server for nothing until the person confirms who they are', async () => {
    api.get.mockResolvedValue({ data: { available: true, passkeys: [] } })

    render(<PasskeySettings />)
    await openIdentityForm()

    expect(screen.getByText(en.passkeys.confirmIdentity)).toBeTruthy()
    expect(continueButton().disabled).toBe(true)
    expect(api.post).not.toHaveBeenCalled()
    expect(startRegistration).not.toHaveBeenCalled()
  })

  it('asks for the password alone while two-factor sign-in is off', async () => {
    api.get.mockResolvedValue({ data: { available: true, passkeys: [] } })

    render(<PasskeySettings />)
    await openIdentityForm()
    typeInto(passwordField(), PASSWORD)

    expect(screen.queryByLabelText(en.twoFactor.disableCodeLabel)).toBeNull()
    expect(continueButton().disabled).toBe(false)
  })

  it('asks for a code as well while two-factor sign-in is on', async () => {
    auth.user = { two_factor_enabled: true }
    api.get.mockResolvedValue({ data: { available: true, passkeys: [] } })

    render(<PasskeySettings />)
    await openIdentityForm()
    typeInto(passwordField(), PASSWORD)

    expect(continueButton().disabled).toBe(true)
    typeInto(codeField(), AUTHENTICATOR_CODE)
    expect(continueButton().disabled).toBe(false)
  })

  it.each([
    ['six digits as an authenticator code', AUTHENTICATOR_CODE, { totp_code: AUTHENTICATOR_CODE }],
    ['anything else as a backup code', BACKUP_CODE, { backup_code: BACKUP_CODE }],
  ])('sends %s', async (_name, code, secondFactor) => {
    auth.user = { two_factor_enabled: true }
    api.get.mockResolvedValue({ data: { available: true, passkeys: [] } })
    api.post.mockRejectedValue(refusal(FORBIDDEN_STATUS, 'passkeys.errorCodeInvalid'))

    render(<PasskeySettings />)
    await confirmIdentity({ code })

    expect(api.post.mock.calls[0]).toEqual(['/auth/passkeys/options', { password: PASSWORD, ...secondFactor }])
  })

  it('keeps the form open on a wrong password and never reaches the device', async () => {
    api.get.mockResolvedValue({ data: { available: true, passkeys: [] } })
    api.post.mockRejectedValue(refusal(FORBIDDEN_STATUS, 'passkeys.errorPasswordInvalid'))

    render(<PasskeySettings />)
    await confirmIdentity()

    await waitFor(() => expect(
      screen.getByRole('alert').textContent).toBe(en.passkeys.errorPasswordInvalid))
    expect(passwordField().value).toBe(PASSWORD)
    expect(startRegistration).not.toHaveBeenCalled()
    expect(api.post).toHaveBeenCalledTimes(1)
  })

  it('reloads the account when the server wants a code the form did not ask for', async () => {
    api.get.mockResolvedValue({ data: { available: true, passkeys: [] } })
    api.post.mockRejectedValue(refusal(FORBIDDEN_STATUS, 'passkeys.errorCodeInvalid'))

    render(<PasskeySettings />)
    await confirmIdentity()

    await waitFor(() => expect(auth.refreshUser).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('alert').textContent).toBe(en.passkeys.errorCodeInvalid)
  })

  it('says when there were too many attempts', async () => {
    api.get.mockResolvedValue({ data: { available: true, passkeys: [] } })
    api.post.mockRejectedValue({ response: { status: TOO_MANY_REQUESTS_STATUS, data: { error: 'ratelimit' } } })

    render(<PasskeySettings />)
    await confirmIdentity()

    await waitFor(() => expect(
      screen.getByRole('alert').textContent).toBe(en.passkeys.errorTooManyAttempts))
  })

  it('forgets the password and returns to the button when the form is cancelled', async () => {
    api.get.mockResolvedValue({ data: { available: true, passkeys: [] } })

    render(<PasskeySettings />)
    await openIdentityForm()
    typeInto(passwordField(), PASSWORD)
    await clickAndSettle(screen.getByRole('button', { name: en.common.cancel }))

    expect(document.activeElement).toBe(addButton())
    await clickAndSettle(addButton())
    expect(passwordField().value).toBe('')
    expect(api.post).not.toHaveBeenCalled()
  })

  it('treats a dismissed device prompt as a choice, not an error', async () => {
    api.get.mockResolvedValue({ data: { available: true, passkeys: [] } })
    api.post.mockResolvedValueOnce({ data: { challenge: 'abc' } })
    const dismissed = new Error('cancelled')
    dismissed.name = 'NotAllowedError'
    startRegistration.mockRejectedValue(dismissed)

    render(<PasskeySettings />)
    await confirmIdentity()

    await waitFor(() => expect(addButton()).toBeTruthy())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByLabelText(en.common.password)).toBeNull()
  })

  it('shows the server refusal in the reader language', async () => {
    api.get.mockResolvedValue({ data: { available: true, passkeys: [] } })
    api.post.mockRejectedValue({
      response: { data: { message_key: 'passkeys.errorLimitReached' } },
    })

    render(<PasskeySettings />)
    await confirmIdentity()

    await waitFor(() => expect(
      screen.getByRole('alert').textContent).toBe(translations.en.passkeys.errorLimitReached))
    // The password and the code were used up, so the person starts again.
    expect(screen.queryByLabelText(en.common.password)).toBeNull()
  })

  it('keeps a passkey when the removal is not confirmed', async () => {
    api.get.mockResolvedValue({ data: { available: true, passkeys: [PASSKEY] } })
    confirmResult.value = false

    render(<PasskeySettings />)
    await waitFor(() => expect(screen.getByText('Phone')).toBeTruthy())
    await clickAndSettle(screen.getByRole('button', { name: translations.en.passkeys.remove }))

    expect(api.delete).not.toHaveBeenCalled()
    expect(screen.getByText('Phone')).toBeTruthy()
  })

  it('removes a passkey once the removal is confirmed', async () => {
    api.get.mockResolvedValue({ data: { available: true, passkeys: [PASSKEY] } })
    api.delete.mockResolvedValue({ data: {} })

    render(<PasskeySettings />)
    await waitFor(() => expect(screen.getByText('Phone')).toBeTruthy())
    await clickAndSettle(screen.getByRole('button', { name: translations.en.passkeys.remove }))

    await waitFor(() => expect(screen.queryByText('Phone')).toBeNull())
    expect(api.delete).toHaveBeenCalledWith('/auth/passkeys/7')
  })
})
