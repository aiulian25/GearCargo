// The server stops a LubeLogger import that holds repeating taxes it cannot
// schedule until the owner, having seen them in the preview, accepts one-off payments.
export const ONE_OFF_DECISION = 'one_off'

export function recurrenceDecision(preview) {
  return preview?.unsupported_recurrence ? { unsupported_recurrence: ONE_OFF_DECISION } : {}
}

const NO_VEHICLES_KEY = 'backup.lubelogNoVehicles'
const NO_VEHICLES_WITH_RECORDS_KEY = 'backup.lubelogNoVehiclesWithRecords'

// The server's reason in the reader's language. A file with records but no
// vehicle also says how many records had nowhere to go.
export function importErrorText(data, t) {
  if (data?.message_key !== NO_VEHICLES_KEY) return data?.error
  const count = data.skipped_unmatched_records || 0
  return count > 0 ? t(NO_VEHICLES_WITH_RECORDS_KEY, { count }) : t(NO_VEHICLES_KEY)
}
