// What a schedule save sends besides the external destinations, which the
// settings screen builds itself. The server still returns older fields
// (backup_type, cloud_enabled, cloud_provider) that nothing acts on; they are
// read-only and are not sent back.
export const SCHEDULE_FIELDS = [
  'enabled', 'frequency', 'day_of_week', 'day_of_month', 'hour', 'include_attachments',
  'encryption_enabled', 'retention_days', 'max_backups', 'notify_on_success', 'notify_on_failure',
]

export function supportedScheduleFields(schedule) {
  return Object.fromEntries(SCHEDULE_FIELDS.filter(field => field in schedule).map(field => [field, schedule[field]]))
}
