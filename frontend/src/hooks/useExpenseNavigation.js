import { readPrivateNavigationState } from '../utils/privateNavigation'
import { useCallback } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'

// Preserve a filtered expense view after an add/edit/save, including offline
// saves. Accept the same vehicle's expenses, timeline or workshop, or an owner-bound
// statement draft handoff. Dashboard shortcuts return Home on save or Close.
export default function useExpenseNavigation(vehicleId) {
  const navigate = useNavigate()
  const { state, search } = useLocation()
  const dashboard = state?.dashboardEntry === true && !search
  const base = `/vehicles/${vehicleId}`
  const workshop = state?.workshopReturnTo === `${base}/appointments`
  const statement = readPrivateNavigationState(state)?.reconciliationReturnTo
  const reconciliation = typeof statement === 'string' && /^\/reconciliation\?batch=[1-9]\d*$/.test(statement)
  const returnTo = reconciliation ? statement : workshop ? state.workshopReturnTo : state?.expenseReturnTo
  const valid = reconciliation || workshop || typeof returnTo === 'string' && ['expenses', 'timeline'].some(page =>
    returnTo === `${base}/${page}` || returnTo.startsWith(`${base}/${page}?`))
  return useCallback((target, options) => {
    const leaving = [base, `${base}/consumables`, `${base}/expenses`].includes(target)
    if (dashboard && (target === -1 || leaving)) return navigate('/', { ...options, replace: true })
    const destination = valid && leaving ? returnTo : target
    return options === undefined ? navigate(destination) : navigate(destination, options)
  }, [navigate, dashboard, valid, base, returnTo])
}
