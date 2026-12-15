/**
 * A sign-out made after the access token has run out.
 *
 * Signing out lets go of the sign-in on the device first and then asks the server to end the session (AuthContext).
 * The first step takes the reader to the sign-in form, and the server ends the session only of a request whose
 * access token it accepts; after the hour it answers that the token is gone. On the sign-in pages the API client
 * asked for no renewal, so the sign-out stopped there: the reader was shown the sign-in form, while the server went
 * on honouring the session and the browser kept its refresh token. The sign-out is now renewed and sent again
 * wherever it is answered. The application's routes, the password-change page with its own button, the sign-in
 * state and the API client are the real ones; the application's layout, the server's answers, the saved profile
 * and the queue are simulated.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createBrowserRouter, Outlet, RouterProvider, useNavigate } from 'react-router-dom'
import axios from 'axios'
import { ConfirmProvider } from '../components/ui/ConfirmDialog'
import { BAD_REQUEST, UNAUTHORIZED } from '../config/httpStatus'
import { translations } from '../i18n/translations'

const { identity, device, signOut, SHOWN } = vi.hoisted(() => ({
  identity: {
    beginIdentityTransition: vi.fn(), establishOfflineIdentity: vi.fn(), restoreOfflineIdentity: vi.fn(),
    forgetBoundIdentity: vi.fn(), getBoundIdentity: vi.fn(), requireCurrentIdentity: vi.fn(),
  },
  device: { state: null },
  signOut: { finished: false },
  SHOWN: { application: 'the application', signInForm: 'the sign-in form', menuSignOut: 'sign out from the menu' },
}))

const inEnglish = key => key.split('.').reduce((value, part) => value?.[part], translations.en) || key

vi.mock('../utils/offlineIdentity', () => identity)
vi.mock('../utils/csrf', async importOriginal => ({
  ...(await importOriginal()), getCsrfToken: async () => 'test-proof',
}))
vi.mock('../db/mutationQueue', () => ({ getQueueState: async () => device.state, settleSignOut: async () => {} }))
vi.mock('../utils/privateStorage', () => ({
  migratePrivateStorage: async () => {}, readPrivateProfile: async () => null, savePrivateProfile: async () => {},
  privateSessionValid: () => true, clearPrivatePageStorage: () => {},
}))
// The real sign-in state. Only the end of its sign-out is noted, for a test to wait on.
vi.mock('../contexts/AuthContext', async importOriginal => {
  const actual = await importOriginal()
  const useAuth = () => {
    const auth = actual.useAuth()
    const logout = async options => {
      await auth.logout(options)
      signOut.finished = true
    }
    return { ...auth, logout }
  }
  return { ...actual, useAuth }
})
vi.mock('../contexts/LanguageContext', () => {
  const language = () => ({ t: inEnglish, language: 'en' })
  return { useTranslation: language, useLanguage: language }
})
vi.mock('../layouts/AppLayout', () => ({ default: ApplicationLayout }))
vi.mock('../layouts/AuthLayout', () => ({ default: ({ children }) => children }))
vi.mock('../components/PWA', () => ({ InstallPrompt: () => null, UpdatePrompt: () => null, PullToRefresh: () => null }))
vi.mock('../components/PWA/UpdateModal', () => ({ default: () => null }))
vi.mock('../pages/Dashboard', () => ({ default: () => <p>{SHOWN.application}</p> }))
vi.mock('../pages/auth/Login', () => ({ default: () => <p>{SHOWN.signInForm}</p> }))

const { AuthProvider, useAuth } = await import('../contexts/AuthContext')
const { AccountApp } = await import('../App')
const { default: api } = await import('../services/api')

const PASSWORD_CHANGE_PAGE = '/change-password'
const APPLICATION_START = '/'
const SIGN_IN_FORM_PAGE = '/login'
const OK = 200
const AUTH_UNAVAILABLE_STATUS = 503

// The application's layout, cut down to its sign-out: what the item in the user menu does (AppLayout.jsx), and the
// button of the Settings page in the same order.
function ApplicationLayout() {
  const { logout } = useAuth()
  const navigate = useNavigate()
  const signOutThenLeave = async () => {
    await logout()
    navigate(SIGN_IN_FORM_PAGE)
  }
  return (
    <>
      <button type="button" onClick={signOutThenLeave}>{SHOWN.menuSignOut}</button>
      <Outlet />
    </>
  )
}

const PROFILE = { id: 7, username: 'driver', email: 'driver@example.invalid', must_change_password: false }
// What the queue holds on a device that is signed in, and once the sign-in has been ended on it.
const BOUND = { revision: 'signed-in', identity: { owner_id: PROFILE.id } }
const UNBOUND = { revision: 'sign-in-ended', identity: null }

const WHO_IS_SIGNED_IN = 'GET /auth/me'
const SIGN_OUT_SENT = 'POST /auth/logout'

// What the server answers (backend/app/routes/auth.py: token_required, logout, refresh).
const HELD_ON_THE_PASSWORD_PAGE = { status: OK, data: { ...PROFILE, must_change_password: true } }
const FREE_TO_USE_THE_APPLICATION = { status: OK, data: PROFILE }
const ACCESS_TOKEN_GONE = { status: UNAUTHORIZED, data: { error: 'Token is missing' } }
const SIGNED_OUT = { status: OK, data: { message: 'Logged out successfully' } }
const RENEWED = { status: OK, data: { message: 'Token refreshed' } }
const NO_REFRESH_TOKEN = { status: BAD_REQUEST, data: { error: 'Refresh token required' } }
const AUTH_UNAVAILABLE = { status: AUTH_UNAVAILABLE_STATUS, data: { code: 'AUTH_UNAVAILABLE',
  error: 'Sign-in verification is temporarily unavailable. Please retry shortly.' } }

const PASSWORD_PAGE_BUTTON = { page: PASSWORD_CHANGE_PAGE, reader: HELD_ON_THE_PASSWORD_PAGE, button: inEnglish('common.logout') }
const APPLICATION_MENU = { page: APPLICATION_START, reader: FREE_TO_USE_THE_APPLICATION, button: SHOWN.menuSignOut }

// What the cleanup asks for when the reader signs out, and when the API client finds the session over.
const SIGNING_OUT = { logout: true, signOutOwed: true }
const SESSION_FOUND_OVER = { logout: true, expectedRevision: UNBOUND.revision }
// How things stand when a sign-out is answered: the tab at the sign-in form, and no sign-in on the device.
const AFTER_THE_CLEANUP = { request: SIGN_OUT_SENT, page: SIGN_IN_FORM_PAGE, deviceHoldsSignIn: false }

// The server as the application meets it. Each request is answered from its own list: one answer each time it is
// asked, and the last one from then on.
const server = { answers: new Map(), asked: [] }
const answers = (request, ...list) => server.answers.set(request, list)
const asked = request => server.asked.filter(entry => entry.request === request)
api.defaults.adapter = async config => {
  const request = `${config.method.toUpperCase()} ${config.url}`
  // In a browser the cleanup has taken the reader to the sign-in form by the time the sign-out leaves, which waits
  // for its request proof meanwhile (seen in Chromium from every control). Here its answer waits for the form.
  if (request === SIGN_OUT_SENT) await screen.findByText(SHOWN.signInForm)
  server.asked.push({ request, page: window.location.pathname, deviceHoldsSignIn: Boolean(device.state.identity) })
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

// Opens the application as the control's reader, presses the control, and waits for the sign-out to run its course.
async function signOutWith(control) {
  answers(WHO_IS_SIGNED_IN, control.reader, ACCESS_TOKEN_GONE)
  window.history.pushState(null, '', control.page)
  const router = createBrowserRouter([{ path: '*', element: (
    <ConfirmProvider><AuthProvider><AccountApp /></AuthProvider></ConfirmProvider>
  ) }])
  render(<RouterProvider router={router} />)
  fireEvent.click(await screen.findByRole('button', { name: control.button }))
  await waitFor(() => expect(signOut.finished).toBe(true))
}

// The application loads a page when it is first shown. Loaded here, that wait is no part of a test's time limit.
beforeAll(() => import('../pages/auth/ForcePasswordChange'))

beforeEach(() => {
  // Not clearAllMocks: what one test makes the cleanup do must not reach the next.
  vi.resetAllMocks()
  identity.beginIdentityTransition.mockImplementation(endSignInOnDevice)
  device.state = BOUND
  signOut.finished = false
  server.answers.clear()
  server.asked = []
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  window.history.pushState(null, '', APPLICATION_START)
})

describe('a sign-out made after the access token has run out', () => {
  it.each([
    ['the password-change page\'s own button', PASSWORD_PAGE_BUTTON],
    ['the menu of the application', APPLICATION_MENU],
  ])('ends the session on the server from %s: the session is renewed and the sign-out sent again', async (_, control) => {
    answers(SIGN_OUT_SENT, ACCESS_TOKEN_GONE, SIGNED_OUT)
    const renewal = vi.spyOn(axios, 'post').mockResolvedValue(RENEWED)

    await signOutWith(control)

    expect(asked(SIGN_OUT_SENT)).toEqual([AFTER_THE_CLEANUP, AFTER_THE_CLEANUP])
    expect(renewal).toHaveBeenCalledTimes(1)
    expect(identity.beginIdentityTransition.mock.calls).toEqual([[SIGNING_OUT]])
    expect(screen.getByText(SHOWN.signInForm)).toBeTruthy()
  })

  it('finds the session over when the server refuses the renewal, and sends nothing again', async () => {
    answers(SIGN_OUT_SENT, ACCESS_TOKEN_GONE)
    const renewal = vi.spyOn(axios, 'post').mockRejectedValue({ response: NO_REFRESH_TOKEN })

    await signOutWith(PASSWORD_PAGE_BUTTON)

    expect(asked(SIGN_OUT_SENT)).toEqual([AFTER_THE_CLEANUP])
    expect(renewal).toHaveBeenCalledTimes(1)
    expect(identity.beginIdentityTransition.mock.calls).toEqual([[SIGNING_OUT], [SESSION_FOUND_OVER]])
    expect(screen.getByText(SHOWN.signInForm)).toBeTruthy()
  })

  it('signs out on the device all the same when the renewal cannot be made', async () => {
    answers(SIGN_OUT_SENT, ACCESS_TOKEN_GONE)
    const renewal = vi.spyOn(axios, 'post').mockRejectedValue({ response: AUTH_UNAVAILABLE })

    await signOutWith(PASSWORD_PAGE_BUTTON)

    expect(asked(SIGN_OUT_SENT)).toEqual([AFTER_THE_CLEANUP])
    expect(renewal).toHaveBeenCalledTimes(1)
    expect(identity.beginIdentityTransition.mock.calls).toEqual([[SIGNING_OUT]])
    expect(screen.getByText(SHOWN.signInForm)).toBeTruthy()
  })
})

describe('a sign-out made while the access token is good', () => {
  it('asks for no renewal: the server ends the session at once', async () => {
    answers(SIGN_OUT_SENT, SIGNED_OUT)
    const renewal = vi.spyOn(axios, 'post').mockResolvedValue(RENEWED)

    await signOutWith(APPLICATION_MENU)

    expect(asked(SIGN_OUT_SENT)).toEqual([AFTER_THE_CLEANUP])
    expect(renewal).not.toHaveBeenCalled()
    expect(identity.beginIdentityTransition.mock.calls).toEqual([[SIGNING_OUT]])
    expect(screen.getByText(SHOWN.signInForm)).toBeTruthy()
  })
})
