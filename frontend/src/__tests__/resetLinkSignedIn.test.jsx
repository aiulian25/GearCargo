/**
 * A password-reset link works whoever is signed in on the device.
 *
 * The sign-in pages send a signed-in reader on to the application, and the two pages of a password reset did so
 * as well: a link from the reset e-mail, opened in a browser that was still signed in, never showed its form.
 * The server asks for no sign-in to reset a password, and a reset ends every session of its account. So both
 * pages open for a signed-in reader, and once the password is reset the page asks who is signed in: the answer
 * ends a sign-in the reset has ended and keeps another account's. AccountApp mounts the application again when
 * a sign-in ends (it is keyed on the user), so the page keeps its result in its history entry, not in itself.
 */
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router-dom'
import toast from 'react-hot-toast'
import { AccountApp } from '../App'
import { ConfirmProvider } from '../components/ui/ConfirmDialog'
import { PASSWORD_RESET_DONE_STATE } from '../config/session'
import { authApi } from '../services/api'
import { translations } from '../i18n/translations'

const session = vi.hoisted(() => {
  const listeners = new Set()
  const store = {
    state: null,
    read: () => store.state,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    set(next) {
      store.state = next
      listeners.forEach(listener => listener())
    },
  }
  return store
})
const SHOWN = vi.hoisted(() => ({ application: 'the application', signInForm: 'the sign-in form' }))
vi.mock('../contexts/AuthContext', async () => {
  const { useSyncExternalStore } = await import('react')
  return { useAuth: () => useSyncExternalStore(session.subscribe, session.read) }
})
vi.mock('../contexts/LanguageContext', () => {
  const t = key => key.split('.').reduce((value, part) => value?.[part], translations.en) || key
  const language = () => ({ t, language: 'en' })
  return { useTranslation: language, useLanguage: language }
})
vi.mock('../layouts/AppLayout', () => ({ default: () => <Outlet /> }))
vi.mock('../layouts/AuthLayout', () => ({ default: ({ children }) => children }))
vi.mock('../components/PWA', () => ({ InstallPrompt: () => null, UpdatePrompt: () => null, PullToRefresh: () => null }))
vi.mock('../components/PWA/UpdateModal', () => ({ default: () => null }))
vi.mock('../pages/Dashboard', () => ({ default: () => <p>{SHOWN.application}</p> }))
vi.mock('../pages/auth/Login', () => ({ default: () => <p>{SHOWN.signInForm}</p> }))
vi.mock('../services/api', () => ({ authApi: { verifyPasswordReset: vi.fn(), requestPasswordReset: vi.fn() } }))

const en = translations.en.auth
const LOGIN_PAGE = '/login'
const REGISTER_PAGE = '/register'
const FORGOT_PAGE = '/forgot-password'
const RESET_PAGE = '/reset-password'
const LINK_TOKEN = 'token-from-the-e-mail'
const LINK_QUERY = `?token=${LINK_TOKEN}`
const LINK_ADDRESS = RESET_PAGE + LINK_QUERY
const NEW_PASSWORD = 'A-new-Passphrase-2026'
const refreshUser = vi.fn()
const CHECK_PENDING = { isLoading: true, isAuthenticated: false, user: null, refreshUser }
const SIGNED_IN = { isLoading: false, isAuthenticated: true, user: { id: 7 }, refreshUser }
const SIGNED_OUT = { isLoading: false, isAuthenticated: false, user: null, refreshUser }
// What the server answers (backend/app/routes/auth.py, verify_reset_token and validate_password_strength).
const RESET_DONE = { data: { message: 'Password reset successfully' } }
const LINK_REFUSED = { response: { status: 401, data: { error: 'Invalid or expired reset token' } } }
const PASSWORD_TOO_COMMON = 'This password is too common. Please choose a more unique password'
const PASSWORD_REFUSED = {
  response: { status: 400, data: { error: PASSWORD_TOO_COMMON, password_errors: [PASSWORD_TOO_COMMON] } },
}

// The notices are the real ones, and showing one asks the browser whether to animate it, which jsdom cannot say.
const browserAnimates = query => ({ matches: false, media: query })

// The application loads a page when it is first shown. Loaded here, that wait is no part of a test's time limit.
beforeAll(() => Promise.all([import('../pages/auth/ResetPassword'), import('../pages/auth/ForgotPassword')]))

beforeEach(() => {
  // Not clearAllMocks: an answer queued by one test and never asked for must not reach the next.
  vi.resetAllMocks()
  vi.stubGlobal('matchMedia', browserAnimates)
  vi.spyOn(toast, 'success')
  refreshUser.mockResolvedValue(null)
  session.set(CHECK_PENDING)
})
afterEach(() => {
  cleanup()
  toast.remove()
  vi.unstubAllGlobals()
})

function openWhileTheSessionCheckRuns(entry) {
  const router = createMemoryRouter(
    [{ path: '*', element: <ConfirmProvider><AccountApp /></ConfirmProvider> }],
    { initialEntries: [entry] },
  )
  render(<RouterProvider router={router} />)
  return router
}
const finishSessionCheck = outcome => act(async () => { session.set(outcome) })
async function open(entry, outcome) {
  const router = openWhileTheSessionCheckRuns(entry)
  await finishSessionCheck(outcome)
  return router
}

// As the real sign-in state does once the server has answered that the session is over.
const serverEndedTheSignIn = async () => { session.set(SIGNED_OUT); return null }
const serverKeptTheSignIn = async () => SIGNED_IN.user

async function submitNewPassword() {
  fireEvent.change(await screen.findByLabelText(en.newPassword), { target: { value: NEW_PASSWORD } })
  fireEvent.change(screen.getByLabelText(en.confirmPassword), { target: { value: NEW_PASSWORD } })
  fireEvent.click(screen.getByRole('button', { name: en.resetPassword }))
}
const follow = linkText => fireEvent.click(screen.getByText(linkText))
const goBack = router => act(async () => { await router.navigate(-1) })

it('shows a signed-in reader the form of a reset link', async () => {
  await open(LINK_ADDRESS, SIGNED_IN)

  expect(await screen.findByLabelText(en.newPassword)).toBeTruthy()
  expect(screen.queryByText(SHOWN.application)).toBeNull()
})

it('shows a signed-in reader the form that asks for a reset link', async () => {
  await open(FORGOT_PAGE, SIGNED_IN)

  expect(await screen.findByText(en.forgotPassword)).toBeTruthy()
  expect(screen.queryByText(SHOWN.application)).toBeNull()
})

it.each([LOGIN_PAGE, REGISTER_PAGE])('still sends a signed-in reader on from %s to the application', async page => {
  await open(page, SIGNED_IN)

  expect(await screen.findByText(SHOWN.application)).toBeTruthy()
})

it('keeps the reset form back while the session check runs, so nothing typed is lost when it ends', async () => {
  openWhileTheSessionCheckRuns(LINK_ADDRESS)
  await act(async () => { await import('../pages/auth/ResetPassword') })

  expect(screen.queryByLabelText(en.newPassword)).toBeNull()
})

it('resets a visitor\'s password and asks nobody who is signed in', async () => {
  authApi.verifyPasswordReset.mockResolvedValue(RESET_DONE)
  await open(LINK_ADDRESS, SIGNED_OUT)

  await submitNewPassword()

  expect(await screen.findByText(en.passwordReset)).toBeTruthy()
  expect(authApi.verifyPasswordReset).toHaveBeenCalledTimes(1)
  expect(authApi.verifyPasswordReset).toHaveBeenCalledWith(LINK_TOKEN, NEW_PASSWORD)
  expect(refreshUser).not.toHaveBeenCalled()
  expect(toast.success).toHaveBeenCalledTimes(1)
  expect(toast.success).toHaveBeenCalledWith(en.passwordResetSuccess)
  follow(en.continueToLogin)
  expect(await screen.findByText(SHOWN.signInForm)).toBeTruthy()
})

it('keeps the result on the page when the reset ends the sign-in of the browser it was made in', async () => {
  authApi.verifyPasswordReset.mockResolvedValue(RESET_DONE)
  refreshUser.mockImplementation(serverEndedTheSignIn)
  await open(LINK_ADDRESS, SIGNED_IN)

  await submitNewPassword()

  expect(await screen.findByText(en.passwordReset)).toBeTruthy()
  expect(screen.queryByLabelText(en.newPassword)).toBeNull()
  expect(authApi.verifyPasswordReset).toHaveBeenCalledTimes(1)
  expect(authApi.verifyPasswordReset).toHaveBeenCalledWith(LINK_TOKEN, NEW_PASSWORD)
  expect(refreshUser).toHaveBeenCalledTimes(1)
  await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
  expect(toast.success).toHaveBeenCalledWith(en.passwordResetSuccess)
})

it('leads from that result to the sign-in form, not through the application', async () => {
  authApi.verifyPasswordReset.mockResolvedValue(RESET_DONE)
  refreshUser.mockImplementation(serverEndedTheSignIn)
  await open(LINK_ADDRESS, SIGNED_IN)
  await submitNewPassword()
  await screen.findByText(en.passwordReset)

  follow(en.continueToLogin)

  expect(await screen.findByText(SHOWN.signInForm)).toBeTruthy()
  expect(screen.queryByText(SHOWN.application)).toBeNull()
})

it('shows the result, and no empty form, from the moment the application has started over', async () => {
  authApi.verifyPasswordReset.mockResolvedValue(RESET_DONE)
  let shownOnStartingOver
  refreshUser.mockImplementation(async () => {
    await act(async () => { session.set(SIGNED_OUT) })
    shownOnStartingOver = {
      result: screen.queryByText(en.passwordReset),
      form: screen.queryByLabelText(en.newPassword),
    }
    return null
  })
  await open(LINK_ADDRESS, SIGNED_IN)

  await submitNewPassword()
  await waitFor(() => expect(shownOnStartingOver).toBeDefined())

  expect(shownOnStartingOver.result).toBeTruthy()
  expect(shownOnStartingOver.form).toBeNull()
})

it('keeps the result as well when the application starts over only after the answer', async () => {
  authApi.verifyPasswordReset.mockResolvedValue(RESET_DONE)
  refreshUser.mockImplementation(async () => { setTimeout(() => session.set(SIGNED_OUT)); return null })
  await open(LINK_ADDRESS, SIGNED_IN)

  await submitNewPassword()
  await screen.findByText(en.passwordReset)
  await waitFor(() => expect(session.read()).toBe(SIGNED_OUT))

  expect(await screen.findByText(en.passwordReset)).toBeTruthy()
  expect(screen.queryByLabelText(en.newPassword)).toBeNull()
  expect(authApi.verifyPasswordReset).toHaveBeenCalledTimes(1)
})

it('leaves another account signed in when the link was for someone else', async () => {
  authApi.verifyPasswordReset.mockResolvedValue(RESET_DONE)
  refreshUser.mockImplementation(serverKeptTheSignIn)
  await open(LINK_ADDRESS, SIGNED_IN)

  await submitNewPassword()

  expect(await screen.findByText(en.passwordReset)).toBeTruthy()
  expect(refreshUser).toHaveBeenCalledTimes(1)
  expect(session.read()).toBe(SIGNED_IN)
  follow(en.continueToLogin)
  expect(await screen.findByText(SHOWN.application)).toBeTruthy()
})

it('reports the reset once the server has said who is signed in, not before', async () => {
  authApi.verifyPasswordReset.mockResolvedValue(RESET_DONE)
  let answer
  refreshUser.mockReturnValue(new Promise(resolve => { answer = resolve }))
  await open(LINK_ADDRESS, SIGNED_IN)

  await submitNewPassword()
  await waitFor(() => expect(refreshUser).toHaveBeenCalledTimes(1))

  expect(screen.queryByText(en.passwordReset)).toBeNull()
  expect(screen.getByLabelText(en.newPassword)).toBeTruthy()
  await act(async () => { answer(SIGNED_IN.user) })
  expect(await screen.findByText(en.passwordReset)).toBeTruthy()
})

it('does not bring the form of a used link back when the reader goes back', async () => {
  authApi.verifyPasswordReset.mockResolvedValue(RESET_DONE)
  const router = await open(LINK_ADDRESS, SIGNED_OUT)
  await submitNewPassword()
  await screen.findByText(en.passwordReset)

  await goBack(router)

  expect(screen.getByText(en.passwordReset)).toBeTruthy()
  expect(screen.queryByLabelText(en.newPassword)).toBeNull()
})

it('shows the result again when its history entry is opened again, without asking the server', async () => {
  const entry = { pathname: RESET_PAGE, search: LINK_QUERY, state: { [PASSWORD_RESET_DONE_STATE]: true } }

  await open(entry, SIGNED_OUT)

  expect(await screen.findByText(en.passwordReset)).toBeTruthy()
  expect(authApi.verifyPasswordReset).not.toHaveBeenCalled()
})

it('tells a signed-in reader that a refused link is invalid, and asks nobody who is signed in', async () => {
  authApi.verifyPasswordReset.mockRejectedValue(LINK_REFUSED)
  await open(LINK_ADDRESS, SIGNED_IN)

  await submitNewPassword()

  expect(await screen.findByText(en.invalidResetLink)).toBeTruthy()
  expect(refreshUser).not.toHaveBeenCalled()
  expect(toast.success).not.toHaveBeenCalled()
})

it('leads a signed-in reader from an invalid link to the form that asks for a new one', async () => {
  await open(RESET_PAGE, SIGNED_IN)
  await screen.findByText(en.invalidResetLink)

  follow(en.requestNewLink)

  expect(await screen.findByText(en.forgotPassword)).toBeTruthy()
  expect(screen.queryByText(SHOWN.application)).toBeNull()
})

it('keeps the form and the sign-in when the server refuses the new password', async () => {
  authApi.verifyPasswordReset.mockRejectedValue(PASSWORD_REFUSED)
  await open(LINK_ADDRESS, SIGNED_IN)

  await submitNewPassword()

  expect(await screen.findByText(PASSWORD_TOO_COMMON)).toBeTruthy()
  expect(screen.getByLabelText(en.newPassword)).toBeTruthy()
  expect(screen.queryByText(en.passwordReset)).toBeNull()
  expect(refreshUser).not.toHaveBeenCalled()
})
