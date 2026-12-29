import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { subscribeReceiptProgress } from '../utils/receiptProgress'

export function useReceiptConfirmation(callback, enabled = true) {
  const current = useRef(callback)
  useLayoutEffect(() => { current.current = callback }, [callback])
  useEffect(() => {
    if (!enabled) return
    return subscribeReceiptProgress(event => {
      if (event.stage === 'charge' && event.resource === 'charging') current.current({ ...event, stage: 'parent' })
      if (event.stage === 'parent' || event.stage === 'linked') current.current(event)
    })
  }, [enabled])
}

const parentConfirmed = event => event.stage === 'parent'

// A replay can confirm several writes together. Refresh the current view once
// per burst, without delaying the form or clearing any of its navigation state.
export function useReceiptRefresh(vehicleId, accepts = parentConfirmed, enabled = true) {
  const [version, setVersion] = useState(0)
  const timer = useRef(null)
  useEffect(() => {
    if (!enabled) return
    const cancel = () => {
      clearTimeout(timer.current)
      timer.current = null
    }
    window.addEventListener('offline-identity-changed', cancel)
    return () => {
      cancel()
      window.removeEventListener('offline-identity-changed', cancel)
    }
  }, [vehicleId, enabled])
  useReceiptConfirmation(event => {
    if (vehicleId != null && event.vehicleId !== Number(vehicleId)) return
    if (!accepts(event) || timer.current !== null) return
    timer.current = setTimeout(() => {
      timer.current = null
      setVersion(current => current + 1)
    }, 80)
  }, enabled)
  return version
}

export const mileageConfirmed = event => event.stage === 'parent' && ['fuel', 'charging', 'services', 'repairs'].includes(event.resource)
