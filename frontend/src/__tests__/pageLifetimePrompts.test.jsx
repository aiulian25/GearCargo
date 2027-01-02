// FIX-155: the worker registration and the install offer live as long as the page, not the account.
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router-dom'
import { useEffect } from 'react'

const counts = vi.hoisted(() => ({ install: 0, update: 0, user: { id: 1 }, listeners: new Set() }))
vi.mock('../contexts/AuthContext', async () => {
  const { useSyncExternalStore } = await import('react')
  const subscribe = listener => { counts.listeners.add(listener); return () => counts.listeners.delete(listener) }
  return { useAuth: () => {
    const user = useSyncExternalStore(subscribe, () => counts.user)
    return { user, isAuthenticated: Boolean(user), isLoading: false }
  } }
})
vi.mock('../contexts/LanguageContext', () => {
  const language = () => ({ t: key => key, language: 'en' })
  return { useTranslation: language, useLanguage: language }
})
vi.mock('../components/PWA', () => ({
  InstallPrompt: () => { useEffect(() => { counts.install += 1 }, []); return null },
  UpdatePrompt: () => { useEffect(() => { counts.update += 1 }, []); return null },
  PullToRefresh: () => null,
}))
vi.mock('../components/PWA/UpdateModal', () => ({ default: () => null }))
vi.mock('../layouts/AppLayout', () => ({ default: () => <Outlet /> }))
vi.mock('../layouts/AuthLayout', () => ({ default: ({ children }) => children }))
vi.mock('../pages/Dashboard', () => ({ default: () => <p>Dashboard</p> }))
vi.mock('../pages/auth/Login', () => ({ default: () => <p>Sign in</p> }))

const { AccountApp } = await import('../App')
afterEach(cleanup)

it('keeps one update and one install prompt across signing out and in again', async () => {
  const router = createMemoryRouter([{ path: '*', element: <AccountApp /> }])
  const view = render(<RouterProvider router={router} />)
  await act(async () => {})
  for (const user of [null, { id: 2 }]) {
    counts.user = user
    await act(async () => { counts.listeners.forEach(listener => listener()) })
  }
  expect(view.container).toBeTruthy()
  expect([counts.install, counts.update]).toEqual([1, 1])
})
