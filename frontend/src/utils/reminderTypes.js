// The categories of the main Add Reminder form: the value stored as
// reminder_type, its label, its icon and the title offered for it. The list
// page reads the same icons, so a saved choice looks the same everywhere.
export const DEFAULT_REMINDER_TYPE = 'custom'
const DEFAULT_ICON = 'notifications'

export const GLOBAL_REMINDER_TYPES = [
  { value: 'service', labelKey: 'reminders.service', icon: 'build', defaultTitle: 'Scheduled Service' },
  { value: 'oil_change', labelKey: 'reminders.oilChange', icon: 'oil_barrel', defaultTitle: 'Oil Change' },
  { value: 'insurance', labelKey: 'reminders.insurance', icon: 'shield', defaultTitle: 'Insurance Renewal' },
  { value: 'road_tax', labelKey: 'reminders.roadTax', icon: 'receipt_long', defaultTitle: 'Road Tax' },
  { value: 'inspection', labelKey: 'reminders.inspection', icon: 'fact_check', defaultTitle: 'Vehicle Inspection' },
  { value: 'tire_rotation', labelKey: 'reminders.tireRotation', icon: 'tire_repair', defaultTitle: 'Tire Rotation' },
  { value: DEFAULT_REMINDER_TYPE, labelKey: 'reminders.custom', icon: DEFAULT_ICON, defaultTitle: '' },
]

const BY_VALUE = Object.fromEntries(GLOBAL_REMINDER_TYPES.map(type => [type.value, type]))

export function reminderTypeIcon(reminderType) {
  return BY_VALUE[reminderType]?.icon || DEFAULT_ICON
}

export function defaultReminderTitle(reminderType) {
  return BY_VALUE[reminderType]?.defaultTitle || ''
}

// The form keeps its choice in `type`; the API field is `reminder_type`.
export function reminderCreatePayload({ type, ...fields }) {
  return { ...fields, reminder_type: BY_VALUE[type] ? type : DEFAULT_REMINDER_TYPE }
}
