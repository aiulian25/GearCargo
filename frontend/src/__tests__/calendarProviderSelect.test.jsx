// FIX-018: Google is not offered for calendar sync; a source saved under it is shown with what to do.
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import CalendarProviderSelect from '../components/settings/CalendarProviderSelect'
import { translations } from '../i18n/translations'

vi.mock('../contexts/LanguageContext', () => ({ useTranslation: () => ({
  t: key => key.split('.').reduce((value, part) => value?.[part], translations.en) || key,
}) }))

const PROVIDERS = [{ id: 'nextcloud', name: 'Nextcloud' }, { id: 'caldav', name: 'Generic CalDAV' }]
const en = translations.en.settings
const options = () => [...screen.getByRole('combobox').options].map(option => option.textContent)
afterEach(cleanup)

it('offers only the providers the server lists', () => {
  render(<CalendarProviderSelect providers={PROVIDERS} value="" onChange={() => {}} />)
  expect(options()).toEqual([en.selectProvider, 'Nextcloud', 'Generic CalDAV'])
  expect(screen.queryByRole('status')).toBeNull()
})

it('shows no notice for a supported provider and reports a change', () => {
  const onChange = vi.fn()
  render(<CalendarProviderSelect providers={PROVIDERS} value="nextcloud" onChange={onChange} />)
  expect(screen.queryByRole('status')).toBeNull()
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'caldav' } })
  expect(onChange).toHaveBeenCalledWith('caldav')
})

it('keeps a saved Google source visible, not selectable again, with what to do', () => {
  render(<CalendarProviderSelect providers={PROVIDERS} value="google" onChange={() => {}} />)
  const select = screen.getByRole('combobox')
  expect(select.value).toBe('google')
  expect(select.selectedOptions[0].textContent).toBe(en.calendarProviderRetired)
  expect(select.selectedOptions[0].disabled).toBe(true)
  expect(screen.getByRole('status').textContent).toBe(en.calendarProviderRetiredNotice)
})

it('has the strings in every language and no Google app-password guidance left', () => {
  for (const language of ['en', 'ro', 'es']) {
    const settings = translations[language].settings
    expect(settings.calendarProviderRetired).toBeTruthy()
    expect(settings.calendarProviderRetiredNotice).toBeTruthy()
    expect(settings.googleAppPassword).toBeUndefined()
    expect(settings.calendarSetupGuide.google).toBeUndefined()
    expect(settings.calendarSyncDesc).not.toMatch(/google/i)
  }
})
