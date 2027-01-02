import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Outlet, useLocation } from 'react-router-dom'
import App from '../App'
import { translations } from '../i18n/translations'
import { signInPath, signInReturnPath } from '../utils/signInReturn'

const auth = vi.hoisted(() => ({ isAuthenticated: true, isLoading: false, user: { id: 1 } }))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => auth }))
vi.mock('../contexts/LanguageContext', () => ({ useTranslation: () => ({ t: key => key.split('.').reduce((value, part) => value?.[part], translations.en) || key }), useCurrency: () => ({ symbolFor: code => code }) }))
vi.mock('../layouts/AppLayout', () => ({ default: () => <Outlet /> }))
vi.mock('../layouts/AuthLayout', () => ({ default: ({ children }) => children }))
vi.mock('../components/PWA', () => ({ InstallPrompt: () => null, UpdatePrompt: () => null, PullToRefresh: () => null }))
vi.mock('../components/PWA/UpdateModal', () => ({ default: () => null }))
vi.mock('../pages/Dashboard', () => ({ default: () => <Address /> }))
vi.mock('../pages/auth/Login', () => ({ default: () => <Address /> }))
vi.mock('../pages/auth/ForcePasswordChange', () => ({ default: () => <Address /> }))
vi.mock('../pages/settings/Profile', () => ({ default: () => <Address /> }))
vi.mock('../services/api', () => ({}))

// The links the server's sign-in alert e-mails carry (backend/tests/test_login_alert_links.py).
const PASSWORD_TAB_LINK = '/settings/profile#password'
const SECURITY_TAB_LINK = '/settings/profile#security'
const LOGIN_PAGE = '/login'
const PASSWORD_CHANGE_PAGE = '/change-password'
const HOME_PAGE = '/'
const PASSWORD_TAB_QUERY = '?profileTab=password'
const SECURITY_TAB_QUERY = '?profileTab=security'
const ADDRESSES_WITHOUT_A_TAB = [
  '/settings/profile',
  '/settings/profile#location-settings',
  '/settings#password',
  '/vehicles#security',
]
const REFUSED_TAB_NAMES = [
  '//evil.test', 'https://evil.test', '/settings/profile', 'password&next=bad', 'password#x', 'PASSWORD', '',
]

afterEach(cleanup)
beforeEach(() => {
  auth.isAuthenticated = true
  auth.user = { id: 1 }
})

const mount = address => render(<MemoryRouter initialEntries={[address]}><App /></MemoryRouter>)
function Address() {
  const location = useLocation()
  return <p>{location.pathname + location.search + location.hash}</p>
}
const signedOut = () => { auth.isAuthenticated = false }
const tabQuery = name => `?profileTab=${encodeURIComponent(name)}`

it('carries the linked tab through sign-in', async () => {
  signedOut()
  mount(PASSWORD_TAB_LINK)

  expect(await screen.findByText(LOGIN_PAGE + PASSWORD_TAB_QUERY)).toBeTruthy()
})

it('carries the linked tab through a required password change', async () => {
  auth.user.must_change_password = true
  mount(SECURITY_TAB_LINK)

  expect(await screen.findByText(PASSWORD_CHANGE_PAGE + SECURITY_TAB_QUERY)).toBeTruthy()
})

it('keeps the tab when the password-change page hands a signed-out visitor back to sign-in', async () => {
  signedOut()
  mount(PASSWORD_CHANGE_PAGE + SECURITY_TAB_QUERY)

  expect(await screen.findByText(LOGIN_PAGE + SECURITY_TAB_QUERY)).toBeTruthy()
})

it.each([
  [PASSWORD_TAB_QUERY, PASSWORD_TAB_LINK],
  [SECURITY_TAB_QUERY, SECURITY_TAB_LINK],
])('returns a signed-in visit to the sign-in page with %s to its tab', async (query, link) => {
  mount(LOGIN_PAGE + query)

  expect(await screen.findByText(link)).toBeTruthy()
})

it.each(ADDRESSES_WITHOUT_A_TAB)('carries nothing to sign-in from %s', async address => {
  signedOut()
  mount(address)

  expect(await screen.findByText(LOGIN_PAGE)).toBeTruthy()
})

it.each(REFUSED_TAB_NAMES)('does not accept "%s" as a tab to return to', name => {
  expect(signInPath(LOGIN_PAGE, { search: tabQuery(name) })).toBe(LOGIN_PAGE)
  expect(signInReturnPath(tabQuery(name))).toBe(HOME_PAGE)
})
