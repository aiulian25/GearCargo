/**
 * Unit tests for the axios response-interceptor auth logic
 * (src/services/api.js `handleAuthError`) — the token-refresh loop from Step 5.
 *
 * All side-effecting dependencies (path, localStorage, toast, redirect, refresh,
 * retry) are injected, so these assert the control flow without a real browser
 * or network: 401 → refresh → retry, single-retry guard, and the
 * session-expired → redirect paths.
 */
import { describe, it, expect, vi } from 'vitest'
import { handleAuthError } from '../services/api'
import { SESSION_RENEWAL_UNAVAILABLE, SESSION_RENEWAL_UNAVAILABLE_MESSAGE } from '../config/session'
import { BAD_REQUEST, FORBIDDEN, UNAUTHORIZED } from '../config/httpStatus'

function makeDeps(overrides = {}) {
  return {
    getPath: () => '/dashboard',            // a normal (non-auth) page
    getHash: () => '',
    deviceHoldsSignIn: vi.fn().mockResolvedValue(false),   // nobody has signed in on this device
    clearAuth: vi.fn(),
    notifyExpired: vi.fn(),
    redirectSoon: vi.fn(),
    redirectNow: vi.fn(),
    refresh: vi.fn().mockResolvedValue({}),
    retry: vi.fn().mockResolvedValue({ data: 'retried-ok' }),
    ...overrides,
  }
}

const err = (status, data = {}, config = {}) => ({ config, response: { status, data } })

it.each(['expired', 'refresh-failed'])('preserves the reminder destination when authentication is %s', async mode => {
  const deps = makeDeps({ getPath: () => '/reminders/42', refresh: vi.fn().mockRejectedValue(err(401)) })
  await expect(handleAuthError(err(401, mode === 'expired' ? { code: 'SESSION_EXPIRED' } : {}), deps)).rejects.toBeTruthy()
  expect(mode === 'expired' ? deps.redirectSoon : deps.redirectNow).toHaveBeenCalledWith('/login?reminder=42')
})

it.each(['expired', 'refresh-failed'])('preserves the linked profile tab when authentication is %s', async mode => {
  const deps = makeDeps({
    getPath: () => '/settings/profile', getHash: () => '#password', refresh: vi.fn().mockRejectedValue(err(401)),
  })
  await expect(handleAuthError(err(401, mode === 'expired' ? { code: 'SESSION_EXPIRED' } : {}), deps)).rejects.toBeTruthy()
  expect(mode === 'expired' ? deps.redirectSoon : deps.redirectNow).toHaveBeenCalledWith('/login?profileTab=password')
})

describe('handleAuthError', () => {
  it('401 → refreshes once, retries the original request, and marks it _retry', async () => {
    const deps = makeDeps()
    const error = err(401, {}, {})

    const result = await handleAuthError(error, deps)

    expect(deps.refresh).toHaveBeenCalledTimes(1)
    expect(deps.retry).toHaveBeenCalledWith(error.config)
    expect(result).toEqual({ data: 'retried-ok' })
    expect(error.config._retry).toBe(true)          // prevents an infinite retry loop
    expect(deps.redirectNow).not.toHaveBeenCalled()
    expect(deps.redirectSoon).not.toHaveBeenCalled()
  })

  it('does not retry a request already flagged _retry — rejects, no refresh', async () => {
    const deps = makeDeps()
    const error = err(401, {}, { _retry: true })

    await expect(handleAuthError(error, deps)).rejects.toBe(error)
    expect(deps.refresh).not.toHaveBeenCalled()
    expect(deps.retry).not.toHaveBeenCalled()
  })

  it('SESSION_EXPIRED → clears auth, toasts the backend message, schedules /login, rejects', async () => {
    const deps = makeDeps()
    const error = err(401, { code: 'SESSION_EXPIRED', error: 'Your session has expired.' })

    await expect(handleAuthError(error, deps)).rejects.toBe(error)
    expect(deps.clearAuth).toHaveBeenCalled()
    expect(deps.notifyExpired).toHaveBeenCalledWith('Your session has expired.')
    expect(deps.redirectSoon).toHaveBeenCalledWith('/login')
    expect(deps.refresh).not.toHaveBeenCalled()      // futile to refresh
  })

  it('SESSION_INVALID on an auth page → clears auth but does NOT toast/redirect', async () => {
    const deps = makeDeps({ getPath: () => '/login' })
    const error = err(401, { code: 'SESSION_INVALID' })

    await expect(handleAuthError(error, deps)).rejects.toBe(error)
    expect(deps.clearAuth).toHaveBeenCalled()
    expect(deps.notifyExpired).not.toHaveBeenCalled()
    expect(deps.redirectSoon).not.toHaveBeenCalled()
  })

  it('plain 401 on an auth page → rejects without refreshing', async () => {
    const deps = makeDeps({ getPath: () => '/login' })
    const error = err(401, {}, {})

    await expect(handleAuthError(error, deps)).rejects.toBe(error)
    expect(deps.refresh).not.toHaveBeenCalled()
  })

  it('401 then refresh fails with SESSION_EXPIRED → toast + scheduled /login, no retry', async () => {
    const refreshErr = { response: { data: { code: 'SESSION_EXPIRED', error: 'gone' } } }
    const deps = makeDeps({ refresh: vi.fn().mockRejectedValue(refreshErr) })
    const error = err(401, {}, {})

    await expect(handleAuthError(error, deps)).rejects.toBe(refreshErr)
    expect(deps.retry).not.toHaveBeenCalled()
    expect(deps.notifyExpired).toHaveBeenCalledWith('gone')
    expect(deps.redirectSoon).toHaveBeenCalledWith('/login')
  })

  // The server's answers to a renewal it will never take: 400 with no refresh token, 401 with one that is no
  // longer good (backend/app/routes/auth.py, refresh_token).
  it.each([
    ['there is no refresh token', err(400, { error: 'Refresh token required' })],
    ['the refresh token is no longer good', err(401, { error: 'Refresh token expired' })],
  ])('401 then the server refuses the renewal because %s → hard redirect to /login', async (_, refusal) => {
    const deps = makeDeps({ refresh: vi.fn().mockRejectedValue(refusal) })

    await expect(handleAuthError(err(401, {}, {}), deps)).rejects.toBe(refusal)
    expect(deps.clearAuth).toHaveBeenCalled()
    expect(deps.redirectNow).toHaveBeenCalledWith('/login')
    expect(deps.notifyExpired).not.toHaveBeenCalled()
  })

  // None of these says the session is over: the server still holds it, and the same cookies renew it later.
  it.each([
    ['is answered that sign-in verification is unavailable', err(503, { code: 'AUTH_UNAVAILABLE', error: 'Sign-in verification is temporarily unavailable. Please retry shortly.' })],
    ['meets a server error', err(500, { error: 'Internal server error' })],
    ['meets a gateway with no server behind it', err(502, 'Bad Gateway')],
    ['is rate limited', err(429, { error: 'Rate limit exceeded' })],
    ['cannot be sent', Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' })],
    ['is refused its request proof by a rate limit', Object.assign(new Error('Could not verify this request. Reload and try again.'), { status: 429 })],
    ['cannot reach the server for its request proof', new TypeError('Failed to fetch')],
  ])('401 then a renewal that %s → the request fails and the sign-in stays', async (_, failure) => {
    const deps = makeDeps({ refresh: vi.fn().mockRejectedValue(failure) })

    const rejection = await handleAuthError(err(401, {}, {}), deps).catch(caught => caught)

    expect(rejection.code).toBe(SESSION_RENEWAL_UNAVAILABLE)
    expect(rejection.message).toBe(SESSION_RENEWAL_UNAVAILABLE_MESSAGE)
    expect(rejection.cause).toBe(failure)
    expect(deps.clearAuth).not.toHaveBeenCalled()
    expect(deps.redirectNow).not.toHaveBeenCalled()
    expect(deps.redirectSoon).not.toHaveBeenCalled()
    expect(deps.notifyExpired).not.toHaveBeenCalled()
    expect(deps.retry).not.toHaveBeenCalled()
  })

  // The application's start shows the saved profile only for a failure with no response (AuthContext), and the
  // renewal's answer is not an answer to the request that needed it.
  it('a renewal that could not be made fails the request with no response, whatever the renewal was answered', async () => {
    const deps = makeDeps({ refresh: vi.fn().mockRejectedValue(err(503, { code: 'AUTH_UNAVAILABLE' })) })

    const rejection = await handleAuthError(err(401, {}, {}), deps).catch(caught => caught)

    expect(rejection.response).toBeUndefined()
  })

  // The server answers 403, never 401, for a password or code refused by a signed-in form
  // (backend/tests/test_step_up_refusal_status.py): a 401 there would end in the sign-out below.
  it('a refused password (403) reaches the form: no refresh, no sign-out, no redirect', async () => {
    const deps = makeDeps()
    const error = err(403, { error: 'Current password is incorrect' }, { url: '/auth/password' })

    await expect(handleAuthError(error, deps)).rejects.toBe(error)
    expect(deps.refresh).not.toHaveBeenCalled()
    expect(deps.clearAuth).not.toHaveBeenCalled()
    expect(deps.redirectSoon).not.toHaveBeenCalled()
    expect(deps.redirectNow).not.toHaveBeenCalled()
  })

  it('the same refusal as a 401 is refreshed, retried and then signs the person out', async () => {
    const refusal = { error: 'Current password is incorrect' }
    const deps = makeDeps()
    deps.retry = vi.fn(config => handleAuthError(err(401, refusal, config), deps))

    await expect(handleAuthError(err(401, refusal, { url: '/auth/password' }), deps)).rejects.toBeTruthy()
    expect(deps.refresh).toHaveBeenCalledTimes(1)
    expect(deps.retry).toHaveBeenCalledTimes(1)
    expect(deps.clearAuth).toHaveBeenCalledTimes(1)
  })

  it('a non-401 error (e.g. 404) passes straight through, untouched', async () => {
    const deps = makeDeps()
    const error = err(404, {}, {})

    await expect(handleAuthError(error, deps)).rejects.toBe(error)
    expect(deps.refresh).not.toHaveBeenCalled()
    expect(deps.clearAuth).not.toHaveBeenCalled()
    expect(deps.redirectNow).not.toHaveBeenCalled()
  })

  it('GC011 regression: an exhausted 401 retry waits for private cleanup', async () => {
    let release
    const deps = makeDeps({ clearAuth: vi.fn(() => new Promise(resolve => { release = resolve })) })
    let finished = false
    const result = handleAuthError(err(401, {}, { _retry: true }), deps).catch(() => { finished = true })
    await Promise.resolve()
    expect(deps.clearAuth).toHaveBeenCalledOnce()
    expect(finished).toBe(false)
    release()
    await result
    expect(finished).toBe(true)
  })
  it('GC011 regression: expired bootstrap on the login page clears private data', async () => {
    const deps = makeDeps({ getPath: () => '/login' })
    await expect(handleAuthError(err(401, {}, { url: '/auth/me' }), deps)).rejects.toBeDefined()
    expect(deps.clearAuth).toHaveBeenCalledOnce()
    expect(deps.refresh).not.toHaveBeenCalled()
  })
})

describe('pages opened from an emailed or shared link', () => {
  const bootstrap = () => err(401, {}, { url: '/auth/me' })

  it.each(['/forgot-password', '/reset-password'])('a signed-out visitor stays on %s, so the link token is kept', async path => {
    const deps = makeDeps({ getPath: () => path })
    await expect(handleAuthError(bootstrap(), deps)).rejects.toBeDefined()
    expect(deps.refresh).not.toHaveBeenCalled()
    expect(deps.redirectNow).not.toHaveBeenCalled()
    expect(deps.redirectSoon).not.toHaveBeenCalled()
  })

  it.each(['/verify-email', '/shared/report/abc123'])('a signed-out visitor on %s is not sent to /login when there is no session to refresh', async path => {
    const noSession = err(400, { error: 'Refresh token required' })
    const deps = makeDeps({ getPath: () => path, refresh: vi.fn().mockRejectedValue(noSession) })
    await expect(handleAuthError(bootstrap(), deps)).rejects.toBe(noSession)
    expect(deps.redirectNow).not.toHaveBeenCalled()
    expect(deps.redirectSoon).not.toHaveBeenCalled()
    expect(deps.notifyExpired).not.toHaveBeenCalled()
  })

  // The server answers 403, never 401, for an e-mailed link that no longer verifies
  // (backend/tests/test_account_email_link_refusal.py): a 401 there would end in the sign-out below.
  it('a refused link (403) on /verify-email reaches the page: no refresh, no sign-out', async () => {
    const deps = makeDeps({ getPath: () => '/verify-email' })
    const error = err(403, { error: 'Invalid or expired verification token' }, { url: '/auth/email/verify' })

    await expect(handleAuthError(error, deps)).rejects.toBe(error)
    expect(deps.refresh).not.toHaveBeenCalled()
    expect(deps.clearAuth).not.toHaveBeenCalled()
  })

  it('the same refusal as a 401 is refreshed, retried and then signs a signed-in visitor out', async () => {
    const refusal = { error: 'Invalid or expired verification token' }
    const deps = makeDeps({ getPath: () => '/verify-email' })
    deps.retry = vi.fn(config => handleAuthError(err(401, refusal, config), deps))

    await expect(handleAuthError(err(401, refusal, { url: '/auth/email/verify' }), deps)).rejects.toBeTruthy()
    expect(deps.refresh).toHaveBeenCalledTimes(1)
    expect(deps.retry).toHaveBeenCalledTimes(1)
    expect(deps.clearAuth).toHaveBeenCalledTimes(1)
  })

  it('a signed-in visitor on a shared report keeps their session through a refresh', async () => {
    const deps = makeDeps({ getPath: () => '/shared/report/abc123' })
    await expect(handleAuthError(bootstrap(), deps)).resolves.toEqual({ data: 'retried-ok' })
    expect(deps.refresh).toHaveBeenCalledOnce()
  })

  it('a signed-in visitor on a shared report keeps their session when the renewal cannot be made', async () => {
    const deps = makeDeps({ getPath: () => '/shared/report/abc123', refresh: vi.fn().mockRejectedValue(err(503)) })
    await expect(handleAuthError(bootstrap(), deps)).rejects.toMatchObject({ code: SESSION_RENEWAL_UNAVAILABLE })
    expect(deps.clearAuth).not.toHaveBeenCalled()
  })

  it('an ended session on a shared report is cleared without a toast or a redirect', async () => {
    const deps = makeDeps({ getPath: () => '/shared/report/abc123' })
    await expect(handleAuthError(err(401, { code: 'SESSION_EXPIRED' }), deps)).rejects.toBeDefined()
    expect(deps.clearAuth).toHaveBeenCalled()
    expect(deps.notifyExpired).not.toHaveBeenCalled()
    expect(deps.redirectSoon).not.toHaveBeenCalled()
  })

  it('a path that only resembles the shared report route still goes to /login', async () => {
    const deps = makeDeps({ getPath: () => '/shared/reports', refresh: vi.fn().mockRejectedValue(err(400)) })
    await expect(handleAuthError(bootstrap(), deps)).rejects.toBeDefined()
    expect(deps.redirectNow).toHaveBeenCalledWith('/login')
  })
})

// The start's own question on a sign-in page. The server answers a reader whose access token has run out as it
// answers a visitor who never signed in ("Token is missing"), so the device says which of the two it is: with a
// sign-in on it, the question is worth a renewal, as on any other page.
const SIGN_IN_PAGES = ['/login', '/register', '/forgot-password', '/reset-password', '/change-password']
const question = () => err(401, { error: 'Token is missing' }, { url: '/auth/me' })

describe('a sign-in page opened on a device that holds a sign-in', () => {
  const signedInDevice = (path, overrides = {}) => makeDeps({
    getPath: () => path, deviceHoldsSignIn: vi.fn().mockResolvedValue(true), ...overrides,
  })

  it.each(SIGN_IN_PAGES)('renews the session for the start\'s own question on %s and ends nothing', async path => {
    const deps = signedInDevice(path)
    const asked = question()

    await expect(handleAuthError(asked, deps)).resolves.toEqual({ data: 'retried-ok' })
    expect(deps.refresh).toHaveBeenCalledOnce()
    expect(deps.retry).toHaveBeenCalledWith(asked.config)
    expect(asked.config._retry).toBe(true)
    expect(deps.clearAuth).not.toHaveBeenCalled()
  })

  // What the rule on these pages was for (GC-011): a session that is over leaves no private data behind.
  it.each([
    ['there is no refresh token', err(400, { error: 'Refresh token required' })],
    ['the refresh token is no longer good', err(401, { error: 'Refresh token expired' })],
    ['the session is over', err(401, { code: 'SESSION_EXPIRED', error: 'gone' })],
  ])('clears private data and stays on the page when the server refuses the renewal because %s', async (_, refusal) => {
    const deps = signedInDevice('/login', { refresh: vi.fn().mockRejectedValue(refusal) })

    await expect(handleAuthError(question(), deps)).rejects.toBe(refusal)
    expect(deps.clearAuth).toHaveBeenCalledOnce()
    expect(deps.retry).not.toHaveBeenCalled()
    expect(deps.redirectNow).not.toHaveBeenCalled()
    expect(deps.redirectSoon).not.toHaveBeenCalled()
    expect(deps.notifyExpired).not.toHaveBeenCalled()
  })

  it('clears private data when the question is refused again after the renewal', async () => {
    const deps = signedInDevice('/login')
    deps.retry = vi.fn(config => handleAuthError(err(401, { error: 'Token is missing' }, config), deps))

    await expect(handleAuthError(question(), deps)).rejects.toBeDefined()
    expect(deps.refresh).toHaveBeenCalledOnce()
    expect(deps.clearAuth).toHaveBeenCalledOnce()
  })

  it('ends nothing when the renewal cannot be made: the question fails with no response', async () => {
    const unavailable = err(503, { code: 'AUTH_UNAVAILABLE' })
    const deps = signedInDevice('/login', { refresh: vi.fn().mockRejectedValue(unavailable) })

    const rejection = await handleAuthError(question(), deps).catch(caught => caught)

    expect(rejection.code).toBe(SESSION_RENEWAL_UNAVAILABLE)
    expect(rejection.response).toBeUndefined()
    expect(deps.clearAuth).not.toHaveBeenCalled()
  })

  it.each(['CSRF_INVALID', 'CSRF_ORIGIN_REJECTED'])('hands on a renewal refused for its request proof (%s) and ' +
    'clears nothing, as on any other page', async code => {
    const refusal = err(403, { code })
    const deps = signedInDevice('/login', { refresh: vi.fn().mockRejectedValue(refusal) })

    await expect(handleAuthError(question(), deps)).rejects.toBe(refusal)
    expect(deps.clearAuth).not.toHaveBeenCalled()
  })

  it('renews nothing for another request the page is refused, such as a sign-in with a wrong password', async () => {
    const deps = signedInDevice('/login')
    const refused = err(401, { error: 'Invalid email or password' }, { url: '/auth/login' })

    await expect(handleAuthError(refused, deps)).rejects.toBe(refused)
    expect(deps.deviceHoldsSignIn).not.toHaveBeenCalled()
    expect(deps.refresh).not.toHaveBeenCalled()
    expect(deps.clearAuth).not.toHaveBeenCalled()
  })
})

describe('a sign-in page opened on a device that holds no sign-in', () => {
  it.each(SIGN_IN_PAGES)('asks for no renewal on %s for the start\'s question and clears, as before', async path => {
    const deps = makeDeps({ getPath: () => path })
    const asked = question()

    await expect(handleAuthError(asked, deps)).rejects.toBe(asked)
    expect(deps.refresh).not.toHaveBeenCalled()
    expect(deps.clearAuth).toHaveBeenCalledOnce()
  })
})

// The password-change page is the one sign-in page that only a signed-in reader is shown: an account with a
// temporary password is held there until it has set its own (ProtectedRoute in App.jsx). What the page sends is
// that reader's, so an access token that runs out while it is open is renewed there for any request, as on every
// other page of the application, when the device holds a sign-in. The four pages a visitor uses stay as they were.
const PASSWORD_CHANGE_PAGE = '/change-password'
const VISITOR_PAGES = SIGN_IN_PAGES.filter(path => path !== PASSWORD_CHANGE_PAGE)
const NEW_PASSWORD = { method: 'put', url: '/auth/password' }
const STRENGTH_CHECK = { method: 'post', url: '/auth/password/validate' }
const AUTH_UNAVAILABLE_STATUS = 503
const tokenRunOut = request => err(UNAUTHORIZED, { error: 'Token has expired' }, { ...request })

describe('the password-change page, which only a signed-in reader is shown', () => {
  const heldReader = (overrides = {}) => makeDeps({
    getPath: () => PASSWORD_CHANGE_PAGE, deviceHoldsSignIn: vi.fn().mockResolvedValue(true), ...overrides,
  })

  it.each([
    ['the new password', NEW_PASSWORD],
    ['the check of its strength', STRENGTH_CHECK],
  ])('renews the session for %s and sends it again, ending nothing', async (_, request) => {
    const deps = heldReader()
    const refused = tokenRunOut(request)

    await expect(handleAuthError(refused, deps)).resolves.toEqual({ data: 'retried-ok' })
    expect(deps.refresh).toHaveBeenCalledOnce()
    expect(deps.retry).toHaveBeenCalledWith(refused.config)
    expect(refused.config._retry).toBe(true)
    expect(deps.clearAuth).not.toHaveBeenCalled()
  })

  it.each([
    ['there is no refresh token', err(BAD_REQUEST, { error: 'Refresh token required' })],
    ['the refresh token is no longer good', err(UNAUTHORIZED, { error: 'Refresh token expired' })],
    ['the session is over', err(UNAUTHORIZED, { code: 'SESSION_EXPIRED', error: 'gone' })],
  ])('ends the sign-in and leaves the way to the sign-in form to the route when the server refuses the renewal ' +
    'because %s', async (_, refusal) => {
    const deps = heldReader({ refresh: vi.fn().mockRejectedValue(refusal) })

    await expect(handleAuthError(tokenRunOut(NEW_PASSWORD), deps)).rejects.toBe(refusal)
    expect(deps.clearAuth).toHaveBeenCalledOnce()
    expect(deps.retry).not.toHaveBeenCalled()
    expect(deps.redirectNow).not.toHaveBeenCalled()
    expect(deps.redirectSoon).not.toHaveBeenCalled()
    expect(deps.notifyExpired).not.toHaveBeenCalled()
  })

  it('ends the sign-in when the request is refused again after the renewal', async () => {
    const deps = heldReader()
    deps.retry = vi.fn(config => handleAuthError(tokenRunOut(config), deps))

    await expect(handleAuthError(tokenRunOut(NEW_PASSWORD), deps)).rejects.toBeDefined()
    expect(deps.refresh).toHaveBeenCalledOnce()
    expect(deps.clearAuth).toHaveBeenCalledOnce()
  })

  it('ends nothing when the renewal cannot be made: the request fails with no response', async () => {
    const unavailable = err(AUTH_UNAVAILABLE_STATUS, { code: 'AUTH_UNAVAILABLE' })
    const deps = heldReader({ refresh: vi.fn().mockRejectedValue(unavailable) })

    const rejection = await handleAuthError(tokenRunOut(NEW_PASSWORD), deps).catch(caught => caught)

    expect(rejection.code).toBe(SESSION_RENEWAL_UNAVAILABLE)
    expect(rejection.response).toBeUndefined()
    expect(deps.clearAuth).not.toHaveBeenCalled()
  })

  it.each(['CSRF_INVALID', 'CSRF_ORIGIN_REJECTED'])('hands on a renewal refused for its request proof (%s) and ' +
    'ends nothing', async code => {
    const refusal = err(FORBIDDEN, { code })
    const deps = heldReader({ refresh: vi.fn().mockRejectedValue(refusal) })

    await expect(handleAuthError(tokenRunOut(NEW_PASSWORD), deps)).rejects.toBe(refusal)
    expect(deps.clearAuth).not.toHaveBeenCalled()
  })

  it('asks for no renewal on a device that holds no sign-in, and ends nothing', async () => {
    const deps = makeDeps({ getPath: () => PASSWORD_CHANGE_PAGE })
    const refused = tokenRunOut(NEW_PASSWORD)

    await expect(handleAuthError(refused, deps)).rejects.toBe(refused)
    expect(deps.refresh).not.toHaveBeenCalled()
    expect(deps.clearAuth).not.toHaveBeenCalled()
  })

  it('hands on a refusal that is not about the session, a wrong current password, and asks for no renewal', async () => {
    const deps = heldReader()
    const refused = err(FORBIDDEN, { error: 'Current password is incorrect' }, { ...NEW_PASSWORD })

    await expect(handleAuthError(refused, deps)).rejects.toBe(refused)
    expect(deps.refresh).not.toHaveBeenCalled()
    expect(deps.clearAuth).not.toHaveBeenCalled()
  })
})

describe('the four sign-in pages a visitor uses', () => {
  it.each(VISITOR_PAGES)('renew nothing on %s but the start\'s question, on a device that holds a sign-in too', async path => {
    const deps = makeDeps({ getPath: () => path, deviceHoldsSignIn: vi.fn().mockResolvedValue(true) })
    const refused = tokenRunOut(STRENGTH_CHECK)

    await expect(handleAuthError(refused, deps)).rejects.toBe(refused)
    expect(deps.deviceHoldsSignIn).not.toHaveBeenCalled()
    expect(deps.refresh).not.toHaveBeenCalled()
    expect(deps.clearAuth).not.toHaveBeenCalled()
  })
})

// The sign-out. The device lets go of its sign-in before the request is sent (AuthContext), which takes the tab to
// the sign-in form, and the server ends the session only of a request whose access token it accepts. A sign-out
// answered that the token has run out is therefore renewed and sent again wherever it is answered and whatever the
// device holds by then. Left unrenewed on the sign-in pages, the session and its refresh token outlived the sign-out.
const SIGN_OUT = { method: 'post', url: '/auth/logout' }
const SIGN_IN_FORM_PAGE = '/login'
const SERVER_FAILED_STATUS = 500

describe('a sign-out answered after the access token has run out', () => {
  // As it is by the time the answer comes: the tab at a sign-in page, and no sign-in on the device.
  const signedOutDevice = (path, overrides = {}) => makeDeps({ getPath: () => path, ...overrides })

  it.each(SIGN_IN_PAGES)('renews the session on %s and sends the sign-out again, without asking the device', async path => {
    const deps = signedOutDevice(path)
    const refused = tokenRunOut(SIGN_OUT)

    await expect(handleAuthError(refused, deps)).resolves.toEqual({ data: 'retried-ok' })
    expect(deps.refresh).toHaveBeenCalledOnce()
    expect(deps.retry).toHaveBeenCalledWith(refused.config)
    expect(refused.config._retry).toBe(true)
    expect(deps.deviceHoldsSignIn).not.toHaveBeenCalled()
    expect(deps.clearAuth).not.toHaveBeenCalled()
  })

  it('renews it on a page of the application as well, as before', async () => {
    const deps = makeDeps()
    const refused = tokenRunOut(SIGN_OUT)

    await expect(handleAuthError(refused, deps)).resolves.toEqual({ data: 'retried-ok' })
    expect(deps.refresh).toHaveBeenCalledOnce()
    expect(deps.retry).toHaveBeenCalledWith(refused.config)
  })

  it.each([
    ['there is no refresh token', err(BAD_REQUEST, { error: 'Refresh token required' })],
    ['the refresh token is no longer good', err(UNAUTHORIZED, { error: 'Refresh token expired' })],
    ['the session is over', err(UNAUTHORIZED, { code: 'SESSION_EXPIRED', error: 'gone' })],
  ])('sends nothing again and stays at the sign-in form when the server refuses the renewal because %s', async (_, refusal) => {
    const deps = signedOutDevice(SIGN_IN_FORM_PAGE, { refresh: vi.fn().mockRejectedValue(refusal) })

    await expect(handleAuthError(tokenRunOut(SIGN_OUT), deps)).rejects.toBe(refusal)
    expect(deps.retry).not.toHaveBeenCalled()
    expect(deps.clearAuth).toHaveBeenCalledOnce()
    expect(deps.redirectNow).not.toHaveBeenCalled()
    expect(deps.redirectSoon).not.toHaveBeenCalled()
    expect(deps.notifyExpired).not.toHaveBeenCalled()
  })

  it('is not renewed a second time when the server refuses it again after the renewal', async () => {
    const deps = signedOutDevice(SIGN_IN_FORM_PAGE)
    deps.retry = vi.fn(config => handleAuthError(tokenRunOut(config), deps))

    await expect(handleAuthError(tokenRunOut(SIGN_OUT), deps)).rejects.toBeDefined()
    expect(deps.refresh).toHaveBeenCalledOnce()
    expect(deps.retry).toHaveBeenCalledOnce()
  })

  it('fails with no response when the renewal cannot be made, and clears nothing further', async () => {
    const unavailable = err(AUTH_UNAVAILABLE_STATUS, { code: 'AUTH_UNAVAILABLE' })
    const deps = signedOutDevice(SIGN_IN_FORM_PAGE, { refresh: vi.fn().mockRejectedValue(unavailable) })

    const rejection = await handleAuthError(tokenRunOut(SIGN_OUT), deps).catch(caught => caught)

    expect(rejection.code).toBe(SESSION_RENEWAL_UNAVAILABLE)
    expect(rejection.response).toBeUndefined()
    expect(deps.retry).not.toHaveBeenCalled()
    expect(deps.clearAuth).not.toHaveBeenCalled()
  })

  it.each(['CSRF_INVALID', 'CSRF_ORIGIN_REJECTED'])('hands on a renewal refused for its request proof (%s) and ' +
    'clears nothing further', async code => {
    const refusal = err(FORBIDDEN, { code })
    const deps = signedOutDevice(SIGN_IN_FORM_PAGE, { refresh: vi.fn().mockRejectedValue(refusal) })

    await expect(handleAuthError(tokenRunOut(SIGN_OUT), deps)).rejects.toBe(refusal)
    expect(deps.retry).not.toHaveBeenCalled()
    expect(deps.clearAuth).not.toHaveBeenCalled()
  })

  it('is not sent again, and ends nothing, when someone began to sign in while the session was being renewed', async () => {
    const signInBegun = Object.assign(new Error('Sign-in changed during this request.'), { code: 'AUTH_CONTEXT_CHANGED' })
    const deps = signedOutDevice(SIGN_IN_FORM_PAGE, { refresh: vi.fn().mockRejectedValue(signInBegun) })

    await expect(handleAuthError(tokenRunOut(SIGN_OUT), deps)).rejects.toBe(signInBegun)
    expect(deps.retry).not.toHaveBeenCalled()
    expect(deps.clearAuth).not.toHaveBeenCalled()
  })

  it('asks for no renewal when it fails for a reason other than the token', async () => {
    const deps = signedOutDevice(SIGN_IN_FORM_PAGE)
    const failed = err(SERVER_FAILED_STATUS, { error: 'Internal server error' }, { ...SIGN_OUT })

    await expect(handleAuthError(failed, deps)).rejects.toBe(failed)
    expect(deps.refresh).not.toHaveBeenCalled()
    expect(deps.clearAuth).not.toHaveBeenCalled()
  })
})

it.each(['CSRF_INVALID', 'CSRF_ORIGIN_REJECTED'])('a %s refresh failure does not clear an otherwise valid browser session', async code => {
  const failure = err(403, { code })
  const deps = makeDeps({ refresh: vi.fn().mockRejectedValue(failure) })
  await expect(handleAuthError(err(401), deps)).rejects.toBe(failure)
  expect(deps.clearAuth).not.toHaveBeenCalled()
  expect(deps.redirectNow).not.toHaveBeenCalled()
})

it('does not sign out the newer account when refresh is cancelled during proof acquisition', async () => {
  const failure = Object.assign(new Error('Sign-in changed'), { code: 'AUTH_CONTEXT_CHANGED' })
  const deps = makeDeps({ refresh: vi.fn().mockRejectedValue(failure) })
  await expect(handleAuthError(err(401), deps)).rejects.toBe(failure)
  expect(deps.clearAuth).not.toHaveBeenCalled()
  expect(deps.redirectNow).not.toHaveBeenCalled()
})
