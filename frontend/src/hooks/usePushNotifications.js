/**
 * GearCargo - Push Notifications Hook
 * Manages push notification subscription and permissions
 */

import { useState, useEffect, useCallback } from 'react'
import { pushApi } from '../services/api'
import { useTranslation } from '../contexts/LanguageContext'
import { pushTestResult } from '../utils/pushTest'
import { NOT_FOUND } from '../config/httpStatus'

// What is known about the server's copy of this browser's subscription.
const REGISTRATION = { NONE: 'none', REGISTERED: 'registered', MISSING: 'missing', UNKNOWN: 'unknown' }

async function registrationOf(browserSubscription) {
  try {
    const { data } = await pushApi.isRegistered(browserSubscription.endpoint)
    return data?.registered === true ? REGISTRATION.REGISTERED : REGISTRATION.MISSING
  } catch (error) {
    // A server from before this check cannot be asked; it is taken at its word, as it was then.
    return error.response?.status === NOT_FOUND ? REGISTRATION.REGISTERED : REGISTRATION.UNKNOWN
  }
}

/**
 * Convert a base64 string to Uint8Array for VAPID key
 */
function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4)
  const base64 = (base64String + padding)
    .replace(/-/g, '+')
    .replace(/_/g, '/')

  const rawData = window.atob(base64)
  const outputArray = new Uint8Array(rawData.length)

  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i)
  }
  return outputArray
}

/**
 * Get device information for subscription
 */
function getDeviceInfo() {
  const userAgent = navigator.userAgent
  let deviceType = 'desktop'
  let deviceName = 'Unknown Device'

  if (/Mobile|Android|iPhone|iPad/.test(userAgent)) {
    deviceType = /iPad/.test(userAgent) ? 'tablet' : 'mobile'
  }

  if (/Chrome/.test(userAgent)) {
    deviceName = 'Chrome'
  } else if (/Firefox/.test(userAgent)) {
    deviceName = 'Firefox'
  } else if (/Safari/.test(userAgent)) {
    deviceName = 'Safari'
  } else if (/Edge/.test(userAgent)) {
    deviceName = 'Edge'
  }

  return {
    device_type: deviceType,
    device_name: `${deviceName} on ${navigator.platform}`,
  }
}

export function usePushNotifications() {
  const { t } = useTranslation()
  const [isSupported, setIsSupported] = useState(false)
  const [permission, setPermission] = useState('default')
  const [isSubscribed, setIsSubscribed] = useState(false)
  const [subscription, setSubscription] = useState(null)
  // Whether the server holds the browser's subscription. On means both agree (FIX-147).
  const [registration, setRegistration] = useState(REGISTRATION.NONE)
  const [checkAttempt, setCheckAttempt] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)

  // Check if push notifications are supported
  useEffect(() => {
    const supported = 
      'Notification' in window &&
      'serviceWorker' in navigator &&
      'PushManager' in window

    setIsSupported(supported)

    if (supported) {
      setPermission(Notification.permission)
    }
  }, [])

  // Check current subscription status
  useEffect(() => {
    async function checkSubscription() {
      if (!isSupported) {
        setLoading(false)
        return
      }

      try {
        const worker = await navigator.serviceWorker.ready
        const existingSub = await worker.pushManager.getSubscription()
        setSubscription(existingSub)
        if (!existingSub) {
          setIsSubscribed(false)
          setRegistration(REGISTRATION.NONE)
          return
        }
        // The browser's subscription alone does not deliver anything: the server must hold it too.
        const state = await registrationOf(existingSub)
        setRegistration(state)
        setIsSubscribed(state === REGISTRATION.REGISTERED)
      } catch (err) {
        console.error('Failed to check push subscription:', err)
        setError(err.message)
      } finally {
        setLoading(false)
      }
    }

    checkSubscription()
  }, [isSupported, checkAttempt])

  const recheckRegistration = useCallback(() => {
    setLoading(true)
    setError(null)
    setCheckAttempt(attempt => attempt + 1)
  }, [])

  /**
   * Request notification permission
   */
  const requestPermission = useCallback(async () => {
    if (!isSupported) {
      setError('Push notifications are not supported')
      return false
    }

    try {
      const result = await Notification.requestPermission()
      setPermission(result)
      return result === 'granted'
    } catch (err) {
      setError(err.message)
      return false
    }
  }, [isSupported])

  /**
   * Subscribe to push notifications
   */
  const subscribe = useCallback(async () => {
    if (!isSupported) {
      setError('Push notifications are not supported')
      return false
    }

    setLoading(true)
    setError(null)
    let browserSubscription = null

    try {
      // First, ensure we have permission
      if (Notification.permission !== 'granted') {
        const granted = await requestPermission()
        if (!granted) {
          setError('Notification permission denied')
          return false
        }
      }

      // Get the VAPID public key from server
      const vapidResponse = await pushApi.getVapidKey()
      const vapidPublicKey = vapidResponse.data.public_key

      if (!vapidPublicKey) {
        setError('Push notifications not configured on server')
        return false
      }

      // Get service worker registration
      const registration = await navigator.serviceWorker.ready

      // Subscribe to push
      const pushSubscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
      })

      browserSubscription = pushSubscription

      // Send subscription to server
      const deviceInfo = getDeviceInfo()
      await pushApi.subscribe(pushSubscription.toJSON(), deviceInfo)

      setSubscription(pushSubscription)
      setIsSubscribed(true)
      setRegistration(REGISTRATION.REGISTERED)
      
      console.log('[Push] Successfully subscribed to push notifications')
      return true
    } catch (err) {
      console.error('[Push] Failed to subscribe:', err)
      // Prefer the server's message_key so the reason is shown in the user's
      // language (e.g. the endpoint already belongs to another account).
      const data = err.response?.data
      setError((data?.message_key && t(data.message_key)) || data?.error || err.message)
      // The browser subscribed and the server did not store it: say so now, as a reload would.
      if (browserSubscription) {
        setSubscription(browserSubscription)
        setIsSubscribed(false)
        setRegistration(REGISTRATION.MISSING)
      }
      return false
    } finally {
      setLoading(false)
    }
  }, [isSupported, requestPermission, t])

  /**
   * Unsubscribe from push notifications
   */
  const unsubscribe = useCallback(async () => {
    if (!subscription) {
      return true
    }

    setLoading(true)
    setError(null)

    try {
      // The server first: if it cannot be told, nothing has changed and the switch stays as it is.
      // The browser first left the server delivering to a subscription the device had dropped.
      try {
        await pushApi.unsubscribe(subscription.endpoint)
      } catch (serverError) {
        if (serverError.response?.status !== NOT_FOUND) throw serverError
      }
      setIsSubscribed(false)
      setRegistration(REGISTRATION.MISSING)

      await subscription.unsubscribe()

      setSubscription(null)
      setRegistration(REGISTRATION.NONE)
      
      console.log('[Push] Successfully unsubscribed from push notifications')
      return true
    } catch (err) {
      console.error('[Push] Failed to unsubscribe:', err)
      setError(err.message)
      return false
    } finally {
      setLoading(false)
    }
  }, [subscription])

  /**
   * Re-subscribe — force a fresh subscription. Used to recover from a stale or
   * expired endpoint (the toggle still shows "on" but delivery is broken).
   * Tears down the old browser + server subscription, then subscribes anew.
   */
  const resubscribe = useCallback(async () => {
    if (!isSupported) {
      setError('Push notifications are not supported')
      return false
    }

    setLoading(true)
    setError(null)

    try {
      const registration = await navigator.serviceWorker.ready
      const existing = await registration.pushManager.getSubscription()

      if (existing) {
        // Best-effort server cleanup first so we don't orphan the old record.
        try {
          await pushApi.unsubscribe(existing.endpoint)
        } catch (cleanupErr) {
          console.warn('[Push] Old subscription server cleanup failed:', cleanupErr)
        }
        await existing.unsubscribe()
      }

      setSubscription(null)
      setIsSubscribed(false)
      setRegistration(REGISTRATION.NONE)
    } catch (err) {
      console.error('[Push] Re-subscribe teardown failed:', err)
      // Continue to subscribe() anyway — a fresh subscribe may still succeed.
    } finally {
      setLoading(false)
    }

    return subscribe()
  }, [isSupported, subscribe])

  /**
   * Toggle subscription
   */
  const toggle = useCallback(async () => {
    if (isSubscribed) {
      return unsubscribe()
    } else {
      return subscribe()
    }
  }, [isSubscribed, subscribe, unsubscribe])

  /**
   * Send a test notification. Resolves to { outcome, sent, total }, or false when the request was refused.
   */
  const sendTestNotification = useCallback(async () => {
    if (!isSubscribed) {
      setError('Not subscribed to push notifications')
      return false
    }

    try {
      const response = await pushApi.test()
      return pushTestResult(response?.data)
    } catch (err) {
      setError(err.message)
      return false
    }
  }, [isSubscribed])

  /**
   * Show a local notification (for testing)
   */
  const showLocalNotification = useCallback(async (title, options = {}) => {
    if (Notification.permission !== 'granted') {
      return false
    }

    try {
      const registration = await navigator.serviceWorker.ready
      await registration.showNotification(title, {
        icon: '/icons/logo-192.png',
        badge: '/icons/logo-72.png',
        vibrate: [100, 50, 100],
        ...options,
      })
      return true
    } catch (err) {
      console.error('[Push] Failed to show notification:', err)
      return false
    }
  }, [])

  return {
    // State
    isSupported,
    permission,
    isSubscribed,
    subscription,
    loading,
    error,
    // The browser holds a subscription the server does not: turning on again registers it.
    needsRegistration: registration === REGISTRATION.MISSING,
    // The server could not be asked: nothing is known about delivery until the check is repeated.
    registrationUnknown: registration === REGISTRATION.UNKNOWN,
    recheckRegistration,
    
    // Permission states
    isGranted: permission === 'granted',
    isDenied: permission === 'denied',
    isDefault: permission === 'default',
    
    // Actions
    requestPermission,
    subscribe,
    unsubscribe,
    resubscribe,
    toggle,
    sendTestNotification,
    showLocalNotification,
  }
}

export default usePushNotifications
