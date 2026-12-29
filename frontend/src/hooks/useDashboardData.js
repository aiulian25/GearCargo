import { useCallback, useEffect, useRef, useState } from 'react'
import { dueApi, forecastApi, insuranceApi, vehicleApi } from '../services/api'
import { parseCalendarDate } from '../utils/dateFormat'
import { mileageConfirmed, useReceiptConfirmation, useReceiptRefresh } from './useReceiptConfirmation'

const policyConfirmed = event => event.stage === 'parent' && event.resource === 'insurance'
const forecastConfirmed = event => event.stage === 'parent' && ['taxes', 'parking', 'insurance'].includes(event.resource)
const loadRecent = async signal => (await vehicleApi.getRecentTransactions(5, signal)).data.transactions || []
const loadDue = async signal => (await dueApi.get(undefined, signal)).data.items || []

async function loadForecast(signal) {
  // Skip a cancelled mount (including Strict Mode's first effect).
  await Promise.resolve()
  if (signal.aborted) return
  const { data, headers } = await forecastApi.getFleet(12, signal)
  return { forecast: data, saved: headers?.['x-gearcargo-cached'] === '1' || !navigator.onLine }
}

async function loadInsuranceBadges(signal) {
  const { data } = await insuranceApi.getBadges(signal)
  if (!Array.isArray(data?.badges)) throw new Error('Missing insurance badges')

  const byVehicle = new Map()
  for (const badge of data.badges) {
    if (!Number.isInteger(badge?.vehicle_id) || typeof badge.active !== 'boolean'
        || (badge.expires_on !== null && !parseCalendarDate(badge.expires_on))) {
      throw new Error('Invalid insurance badge')
    }
    byVehicle.set(badge.vehicle_id, badge)
  }
  return byVehicle
}

// Each panel owns its request and its replay debounce. In particular, enabling
// one feed during the other's pending refresh must not load the new feed twice.
function useWidgetRead(enabled, read, accepts) {
  const replay = useReceiptRefresh(null, accepts, enabled)
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState(null)
  const refresh = useCallback(() => setAttempt(n => n + 1), [])
  useEffect(() => {
    if (!enabled) {
      setState(null)
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    read(signal).then(
      data => { if (!signal.aborted) setState({ data }) },
      () => { if (!signal.aborted) setState({ error: true }) },
    )
    return () => controller.abort()
  }, [enabled, read, replay, attempt])
  const retry = () => {
    setState({ retrying: true })
    refresh()
  }
  return { ...state, loading: !state || state.retrying === true, retry, refresh, setState }
}

// The garage, quick actions and both feeds rely on a successful vehicle list. Keep a single
// request and retry schedule while any of them needs it, regardless of order.
function useVehicles(needed, showGarage) {
  const [vehicles, setVehicles] = useState(null)
  const hasList = vehicles !== null
  const [error, setError] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const [attempt, setAttempt] = useState(0)
  // Feeds only need to know whether there are cars. Remember mileage changes
  // while they use the list, but only schedule a refresh for visible cards.
  const revision = useRef(0)
  const loadedRevision = useRef(0)
  useReceiptConfirmation(event => {
    if (mileageConfirmed(event)) revision.current++
  }, needed)
  const mileage = useReceiptRefresh(null, mileageConfirmed, showGarage)
  const canLoad = needed && (!hasList || showGarage)

  useEffect(() => {
    if (!needed) {
      setVehicles(null)
      setError(false)
      setRetrying(false)
      return
    }
    if (!canLoad || (hasList && loadedRevision.current === revision.current)) return
    const controller = new AbortController()
    const { signal } = controller
    let timer
    let failures = 0
    const load = async () => {
      const requestedRevision = revision.current
      try {
        const { data } = await vehicleApi.getAll(signal)
        if (signal.aborted) return
        if (!Array.isArray(data.vehicles)) throw new Error('Missing vehicle list')
        const garage = data.vehicles.filter(vehicle => !vehicle.archived)
        loadedRevision.current = requestedRevision
        setVehicles(current => {
          // Keep an in-progress drag or manual ordering when refreshing mileage.
          if (!current?.length) return garage
          const order = new Map(current.map((car, index) => [car.id, index]))
          return [...garage].sort((a, b) => (order.get(a.id) ?? current.length) - (order.get(b.id) ?? current.length))
        })
        setError(false)
      } catch (error) {
        if (signal.aborted) return
        console.error('Failed to fetch vehicles:', error)
        setError(true)
        // Six automatic retries at 2, 4, 8, 16, 30 and 30 seconds.
        if (failures < 6) timer = setTimeout(load, Math.min(30000, 2000 * 2 ** failures++))
      } finally {
        if (!signal.aborted) setRetrying(false)
      }
    }
    load()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [needed, canLoad, hasList, mileage, attempt])

  const retry = () => {
    // A scan can discover an archive or rename after a successful list read.
    // Discard that snapshot before enabling another shortcut.
    setVehicles(null)
    setRetrying(true)
    setAttempt(n => n + 1)
  }
  return { vehicles: vehicles ?? [], setVehicles, loading: !hasList && !error, error, retrying, retry }
}

export function useDashboardData({ garage, due_soon, recent_transactions, fleet_forecast = false }, needVehicles = false) {
  const fleet = useVehicles(garage || due_soon || recent_transactions || needVehicles, garage)
  const insurance = useWidgetRead(garage, loadInsuranceBadges, policyConfirmed)
  const recent = useWidgetRead(recent_transactions, loadRecent)
  const due = useWidgetRead(due_soon, loadDue)
  const forecast = useWidgetRead(fleet_forecast, loadForecast, forecastConfirmed)
  return { fleet, insurance, recent, due, forecast }
}
