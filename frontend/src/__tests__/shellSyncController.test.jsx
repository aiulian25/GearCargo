// FIX-056: the signed-in shell owns one retry controller, whichever badge the header shows.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import AppLayout from '../layouts/AppLayout'
import { SyncIndicator } from '../components/PWA/SyncIndicator'
import { useBackgroundSync } from '../hooks/useBackgroundSync'
import { LanguageProvider } from '../contexts/LanguageContext'
import * as offlineIdentity from '../utils/offlineIdentity'

const badge = vi.hoisted(() => ({ available: false, isDev: false, newerRelease: null }))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 1, username: 'driver' }, logout: vi.fn() }) }))
vi.mock('../contexts/UpdateContext', () => ({ useAppUpdate: () => badge }))
vi.mock('../utils/pwaSync', () => ({ registerPeriodicReminderSync: vi.fn().mockResolvedValue(false) }))
vi.mock('../components/PWA/UpdatePill', () => ({ default: () => <span>update badge</span> }))
vi.mock('../components/PWA/DevPill', () => ({ default: () => <span>development badge</span> }))
vi.mock('../components/PWA/ReceiptProgress', () => ({ default: () => null }))
vi.mock('../components/ui/GlobalSearch', () => ({ default: () => null }))

const RETRY_TICK_MILLISECONDS = 30000
const waiting = { count: 1, pausedCount: 0, legacyCount: 0, available: true, lastSyncTime: null }
let postMessage, workerListeners

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(offlineIdentity, 'getBoundIdentity').mockReturnValue({ owner_id: 1 })
  Object.assign(badge, { available: false, isDev: false, newerRelease: null })
  vi.stubGlobal('MessageChannel', class {
    constructor() { this.port1 = { close: vi.fn() }; this.port2 = { peer: this.port1 } }
  })
  const replies = { GET_PENDING_SYNC_COUNT: waiting, FORCE_SYNC: { ...waiting, success: false } }
  postMessage = vi.fn((message, [port]) => queueMicrotask(() => port.peer.onmessage({ data: replies[message.type] })))
  workerListeners = {}
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: {
    controller: { postMessage }, ready: Promise.resolve({}), removeEventListener: vi.fn(),
    addEventListener: (type, listener) => { workerListeners[type] = listener },
  } })
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); delete navigator.serviceWorker })

// Stands for the Settings card and the account-deletion hint, which read the same status.
function PageThatReadsSync() {
  useBackgroundSync()
  return <SyncIndicator variant="card" />
}

async function replaySignalsFrom(action) {
  postMessage.mockClear()
  await act(async () => { await action() })
  return postMessage.mock.calls.filter(([message]) => message.type === 'FORCE_SYNC').length
}

async function openShell() {
  await act(async () => {
    render(
      <LanguageProvider>
        <MemoryRouter>
          <Routes><Route element={<AppLayout />}><Route path="/" element={<PageThatReadsSync />} /></Route></Routes>
        </MemoryRouter>
      </LanguageProvider>,
    )
  })
}

it.each([
  ['the ordinary badge', {}],
  ['the development badge', { isDev: true }],
  ['a newer-release hint', { newerRelease: { version: '9.9.9' } }],
  ['a deployment hint', { available: true }],
  ['both hints', { available: true, newerRelease: { version: '9.9.9' } }],
])('retries once per tick, worker change and reconnection under %s', async (_name, state) => {
  Object.assign(badge, state)
  await openShell()

  expect(await replaySignalsFrom(() => vi.advanceTimersByTimeAsync(2 * RETRY_TICK_MILLISECONDS))).toBe(2)
  expect(await replaySignalsFrom(async () => workerListeners.controllerchange())).toBe(1)
  expect(await replaySignalsFrom(async () => window.dispatchEvent(new Event('online')))).toBe(1)
})
