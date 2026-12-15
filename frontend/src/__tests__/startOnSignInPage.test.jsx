/**
 * The application opened on one of its sign-in pages in a browser that is signed in. Once the access token has run
 * out the server answers the start's own question, who is signed in, as it answers a visitor who never signed in.
 * With a sign-in on the device the start asks for a renewal, as it does on any other page, and only a renewal the
 * server refuses ends that sign-in. The sign-in state and the API client are the real ones; the server's answers,
 * the saved profile and the queue are simulated.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import axios from 'axios'
import { BAD_REQUEST } from '../config/httpStatus'

const { identity, device, PROFILE, SESSION_REVISION } = vi.hoisted(() => ({
  identity: {
    beginIdentityTransition: vi.fn(), establishOfflineIdentity: vi.fn(), restoreOfflineIdentity: vi.fn(),
    forgetBoundIdentity: vi.fn(), getBoundIdentity: vi.fn(), requireCurrentIdentity: vi.fn(),
  },
  device: { state: null },
  PROFILE: { id: 7, username: 'driver' },
  SESSION_REVISION: 'signed-in',
}))

vi.mock('../utils/offlineIdentity', () => identity)
vi.mock('../utils/csrf', async importOriginal => ({
  ...(await importOriginal()), getCsrfToken: async () => 'test-proof',
}))
vi.mock('../db/mutationQueue', () => ({ getQueueState: async () => device.state }))
vi.mock('../utils/privateStorage', () => ({
  migratePrivateStorage: async () => {},
  readPrivateProfile: async () => device.state.identity ? { value: PROFILE } : null,
  savePrivateProfile: async () => {}, privateSessionValid: () => true, clearPrivatePageStorage: () => {},
}))

const { AuthProvider, useAuth } = await import('../contexts/AuthContext')
const { default: api } = await import('../services/api')

const SIGN_IN_PAGES = ['/login', '/register', '/forgot-password', '/reset-password', '/change-password']
const APPLICATION_START = '/'

// What the queue holds on a device that is signed in, and on one that is not.
const BOUND = { revision: SESSION_REVISION, identity: { owner_id: PROFILE.id } }
const UNBOUND = { revision: SESSION_REVISION, identity: null }

const TOKEN_MISSING = { status: 401, data: { error: 'Token is missing' } }
const PROFILE_ANSWERED = { status: 200, data: PROFILE }
const RENEWED = { status: 200, data: { message: 'Token refreshed' } }
const RENEWAL_REFUSED = { status: 401, data: { error: 'Refresh token expired' } }
const AUTH_UNAVAILABLE = { status: 503, data: { code: 'AUTH_UNAVAILABLE',
  error: 'Sign-in verification is temporarily unavailable. Please retry shortly.' } }

const SIGNED_IN = `signed in as ${PROFILE.username}`
const SIGNED_OUT = 'signed out'

// The server's answers to the start's own question, who is signed in: one each time it is asked, the last one
// from then on.
const sessionCheckAnswered = (...answers) => {
  const remaining = [...answers]
  const nextAnswer = () => remaining.length > 1 ? remaining.shift() : remaining[0]
  api.defaults.adapter = async config => {
    const answer = nextAnswer()
    if (answer.status >= BAD_REQUEST) throw { config, response: answer }
    return { ...answer, config, headers: {}, statusText: 'OK' }
  }
}

function SignInState() {
  const { isAuthenticated, isLoading, user } = useAuth()
  if (isLoading) return <p>checking</p>
  return <p>{isAuthenticated ? `signed in as ${user.username}` : SIGNED_OUT}</p>
}

const openApplicationOn = path => {
  window.history.pushState(null, '', path)
  return render(<AuthProvider><SignInState /></AuthProvider>)
}

beforeEach(() => {
  vi.clearAllMocks()
  identity.restoreOfflineIdentity.mockResolvedValue(true)
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  window.history.pushState(null, '', APPLICATION_START)
})

describe('the access token has run out and the device holds a sign-in', () => {
  beforeEach(() => { device.state = BOUND })

  it.each(SIGN_IN_PAGES)('renews the session on %s and signs the reader in, ending nothing', async path => {
    sessionCheckAnswered(TOKEN_MISSING, PROFILE_ANSWERED)
    const renewal = vi.spyOn(axios, 'post').mockResolvedValue(RENEWED)

    openApplicationOn(path)

    expect(await screen.findByText(SIGNED_IN)).toBeTruthy()
    expect(renewal).toHaveBeenCalledTimes(1)
    expect(identity.establishOfflineIdentity).toHaveBeenCalledWith(PROFILE.id)
    expect(identity.beginIdentityTransition).not.toHaveBeenCalled()
  })

  // What the rule on these pages was for (GC-011): a session that is over leaves no private data behind.
  it('asks for the renewal and, refused, ends the sign-in on the device and shows the sign-in form', async () => {
    sessionCheckAnswered(TOKEN_MISSING)
    const renewal = vi.spyOn(axios, 'post').mockRejectedValue({ response: RENEWAL_REFUSED })

    openApplicationOn('/login')

    expect(await screen.findByText(SIGNED_OUT)).toBeTruthy()
    expect(renewal).toHaveBeenCalledTimes(1)
    expect(identity.beginIdentityTransition).toHaveBeenCalledWith({ logout: true, expectedRevision: SESSION_REVISION })
    expect(identity.restoreOfflineIdentity).not.toHaveBeenCalled()
  })

  it('shows the saved profile and ends nothing when the renewal cannot be made', async () => {
    sessionCheckAnswered(TOKEN_MISSING)
    vi.spyOn(axios, 'post').mockRejectedValue({ response: AUTH_UNAVAILABLE })

    openApplicationOn('/login')

    expect(await screen.findByText(SIGNED_IN)).toBeTruthy()
    expect(identity.restoreOfflineIdentity).toHaveBeenCalledWith(PROFILE.id)
    expect(identity.beginIdentityTransition).not.toHaveBeenCalled()
  })
})

describe('the device holds no sign-in', () => {
  beforeEach(() => { device.state = UNBOUND })

  it.each(SIGN_IN_PAGES)('asks for no renewal on %s and shows the page, as before', async path => {
    sessionCheckAnswered(TOKEN_MISSING)
    const renewal = vi.spyOn(axios, 'post').mockResolvedValue(RENEWED)

    openApplicationOn(path)

    expect(await screen.findByText(SIGNED_OUT)).toBeTruthy()
    expect(renewal).not.toHaveBeenCalled()
  })
})
