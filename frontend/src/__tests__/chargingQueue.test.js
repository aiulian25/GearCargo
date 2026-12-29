import { afterEach, expect, it, vi } from 'vitest'
import { supportsChargingQueue } from '../utils/chargingQueue'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('requires the current controller to confirm charging support', async () => {
  const worker = { postMessage: vi.fn((message, [port]) => port.postMessage({ charging: 1 })) }
  const serviceWorker = { controller: worker }
  vi.stubGlobal('navigator', { serviceWorker })
  expect(await supportsChargingQueue()).toBe(true)
  expect(worker.postMessage.mock.calls[0][0]).toEqual({ type: 'CHARGING_QUEUE_CAPABILITY' })
  const changed = supportsChargingQueue()
  serviceWorker.controller = null
  expect(await changed).toBe(false)
  expect(await supportsChargingQueue()).toBe(false)
})

it('falls back online if an older worker ignores the capability request', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('navigator', { serviceWorker: { controller: { postMessage: vi.fn() } } })
  const supported = supportsChargingQueue()
  await vi.advanceTimersByTimeAsync(1500)
  expect(await supported).toBe(false)
})
