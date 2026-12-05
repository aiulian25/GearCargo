/**
 * L-2: tabs and the installed app share one cookie jar. When the access token expires they all ask for a refresh;
 * the server rotates the session once and refuses the old refresh token after that. Each tab here is its own copy
 * of the real API client; the jar, the server and the browser's lock manager are simulated.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import axios from 'axios'

const signOuts = vi.hoisted(() => ({ count: 0 }))
vi.mock('../utils/csrf', async importOriginal => ({ ...(await importOriginal()), getCsrfToken: vi.fn(async () => 'test-proof') }))
vi.mock('../db/mutationQueue', () => ({ getQueueState: async () => ({ revision: 'test-session' }) }))
vi.mock('../utils/offlineIdentity', () => ({
  getBoundIdentity: () => null,
  requireCurrentIdentity: vi.fn(async () => {}),
  beginIdentityTransition: vi.fn(async () => { signOuts.count += 1 }),
}))

const IDENTITY = { owner_id: 1, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) }
const NETWORK_DELAY_MS = 5
const TOKEN_EXPIRED = { status: 401, data: { error: 'Token has expired' } }
const LOST_ROTATION = { status: 401, data: { error: 'Invalid refresh token' } }
const SESSION_EXPIRED = { status: 401, data: { code: 'SESSION_EXPIRED', error: 'Session expired. Please login again.' } }

let server
let jar

// Cookies leave with a request when it is sent; a response's cookies replace them when it arrives.
const network = () => new Promise(resolve => setTimeout(resolve, NETWORK_DELAY_MS))

// As the backend: the token's expiry is checked first, then its session (a rotated one is revoked).
function accessRefusal(presented) {
  if (presented === server.accessToken && server.accessExpired) return TOKEN_EXPIRED
  if (server.ended || presented !== server.accessToken) return SESSION_EXPIRED
  return null
}

async function refreshEndpoint() {
  const presented = jar.refreshToken
  await network()
  if (server.ended) throw { response: SESSION_EXPIRED }
  if (presented !== server.refreshToken) throw { response: LOST_ROTATION }
  server.rotations += 1
  Object.assign(server, { refreshToken: `refresh-${server.rotations}`, accessToken: `access-${server.rotations}`, accessExpired: false })
  Object.assign(jar, { refreshToken: server.refreshToken, accessToken: server.accessToken })
  return { status: 200, data: { message: 'Token refreshed' } }
}

async function sessionCheckEndpoint() {
  const presented = jar.accessToken
  await network()
  const refusal = accessRefusal(presented)
  return { status: refusal ? refusal.status : 200, ok: !refusal, json: async () => IDENTITY }
}

async function vehiclesEndpoint(config) {
  const presented = jar.accessToken
  await network()
  const refusal = accessRefusal(presented)
  if (refusal) throw { config, response: refusal }
  return { config, status: 200, data: { vehicles: [] }, headers: {} }
}

function lockManager() {
  let turn = Promise.resolve()
  return {
    request(name, task) {
      const result = turn.then(() => task())
      turn = result.catch(() => {})
      return result
    },
  }
}

async function openTabs(count) {
  const tabs = []
  for (let index = 0; index < count; index += 1) {
    vi.resetModules()
    tabs.push((await import('../services/api')).default)
  }
  return tabs
}

const loadVehicles = tabs => Promise.allSettled(tabs.map(tab => tab.get('/vehicles', { adapter: vehiclesEndpoint })))
const outcomes = results => results.map(result => result.status)

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  server = { refreshToken: 'refresh-0', accessToken: 'access-0', accessExpired: true, rotations: 0, ended: false }
  jar = { refreshToken: 'refresh-0', accessToken: 'access-0' }
  signOuts.count = 0
  vi.spyOn(axios, 'post').mockImplementation(refreshEndpoint)
  vi.stubGlobal('fetch', vi.fn(sessionCheckEndpoint))
  Object.defineProperty(navigator, 'locks', { value: lockManager(), configurable: true })
})

afterEach(() => {
  delete navigator.locks
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it.each([2, 4])('%i tabs waking together keep the session: one rotation, every request answered, nobody signed out', async count => {
  const results = await loadVehicles(await openTabs(count))

  expect(outcomes(results)).toEqual(Array(count).fill('fulfilled'))
  expect(server.rotations).toBe(1)
  expect(signOuts.count).toBe(0)
})

it('a single tab with an expired access token still refreshes once', async () => {
  const results = await loadVehicles(await openTabs(1))

  expect(outcomes(results)).toEqual(['fulfilled'])
  expect(server.rotations).toBe(1)
})

it('a session that really ended still signs every tab out', async () => {
  server.ended = true

  const results = await loadVehicles(await openTabs(2))

  expect(outcomes(results)).toEqual(['rejected', 'rejected'])
  expect(server.rotations).toBe(0)
  expect(signOuts.count).toBe(2)
})

it('without Web Locks a tab refreshes directly, as before', async () => {
  delete navigator.locks

  const results = await loadVehicles(await openTabs(1))

  expect(outcomes(results)).toEqual(['fulfilled'])
  expect(server.rotations).toBe(1)
  expect(fetch).not.toHaveBeenCalled()
})
