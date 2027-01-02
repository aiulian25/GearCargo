// FIX-155: one hourly worker check per mount, none after teardown, and no install listeners left behind.
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'

const worker = vi.hoisted(() => ({ registration: { update: vi.fn(async () => {}) } }))
vi.mock('virtual:pwa-register/react', async () => {
  const { useEffect } = await import('react')
  return { useRegisterSW: options => {
    // The adapter can report the registration more than once, or after the component is gone.
    useEffect(() => { options.onRegistered(worker.registration); options.onRegistered(worker.registration) }, [])
    return { needRefresh: [false, () => {}], offlineReady: [false, () => {}], updateServiceWorker: () => {} }
  } }
})
vi.mock('../contexts/LanguageContext', () => ({ useTranslation: () => ({ t: key => key }) }))

const { default: UpdatePrompt } = await import('../components/PWA/UpdatePrompt')
const { default: InstallPrompt } = await import('../components/PWA/InstallPrompt')
const HOUR = 60 * 60 * 1000
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks() })

it('checks the worker once an hour while mounted and never after', async () => {
  vi.useFakeTimers()
  const view = render(<UpdatePrompt />)
  await act(async () => { await vi.advanceTimersByTimeAsync(HOUR) })
  expect(worker.registration.update).toHaveBeenCalledTimes(1)

  view.unmount()
  await act(async () => { await vi.advanceTimersByTimeAsync(3 * HOUR) })
  expect(worker.registration.update).toHaveBeenCalledTimes(1)
})

it('removes both install listeners and the pending offer delay when it goes', async () => {
  vi.useFakeTimers()
  const added = vi.spyOn(window, 'addEventListener')
  const removed = vi.spyOn(window, 'removeEventListener')
  const view = render(<InstallPrompt />)
  const offer = Object.assign(new Event('beforeinstallprompt'), { prompt: vi.fn(), userChoice: Promise.resolve({ outcome: 'dismissed' }) })
  await act(async () => { window.dispatchEvent(offer) })

  view.unmount()
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })

  for (const type of ['beforeinstallprompt', 'appinstalled']) {
    const handlers = added.mock.calls.filter(([name]) => name === type).map(([, handler]) => handler)
    expect(handlers).toHaveLength(1)
    expect(removed.mock.calls.some(([name, handler]) => name === type && handler === handlers[0])).toBe(true)
  }
})
