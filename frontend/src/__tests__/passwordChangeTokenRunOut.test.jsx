/**
 * The password-change page left open until the access token has run out.
 *
 * An account with a temporary password is held on that page until it has set its own (ProtectedRoute in App.jsx),
 * so whoever is shown its form is signed in. It is one of the pages the API client does not leave when a session
 * ends, and on those it asked for no renewal: after the hour, what the form sent came back refused, and the reader
 * had to load the page again and type everything once more. What the page sends is now renewed, as on any other
 * page of the application. The application's routes, the page, the sign-in state and the API client are the real
 * ones; the server's answers, the saved profile and the queue are simulated.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createBrowserRouter, Outlet, RouterProvider } from 'react-router-dom'
import axios from 'axios'
import toast from 'react-hot-toast'
import { ConfirmProvider } from '../components/ui/ConfirmDialog'
import { BAD_REQUEST, FORBIDDEN, UNAUTHORIZED } from '../config/httpStatus'
import { translations } from '../i18n/translations'

const { identity, device, SHOWN } = vi.hoisted(() => ({
  identity: {
    beginIdentityTransition: vi.fn(), establishOfflineIdentity: vi.fn(), restoreOfflineIdentity: vi.fn(),
    forgetBoundIdentity: vi.fn(), getBoundIdentity: vi.fn(), requireCurrentIdentity: vi.fn(),
  },
  device: { state: null },
  SHOWN: { application: 'the application', signInForm: 'the sign-in form' },
}))

const inEnglish = key => key.split('.').reduce((value, part) => value?.[part], translations.en) || key

vi.mock('../utils/offlineIdentity', () => identity)
vi.mock('../utils/csrf', async importOriginal => ({
  ...(await importOriginal()), getCsrfToken: async () => 'test-proof',
}))
vi.mock('../db/mutationQueue', () => ({ getQueueState: async () => device.state }))
vi.mock('../utils/privateStorage', () => ({
  migratePrivateStorage: async () => {}, readPrivateProfile: async () => null, savePrivateProfile: async () => {},
  privateSessionValid: () => true, clearPrivatePageStorage: () => {},
}))
vi.mock('../contexts/LanguageContext', () => {
  const language = () => ({ t: inEnglish, language: 'en' })
  return { useTranslation: language, useLanguage: language }
})
vi.mock('../layouts/AppLayout', () => ({ default: () => <Outlet /> }))
vi.mock('../layouts/AuthLayout', () => ({ default: ({ children }) => children }))
vi.mock('../components/PWA', () => ({ InstallPrompt: () => null, UpdatePrompt: () => null, PullToRefresh: () => null }))
vi.mock('../components/PWA/UpdateModal', () => ({ default: () => null }))
vi.mock('../pages/Dashboard', () => ({ default: () => <p>{SHOWN.application}</p> }))
vi.mock('../pages/auth/Login', () => ({ default: () => <p>{SHOWN.signInForm}</p> }))

const { AuthProvider } = await import('../contexts/AuthContext')
const { AccountApp } = await import('../App')
const { default: api } = await import('../services/api')

const PASSWORD_CHANGE_PAGE = '/change-password'
const APPLICATION_START = '/'
const OK = 200
const AUTH_UNAVAILABLE_STATUS = 503

const SESSION_REVISION = 'signed-in'
const PROFILE = { id: 7, username: 'driver', email: 'driver@example.invalid', must_change_password: false }
// What the queue holds on a device that is signed in, and once the sign-in has been ended on it.
const BOUND = { revision: SESSION_REVISION, identity: { owner_id: PROFILE.id } }
const UNBOUND = { revision: 'sign-in-ended', identity: null }

const TEMPORARY_PASSWORD = 'Temporary-Passphrase-1'
const OWN_PASSWORD = 'An-own-Passphrase-2026'
const TYPED = { current_password: TEMPORARY_PASSWORD, new_password: OWN_PASSWORD, confirm_password: OWN_PASSWORD }
const WRONG_PASSWORD = 'Current password is incorrect'

const WHO_IS_SIGNED_IN = 'GET /auth/me'
const NEW_PASSWORD_SENT = 'PUT /auth/password'
const STRENGTH_ASKED = 'POST /auth/password/validate'

// What the server answers (backend/app/routes/auth.py: token_required, change_password, validate_password).
const HELD_ON_THE_PAGE = { status: OK, data: { ...PROFILE, must_change_password: true } }
const FREE_TO_GO_ON = { status: OK, data: PROFILE }
const TOKEN_RUN_OUT = { status: UNAUTHORIZED, data: { error: 'Token has expired' } }
const PASSWORD_CHANGED = { status: OK, data: { message: 'Password changed successfully', strength: 'strong' } }
const PASSWORD_IS_STRONG = { status: OK, data: { is_valid: true, errors: [], strength: 'strong', breach_count: 0 } }
const CURRENT_PASSWORD_WRONG = { status: FORBIDDEN, data: { error: WRONG_PASSWORD } }
const RENEWED = { status: OK, data: { message: 'Token refreshed' } }
const RENEWAL_REFUSED = { status: UNAUTHORIZED, data: { error: 'Refresh token expired' } }
const AUTH_UNAVAILABLE = { status: AUTH_UNAVAILABLE_STATUS, data: { code: 'AUTH_UNAVAILABLE',
  error: 'Sign-in verification is temporarily unavailable. Please retry shortly.' } }

const form = {
  currentPassword: inEnglish('profile.currentPassword'), newPassword: inEnglish('profile.newPassword'),
  confirmPassword: inEnglish('profile.confirmPassword'), send: inEnglish('profile.changePassword'),
  strong: inEnglish('profile.passwordStrong'), failed: inEnglish('profile.failedToChangePassword'),
}

// The server as the page meets it. Each request is answered from its own list: one answer each time it is asked,
// and the last one from then on.
const server = { answers: new Map(), asked: [] }
const answers = (request, ...list) => server.answers.set(request, list)
const asked = request => server.asked.filter(entry => entry.request === request)
api.defaults.adapter = async config => {
  const request = `${config.method.toUpperCase()} ${config.url}`
  server.asked.push({ request, body: config.data })
  const remaining = server.answers.get(request)
  if (!remaining) throw new Error(`No answer was given for ${request}`)
  const answer = remaining.length > 1 ? remaining.shift() : remaining[0]
  if (answer.status >= BAD_REQUEST) throw { config, response: answer }
  return { ...answer, config, headers: {}, statusText: 'OK' }
}

// What the cleanup does that the sign-in state hears of (beginIdentityTransition in utils/offlineIdentity.js).
const SIGN_IN_ENDED_EVENT = 'private-identity-suspended'
const endSignInOnDevice = async () => {
  device.state = UNBOUND
  window.dispatchEvent(new CustomEvent(SIGN_IN_ENDED_EVENT, { detail: { revision: UNBOUND.revision } }))
  return UNBOUND
}

// The notices are the real ones, and showing one asks the browser whether to animate it, which jsdom cannot say.
const browserAnimates = query => ({ matches: false, media: query })

async function openPasswordPage() {
  window.history.pushState(null, '', PASSWORD_CHANGE_PAGE)
  const router = createBrowserRouter([{ path: '*', element: (
    <ConfirmProvider><AuthProvider><AccountApp /></AuthProvider></ConfirmProvider>
  ) }])
  render(<RouterProvider router={router} />)
  await screen.findByLabelText(form.currentPassword)
}

const typeInto = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const typeNewPassword = () => typeInto(form.newPassword, OWN_PASSWORD)
function sendForm() {
  typeInto(form.currentPassword, TEMPORARY_PASSWORD)
  typeNewPassword()
  typeInto(form.confirmPassword, OWN_PASSWORD)
  fireEvent.click(screen.getByRole('button', { name: form.send }))
}

// The application loads a page when it is first shown. Loaded here, that wait is no part of a test's time limit.
beforeAll(() => import('../pages/auth/ForcePasswordChange'))

beforeEach(() => {
  // Not clearAllMocks: what one test makes the cleanup do must not reach the next.
  vi.resetAllMocks()
  vi.stubGlobal('matchMedia', browserAnimates)
  device.state = BOUND
  server.answers.clear()
  server.asked = []
  answers(WHO_IS_SIGNED_IN, HELD_ON_THE_PAGE)
  answers(STRENGTH_ASKED, PASSWORD_IS_STRONG)
})
afterEach(() => {
  cleanup()
  toast.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  window.history.pushState(null, '', APPLICATION_START)
})

describe('the access token runs out while the password-change page is open', () => {
  it('sends the new password again once the session is renewed, and goes on into the application', async () => {
    answers(WHO_IS_SIGNED_IN, HELD_ON_THE_PAGE, FREE_TO_GO_ON)
    answers(NEW_PASSWORD_SENT, TOKEN_RUN_OUT, PASSWORD_CHANGED)
    const renewal = vi.spyOn(axios, 'post').mockResolvedValue(RENEWED)

    await openPasswordPage()
    sendForm()

    expect(await screen.findByText(SHOWN.application)).toBeTruthy()
    expect(renewal).toHaveBeenCalledTimes(1)
    expect(asked(NEW_PASSWORD_SENT).map(sent => JSON.parse(sent.body))).toEqual([TYPED, TYPED])
    expect(identity.beginIdentityTransition).not.toHaveBeenCalled()
  })

  it('shows how strong the new password is once the session is renewed', async () => {
    answers(STRENGTH_ASKED, TOKEN_RUN_OUT, PASSWORD_IS_STRONG)
    const renewal = vi.spyOn(axios, 'post').mockResolvedValue(RENEWED)

    await openPasswordPage()
    typeNewPassword()

    expect(await screen.findByText(form.strong)).toBeTruthy()
    expect(renewal).toHaveBeenCalledTimes(1)
    expect(asked(STRENGTH_ASKED)).toHaveLength(2)
    expect(identity.beginIdentityTransition).not.toHaveBeenCalled()
  })

  it('ends the sign-in and shows the sign-in form when the server refuses the renewal', async () => {
    answers(NEW_PASSWORD_SENT, TOKEN_RUN_OUT)
    const renewal = vi.spyOn(axios, 'post').mockRejectedValue({ response: RENEWAL_REFUSED })
    identity.beginIdentityTransition.mockImplementation(endSignInOnDevice)

    await openPasswordPage()
    sendForm()

    expect(await screen.findByText(SHOWN.signInForm)).toBeTruthy()
    expect(renewal).toHaveBeenCalledTimes(1)
    expect(identity.beginIdentityTransition).toHaveBeenCalledWith({ logout: true, expectedRevision: SESSION_REVISION })
    expect(asked(NEW_PASSWORD_SENT)).toHaveLength(1)
  })

  it('keeps the form, what was typed and the sign-in when the renewal cannot be made', async () => {
    answers(NEW_PASSWORD_SENT, TOKEN_RUN_OUT)
    vi.spyOn(axios, 'post').mockRejectedValue({ response: AUTH_UNAVAILABLE })

    await openPasswordPage()
    sendForm()

    expect(await screen.findByText(form.failed)).toBeTruthy()
    expect(screen.getByLabelText(form.newPassword).value).toBe(OWN_PASSWORD)
    expect(identity.beginIdentityTransition).not.toHaveBeenCalled()
  })
})

describe('a refusal that is not about the session', () => {
  it('shows a wrong current password as before and asks for no renewal', async () => {
    answers(NEW_PASSWORD_SENT, CURRENT_PASSWORD_WRONG)
    const renewal = vi.spyOn(axios, 'post').mockResolvedValue(RENEWED)

    await openPasswordPage()
    sendForm()

    expect(await screen.findByText(WRONG_PASSWORD)).toBeTruthy()
    expect(renewal).not.toHaveBeenCalled()
    expect(identity.beginIdentityTransition).not.toHaveBeenCalled()
  })
})
