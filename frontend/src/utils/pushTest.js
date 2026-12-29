// How a push test ended, from the server's answer. The strongest thing it can
// say is that the push services accepted the message, not that a device showed it.
export const PUSH_TEST_ACCEPTED = 'accepted'
export const PUSH_TEST_PARTIAL = 'partial'
export const PUSH_TEST_NOT_ACCEPTED = 'none'

const count = value => (Number.isSafeInteger(value) && value > 0 ? value : 0)

// An older server sends only the counters; one that sends neither is read as accepted, as before.
export function pushTestResult(data) {
  const sent = count(data?.sent)
  const failed = count(data?.failed)
  const counted = sent + failed > 0
  const fromCounters = sent === 0 ? PUSH_TEST_NOT_ACCEPTED : failed ? PUSH_TEST_PARTIAL : PUSH_TEST_ACCEPTED
  return { outcome: data?.outcome || (counted ? fromCounters : PUSH_TEST_ACCEPTED), sent, total: sent + failed }
}

const MESSAGE_KEYS = {
  [PUSH_TEST_ACCEPTED]: 'settings.testNotificationSent',
  [PUSH_TEST_PARTIAL]: 'settings.testNotificationPartial',
  [PUSH_TEST_NOT_ACCEPTED]: 'settings.testNotificationNotAccepted',
}

export function pushTestMessageKey(outcome) {
  return MESSAGE_KEYS[outcome] || 'settings.testNotificationFailed'
}
