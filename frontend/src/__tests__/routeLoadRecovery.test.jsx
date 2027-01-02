// FIX-150: a page that cannot be loaded leaves the shell and its navigation in place.
import { lazy } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createMemoryRouter, Link, Outlet, RouterProvider } from 'react-router-dom'
import RouteLoadBoundary from '../components/RouteLoadBoundary'
import { RELOAD_COOLDOWN_MILLISECONDS, RELOAD_KEY, recoverFromStaleChunk } from '../utils/staleChunkRecovery'
import { translations } from '../i18n/translations'

vi.mock('../contexts/LanguageContext', () => ({
  useTranslation: () => ({ t: key => key.split('.').reduce((value, part) => value?.[part], translations.en) }),
}))

const texts = translations.en.common
let reload
beforeEach(() => {
  reload = vi.fn()
  vi.stubGlobal('location', { ...window.location, reload })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('keeps the navigation and offers a retry when a page fails to load, and shows the next page normally', async () => {
  const BrokenPage = lazy(() => Promise.reject(new TypeError('Failed to fetch dynamically imported module')))
  await openWithRouterPath('/broken', BrokenPage)

  expect(screen.getByRole('alert').textContent).toContain(texts.pageLoadFailed)
  expect(screen.getByRole('link', { name: 'Working page' })).toBeTruthy()

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: texts.retry })) })
  expect(reload).toHaveBeenCalledOnce()

  await act(async () => { fireEvent.click(screen.getByRole('link', { name: 'Working page' })) })
  expect(screen.getByText('Working content')).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
})

it('catches a module that loaded as something other than a page', async () => {
  const BrokenPage = lazy(() => Promise.resolve(undefined))
  await openWithRouterPath('/broken', BrokenPage)

  expect(screen.getByRole('alert').textContent).toContain(texts.pageLoadFailed)
})

// The boundary is keyed by the router's own location, as in the shell.
async function openWithRouterPath(start, BrokenPage) {
  const { useLocation } = await import('react-router-dom')
  function RouterShell() {
    const location = useLocation()
    return (
      <>
        <nav><Link to="/working">Working page</Link><Link to="/broken">Broken page</Link></nav>
        <RouteLoadBoundary resetKey={location.pathname}><Outlet /></RouteLoadBoundary>
      </>
    )
  }
  const router = createMemoryRouter([{ element: <RouterShell />, children: [
    { path: '/working', element: <p>Working content</p> },
    { path: '/broken', element: <BrokenPage /> },
  ] }], { initialEntries: [start] })
  await act(async () => { render(<RouterProvider router={router} />) })
  await act(async () => {})
  return router
}

it('reloads once for a stale chunk, then lets a repeated failure reach the page', () => {
  const storage = new Map()
  const store = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) }
  let clock = 1_000_000
  const failure = () => ({ defaultPrevented: false, preventDefault() { this.defaultPrevented = true } })

  const first = failure()
  expect(recoverFromStaleChunk(first, { storage: store, now: () => clock, reload })).toBe(true)
  expect(first.defaultPrevented).toBe(true)
  expect(storage.get(RELOAD_KEY)).toBe(String(clock))

  clock += RELOAD_COOLDOWN_MILLISECONDS - 1
  const second = failure()
  expect(recoverFromStaleChunk(second, { storage: store, now: () => clock, reload })).toBe(false)
  expect(second.defaultPrevented).toBe(false)
  expect(reload).toHaveBeenCalledOnce()

  clock += 1
  expect(recoverFromStaleChunk(failure(), { storage: store, now: () => clock, reload })).toBe(true)
  expect(reload).toHaveBeenCalledTimes(2)
})
