/**
 * The application opened when nobody could say whether the sign-in still holds: the server could not check it just
 * then, or the access token had run out and the renewal could not be made. Nothing has said the session is over, so
 * the start shows the saved profile, as it does with no connection, and not the sign-in form: signing in there would
 * set the unsent changes aside. The sign-in state and the API client are the real ones; the server's answers, the
 * saved profile and the queue are simulated.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import axios from 'axios'

const { identity, SAVED_PROFILE, SESSION_REVISION } = vi.hoisted(() => ({
  identity: {
    beginIdentityTransition: vi.fn(), establishOfflineIdentity: vi.fn(), restoreOfflineIdentity: vi.fn(),
    forgetBoundIdentity: vi.fn(), getBoundIdentity: vi.fn(), requireCurrentIdentity: vi.fn(),
  },
  SAVED_PROFILE: { id: 7, username: 'driver' },
  SESSION_REVISION: 'signed-in',
}))

vi.mock('../utils/offlineIdentity', () => identity)
vi.mock('../utils/csrf', async importOriginal => ({ ...(await importOriginal()), getCsrfToken: async () => 'test-proof' }))
vi.mock('../db/mutationQueue', () => ({ getQueueState: async () => ({ revision: SESSION_REVISION }) }))
vi.mock('../utils/privateStorage', () => ({
  migratePrivateStorage: async () => {}, readPrivateProfile: async () => ({ value: SAVED_PROFILE }),
  savePrivateProfile: async () => {}, privateSessionValid: () => true, clearPrivatePageStorage: () => {},
}))

const { AuthProvider, useAuth } = await import('../contexts/AuthContext')
const { default: api } = await import('../services/api')

const TOKEN_MISSING = { status: 401, data: { error: 'Token is missing' } }
const AUTH_UNAVAILABLE = { status: 503, data: { code: 'AUTH_UNAVAILABLE', error: 'Sign-in verification is temporarily unavailable. Please retry shortly.' } }
const SERVER_ERROR = { status: 500, data: { error: 'Internal server error' } }
const BAD_GATEWAY = { status: 502, data: '<html><body><h1>502 Bad Gateway</h1></body></html>' }
const GATEWAY_TIMEOUT = { status: 504, data: '<html><body><h1>504 Gateway Time-out</h1></body></html>' }
const RATE_LIMITED = { status: 429, data: { error: 'Rate limit exceeded', message: '100 per 1 hour' } }
const REQUEST_TIMED_OUT = { status: 408, data: '' }
const WRONG_DOMAIN = { status: 403, data: { error: 'This domain is restricted to admin accounts' } }
const NOT_FOUND = { status: 404, data: { error: 'Not found' } }
const RENEWED = { status: 200, data: { message: 'Token refreshed' } }
const NO_CONNECTION = Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' })

const SIGNED_IN = `signed in as ${SAVED_PROFILE.username}`
const SIGNED_OUT = 'signed out'

// The server's answers to the start's own question, who is signed in: one each time it is asked, the last one
// from then on.
const sessionCheckAnswered = (...answers) => {
  const remaining = [...answers]
  const nextAnswer = () => remaining.length > 1 ? remaining.shift() : remaining[0]
  api.defaults.adapter = async config => { throw { config, response: nextAnswer() } }
}

function SignInState() {
  const { isAuthenticated, isLoading, user } = useAuth()
  if (isLoading) return <p>checking</p>
  return <p>{isAuthenticated ? `signed in as ${user.username}` : SIGNED_OUT}</p>
}

const startApplication = () => render(<AuthProvider><SignInState /></AuthProvider>)

beforeEach(() => {
  vi.clearAllMocks()
  identity.restoreOfflineIdentity.mockResolvedValue(true)
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('the access token has run out and the renewal cannot be made', () => {
  it.each([
    ['is answered that sign-in verification is unavailable', { response: AUTH_UNAVAILABLE }],
    ['cannot be sent', NO_CONNECTION],
  ])('shows the saved profile, not the sign-in form, and ends nothing when the renewal %s', async (_, failure) => {
    sessionCheckAnswered(TOKEN_MISSING)
    vi.spyOn(axios, 'post').mockRejectedValue(failure)

    startApplication()

    expect(await screen.findByText(SIGNED_IN)).toBeTruthy()
    expect(identity.restoreOfflineIdentity).toHaveBeenCalledWith(SAVED_PROFILE.id)
    expect(identity.beginIdentityTransition).not.toHaveBeenCalled()
  })
})

describe('the server cannot check the sign-in just then', () => {
  it.each([
    ['that sign-in verification is unavailable', AUTH_UNAVAILABLE],
    ['with a failure of its own', SERVER_ERROR],
    ['through a gateway that cannot reach it', BAD_GATEWAY],
    ['through a gateway that gave up waiting', GATEWAY_TIMEOUT],
    ['with a rate limit', RATE_LIMITED],
    ['that the request took too long', REQUEST_TIMED_OUT],
  ])('shows the saved profile, not the sign-in form, and ends nothing when it answers %s', async (_, answer) => {
    sessionCheckAnswered(answer)
    const renewal = vi.spyOn(axios, 'post').mockRejectedValue(NO_CONNECTION)

    startApplication()

    expect(await screen.findByText(SIGNED_IN)).toBeTruthy()
    expect(identity.restoreOfflineIdentity).toHaveBeenCalledWith(SAVED_PROFILE.id)
    expect(identity.beginIdentityTransition).not.toHaveBeenCalled()
    expect(renewal).not.toHaveBeenCalled()
  })

  it('shows the saved profile when the question, asked again after a renewal, gets that answer', async () => {
    sessionCheckAnswered(TOKEN_MISSING, AUTH_UNAVAILABLE)
    const renewal = vi.spyOn(axios, 'post').mockResolvedValue(RENEWED)

    startApplication()

    expect(await screen.findByText(SIGNED_IN)).toBeTruthy()
    expect(renewal).toHaveBeenCalledTimes(1)
    expect(identity.beginIdentityTransition).not.toHaveBeenCalled()
  })

  it('asks whether the saved profile may still be shown and, told no, shows the sign-in form', async () => {
    sessionCheckAnswered(AUTH_UNAVAILABLE)
    identity.restoreOfflineIdentity.mockResolvedValue(false)

    startApplication()

    expect(await screen.findByText(SIGNED_OUT)).toBeTruthy()
    expect(identity.restoreOfflineIdentity).toHaveBeenCalledWith(SAVED_PROFILE.id)
  })
})

describe('the server answers the question', () => {
  it.each([
    ['refuses the account on this domain', WRONG_DOMAIN],
    ['does not know the address', NOT_FOUND],
  ])('shows the sign-in form, as before, when it %s', async (_, answer) => {
    sessionCheckAnswered(answer)

    startApplication()

    expect(await screen.findByText(SIGNED_OUT)).toBeTruthy()
    expect(identity.restoreOfflineIdentity).not.toHaveBeenCalled()
  })
})
