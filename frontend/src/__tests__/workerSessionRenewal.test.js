/**
 * The service worker checks who is signed in before it sends a draft. An access token that has run out is not a
 * sign-out: the worker renews the session as a page does, and takes turns with the pages, because they share one
 * cookie jar and the server takes each refresh token once. Neither takes a renewal that cannot be made for a
 * sign-out: the worker's drafts wait, and a page fails the request it was making. The worker's check and the
 * page's API client are the real ones; the jar, the server and the browser's lock manager are simulated.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import axios from 'axios'
import { createSessionIdentity } from '../swSession'
import { fetchOfflineIdentity, readOfflineIdentity } from '../swAccountQueue'
import { SESSION_REFRESH_LOCK, SESSION_REFRESH_PATH, SESSION_RENEWAL_UNAVAILABLE } from '../config/session'

const signOuts = vi.hoisted(() => ({ count: 0 }))
vi.mock('../utils/csrf', async importOriginal => ({ ...(await importOriginal()), getCsrfToken: vi.fn(async () => 'test-proof') }))
vi.mock('../db/mutationQueue', () => ({ getQueueState: async () => ({ revision: 'test-session' }) }))
vi.mock('../utils/offlineIdentity', () => ({
  getBoundIdentity: () => null,
  requireCurrentIdentity: vi.fn(async () => {}),
  beginIdentityTransition: vi.fn(async () => { signOuts.count += 1 }),
}))

const IDENTITY = { owner_id: 1, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) }
const NETWORK_DELAY_MILLISECONDS = 5
const LOCK_WAIT_MILLISECONDS = 40
const OK = 200
const SIGNED_IN = { status: OK, data: IDENTITY }
const REFRESHED = { status: OK, data: { message: 'Token refreshed' } }
const TOKEN_MISSING = { status: 401, data: { error: 'Token is missing' } }
const TOKEN_EXPIRED = { status: 401, data: { error: 'Token has expired' } }
const SESSION_EXPIRED = { status: 401, data: { code: 'SESSION_EXPIRED', error: 'Session expired. Please login again.' } }
const SESSION_INVALID = { status: 401, data: { code: 'SESSION_INVALID', error: 'Session invalid. Please login again.' } }
const REFRESH_TOKEN_REQUIRED = { status: 400, data: { error: 'Refresh token required' } }
const REFRESH_TOKEN_EXPIRED = { status: 401, data: { error: 'Refresh token expired' } }
const DOMAIN_REFUSED = { status: 403, data: { error: 'This account cannot sign in here.' } }
const PROOF_REFUSED = { status: 403, data: { code: 'CSRF_INVALID' } }
const BUSY = { status: 429, data: { error: 'Too many requests' } }
const UNAVAILABLE = { status: 503, data: { error: 'Session storage is unavailable.' } }
const SERVER_ERROR = { status: 500, data: { error: 'Server error' } }
const NOT_AN_IDENTITY = { status: OK, data: { owner_id: 1 } }

let server
let jar
let locks

// Cookies leave with a request when it is sent; a response's cookies replace them when it arrives.
const network = () => new Promise(resolve => setTimeout(resolve, NETWORK_DELAY_MILLISECONDS))

// As the backend: a token that is missing or has expired is told apart from a session that is over, and a session
// that was renewed is over for whoever still presents its old tokens.
function accessAnswer(presented) {
  if (server.checkAnswer) return server.checkAnswer
  if (!presented) return TOKEN_MISSING
  if (presented === server.accessToken && server.accessExpired) return TOKEN_EXPIRED
  if (server.ended || presented !== server.accessToken) return SESSION_EXPIRED
  return SIGNED_IN
}

function renewalAnswer(presented) {
  if (server.renewalAnswer) return server.renewalAnswer
  if (!presented) return REFRESH_TOKEN_REQUIRED
  if (server.ended || presented !== server.refreshToken) return SESSION_EXPIRED
  server.rotations += 1
  Object.assign(server, { refreshToken: `refresh-${server.rotations}`, accessToken: `access-${server.rotations}`, accessExpired: false })
  Object.assign(jar, { refreshToken: server.refreshToken, accessToken: server.accessToken })
  return REFRESHED
}

const asResponse = ({ status, data }) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })

async function sessionCheckEndpoint() {
  const presented = jar.accessToken
  await network()
  return asResponse(accessAnswer(presented))
}

async function renewalEndpoint() {
  const presented = jar.refreshToken
  await network()
  return asResponse(renewalAnswer(presented))
}

// The same two endpoints as the page's Axios client meets them.
async function pageRenewalEndpoint() {
  const presented = jar.refreshToken
  await network()
  const answer = renewalAnswer(presented)
  if (answer.status !== OK) throw { response: answer }
  return answer
}

async function vehiclesEndpoint(config) {
  const presented = jar.accessToken
  await network()
  const answer = accessAnswer(presented)
  if (answer.status !== OK) throw { config, response: answer }
  return { config, status: OK, data: { vehicles: [] }, headers: {} }
}

// As the browser's lock manager: one holder per name at a time. A request that stops waiting leaves the queue, and
// stopping has no effect once the lock is held.
function lockManager() {
  const queues = new Map()
  return {
    request(name, ...rest) {
      const task = rest.at(-1)
      const signal = rest.length > 1 ? rest[0].signal : null
      const ahead = queues.get(name) ?? Promise.resolve()
      let holding = false
      const held = ahead.then(() => {
        if (signal?.aborted) return null
        holding = true
        return task()
      })
      queues.set(name, held.catch(() => {}))
      if (!signal) return held
      const stoppedWaiting = new Promise((_, reject) => signal.addEventListener('abort', () => {
        if (!holding) reject(signal.reason)
      }, { once: true }))
      return Promise.race([held, stoppedWaiting])
    },
  }
}

function worker(options = {}) {
  const fetchFn = vi.fn(sessionCheckEndpoint)
  const renewalFetch = vi.fn(renewalEndpoint)
  const sessionIdentity = createSessionIdentity({ fetchFn, renewalFetch, locks, lockWait: LOCK_WAIT_MILLISECONDS, ...options })
  return { fetchFn, renewalFetch, sessionIdentity }
}

async function openTab() {
  vi.resetModules()
  return (await import('../services/api')).default
}

const dropAccessCookie = () => { jar.accessToken = null }
const expireAccessToken = () => { server.accessExpired = true }

// A page's client meets the same server, cookie jar and lock manager as the worker, with the access token run out.
function connectTabWithTokenRunOut() {
  vi.spyOn(axios, 'post').mockImplementation(pageRenewalEndpoint)
  vi.stubGlobal('fetch', vi.fn(sessionCheckEndpoint))
  Object.defineProperty(navigator, 'locks', { value: locks, configurable: true })
  dropAccessCookie()
}

const listVehicles = tab => tab.get('/vehicles', { adapter: vehiclesEndpoint })

beforeEach(() => {
  server = { refreshToken: 'refresh-0', accessToken: 'access-0', accessExpired: false, rotations: 0, ended: false,
    checkAnswer: null, renewalAnswer: null }
  jar = { refreshToken: 'refresh-0', accessToken: 'access-0' }
  locks = lockManager()
  signOuts.count = 0
})

afterEach(() => {
  delete navigator.locks
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('what the server says about the sign-in', () => {
  it.each([
    ['a working session', SIGNED_IN, { identity: IDENTITY, lapsed: false }],
    ['a missing access token', TOKEN_MISSING, { identity: null, lapsed: true }],
    ['an expired access token', TOKEN_EXPIRED, { identity: null, lapsed: true }],
    ['a session that expired', SESSION_EXPIRED, { identity: null, lapsed: false }],
    ['a session that is invalid', SESSION_INVALID, { identity: null, lapsed: false }],
    ['a refusal', DOMAIN_REFUSED, { identity: null, lapsed: false }],
  ])('reads %s', async (_, answer, expected) => {
    expect(await readOfflineIdentity(async () => asResponse(answer))).toEqual(expected)
  })

  it.each([
    ['a working session', SIGNED_IN, IDENTITY],
    ['a missing access token', TOKEN_MISSING, null],
    ['a session that expired', SESSION_EXPIRED, null],
    ['a refusal', DOMAIN_REFUSED, null],
  ])('still answers a page with the identity or nobody for %s', async (_, answer, expected) => {
    expect(await fetchOfflineIdentity(async () => asResponse(answer))).toEqual(expected)
  })

  it.each([
    ['a server error', SERVER_ERROR, 'Unable to verify the current sign-in session.'],
    ['an answer that is not an identity', NOT_AN_IDENTITY, 'Offline identity is unavailable. Reload after updating.'],
  ])('still fails on %s', async (_, answer, message) => {
    await expect(fetchOfflineIdentity(async () => asResponse(answer))).rejects.toThrow(message)
  })
})

describe('the worker with an access token that has run out', () => {
  it('leaves a working session alone', async () => {
    const { sessionIdentity, renewalFetch } = worker()

    expect(await sessionIdentity()).toEqual(IDENTITY)
    expect(renewalFetch).not.toHaveBeenCalled()
    expect(server.rotations).toBe(0)
  })

  it.each([
    ['the browser dropped the cookie', dropAccessCookie],
    ['the token expired', expireAccessToken],
  ])('renews the session once and answers with who is signed in when %s', async (_, runOut) => {
    runOut()
    const { sessionIdentity, renewalFetch } = worker()

    expect(await sessionIdentity()).toEqual(IDENTITY)
    expect(server.rotations).toBe(1)
    expect(renewalFetch).toHaveBeenCalledTimes(1)
    expect(renewalFetch).toHaveBeenCalledWith(SESSION_REFRESH_PATH, expect.objectContaining({ method: 'POST', credentials: 'same-origin' }))
  })

  it.each([
    ['expired', SESSION_EXPIRED],
    ['invalid', SESSION_INVALID],
  ])('does not renew a session the server calls %s: nobody is signed in', async (_, answer) => {
    server.checkAnswer = answer
    const { sessionIdentity, renewalFetch } = worker()

    expect(await sessionIdentity()).toBeNull()
    expect(renewalFetch).not.toHaveBeenCalled()
  })

  it('does not renew after a refusal that is not about the token: nobody is signed in', async () => {
    server.checkAnswer = DOMAIN_REFUSED
    const { sessionIdentity, renewalFetch } = worker()

    expect(await sessionIdentity()).toBeNull()
    expect(renewalFetch).not.toHaveBeenCalled()
  })

  it.each([
    ['there is no refresh token', REFRESH_TOKEN_REQUIRED],
    ['the refresh token expired', REFRESH_TOKEN_EXPIRED],
    ['the session is over', SESSION_EXPIRED],
  ])('answers that nobody is signed in when the server refuses the renewal because %s', async (_, answer) => {
    dropAccessCookie()
    server.renewalAnswer = answer
    const { sessionIdentity } = worker()

    expect(await sessionIdentity()).toBeNull()
    expect(server.rotations).toBe(0)
  })

  it.each([
    ['is refused for its request proof', PROOF_REFUSED],
    ['is rate limited', BUSY],
    ['meets a server that cannot reach its session storage', UNAVAILABLE],
  ])('fails, without answering that nobody is signed in, when the renewal %s', async (_, answer) => {
    dropAccessCookie()
    server.renewalAnswer = answer
    const { sessionIdentity } = worker()

    await expect(sessionIdentity()).rejects.toThrow('Unable to renew the current sign-in session.')
  })

  it('fails, without answering that nobody is signed in, when the renewal cannot be sent', async () => {
    dropAccessCookie()
    const { sessionIdentity } = worker({ renewalFetch: async () => { throw new TypeError('Failed to fetch') } })

    await expect(sessionIdentity()).rejects.toThrow('Failed to fetch')
    expect(server.rotations).toBe(0)
  })

  it('finds the session working after another renewal held the lock, and does not renew again', async () => {
    dropAccessCookie()
    const { sessionIdentity, renewalFetch } = worker()
    const anotherRenewal = locks.request(SESSION_REFRESH_LOCK, renewalEndpoint)

    expect(await sessionIdentity()).toEqual(IDENTITY)
    await anotherRenewal
    expect(renewalFetch).not.toHaveBeenCalled()
    expect(server.rotations).toBe(1)
  })

  it('stops waiting for a lock that is not released, without renewing or answering that nobody is signed in', async () => {
    dropAccessCookie()
    const { sessionIdentity, renewalFetch } = worker()
    locks.request(SESSION_REFRESH_LOCK, () => new Promise(() => {}))

    await expect(sessionIdentity()).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(renewalFetch).not.toHaveBeenCalled()
  })

  it('keeps a renewal that outlasts the wait for the lock', async () => {
    dropAccessCookie()
    const slowRenewal = async () => {
      await new Promise(resolve => setTimeout(resolve, LOCK_WAIT_MILLISECONDS * 2))
      return renewalEndpoint()
    }
    const { sessionIdentity } = worker({ renewalFetch: slowRenewal })

    expect(await sessionIdentity()).toEqual(IDENTITY)
    expect(server.rotations).toBe(1)
  })

  it('does not renew without Web Locks, and does not answer that nobody is signed in', async () => {
    dropAccessCookie()
    const { sessionIdentity, renewalFetch } = worker({ locks: undefined })

    await expect(sessionIdentity()).rejects.toThrow('Unable to renew the current sign-in session.')
    expect(renewalFetch).not.toHaveBeenCalled()
  })
})

describe('the worker and a tab that find the access token run out together', () => {
  beforeEach(connectTabWithTokenRunOut)

  it.each([
    ['the tab asks first', true],
    ['the worker asks first', false],
  ])('renew the session once and both carry on when %s', async (_, tabFirst) => {
    const tab = await openTab()
    const { sessionIdentity } = worker()
    const started = tabFirst ? [listVehicles(tab), sessionIdentity()] : [sessionIdentity(), listVehicles(tab)]
    const [first, second] = await Promise.allSettled(started)
    const [listed, signedIn] = tabFirst ? [first, second] : [second, first]

    expect(listed.status).toBe('fulfilled')
    expect(signedIn).toEqual({ status: 'fulfilled', value: IDENTITY })
    expect(server.rotations).toBe(1)
    expect(signOuts.count).toBe(0)
  })
})

describe('a tab whose renewal cannot be made just then', () => {
  beforeEach(connectTabWithTokenRunOut)

  // The session is as it was: once the server can be asked again, the same cookies renew it.
  async function expectSignInKept(tab) {
    expect(signOuts.count).toBe(0)
    expect(server.rotations).toBe(0)
    expect((await listVehicles(tab)).status).toBe(OK)
    expect(server.rotations).toBe(1)
    expect(signOuts.count).toBe(0)
  }

  it.each([
    ['is rate limited', BUSY],
    ['meets a server that cannot reach its session storage', UNAVAILABLE],
    ['meets a server error', SERVER_ERROR],
  ])('fails the read and leaves the sign-in alone when the renewal %s', async (_, answer) => {
    const tab = await openTab()
    server.renewalAnswer = answer

    await expect(listVehicles(tab)).rejects.toMatchObject({ code: SESSION_RENEWAL_UNAVAILABLE })

    server.renewalAnswer = null
    await expectSignInKept(tab)
  })

  it('fails the read and leaves the sign-in alone when the renewal cannot be sent', async () => {
    const tab = await openTab()
    axios.post.mockRejectedValueOnce(Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' }))

    await expect(listVehicles(tab)).rejects.toMatchObject({ code: SESSION_RENEWAL_UNAVAILABLE })

    await expectSignInKept(tab)
  })

  it('fails the read and leaves the sign-in alone when the request proof cannot be fetched', async () => {
    const tab = await openTab()
    const { getCsrfToken } = await import('../utils/csrf')
    getCsrfToken.mockRejectedValueOnce(new TypeError('Failed to fetch'))

    await expect(listVehicles(tab)).rejects.toMatchObject({ code: SESSION_RENEWAL_UNAVAILABLE })

    await expectSignInKept(tab)
  })
})
