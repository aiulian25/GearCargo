import { reminderPath } from './reminderRoutes'

// Where selecting one record leads. Expenses, policies, reminders and to-dos
// number their rows independently, so a link always carries the kind with the
// number. The timeline resolves `type` + `focus` on the server, wherever the
// record sits in the history.
const TIMELINE_KINDS = ['fuel', 'charging', 'service', 'repair', 'tax', 'parking', 'consumable', 'insurance', 'todo']
const NO_VEHICLE_PATH = '/vehicles'
const REMINDERS_PATH = '/reminders'

const positiveInteger = value => (/^[1-9]\d*$/.test(String(value)) ? Number(value) : null)

export function timelineRecordPath(vehicleId, kind, id) {
  return `/vehicles/${vehicleId}/timeline?type=${kind}&focus=${id}`
}

export function recordPath({ kind, id, vehicleId }) {
  const record = positiveInteger(id)
  if (kind === 'reminder') return (record && reminderPath(record)) || REMINDERS_PATH
  if (!positiveInteger(vehicleId)) return NO_VEHICLE_PATH
  if (kind === 'appointment') return `/vehicles/${vehicleId}/appointments`
  if (record && TIMELINE_KINDS.includes(kind)) return timelineRecordPath(vehicleId, kind, record)
  return `/vehicles/${vehicleId}/timeline`
}

// Calendar events are named "<kind>-<number>", or "insurance-start-<number>" and
// "insurance-end-<number>" for the two dates of one policy.
export function calendarRecordId(eventId) {
  return positiveInteger(String(eventId ?? '').split('-').pop())
}

/** Where an attached document opens: its vehicle's documents, with that file open. Null for an unattached one. */
export function documentPath({ id, vehicle_id: vehicleId }) {
  return vehicleId ? `/vehicles/${vehicleId}/search?open=${id}` : null
}
