import { addCalendarYears, calendarDate, parseCalendarDate } from './dateFormat'

// Retain the order shown on the health screen.
export const componentOrder = ['oil_change', 'brake_pads', 'tires', 'air_filter', 'battery', 'timing_belt',
  'brake_fluid', 'cabin_filter', 'coolant', 'spark_plugs', 'transmission_fluid']

const MAX_ODOMETER = 2147483647
const positiveId = n => Number.isSafeInteger(n) && n > 0
const reading = n => Number.isInteger(n) && n >= 0 && n <= MAX_ODOMETER
const knownPart = key => componentOrder.includes(key)

// Never interpret an incompatible or incomplete read as a clear schedule.
export function validPreview(data, id) {
  if (data?.vehicle_id !== Number(id) || !positiveId(data.revision) || !parseCalendarDate(data.today) ||
      ![null, 'km', 'miles'].includes(data.distance_unit) || !Array.isArray(data.components) ||
      !Array.isArray(data.work) || typeof data.work_truncated !== 'boolean') return false
  const optionalReading = n => n === null || (data.distance_unit !== null && reading(n))
  if (!optionalReading(data.current_mileage)) return false
  const seen = new Set()
  for (const item of data.components) {
    if (!knownPart(item?.key) || seen.has(item.key)) return false
    seen.add(item.key)
    if (item.interval !== null && (!data.distance_unit || !positiveId(item.interval) || item.interval > 500000)) return false
    const last = item.last_service
    if (last !== null && (!positiveId(last?.id) || typeof last.title !== 'string' ||
        !parseCalendarDate(last.date) || last.date > data.today || !optionalReading(last.odometer))) return false
  }
  return data.work.every(row => positiveId(row?.id) && ['service', 'next_due', 'reminder'].includes(row.kind) &&
    (row.source_service_id === null || positiveId(row.source_service_id)) && typeof row.title === 'string' &&
    Array.isArray(row.components) && row.components.every(knownPart) && optionalReading(row.due_mileage) &&
    (row.due_date === null || parseCalendarDate(row.due_date)) &&
    (!data.distance_unit || row.due_date !== null || row.due_mileage !== null))
}

function validPreferences(item) {
  return typeof item?.notify_push === 'boolean' && typeof item.notify_email === 'boolean' &&
    Number.isInteger(item.notify_days_before) && item.notify_days_before >= 0 && item.notify_days_before <= 365
}

function validIntervals(basis) {
  return (basis?.months === null || (positiveId(basis?.months) && basis.months <= 600)) &&
    (basis.distance === null || (positiveId(basis.distance) && basis.distance <= 500000)) &&
    (basis.months !== null || basis.distance !== null)
}

// Old responses remain usable as calculators. Never turn a missing revision
// or incomplete schedule into permission to create a second reminder.
export function canSchedule(snapshot, component) {
  const { last_service, scheduled, closed, preferences } = component
  if (snapshot.maintenance_version !== 1 || typeof closed !== 'boolean' ||
      (last_service && !positiveId(last_service.revision)) ||
      (preferences && (!validPreferences(preferences) || !validIntervals(preferences)))) return false
  if (scheduled === null) return true
  return positiveId(scheduled?.id) && positiveId(scheduled.revision) && typeof scheduled.title === 'string' &&
    typeof scheduled.manual === 'boolean' && validPreferences(scheduled) && validIntervals(scheduled.basis) &&
    scheduled.basis.manual === scheduled.manual &&
    (scheduled.basis.date === null || !!parseCalendarDate(scheduled.basis.date)) &&
    (scheduled.basis.odometer === null || reading(scheduled.basis.odometer)) &&
    (scheduled.service_id === null || positiveId(scheduled.service_id)) &&
    (scheduled.due_date === null || !!parseCalendarDate(scheduled.due_date)) &&
    (scheduled.due_mileage === null || reading(scheduled.due_mileage)) &&
    (scheduled.due_date !== null || scheduled.due_mileage !== null)
}

export function initialProposal(component) {
  const { last_service: last, scheduled, preferences } = component
  const options = scheduled ?? preferences
  // Only carry starting points from this very occurrence. Reusing a closed
  // occurrence's odometer would quietly erase the need for a new reading.
  const basis = scheduled?.service_id === (last?.id ?? null) ? scheduled.basis : null
  return {
    date: basis?.date ?? last?.date ?? '',
    odometer: String(basis?.odometer ?? last?.odometer ?? ''),
    months: String(basis?.months ?? preferences?.months ?? ''),
    // A date-only choice must stay date-only when reopening, including
    // when the vehicle has a confirmed distance on file for this item.
    distance: basis?.distance === null ? '' : String(component.interval ?? basis?.distance ?? preferences?.distance ?? ''),
    email: options?.notify_email ?? true,
    push: options?.notify_push ?? true,
    days: String(options?.notify_days_before ?? 7),
  }
}

const optionalNumber = value => value === '' ? null : Number(value)

export function scheduleRequest(snapshot, component, draft, title) {
  const { scheduled, last_service: last } = component
  const distance = snapshot.distance_unit !== null
  return {
    vehicle_id: snapshot.vehicle_id, vehicle_revision: snapshot.revision,
    component: component.key, title: scheduled?.title ?? title,
    service_id: last?.id ?? null, service_revision: last?.revision ?? null,
    reminder_id: scheduled?.id ?? null, reminder_revision: scheduled?.revision ?? null,
    date: draft.date || null, months: optionalNumber(draft.months),
    odometer: distance ? optionalNumber(draft.odometer) : null,
    distance: distance ? optionalNumber(draft.distance) : null,
    notify_push: draft.push, notify_email: draft.email,
    notify_days_before: draft.months ? Number(draft.days) : scheduled?.notify_days_before ?? component.preferences?.notify_days_before ?? 7,
  }
}

// Use the original day, even after the user changes a shorter interval to
// a longer one. The backend permits due dates up to 50 years from today.
function advanceMonths({ year, month, day }, months) {
  const target = month - 1 + months
  const lastDay = Number(calendarDate(year, target + 1, 0).slice(8))
  return calendarDate(year, target, Math.min(day, lastDay))
}

function integer(text, min, max) {
  return /^\d+$/.test(text) && Number(text) >= min && Number(text) <= max
}

// The two triggers are independent. A missing mileage must never invalidate
// a date, nor can a current reading substitute for the last service reading.
export function proposal({ date, months, odometer, distance }, { today, distance_unit }) {
  const errors = {}
  let dueDate = null
  let dueMileage = null
  const start = parseCalendarDate(date)
  if (date && (!start || date < '1900-01-01' || date > today)) errors.date = 'invalidDate'
  if (months) {
    if (!date) errors.date = 'needDate'
    if (!integer(months, 1, 600)) errors.months = 'invalidMonths'
    if (!errors.date && !errors.months) {
      const candidate = advanceMonths(start, Number(months))
      if (candidate > addCalendarYears(today, 50)) errors.months = 'dateLimit'
      else dueDate = candidate
    }
  }

  if (distance_unit) {
    if (odometer && !integer(odometer, 0, MAX_ODOMETER)) errors.odometer = 'invalidOdometer'
    if (distance) {
      if (!odometer) errors.odometer = 'needOdometer'
      if (!integer(distance, 1, 500000)) errors.distance = 'invalidDistance'
      if (!errors.odometer && !errors.distance) {
        const candidate = Number(odometer) + Number(distance)
        if (!reading(candidate)) errors.distance = 'distanceLimit'
        else dueMileage = candidate
      }
    }
  }
  return { dueDate, dueMileage, errors }
}

// A shared due date alone does not establish identity. Report the reasons
// to the user, and show each obligation once even if all three match.
export function matchingWork(work, key, { dueDate, dueMileage }) {
  const matches = []
  for (const row of work) {
    const reasons = []
    if (row.components.includes(key)) reasons.push('samePart')
    if (dueDate !== null && row.due_date === dueDate) reasons.push('sameDate')
    if (dueMileage !== null && row.due_mileage === dueMileage) reasons.push('sameMileage')
    if (reasons.length) matches.push({ ...row, reasons })
  }
  return matches
}
