// Shared by the page client and the service worker, so the worker's periodic
// refresh writes the exact cache keys the Reminders page reads when offline.
const API_PREFIX = '/api'
const FIRST_PAGE = 1

export const INITIAL_REMINDER_FILTER = 'upcoming'
export const REMINDER_STATS_PATH = '/reminders/stats'

export function reminderListPath({ vehicleId, status, page = FIRST_PAGE } = {}) {
  const params = new URLSearchParams({ page })
  if (vehicleId) params.append('vehicle_id', vehicleId)
  if (status) params.append('status', status)
  return `/reminders?${params}`
}

// What the Reminders page requests when it opens: its first list and its counters.
export const OFFLINE_REMINDER_PATHS = [
  reminderListPath({ status: INITIAL_REMINDER_FILTER }),
  REMINDER_STATS_PATH,
].map(path => API_PREFIX + path)
