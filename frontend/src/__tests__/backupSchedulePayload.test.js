import { expect, it } from 'vitest'
import { SCHEDULE_FIELDS, supportedScheduleFields } from '../utils/backupSchedule'

const loaded = {
  id: 4, enabled: true, frequency: 'monthly', day_of_week: 0, day_of_month: 15, hour: 3, include_attachments: true,
  encryption_enabled: false, has_backup_passphrase: false, retention_days: 90, max_backups: 10,
  notify_on_success: false, notify_on_failure: true, last_run_at: null, next_run_at: '2027-01-15T03:00:00',
  backup_type: 'incremental', cloud_enabled: true, cloud_provider: 'dropbox',
  external_enabled: true, external_url: 'https://nas.example.invalid/dav',
}

it('sends the supported schedule fields and never the retired or read-only ones (FIX-031)', () => {
  const payload = supportedScheduleFields(loaded)
  expect(Object.keys(payload).sort()).toEqual([...SCHEDULE_FIELDS].sort())
  for (const retired of ['backup_type', 'cloud_enabled', 'cloud_provider', 'id', 'next_run_at', 'last_run_at']) {
    expect(payload).not.toHaveProperty(retired)
  }
  expect(payload).toMatchObject({ frequency: 'monthly', day_of_month: 15, retention_days: 90, notify_on_failure: true })
})

it('leaves out a field the screen has not loaded instead of inventing a value', () => {
  expect(supportedScheduleFields({ enabled: false, hour: 3 })).toEqual({ enabled: false, hour: 3 })
})
