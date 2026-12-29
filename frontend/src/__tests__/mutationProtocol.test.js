import { renderHook, act } from '@testing-library/react'
import { describe, it, expect } from 'vitest'
import { useMutationIntent } from '../hooks/useMutationIntent'
import { mutationOptions, mutationTarget, validMutation } from '../utils/mutationProtocol'
import { isOfflineWrite } from '../utils/offlinePolicy'

describe('form mutation intent', () => {
  it('keeps one ID across response loss, resubmit and rerender', () => {
    const { result, rerender } = renderHook(() => useMutationIntent())
    const original = result.current.options()
    rerender()
    expect(result.current.options()).toEqual(original)
    expect(original.headers['If-Match']).toBeUndefined()
  })
  it('keeps the displayed revision in each editor until explicitly reloaded', () => {
    const first = renderHook(() => useMutationIntent())
    const second = renderHook(() => useMutationIntent())
    act(() => { first.result.current.capture({ revision: 123 }); second.result.current.capture({ revision: 123 }) })
    const stale = second.result.current.options()
    act(() => first.result.current.capture({ revision: 124 }))
    expect(first.result.current.options().headers['If-Match']).toBe('"124"')
    expect(second.result.current.options()).toEqual(stale)
    expect(stale.headers['If-Match']).toBe('"123"')
  })
})

it('only applies the protocol to supported write endpoints', () => {
  const origin = 'https://example.test'
  for (const path of ['/api/fuel/3', '/api/attachments/3']) {
    expect(mutationTarget(new URL(path, origin), 'PUT', origin).id).toBe('3')
  }
  expect(mutationTarget(new URL('/api/reminders/3/complete', origin), 'POST', origin).id).toBe('3')
  for (const path of ['/api/auth/login', '/api/vehicles/3?hard=true', '/api/vehicles/3/photo', '/api/backup/import']) {
    expect(mutationTarget(new URL(path, origin), 'POST', origin)).toBeNull()
  }
})

const chargingOrigin = 'https://example.test'
const collection = '/api/vehicles/42/charging'
const charge = collection + '/7'

it.each([
  [collection, 'POST', null], [charge, 'PUT', '7'], [charge, 'DELETE', '7'],
])('uses the charge revision, never the vehicle revision for %s %s', (path, method, id) => {
  const url = new URL(path, chargingOrigin)
  expect(mutationTarget(url, method, chargingOrigin)).toEqual({ resource: 'charging', vehicleId: '42', id })
  expect(isOfflineWrite(url, method, chargingOrigin)).toBe(true)
  expect(validMutation(new Request(url, { method, ...mutationOptions() }))).toBe(id === null)
  if (id) expect(validMutation(new Request(url, { method, ...mutationOptions(91) }))).toBe(true)
})

it.each([
  [collection, 'GET'], [collection, 'PUT'], [collection, 'DELETE'], [charge, 'POST'], [charge, 'PATCH'],
  [collection + '/', 'POST'], [charge + '/copy', 'POST'], [charge + '?documents=delete', 'DELETE'],
  [collection + '?x=1', 'POST'], [collection + '/0', 'PUT'], [collection + '/2147483648', 'DELETE'],
  ['/api/vehicles/0/charging', 'POST'], ['/api/vehicles/01/charging', 'POST'],
  ['/api/vehicles/2147483648/charging', 'POST'], ['/api/vehicles/charging-defaults', 'PUT'],
  ['/api/charging', 'POST'], ['/api/charging/7', 'PUT'], ['https://other.example' + collection, 'POST'],
])('keeps unsupported charging routes outside replay for %s %s', (path, method) => {
  const url = new URL(path, chargingOrigin)
  expect(mutationTarget(url, method, chargingOrigin)).toBeNull()
  expect(isOfflineWrite(url, method, chargingOrigin)).toBe(false)
})
