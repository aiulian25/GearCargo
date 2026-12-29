import { expect, it } from 'vitest'
import { translations } from '../i18n/translations'
import { DISCONNECT_ALL, DISCONNECT_SAVED, REMOVE_LOCALLY, removalPlan } from '../utils/calendarSources'

const first = { id: 'home', name: 'Home', url: 'https://dav.example.invalid/home' }
const second = { id: 'work', name: 'Work', url: 'https://dav.example.invalid/work' }

it('removes one of two calendars on screen, to be saved with the rest (FIX-017)', () => {
  expect(removalPlan([first, second], 'work', ['home', 'work'])).toEqual({ kind: REMOVE_LOCALLY, sources: [first] })
})

it('treats the last stored calendar as a disconnect of its own', () => {
  expect(removalPlan([first], 'home', ['home'])).toEqual({ kind: DISCONNECT_SAVED })
  // Two were stored, one was removed on screen and not saved yet: the next removal still empties the server.
  expect(removalPlan([first], 'home', ['home', 'work'])).toEqual({ kind: DISCONNECT_SAVED })
})

it('drops a source that was only started and never saved without asking the server', () => {
  const draft = { id: 'calendar_source_1', name: 'Calendar Source 1', url: '' }
  expect(removalPlan([draft], 'calendar_source_1', [])).toEqual({ kind: REMOVE_LOCALLY, sources: [] })
})

it('leaves the list alone for an id it does not hold', () => {
  expect(removalPlan([first], 'unknown', ['home'])).toEqual({ kind: REMOVE_LOCALLY, sources: [first] })
})

it('disconnects by saving no source with sync switched off', () => {
  expect(DISCONNECT_ALL).toEqual({ enabled: false, sources: [] })
})

it('asks before disconnecting and says remote events stay, in every language', () => {
  for (const language of ['en', 'ro', 'es']) {
    expect(translations[language].settings.disconnectLastCalendarConfirm).toBeTruthy()
    expect(translations[language].settings.calendarDisconnected).toBeTruthy()
  }
  expect(translations.en.settings.disconnectLastCalendarConfirm).toMatch(/stay there/)
})
