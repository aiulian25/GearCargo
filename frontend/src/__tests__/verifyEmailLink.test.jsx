/**
 * The account e-mail verification page sends the link's token once.
 *
 * AccountApp mounts the app again when the session check ends for a signed-in person
 * (it is keyed on the user). The page used to send the token on every mount, and a token
 * verifies once: the second send was refused, so a good link ended on "Link Expired".
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router-dom'
import { AccountApp } from '../App'
import { ConfirmProvider } from '../components/ui/ConfirmDialog'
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
vi.mock('../pages/Dashboard', () => ({ default: () => null }))
vi.mock('../pages/auth/Login', () => ({ default: () => null }))
vi.mock('../services/api', () => ({ authApi: { verifyEmail: vi.fn() } }))

const en = translations.en.auth
const VERIFY_PAGE = '/verify-email'
const LINK_TOKEN = 'token-from-the-e-mail'
const LINK_ADDRESS = `${VERIFY_PAGE}?token=${LINK_TOKEN}`
// On the page whatever it is reporting, so waiting for it does not depend on the outcome.
const PAGE_FOOTER = /© \d+ GearCargo/
const refreshUser = vi.fn()
const CHECK_PENDING = { isLoading: true, isAuthenticated: false, user: null, refreshUser }
const SIGNED_IN = { isLoading: false, isAuthenticated: true, user: { id: 7 }, refreshUser }
const SIGNED_OUT = { isLoading: false, isAuthenticated: false, user: null, refreshUser }
// What the server answers for a token it will not take (backend/tests/test_account_email_link_refusal.py).
const LINK_REFUSED = { response: { status: 403, data: { error: 'Invalid or expired verification token' } } }

beforeEach(() => {
  // Not clearAllMocks: an answer queued by one test and never asked for must not reach the next.
  vi.resetAllMocks()
  refreshUser.mockResolvedValue(null)
  session.set(CHECK_PENDING)
})
afterEach(cleanup)

// Like the server: a link's token verifies once and is refused from then on.
const serverTakesTheTokenOnce = () => authApi.verifyEmail.mockResolvedValueOnce({ data: {} }).mockRejectedValue(LINK_REFUSED)
const serverRefusesTheToken = () => authApi.verifyEmail.mockRejectedValue(LINK_REFUSED)

function openWhileTheSessionCheckRuns(address) {
  const router = createMemoryRouter(
    [{ path: '*', element: <ConfirmProvider><AccountApp /></ConfirmProvider> }],
    { initialEntries: [address] },
  )
  render(<RouterProvider router={router} />)
}
async function openLinkWhileTheSessionCheckRuns() {
  openWhileTheSessionCheckRuns(LINK_ADDRESS)
  await screen.findByText(PAGE_FOOTER)
}
const finishSessionCheck = outcome => act(async () => { session.set(outcome) })

it('sends nothing while the session check is still running', async () => {
  serverTakesTheTokenOnce()

  await openLinkWhileTheSessionCheckRuns()

  expect(authApi.verifyEmail).not.toHaveBeenCalled()
  expect(screen.getByText(en.verifyingEmail)).toBeTruthy()
})

it('sends a signed-in person\'s good link once and reports the address verified', async () => {
  serverTakesTheTokenOnce()
  await openLinkWhileTheSessionCheckRuns()

  await finishSessionCheck(SIGNED_IN)

  expect(await screen.findByText(en.emailVerified)).toBeTruthy()
  expect(screen.queryByText(en.linkExpired)).toBeNull()
  expect(authApi.verifyEmail).toHaveBeenCalledTimes(1)
  expect(authApi.verifyEmail).toHaveBeenCalledWith(LINK_TOKEN)
})

it('sends a signed-out visitor\'s good link once and reports the address verified', async () => {
  serverTakesTheTokenOnce()
  await openLinkWhileTheSessionCheckRuns()

  await finishSessionCheck(SIGNED_OUT)

  expect(await screen.findByText(en.emailVerified)).toBeTruthy()
  expect(authApi.verifyEmail).toHaveBeenCalledTimes(1)
})

it('asks once about a link the server refuses, and says the link expired', async () => {
  serverRefusesTheToken()
  await openLinkWhileTheSessionCheckRuns()

  await finishSessionCheck(SIGNED_IN)

  expect(await screen.findByText(en.linkExpired)).toBeTruthy()
  expect(authApi.verifyEmail).toHaveBeenCalledTimes(1)
})

it('reports a link with no token straight away, without asking the server', async () => {
  openWhileTheSessionCheckRuns(VERIFY_PAGE)

  expect(await screen.findByText(en.noVerificationToken)).toBeTruthy()
  expect(authApi.verifyEmail).not.toHaveBeenCalled()
})
