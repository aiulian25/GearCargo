import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { translations } from '../i18n/translations'
import ImportReview from '../components/settings/ImportReview'
import { ONE_OFF_DECISION, importErrorText, recurrenceDecision } from '../utils/importReview'
vi.mock('../contexts/LanguageContext', () => ({ useTranslation: () => ({
  t: key => key.split('.').reduce((value, part) => value?.[part], translations.en) || key,
}) }))
afterEach(cleanup)
it('separates repeats, suggestions and changed source records with explicit apply or cancel', () => {
  const onApply = vi.fn(), onCancel = vi.fn()
  render(<ImportReview preview={{ new_records: 2, exact_repeats: 3, possible_duplicates: 1, conflicts: 1,
    records: [{ kind: 'service_entries', archive_id: 2, source_id: '42', reason: 'source_changed', existing_id: 7 }],
  }} onApply={onApply} onCancel={onCancel} />)
  expect(screen.getByText('Exact source repeats')).toBeTruthy()
  expect(screen.getByText('Possible duplicates (advisory)')).toBeTruthy()
  expect(screen.getByText(/Source record changed/)).toBeTruthy()
  expect(onApply).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Keep existing and import new records' }))
  expect(onApply).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(onCancel).toHaveBeenCalledTimes(1)
})
it('cannot accept a unit conflict, including one outside the visible row limit', () => {
  render(<ImportReview preview={{ conflicts: 101, blocked: true, records_truncated: true, records: [] }} />)
  expect(screen.getByRole('alert').textContent).toContain('distance units differ')
  expect(screen.getByRole('button', { name: 'Keep existing and import new records' }).disabled).toBe(true)
})
it('cannot accept a vehicle that matches more than one existing vehicle (FIX-233)', () => {
  render(<ImportReview preview={{ conflicts: 1, blocked: true, vehicle_ambiguous: true, records: [
    { kind: 'vehicles', archive_id: 4, source_id: '4', reason: 'vehicle_link_ambiguous', existing_id: null }] }} />)
  expect(screen.getByRole('alert').textContent).toContain('matches more than one of your vehicles')
  expect(screen.getByText(/Matches more than one vehicle/)).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Keep existing and import new records' }).disabled).toBe(true)
})
it('says in which unit distances without a unit will be read (FIX-235)', () => {
  render(<ImportReview preview={{ new_records: 1, distance_units_assumed: ['km', 'miles'], records: [] }} />)
  expect(screen.getByRole('status').textContent).toContain("They will be read in each vehicle's own unit")
})
it('explains a row whose distances are in another unit than the vehicle (FIX-235)', () => {
  render(<ImportReview preview={{ error_count: 1, records: [], errors: [
    { row: 2, field: 'distance_unit', message_key: 'csv.distanceUnitMismatch', error: 'server text' }] }} />)
  expect(screen.getByText(/different unit from the vehicle's/)).toBeTruthy()
})
it('shows a refused row in the user language when the server sends a message key', () => {
  render(<ImportReview preview={{ error_count: 2, records: [], errors: [
    { row: 2, error: 'Server English', field: 'currency', message_key: 'validation.unsupportedCurrencyPrecision' },
    { row: 3, error: 'missing vehicle_id' },
  ] }} />)
  expect(screen.getByText(new RegExp(translations.en.validation.unsupportedCurrencyPrecision))).toBeTruthy()
  expect(screen.queryByText(/Server English/)).toBeNull()
  expect(screen.getByText(/missing vehicle_id/)).toBeTruthy()
})
it('localizes every review and result category', () => {
  for (const language of ['ro', 'es']) {
    expect(Object.keys(translations[language].backup.importReview).sort()).toEqual(Object.keys(translations.en.backup.importReview).sort())
  }
})
it('explains statement collisions even outside the visible row limit', () => {
  render(<ImportReview preview={{ conflicts: 101, blocked: true, statement_collision: true, records_truncated: true, records: [] }} />)
  expect(screen.getByRole('alert').textContent).toBe(translations.en.reconciliation.sourceCollision)
  expect(screen.getByRole('alert').textContent).not.toContain('distance units')
  expect(screen.getByRole('button', { name: 'Keep existing and import new records' }).disabled).toBe(true)
})
it('names repeat intervals that cannot be kept and sends the one-off decision only for them (FIX-002)', () => {
  const preview = { new_records: 2, records: [], unsupported_recurrence: { count: 2, intervals: ['TwoMonths', 'Weekly'] } }
  render(<ImportReview preview={preview} />)
  expect(screen.getByRole('status').textContent).toBe(translations.en.backup.importReview.unsupportedRecurrence)
  expect(recurrenceDecision(preview)).toEqual({ unsupported_recurrence: ONE_OFF_DECISION })
  cleanup()
  render(<ImportReview preview={{ new_records: 2, records: [] }} />)
  expect(screen.queryByRole('status')).toBeNull()
  expect(recurrenceDecision({ new_records: 2 })).toEqual({})
})
it('says when a policy has several documents and none was chosen (FIX-003)', () => {
  render(<ImportReview preview={{ new_records: 3, records: [], policy_documents_unlinked: 1 }} />)
  expect(screen.getByRole('status').textContent).toBe(translations.en.backup.importReview.policyDocumentsUnlinked)
  for (const language of ['en', 'ro', 'es']) {
    expect(translations[language].backup.warningTypes.policy_documents_unlinked).toBeTruthy()
  }
})
it('says a LubeLogger file had no vehicle, with the stranded record count when there is one (FIX-004)', () => {
  const t = (key, values) => `${key}${values ? `:${values.count}` : ''}`
  const refusal = { error: 'Server English', message_key: 'backup.lubelogNoVehicles', skipped_unmatched_records: 0 }
  expect(importErrorText(refusal, t)).toBe('backup.lubelogNoVehicles')
  expect(importErrorText({ ...refusal, skipped_unmatched_records: 4 }, t)).toBe('backup.lubelogNoVehiclesWithRecords:4')
  expect(importErrorText({ error: 'Another reason' }, t)).toBe('Another reason')
  expect(importErrorText(undefined, t)).toBeUndefined()
  for (const language of ['en', 'ro', 'es']) {
    expect(translations[language].backup.lubelogNoVehicles).toBeTruthy()
    expect(translations[language].backup.lubelogNoVehiclesWithRecords).toContain('{count}')
  }
})

it('says how many repeating reminders will be imported as single ones (FIX-027)', () => {
  render(<ImportReview preview={{ new_records: 4, records: [], reminder_repeats_not_imported: 3 }} />)
  expect(screen.getByRole('status').textContent).toBe(translations.en.backup.importReview.reminderRepeatsNotImported)
  cleanup()
  render(<ImportReview preview={{ new_records: 4, records: [] }} />)
  expect(screen.queryByRole('status')).toBeNull()
  for (const language of ['en', 'ro', 'es']) {
    expect(translations[language].backup.importReview.reminderRepeatsNotImported).toContain('{count}')
    expect(translations[language].backup.warningTypes.reminder_repeats_not_imported).toBeTruthy()
  }
})
