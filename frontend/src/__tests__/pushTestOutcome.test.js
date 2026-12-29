import { expect, it } from 'vitest'
import { translations } from '../i18n/translations'
import { PUSH_TEST_ACCEPTED, PUSH_TEST_NOT_ACCEPTED, PUSH_TEST_PARTIAL, pushTestMessageKey, pushTestResult } from '../utils/pushTest'

const text = (language, key) => key.split('.').reduce((value, part) => value?.[part], translations[language])

it.each([
  [{ outcome: 'accepted', sent: 1, failed: 0 }, PUSH_TEST_ACCEPTED, 1, 1],
  [{ outcome: 'partial', sent: 1, failed: 1 }, PUSH_TEST_PARTIAL, 1, 2],
  [{ outcome: 'none', sent: 0, failed: 1 }, PUSH_TEST_NOT_ACCEPTED, 0, 1],
])('reads the server outcome %j (FIX-012)', (data, outcome, sent, total) => {
  expect(pushTestResult(data)).toEqual({ outcome, sent, total })
})

it.each([
  [{ sent: 2, failed: 0 }, PUSH_TEST_ACCEPTED],
  [{ sent: 1, failed: 2 }, PUSH_TEST_PARTIAL],
  [{ sent: 0, failed: 1 }, PUSH_TEST_NOT_ACCEPTED],
])('works out the outcome from the counters of an older server %j', (data, outcome) => {
  expect(pushTestResult(data).outcome).toBe(outcome)
})

it('reads an answer with neither outcome nor counters as accepted, as before', () => {
  expect(pushTestResult({ message: 'Test notification sent' }).outcome).toBe(PUSH_TEST_ACCEPTED)
  expect(pushTestResult(undefined).outcome).toBe(PUSH_TEST_ACCEPTED)
})

it('has a different message for each outcome, in every language, and never says a device showed it', () => {
  const keys = [PUSH_TEST_ACCEPTED, PUSH_TEST_PARTIAL, PUSH_TEST_NOT_ACCEPTED].map(pushTestMessageKey)
  expect(new Set(keys).size).toBe(3)
  expect(pushTestMessageKey('something-new')).toBe('settings.testNotificationFailed')
  for (const language of ['en', 'ro', 'es']) {
    for (const key of [...keys, 'settings.testNotificationFailed']) expect(text(language, key)).toBeTruthy()
    expect(text(language, 'settings.testNotificationPartial')).toContain('{sent}')
    expect(text(language, 'settings.testNotificationPartial')).toContain('{total}')
  }
  expect(text('en', 'settings.testNotificationNotAccepted')).not.toMatch(/sent|delivered|displayed/i)
})
