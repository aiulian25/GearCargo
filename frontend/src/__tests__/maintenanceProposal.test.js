import { expect, it } from 'vitest'
import { matchingWork, proposal, validPreview } from '../utils/maintenancePreview'

const snapshot = {
  today: '2026-03-01', vehicle_id: 12, revision: 4, distance_unit: 'km', current_mileage: 45000,
  components: [{ key: 'oil_change', interval: 10000, last_service: null }],
  work: [], work_truncated: false,
}
const draft = { date: '2024-01-31', months: '1', odometer: '40000', distance: '5000' }

it.each([
  ['2023-01-31', '1', '2023-02-28'],
  ['2024-01-31', '1', '2024-02-29'],
  ['2024-01-31', '2', '2024-03-31'],
  ['2024-02-29', '12', '2025-02-28'],
  ['2024-02-29', '48', '2028-02-29'],
  ['2024-12-31', '2', '2025-02-28'],
  ['2024-03-31', '1', '2024-04-30'],
  ['2026-03-01', '600', '2076-03-01'],
  ['1900-01-31', '1', '1900-02-28'],
])('adds %s plus %s calendar months from the original day', (date, months, expected) => {
  expect(proposal({ ...draft, date, months }, snapshot).dueDate).toBe(expected)
})

it.each([
  ['2023-02-29', '12'], ['2026-03-02', '1'], ['1899-12-31', '12'], ['', '1'],
  ['2024-01-31', ''], ['2024-01-31', '1.5'], ['2024-01-31', '-2'], ['2024-01-31', '0'],
  ['2026-03-01', '601'], ['2024-01-31', '9999999999999999'],
])('never rolls over a bad or incomplete date %s + %s or hides a valid threshold', (date, months) => {
  expect(proposal({ ...draft, date, months }, snapshot)).toMatchObject({ dueDate: null, dueMileage: 45000 })
})

it.each([
  ['', '5000'], ['500', ''], ['+1', '2'], ['21.5', '10'], ['123', '1e2'], ['1', '500001'],
  ['-1', '10000'], ['2147483647', '1'], ['9999999999999999', '1'], ['1', '0'],
])('rejects missing or unusable distances %s + %s without losing the date', (odometer, distance) => {
  expect(proposal({ ...draft, odometer, distance }, snapshot)).toMatchObject({ dueDate: '2024-02-29', dueMileage: null })
})

it('keeps a zero service odometer, the storage boundary and the vehicle unit', () => {
  expect(proposal({ ...draft, odometer: '0' }, { ...snapshot, distance_unit: 'miles' }).dueMileage).toBe(5000)
  expect(proposal({ ...draft, odometer: '2146983647', distance: '500000' }, snapshot).dueMileage).toBe(2147483647)
  expect(proposal(draft, { ...snapshot, distance_unit: null }).dueMileage).toBeNull()
})

it('matches only nonempty criteria and keeps a multiple match as a single record', () => {
  const work = [
    { id: 10, components: ['oil_change'], due_date: '2024-02-29', due_mileage: 45000 },
    { id: 11, components: [], due_date: null, due_mileage: 45000 },
    { id: 12, components: [], due_date: '2024-02-29', due_mileage: null },
    { id: 13, components: ['battery'], due_date: '2024-03-29', due_mileage: null },
  ]
  expect(matchingWork(work, 'oil_change', proposal(draft, snapshot)).map(row => row.id)).toEqual([10, 11, 12])
  expect(matchingWork(work, 'battery', { dueDate: null, dueMileage: null }).map(row => row.id)).toEqual([13])
})

it('checks the response scope and rejects mixed units, bad types and duplicate keys', () => {
  expect(validPreview(snapshot, '12')).toBe(true)
  for (const invalid of [
    { vehicle_id: 42 }, { revision: 0 }, { today: '2024-02-31' }, { distance_unit: 'mi' },
    { distance_unit: null }, { components: [...snapshot.components, ...snapshot.components] },
    { components: [{ ...snapshot.components[0], key: 'unknown' }] },
    { components: [{ ...snapshot.components[0], interval: '2000' }] },
    { work: [{}] }, { work_truncated: null },
  ]) expect(validPreview({ ...snapshot, ...invalid }, '12')).toBe(false)
})
