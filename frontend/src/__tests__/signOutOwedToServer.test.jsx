/**
 * A sign-out the server was not told of.
 *
 * Signing out lets go of the sign-in on the device first and then asks the server to end the session (AuthContext).
 * A device that is offline, a server that fails, a renewal that cannot be made or a tab closed before the answer
 * leaves the first step done and the second not: the browser shows the sign-in form and keeps cookies the server
 * goes on answering as the account, and the next start of the application found that out and left it so. The
 * device now stores, with the sign-out itself, that the server is still to be told, and the next start sends the
 * sign-out again before it asks anything else. The sign-in state and the API client are the real ones; the
 * server's answers, the saved profile and what the queue stores are simulated.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import axios from 'axios'
import { BAD_REQUEST, UNAUTHORIZED } from '../config/httpStatus'

const { identity, queue, device, PROFILE } = vi.hoisted(() => ({
  identity: {
    beginIdentityTransition: vi.fn(), establishOfflineIdentity: vi.fn(), restoreOfflineIdentity: vi.fn(),
    forgetBoundIdentity: vi.fn(), getBoundIdentity: vi.fn(), requireCurrentIdentity: vi.fn(),
  },
  queue: { getQueueState: vi.fn(), settleSignOut: vi.fn() },
  device: { state: null },
  PROFILE: { id: 7, username: 'driver' },
}))

vi.mock('../utils/offlineIdentity', () => identity)
vi.mock('../utils/csrf', async importOriginal => ({
  ...(await importOriginal()), getCsrfToken: async () => 'test-proof',
}))
vi.mock('../db/mutationQueue', () => queue)
vi.mock('../utils/privateStorage', () => ({
  migratePrivateStorage: async () => {},
  readPrivateProfile: async () => device.state.identity ? { value: PROFILE } : null,
  savePrivateProfile: async () => {}, privateSessionValid: () => true, clearPrivatePageStorage: () => {},
}))

const { AuthProvider, useAuth } = await import('../contexts/AuthContext')
const { default: api } = await import('../services/api')

const APPLICATION_START = '/'
const SIGN_IN_PAGE = '/login'
const OK = 200
const AUTH_UNAVAILABLE_STATUS = 503

// What the queue stores (db/mutationQueue.js): a device that is signed in; one that has signed out while the
// server is still to be told; the same sign-out once the server has ended the session; a session the server
// found over; and a sign-in that another tab has begun.
const SIGNED_IN_ON_DEVICE = { revision: 'signed-in', identity: { owner_id: PROFILE.id } }
const SIGN_OUT_OWED = { revision: 'signed-out', identity: null, transition: true, signOutOwed: true }
const SIGN_OUT_SETTLED = { revision: SIGN_OUT_OWED.revision, identity: null, transition: true }
const SESSION_FOUND_OVER = { revision: 'session-found-over', identity: null, transition: true }
const SIGN_IN_BEGUN_ELSEWHERE = { revision: 'sign-in-begun-in-another-tab', identity: null, transition: true }

const WHO_IS_SIGNED_IN = 'GET /auth/me'
const SIGN_OUT_SENT = 'POST /auth/logout'

// What the server answers (backend/app/routes/auth.py: token_required, logout, refresh).
const PROFILE_ANSWERED = { status: OK, data: PROFILE }
const SIGNED_OUT_BY_SERVER = { status: OK, data: { message: 'Logged out successfully' } }
const ACCESS_TOKEN_GONE = { status: UNAUTHORIZED, data: { error: 'Token is missing' } }
const RENEWED = { status: OK, data: { message: 'Token refreshed' } }
const NO_REFRESH_TOKEN = { status: BAD_REQUEST, data: { error: 'Refresh token required' } }
const AUTH_UNAVAILABLE = { status: AUTH_UNAVAILABLE_STATUS, data: { code: 'AUTH_UNAVAILABLE',
  error: 'Sign-in verification is temporarily unavailable. Please retry shortly.' } }
// No answer at all: the device is offline, or the request never reaches the server.
const NO_ANSWER = null

// What the cleanup is asked for by a reader's sign-out, and by one made once the server has ended the session
// itself (account deletion).
const SIGNING_OUT = { logout: true, signOutOwed: true }
const SIGNING_OUT_SESSION_ENDED = { logout: true, signOutOwed: false }

const SHOWN = { signedIn: `signed in as ${PROFILE.username}`, signedOut: 'signed out', checking: 'checking' }

// The server as the application meets it. Each request is answered from its own list: one answer each time it is
// asked, and the last one from then on. What the device stores when a request arrives is noted beside it.
const server = { answers: new Map(), asked: [] }
const answers = (request, ...list) => server.answers.set(request, list)
const asked = request => server.asked.filter(entry => entry.request === request)
const requestsInOrder = () => server.asked.map(entry => entry.request)
api.defaults.adapter = async config => {
  const request = `${config.method.toUpperCase()} ${config.url}`
  server.asked.push({ request, underRevision: config._privateRevision, signOutOwed: Boolean(device.state.signOutOwed) })
  const remaining = server.answers.get(request)
  if (!remaining) throw new Error(`No answer was given for ${request}`)
  const answer = remaining.length > 1 ? remaining.shift() : remaining[0]
  if (answer === NO_ANSWER) throw Object.assign(new Error('Network Error'), { config })
  if (answer.status >= BAD_REQUEST) throw { config, response: answer }
  return { ...answer, config, headers: {}, statusText: 'OK' }
}

// What the cleanup stores (suspendQueueIdentity), and what the queue does once the server has ended the session
// (settleSignOut): the mark goes, under the revision it was stored with, and nothing else changes.
const endSignInOnDevice = async ({ signOutOwed = false } = {}) => {
  device.state = signOutOwed ? SIGN_OUT_OWED : SESSION_FOUND_OVER
  return device.state
}
const settleOnDevice = async revision => {
  if (device.state.signOutOwed && device.state.revision === revision) device.state = SIGN_OUT_SETTLED
}

const auth = { current: null }
function SignInState() {
  auth.current = useAuth()
  const { isAuthenticated, isLoading, user } = auth.current
  if (isLoading) return <p>{SHOWN.checking}</p>
  return <p>{isAuthenticated ? `signed in as ${user.username}` : SHOWN.signedOut}</p>
}

const openApplicationOn = path => {
  window.history.pushState(null, '', path)
  return render(<AuthProvider><SignInState /></AuthProvider>)
}

// The application opened by its signed-in reader, who then signs out as `options` say.
async function signOut(options) {
  device.state = SIGNED_IN_ON_DEVICE
  answers(WHO_IS_SIGNED_IN, PROFILE_ANSWERED)
  openApplicationOn(APPLICATION_START)
  await screen.findByText(SHOWN.signedIn)
  await act(() => auth.current.logout(options))
}

beforeEach(() => {
  // Not clearAllMocks: what one test makes the queue answer must not reach the next.
  vi.resetAllMocks()
  identity.beginIdentityTransition.mockImplementation(endSignInOnDevice)
  queue.getQueueState.mockImplementation(async () => device.state)
  queue.settleSignOut.mockImplementation(settleOnDevice)
  server.answers.clear()
  server.asked = []
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  window.history.pushState(null, '', APPLICATION_START)
})

describe('a sign-out is stored as owed until the server has ended the session', () => {
  it('is owed from the moment the device lets go of the sign-in, and settled by the server\'s answer', async () => {
    answers(SIGN_OUT_SENT, SIGNED_OUT_BY_SERVER)

    await signOut()

    expect(identity.beginIdentityTransition.mock.calls).toEqual([[SIGNING_OUT]])
    expect(asked(SIGN_OUT_SENT)).toEqual([expect.objectContaining({ signOutOwed: true })])
    expect(queue.settleSignOut.mock.calls).toEqual([[SIGN_OUT_OWED.revision]])
    expect(device.state).toEqual(SIGN_OUT_SETTLED)
    expect(screen.getByText(SHOWN.signedOut)).toBeTruthy()
  })

  it.each([
    ['the request gets no answer', NO_ANSWER],
    ['the server fails', AUTH_UNAVAILABLE],
  ])('stays owed when %s, and the device is signed out all the same', async (_, answer) => {
    answers(SIGN_OUT_SENT, answer)

    await signOut()

    expect(identity.beginIdentityTransition.mock.calls).toEqual([[SIGNING_OUT]])
    expect(asked(SIGN_OUT_SENT)).toHaveLength(1)
    expect(queue.settleSignOut).not.toHaveBeenCalled()
    expect(device.state).toEqual(SIGN_OUT_OWED)
    expect(screen.getByText(SHOWN.signedOut)).toBeTruthy()
  })

  it('stays owed when the access token has run out and the renewal cannot be made', async () => {
    answers(SIGN_OUT_SENT, ACCESS_TOKEN_GONE)
    const renewal = vi.spyOn(axios, 'post').mockRejectedValue({ response: AUTH_UNAVAILABLE })

    await signOut()

    expect(renewal).toHaveBeenCalledTimes(1)
    expect(queue.settleSignOut).not.toHaveBeenCalled()
    expect(device.state).toEqual(SIGN_OUT_OWED)
  })

  it('owes nothing after account deletion: the server has ended the session itself', async () => {
    await signOut({ sessionEndedByServer: true })

    expect(identity.beginIdentityTransition.mock.calls).toEqual([[SIGNING_OUT_SESSION_ENDED]])
    expect(asked(SIGN_OUT_SENT)).toEqual([])
    expect(queue.settleSignOut).not.toHaveBeenCalled()
    expect(device.state.signOutOwed).toBeUndefined()
  })
})

describe('the next start of the application sends a sign-out that is still owed', () => {
  beforeEach(() => { device.state = SIGN_OUT_OWED })

  it('before it asks who is signed in, under the revision the sign-out was stored with', async () => {
    answers(SIGN_OUT_SENT, SIGNED_OUT_BY_SERVER)
    answers(WHO_IS_SIGNED_IN, ACCESS_TOKEN_GONE)

    openApplicationOn(SIGN_IN_PAGE)

    expect(await screen.findByText(SHOWN.signedOut)).toBeTruthy()
    expect(requestsInOrder()).toEqual([SIGN_OUT_SENT, WHO_IS_SIGNED_IN])
    expect(asked(SIGN_OUT_SENT)).toEqual([{ request: SIGN_OUT_SENT, underRevision: SIGN_OUT_OWED.revision, signOutOwed: true }])
    expect(queue.settleSignOut.mock.calls).toEqual([[SIGN_OUT_OWED.revision]])
    expect(asked(WHO_IS_SIGNED_IN)).toEqual([expect.objectContaining({ signOutOwed: false })])
  })

  it('renews the session on the sign-in page when the access token has run out, and sends the sign-out again', async () => {
    answers(SIGN_OUT_SENT, ACCESS_TOKEN_GONE, SIGNED_OUT_BY_SERVER)
    answers(WHO_IS_SIGNED_IN, ACCESS_TOKEN_GONE)
    const renewal = vi.spyOn(axios, 'post').mockResolvedValue(RENEWED)

    openApplicationOn(SIGN_IN_PAGE)

    expect(await screen.findByText(SHOWN.signedOut)).toBeTruthy()
    expect(requestsInOrder()).toEqual([SIGN_OUT_SENT, SIGN_OUT_SENT, WHO_IS_SIGNED_IN])
    expect(renewal).toHaveBeenCalledTimes(1)
    expect(queue.settleSignOut.mock.calls).toEqual([[SIGN_OUT_OWED.revision]])
    expect(device.state.signOutOwed).toBeUndefined()
  })

  it.each([
    ['the request gets no answer', APPLICATION_START, NO_ANSWER],
    ['the request gets no answer', SIGN_IN_PAGE, NO_ANSWER],
    ['the server fails', APPLICATION_START, AUTH_UNAVAILABLE],
    ['the server fails', SIGN_IN_PAGE, AUTH_UNAVAILABLE],
  ])('stops there while %s on %s: it asks nothing else, and the sign-out stays owed', async (_, page, answer) => {
    answers(SIGN_OUT_SENT, answer)
    answers(WHO_IS_SIGNED_IN, PROFILE_ANSWERED)

    openApplicationOn(page)

    expect(await screen.findByText(SHOWN.signedOut)).toBeTruthy()
    expect(requestsInOrder()).toEqual([SIGN_OUT_SENT])
    expect(queue.settleSignOut).not.toHaveBeenCalled()
    expect(device.state).toEqual(SIGN_OUT_OWED)
    expect(identity.establishOfflineIdentity).not.toHaveBeenCalled()
    expect(identity.beginIdentityTransition).not.toHaveBeenCalled()
  })

  it.each([APPLICATION_START, SIGN_IN_PAGE])('stops there on %s while the renewal it needs cannot be made', async page => {
    answers(SIGN_OUT_SENT, ACCESS_TOKEN_GONE)
    answers(WHO_IS_SIGNED_IN, PROFILE_ANSWERED)
    const renewal = vi.spyOn(axios, 'post').mockRejectedValue({ response: AUTH_UNAVAILABLE })

    openApplicationOn(page)

    expect(await screen.findByText(SHOWN.signedOut)).toBeTruthy()
    expect(requestsInOrder()).toEqual([SIGN_OUT_SENT])
    expect(renewal).toHaveBeenCalledTimes(1)
    expect(device.state).toEqual(SIGN_OUT_OWED)
  })

  it('owes nothing once the server has refused the renewal: the session is over, and the start goes on', async () => {
    answers(SIGN_OUT_SENT, ACCESS_TOKEN_GONE)
    answers(WHO_IS_SIGNED_IN, ACCESS_TOKEN_GONE)
    const renewal = vi.spyOn(axios, 'post').mockRejectedValue({ response: NO_REFRESH_TOKEN })

    openApplicationOn(SIGN_IN_PAGE)

    expect(await screen.findByText(SHOWN.signedOut)).toBeTruthy()
    expect(requestsInOrder()).toEqual([SIGN_OUT_SENT, WHO_IS_SIGNED_IN])
    expect(renewal).toHaveBeenCalledTimes(1)
    expect(identity.beginIdentityTransition).toHaveBeenCalledWith({ logout: true, expectedRevision: SIGN_OUT_OWED.revision })
    expect(queue.settleSignOut).not.toHaveBeenCalled()
    expect(device.state.signOutOwed).toBeUndefined()
  })

  // The cookies in the browser may be a new session's by then, and a sign-out would end that one.
  it('sends nothing once a sign-in has begun on the device, and goes on as any start does', async () => {
    answers(SIGN_OUT_SENT, SIGNED_OUT_BY_SERVER)
    answers(WHO_IS_SIGNED_IN, PROFILE_ANSWERED)
    identity.establishOfflineIdentity.mockRejectedValue(new Error('Sign-in changed. Sign in again before saving offline changes.'))
    queue.getQueueState.mockImplementationOnce(async () => {
      device.state = SIGN_IN_BEGUN_ELSEWHERE
      return SIGN_OUT_OWED
    })

    openApplicationOn(APPLICATION_START)

    expect(await screen.findByText(SHOWN.signedOut)).toBeTruthy()
    expect(requestsInOrder()).toEqual([WHO_IS_SIGNED_IN])
    expect(queue.settleSignOut).not.toHaveBeenCalled()
    expect(device.state).toEqual(SIGN_IN_BEGUN_ELSEWHERE)
  })
})

describe('a start with no sign-out owed asks only who is signed in', () => {
  it('on a device that is signed in', async () => {
    device.state = SIGNED_IN_ON_DEVICE
    answers(WHO_IS_SIGNED_IN, PROFILE_ANSWERED)

    openApplicationOn(APPLICATION_START)

    expect(await screen.findByText(SHOWN.signedIn)).toBeTruthy()
    expect(requestsInOrder()).toEqual([WHO_IS_SIGNED_IN])
    expect(queue.settleSignOut).not.toHaveBeenCalled()
  })

  it('on a device whose sign-out the server has ended', async () => {
    device.state = SIGN_OUT_SETTLED
    answers(WHO_IS_SIGNED_IN, ACCESS_TOKEN_GONE)

    openApplicationOn(SIGN_IN_PAGE)

    expect(await screen.findByText(SHOWN.signedOut)).toBeTruthy()
    expect(requestsInOrder()).toEqual([WHO_IS_SIGNED_IN])
    expect(queue.settleSignOut).not.toHaveBeenCalled()
  })
})
