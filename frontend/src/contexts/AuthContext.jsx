import { sameIdentity } from '../utils/offlinePolicy'
import { createContext, useContext, useState, useEffect, useCallback } from 'react'
import api from '../services/api'
import { forgetPrivateProfile, migratePrivateStorage, readPrivateProfile, savePrivateProfile, privateSessionValid, clearPrivatePageStorage } from '../utils/privateStorage'
import { getQueueState, settleSignOut } from '../db/mutationQueue'
import { beginIdentityTransition, establishOfflineIdentity, restoreOfflineIdentity, forgetBoundIdentity, getBoundIdentity } from '../utils/offlineIdentity'
import { LOWEST_SERVER_ERROR, REQUEST_TIMEOUT, TOO_MANY_REQUESTS } from '../config/httpStatus'
import { PROFILE_CONFIRMED_EVENT, SIGN_OUT_URL } from '../config/session'
import { sameLayout, supportsLayout } from '../utils/dashboardLayout'

const AuthContext = createContext(null)

// Answers by which the server decided nothing about the sign-in: it took too long, limited the rate, or failed,
// itself or what stands in front of it. The service worker keeps a change it is answered so (swSync.js).
const serverCouldNotCheck = status =>
  status === REQUEST_TIMEOUT || status === TOO_MANY_REQUESTS || status >= LOWEST_SERVER_ERROR

// Nothing has said the session is over: the start's question, who is signed in, got no answer or one of those.
const sessionUndecided = error => !error.response || serverCouldNotCheck(error.response.status)

// A sign-out the server was not told of (the device was offline, the server failed, the tab was closed) is sent
// again when the application starts. It goes out under the revision it was stored with, so it is not sent once a
// sign-in has begun on this device: the cookies may be the new session's by then. While it stays owed this fails,
// and the start ends signed out without asking who is signed in, which would renew the session the person left.
async function sendOwedSignOut() {
  const owed = await getQueueState()
  if (!owed.signOutOwed) return
  try {
    await api.post(SIGN_OUT_URL, undefined, { _privateRevision: owed.revision })
    await settleSignOut(owed.revision)
  } catch (failure) {
    // A sign-in begun on this device meanwhile, or a session the server found over, has taken its place.
    if ((await getQueueState()).signOutOwed) throw failure
  }
}

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null)
  const [isLoading, setIsLoading] = useState(true)
  const [isAuthenticated, setIsAuthenticated] = useState(false)
  
  // Check authentication on mount.
  // S05 — tokens are httpOnly cookies; we cannot read them in JS.
  // Instead we call /auth/me and let the browser send the cookie automatically.
  // A 401 means "not authenticated" — no token to clear.
  useEffect(() => {
    let cancelled = false
    const onIdentitySuspended = async event => {
      if (event.type === 'message' && event.data?.type !== 'OFFLINE_IDENTITY_SUSPENDED') return
      if (event.type === 'storage' && event.key !== 'gearcargo_identity_boundary') return
      const revision = event.data?.revision || event.detail?.revision || event.newValue
      if (revision && (await getQueueState()).revision !== revision) return
      cancelled = true
      clearPrivatePageStorage()
      forgetBoundIdentity()
      setUser(null)
      setIsAuthenticated(false)
      setIsLoading(false)
    }
    // A worker that takes control after sign-in (first visit on a device) was never told which
    // session this page belongs to, and refuses its requests for private data until it is.
    const onWorkerTookControl = () => {
      const identity = getBoundIdentity()
      // ponytail: a request sent in the instant before the worker answers is still refused once; queue requests on this event if that ever shows.
      if (identity) restoreOfflineIdentity(identity.owner_id).catch(() => {})
    }
    navigator.serviceWorker?.addEventListener('controllerchange', onWorkerTookControl)
    navigator.serviceWorker?.addEventListener('message', onIdentitySuspended)
    window.addEventListener('private-identity-suspended', onIdentitySuspended)
    window.addEventListener('storage', onIdentitySuspended)
    const checkLifetime = async () => {
      const state = await getQueueState()
      if (state.identity && !privateSessionValid(state)) await beginIdentityTransition({ expectedRevision: state.revision })
    }
    const lifetimeTimer = setInterval(() => { checkLifetime().catch(() => { forgetBoundIdentity(); setUser(null); setIsAuthenticated(false) }) }, 30000)
    const checkAuth = async () => {
      let attemptRevision
      try {
        await migratePrivateStorage()
        await sendOwedSignOut()
        attemptRevision = (await getQueueState()).revision
        const response = await api.get('/auth/me')
        if (cancelled) return
        await establishOfflineIdentity(response.data.id)
        if (cancelled) return
        await savePrivateProfile(response.data, getBoundIdentity())
        if (cancelled) return
        setUser(response.data)
        setIsAuthenticated(true)
        localStorage.setItem('auth_session', '1')

        // The profile and its identity revision were saved atomically above.
      } catch (error) {
        // Try to get cached user data for offline support
        const cachedUser = await readPrivateProfile()
        if (!cancelled && cachedUser && sessionUndecided(error) && attemptRevision === (await getQueueState()).revision
            && await restoreOfflineIdentity(cachedUser.value.id)) {
          // Offline, or a server that could not check — surface cached profile, auth state uncertain
          setUser(cachedUser.value)
          setIsAuthenticated(true)
        } else {
          // Online 401 or network error — not authenticated
          localStorage.removeItem('auth_session')
          if (!cancelled) await checkLifetime()
        }
      } finally {
        setIsLoading(false)
      }
    }
    
    checkAuth()
    return () => {
      cancelled = true
      navigator.serviceWorker?.removeEventListener('controllerchange', onWorkerTookControl)
      navigator.serviceWorker?.removeEventListener('message', onIdentitySuspended)
      window.removeEventListener('private-identity-suspended', onIdentitySuspended)
      window.removeEventListener('storage', onIdentitySuspended)
      clearInterval(lifetimeTimer)
    }
  }, [])
  
  const login = useCallback(async (email, password, totpCode = null, backupCode = null) => {
    const transition = await beginIdentityTransition()
    const response = await api.post('/auth/login', {
      email,
      password,
      totp_code: totpCode,
      backup_code: backupCode,
    })
    
    if (response.data.requires_2fa) {
      return { requires2FA: true }
    }
    
    // S05 — tokens are set as httpOnly cookies by the server.
    // We only read the user profile from the JSON response.
    const { user: userData } = response.data
    await establishOfflineIdentity(userData.id, transition.revision)

    await savePrivateProfile(userData, getBoundIdentity())

    localStorage.setItem('auth_session', '1')
    setUser(userData)
    setIsAuthenticated(true)
    
    // Private profile was stored before exposing the authenticated UI.
    
    return { success: true }
  }, [])
  
  // A passkey verifies the person on the device, so it satisfies both steps and
  // never returns requires_2fa. Everything after the response matches `login`:
  // the identity transition has to happen for a passkey sign-in too, or queued
  // offline work and private cached data would stay bound to the previous one.
  const loginWithPasskey = useCallback(async () => {
    const { startAuthentication } = await import('@simplewebauthn/browser')
    const { data: options } = await api.post('/auth/passkeys/login/options')
    const credential = await startAuthentication({ optionsJSON: options })

    const transition = await beginIdentityTransition()
    const response = await api.post('/auth/passkeys/login', { credential })

    const { user: userData } = response.data
    await establishOfflineIdentity(userData.id, transition.revision)

    await savePrivateProfile(userData, getBoundIdentity())

    localStorage.setItem('auth_session', '1')
    setUser(userData)
    setIsAuthenticated(true)

    return { success: true }
  }, [])

  const register = useCallback(async (data) => {
    const transition = await beginIdentityTransition()
    const response = await api.post('/auth/register', data)
    
    // S05 — tokens delivered via cookies only.
    const { user: userData } = response.data
    await establishOfflineIdentity(userData.id, transition.revision)

    await savePrivateProfile(userData, getBoundIdentity())

    localStorage.setItem('auth_session', '1')
    setUser(userData)
    setIsAuthenticated(true)
    
    // Private profile was stored before exposing the authenticated UI.
    
    return { success: true }
  }, [])
  
  const logout = useCallback(async ({ sessionEndedByServer = false } = {}) => {
    const transition = await beginIdentityTransition({ logout: true, signOutOwed: !sessionEndedByServer })
    try {
      // Account deletion already expired the cookies; only the local transition remains.
      if (transition && !sessionEndedByServer) {
        await api.post(SIGN_OUT_URL)
        await settleSignOut(transition.revision)
      }
    } catch (error) {
      // This device has let go of the sign-in already, and has stored that the server is still to be told: the
      // next start of the application sends the sign-out again (docs/SESSION_AVAILABILITY.md).
    }

    // beginIdentityTransition acknowledged cleanup before the logout request.

    // S05 — cookies are expired by the server response; clear local state last.
    forgetBoundIdentity()
    setUser(null)
    setIsAuthenticated(false)
  }, [])
  
  /**
   * Shows a profile the server confirmed, then keeps it for offline use. The local copy used to be
   * written first, so a full or failing store reported a saved change as failed and left the old
   * profile on screen (FIX-134). A copy that cannot be written is dropped rather than left outdated.
   * A profile that arrives after a change of account is not shown.
   */
  const keepConfirmedProfile = useCallback(async (confirmed, identity) => {
    const accountChanged = identity && (!sameIdentity(identity, getBoundIdentity()) || confirmed?.id !== identity.owner_id)
    if (accountChanged) throw new Error('Sign-in changed.')
    setUser(confirmed)
    try {
      await savePrivateProfile(confirmed, identity)
    } catch {
      await forgetPrivateProfile().catch(() => {})
    }
  }, [])

  const updateUser = useCallback(async (data) => {
    const identity = getBoundIdentity()
    if (data.expected_dashboard_layout) {
      // Bind the editor to this account across retries. Profile changes stay
      // online-only, even though they carry the same owner headers as records.
      if (!identity || identity.owner_id !== user.id) throw new Error('Sign-in changed.')
      const response = await api.put('/auth/me', data, { _offlineIdentity: identity })
      const confirmed = response.data.user
      if (confirmed?.id !== user.id || !supportsLayout(confirmed.dashboard_layout)
          || !sameLayout(confirmed.dashboard_layout, data.dashboard_layout)) {
        throw new Error('Dashboard update was not confirmed.')
      }
      // A layout save does not need the extra private fields returned by PUT.
      const next = { ...user, dashboard_layout: confirmed.dashboard_layout }
      await keepConfirmedProfile(next, identity)
      return next
    }
    const response = await api.put('/auth/me', data)
    await keepConfirmedProfile(response.data.user, identity)
    return response.data.user
  }, [user, keepConfirmedProfile])
  
  // A profile the server confirmed elsewhere, such as a language chosen in Settings, replaces this
  // account's copy and its offline cache (FIX-067). Another account's answer is ignored.
  useEffect(() => {
    const keep = async event => {
      const confirmed = event.detail
      if (!confirmed?.id || confirmed.id !== user?.id) return
      const identity = getBoundIdentity()
      await savePrivateProfile(confirmed, identity)
      setUser(current => (current?.id === confirmed.id ? confirmed : current))
    }
    window.addEventListener(PROFILE_CONFIRMED_EVENT, keep)
    return () => window.removeEventListener(PROFILE_CONFIRMED_EVENT, keep)
  }, [user?.id])

  const refreshUser = useCallback(async () => {
    try {
      const identity = getBoundIdentity()
      const response = await api.get('/auth/me')
      await keepConfirmedProfile(response.data, identity)
      return response.data
    } catch (error) {
      console.error('Failed to refresh user:', error)
      return null
    }
  }, [keepConfirmedProfile])

  // The server confirmed two-factor activation but the account could not be read again: show it as
  // on, so no screen offers to set it up a second time. The next successful read replaces it (FIX-099).
  const confirmTwoFactorEnabled = useCallback(() => {
    setUser(current => (current ? { ...current, two_factor_enabled: true } : current))
  }, [])

  // S05 — token refresh is handled transparently by api.js interceptor via
  // the httpOnly refresh_token cookie.  This stub is kept for API compatibility
  // but callers no longer need to invoke it manually.
  const refreshToken = useCallback(async () => {
    await api.post('/auth/refresh', {})
  }, [])
  
  const value = {
    user,
    isLoading,
    isAuthenticated,
    login,
    loginWithPasskey,
    register,
    logout,
    updateUser,
    refreshUser,
    confirmTwoFactorEnabled,
    refreshToken,
  }
  
  return (
    <AuthContext.Provider value={value}>
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const context = useContext(AuthContext)
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider')
  }
  return context
}
