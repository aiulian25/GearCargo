/** How one browser keeps its sign-in session going: the pages, the installed app and the service worker alike. */
import { BAD_REQUEST, UNAUTHORIZED } from './httpStatus'

// They share one cookie jar and the server takes each refresh token once, so a renewal is made under this lock:
// whoever comes second finds the session working and leaves it (docs/SESSION_AVAILABILITY.md).
export const SESSION_REFRESH_LOCK = 'gearcargo-session-refresh'
export const SESSION_REFRESH_PATH = '/api/auth/refresh'

// The application's question at its start, who is signed in, as its API client names it (under /api).
export const SESSION_CHECK_URL = '/auth/me'

// The request that ends the session on the server, as the API client names it. The device lets go of its sign-in
// before it is sent (AuthContext), which takes the tab to the sign-in form, and the server ends the session only
// of a request whose access token it accepts. So a sign-out answered that the token has run out is renewed and
// sent again on any page.
export const SIGN_OUT_URL = '/auth/logout'

// The page an account with a temporary password is held on until it has set its own. Of the pages the API client
// does not leave when a session ends, it is the one that only a signed-in reader is shown (ProtectedRoute in
// App.jsx), so in a browser that holds a sign-in what it sends is renewed as on any other page of the application.
export const PASSWORD_CHANGE_PAGE = '/change-password'

// The server's codes for a session that is over. Any other 401 says only that the access token has run out,
// which a renewal mends.
export const SESSION_ENDED_CODES = new Set(['SESSION_EXPIRED', 'SESSION_INVALID'])

// Where the reset page keeps that the password was reset: in its history entry, under this name. A reset ends
// every session of its account. When that ends the sign-in of the browser it was made in, the application is
// mounted again (AccountApp), and nothing a page holds itself outlives that.
export const PASSWORD_RESET_DONE_STATE = 'passwordResetDone'

// The server's answers to a renewal it will never take: no refresh token, or one that is no longer good. Only
// these end the sign-in on this device. A renewal that could not be made (no connection, a rate limit, a server
// that cannot check just then) leaves the session as the server holds it: the service worker's drafts wait for
// its next attempt, and a page fails the request it was making.
export const SESSION_RENEWAL_REFUSED_STATUSES = [BAD_REQUEST, UNAUTHORIZED]
export const SESSION_RENEWAL_UNAVAILABLE = 'SESSION_RENEWAL_UNAVAILABLE'
export const SESSION_RENEWAL_UNAVAILABLE_MESSAGE = 'Unable to renew the current sign-in session.'

// How long the service worker waits for its turn. A page's renewal is one short request; a page still holding
// the lock after this long is stuck on the network, and the worker's drafts wait for its next attempt.
export const SESSION_LOCK_WAIT_MILLISECONDS = 5000

// How long the service worker gives a renewal, which is longer than its other requests get. Cutting a renewal
// short can end the session: the server has replaced it by the time it answers, and an answer that never
// arrives leaves the browser with the tokens it has just given up.
export const SESSION_RENEWAL_TIMEOUT_MILLISECONDS = 15000
// Sent with a profile the server has just confirmed outside the account's own save.
export const PROFILE_CONFIRMED_EVENT = 'gearcargo-profile-confirmed'
