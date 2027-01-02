// FIX-270 and FIX-271: report share links in Settings, mounted with the API stood in.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { translations } from '../i18n/translations'

const texts = translations.en.reportShare
const answers = vi.hoisted(() => ({}))

vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 1, username: 'driver', is_admin: false }, updateUser: vi.fn(), refreshUser: vi.fn(), logout: vi.fn() }) }))
vi.mock('../contexts/ThemeContext', () => ({ useTheme: () => ({ theme: 'dark', setTheme: vi.fn(), themes: [] }) }))
vi.mock('../contexts/LanguageContext', () => {
  const t = (key, params = {}) => Object.entries(params).reduce((text, [name, value]) => text.replace(`{${name}}`, value),
    key.split('.').reduce((value, part) => value?.[part], translations.en) ?? key)
  const language = { language: 'en', setLanguage: vi.fn(), currency: { code: 'RON', symbol: 'lei' }, languageNames: { en: { flag: 'GB', name: 'English' } }, supportedLanguages: ['en'], formatCurrency: value => String(value) }
  return { useTranslation: () => ({ t, language: 'en' }), useLanguage: () => language, useCurrency: () => ({ formatCurrency: value => String(value) }) }
})
vi.mock('../components/ui/ConfirmDialog', () => ({ useConfirm: () => vi.fn(async () => true) }))
vi.mock('../hooks/useDateFormat', () => ({ useDateFormat: () => ({ formatDate: value => value, formatDateTime: value => `at ${value}` }) }))
vi.mock('../hooks/usePushNotifications', () => ({ usePushNotifications: () => ({ isSupported: false }) }))
for (const component of ['../components/settings/CalendarSyncStatus', '../components/settings/SubscriptionReminders', '../components/settings/CalendarProviderSelect',
  '../components/admin/UserManagement', '../components/admin/SystemLogs', '../components/admin/MaintenanceCleanup', '../components/admin/SecurityBlocking',
  '../components/settings/TwoFactorSetup', '../components/settings/PasskeySettings', '../components/settings/BackupSettings', '../components/settings/ReportChargingSummary',
  '../components/settings/ReportSharePreview', '../components/settings/IntegrationSettings', '../components/settings/PrivacyPolicy', '../components/settings/TermsOfService',
  '../components/PWA/SyncIndicator', '../components/PWA/PushPrimingModal']) {
  vi.doMock(component, () => ({ default: () => null }))
}
vi.mock('../services/api', () => {
  const answering = name => new Proxy({}, { get: (_target, method) => vi.fn(async (...arguments_) => {
    const answer = answers[`${name}.${String(method)}`]
    return answer ? answer(...arguments_) : { data: {} }
  }) })
  const names = ['backupApi', 'vehicleApi', 'authApi', 'calendarApi', 'reportsApi', 'attachmentApi', 'pushApi']
  return { default: answering('api'), ...Object.fromEntries(names.map(name => [name, answering(name)])) }
})

const { default: Settings } = await import('../pages/settings/Settings')

const LINKS = [{ id: 1, status: 'active', token_prefix: 'aaaa', access_count: 0 }, { id: 2, status: 'active', token_prefix: 'bbbb', access_count: 3 }]
const PERIODS = { periods: [{ id: 'month', name: 'Month' }, { id: 'year', name: 'Year' }], years: [2026], months: [6], current_year: 2026, current_month: 6 }

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  for (const key of Object.keys(answers)) delete answers[key]
  answers['authApi.getEmailSettings'] = async () => ({ data: { email_enabled_on_server: true } })
  answers['vehicleApi.getAll'] = async () => ({ data: { vehicles: [{ id: 4, name: 'Van' }] } })
  answers['reportsApi.getPeriods'] = async () => ({ data: PERIODS })
  answers['reportsApi.listShares'] = async () => ({ data: { shares: LINKS } })
  answers['reportsApi.preview'] = async () => ({ data: { period_label: 'June 2026', vehicles: [{ id: 4 }] } })
})
afterEach(() => { cleanup(); vi.restoreAllMocks() })

async function openReports() {
  await act(async () => { render(<MemoryRouter><Settings /></MemoryRouter>) })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: new RegExp(translations.en.settings.reports) })) })
  await act(async () => {})
}
const revokeButtons = () => screen.queryAllByRole('button', { name: texts.revoke })

it('keeps the links and their Revoke buttons when no vehicle is active, and revokes from there', async () => {
  answers['vehicleApi.getAll'] = async () => ({ data: { vehicles: [] } })
  const revoked = vi.fn(async () => ({ data: {} }))
  answers['reportsApi.revokeShare'] = revoked
  await openReports()

  expect(revokeButtons()).toHaveLength(2)

  answers['reportsApi.listShares'] = async () => ({ data: { shares: [{ ...LINKS[0], status: 'revoked' }, LINKS[1]] } })
  await act(async () => { fireEvent.click(revokeButtons()[0]) })
  expect(revoked).toHaveBeenCalledWith(1)
  expect(revokeButtons()).toHaveLength(1)
})

it('keeps the links when the vehicles or periods could not be read', async () => {
  answers['reportsApi.getPeriods'] = async () => { throw new Error('unavailable') }
  await openReports()

  expect(revokeButtons()).toHaveLength(2)
})

it('says the links could not be read, and Retry shows them', async () => {
  answers['reportsApi.listShares'] = async () => { throw new Error('unavailable') }
  await openReports()
  expect(screen.getByText(texts.listFailed)).toBeTruthy()
  expect(revokeButtons()).toHaveLength(0)

  answers['reportsApi.listShares'] = async () => ({ data: { shares: LINKS } })
  await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: translations.en.common.retry }).at(-1)) })
  expect(revokeButtons()).toHaveLength(2)
  expect(screen.queryByText(texts.listFailed)).toBeNull()
})

it('keeps a created link and its period when the selection changes before the answer', async () => {
  const held = Promise.withResolvers()
  const created = vi.fn(() => held.promise)
  answers['reportsApi.createShare'] = created
  await openReports()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: translations.en.settings.previewReport })) })

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: texts.createButton })) })
  await act(async () => { fireEvent.change(screen.getByLabelText(translations.en.settings.reportPeriod), { target: { value: 'year' } }) })
  await act(async () => held.resolve({ data: { id: 3, url: 'https://example.invalid/r/secret' } }))

  expect(created).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('textbox', { name: texts.title }).value).toBe('https://example.invalid/r/secret')
  expect(screen.getByText(/June 2026/)).toBeTruthy()

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: texts.dismiss })) })
  expect(screen.queryByRole('textbox', { name: texts.title })).toBeNull()
})

// FIX-273: months that have not started are not offered.
it('offers only the months of this year that have started, and every month of an earlier year', async () => {
  const names = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
  answers['reportsApi.getPeriods'] = async () => ({ data: { periods: [{ id: 'custom', name: 'Custom Month' }],
    years: [2026, 2025], months: names.map((name, index) => ({ id: index + 1, name })), current_year: 2026, current_month: 3 } })
  await openReports()
  await act(async () => { fireEvent.change(screen.getByLabelText(translations.en.settings.reportPeriod), { target: { value: 'custom' } }) })
  const monthOptions = () => [...document.querySelectorAll('#report-month option')].map(option => Number(option.value))

  expect(monthOptions()).toEqual([1, 2, 3])

  await act(async () => { fireEvent.change(document.querySelector('#report-year'), { target: { value: '2025' } }) })
  expect(monthOptions()).toHaveLength(12)
})

// FIX-281: a request sends only the date fields its period uses, whatever was chosen before.
it('sends the month only for a custom month and the year only for a year or a custom month', async () => {
  const sent = []
  answers['reportsApi.getPeriods'] = async () => ({ data: { periods: [
    { id: 'custom', name: 'Custom Month' }, { id: 'last_month', name: 'Last Month' }, { id: 'year', name: 'Full Year' }],
  years: [2026, 2025], months: [{ id: 4, name: 'April' }], current_year: 2026, current_month: 12 } })
  answers['reportsApi.preview'] = async body => { sent.push(body); return { data: { period_label: 'Preview', vehicles: [{ id: 4 }] } } }
  await openReports()
  const choose = async value => {
    await act(async () => { fireEvent.change(screen.getByLabelText(translations.en.settings.reportPeriod), { target: { value } }) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: new RegExp(translations.en.settings.previewReport) })) })
  }

  await choose('custom')
  await choose('last_month')
  await choose('year')

  const byPeriod = Object.fromEntries(sent.map(body => [body.period, body]))
  expect(Object.keys(byPeriod.custom).sort()).toEqual(['month', 'period', 'vehicle_ids', 'year'])
  expect(Object.keys(byPeriod.last_month).sort()).toEqual(['period', 'vehicle_ids'])
  expect(Object.keys(byPeriod.year).sort()).toEqual(['period', 'vehicle_ids', 'year'])
})


// FIX-156: the currency row shows the symbol the shared formatter gives, never another currency's.
it('shows the saved currency with its own symbol', async () => {
  await openReports()
  expect(screen.getByText('lei')).toBeTruthy()
  expect(screen.getByText('RON (lei)')).toBeTruthy()
  expect(screen.queryByText('₽')).toBeNull()
})
