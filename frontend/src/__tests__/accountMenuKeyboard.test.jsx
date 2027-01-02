// FIX-158: the account menu has a name and state, closes on Escape and outside presses, and keeps focus on its
// trigger when a sign-out is cancelled.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { translations } from '../i18n/translations'
import AppLayout from '../layouts/AppLayout'

const { auth, exit } = vi.hoisted(() => ({ auth: { logout: vi.fn() }, exit: { confirm: vi.fn() } }))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 1, name: 'Fleet Owner', email: 'owner@example.invalid' }, logout: auth.logout }) }))
vi.mock('../contexts/LanguageContext', () => ({ useTranslation: () => ({
  t: key => key.split('.').reduce((value, part) => value?.[part], translations.en) || key,
}) }))
vi.mock('../hooks/useUnsavedExit', () => ({ default: () => exit.confirm }))
vi.mock('../hooks/useBackgroundSync', () => ({ BackgroundSyncProvider: ({ children }) => children }))
vi.mock('../contexts/UpdateContext', () => ({ useAppUpdate: () => ({ available: false, isDev: false, newerRelease: null }) }))
vi.mock('../components/PWA/SyncIndicator', () => ({ SyncIndicator: () => null }))
vi.mock('../components/PWA/ReceiptProgress', () => ({ default: () => null }))
vi.mock('../components/PWA/UpdatePill', () => ({ default: () => null }))
vi.mock('../components/PWA/DevPill', () => ({ default: () => null }))
vi.mock('../components/ui/GlobalSearch', () => ({ default: () => null }))

const menu = translations.en.userMenu
const trigger = () => screen.getByRole('button', { name: menu.account })
const signOut = () => screen.queryByRole('button', { name: menu.signOut })

beforeEach(() => {
  auth.logout.mockResolvedValue()
  render(<MemoryRouter><Routes>
    <Route element={<AppLayout />}><Route path="/" element={<p>Garage page</p>} /></Route>
    <Route path="/login" element={<p>Sign-in page</p>} />
  </Routes></MemoryRouter>)
})
afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

it('names the menu, reports its state and closes on Escape with focus on the trigger', () => {
  expect(trigger().getAttribute('aria-expanded')).toBe('false')
  trigger().focus()
  fireEvent.click(trigger())
  expect(trigger().getAttribute('aria-expanded')).toBe('true')
  expect(signOut()).toBeTruthy()

  fireEvent.keyDown(document, { key: 'Escape' })

  expect(signOut()).toBeNull()
  expect(trigger().getAttribute('aria-expanded')).toBe('false')
  expect(document.activeElement).toBe(trigger())
})

it('closes when pressed outside', () => {
  fireEvent.click(trigger())
  fireEvent.mouseDown(screen.getByText('Garage page'))
  expect(signOut()).toBeNull()
})

it('keeps focus on the trigger when the sign-out is cancelled', async () => {
  exit.confirm.mockResolvedValue(false)
  fireEvent.click(trigger())
  signOut().focus()
  await act(async () => { fireEvent.click(signOut()) })

  expect(auth.logout).not.toHaveBeenCalled()
  expect(document.activeElement).toBe(trigger())
  expect(screen.getByText('Garage page')).toBeTruthy()
})

it('signs out and leaves for the sign-in page when confirmed', async () => {
  exit.confirm.mockResolvedValue(true)
  fireEvent.click(trigger())
  await act(async () => { fireEvent.click(signOut()) })

  expect(auth.logout).toHaveBeenCalledOnce()
  expect(screen.getByText('Sign-in page')).toBeTruthy()
})

// FIX-159: the menu has no second item leading to the same Settings page under a Help label.
it('offers Settings once and no Help item that opens the same page', () => {
  fireEvent.click(trigger())
  const settingsLinks = screen.getAllByRole('link').filter(link => link.closest('.absolute'))
  expect(settingsLinks.map(link => [link.textContent, link.getAttribute('href')])).toEqual([[menu.settings, '/settings']])
  expect(screen.queryByText(/Help/)).toBeNull()
})
