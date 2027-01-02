// FIX-066 and FIX-279: the expiring documents box in Settings, mounted with the API stood in.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { translations } from '../i18n/translations'

const texts = translations.en.settings
const answers = vi.hoisted(() => ({}))

vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 1, username: 'driver', is_admin: false }, updateUser: vi.fn(), refreshUser: vi.fn(), logout: vi.fn() }) }))
vi.mock('../contexts/ThemeContext', () => ({ useTheme: () => ({ theme: 'dark', setTheme: vi.fn(), themes: [] }) }))
vi.mock('../contexts/LanguageContext', () => {
  const t = (key, params = {}) => Object.entries(params).reduce((text, [name, value]) => text.replace(`{${name}}`, value),
    key.split('.').reduce((value, part) => value?.[part], translations.en) ?? key)
  const language = { language: 'en', setLanguage: vi.fn(), currency: 'GBP', languageNames: { en: { flag: 'GB', name: 'English' } }, supportedLanguages: ['en'], formatCurrency: value => String(value) }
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

const EXPIRING = { expired: [{ id: 5, filename: 'old-mot.pdf', vehicle_id: 1, expires_at: '2026-12-30' }],
  expiring_soon: [{ id: 6, filename: 'insurance.pdf', vehicle_id: 1, expires_at: '2027-01-07' },
    { id: 7, filename: 'loose.pdf', vehicle_id: null, expires_at: '2027-01-03' }],
  expired_count: 1, expiring_count: 2, total_count: 3 }
const NONE = { expired: [], expiring_soon: [], expired_count: 0, expiring_count: 0, total_count: 0 }

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  for (const key of Object.keys(answers)) delete answers[key]
  answers['authApi.getEmailSettings'] = async () => ({ data: { email_enabled_on_server: true } })
})
afterEach(() => { cleanup(); vi.restoreAllMocks() })

async function openSettings() {
  await act(async () => { render(<MemoryRouter><Settings /></MemoryRouter>) })
  await act(async () => {})
}

it('links each attached document to its file and labels the unattached one', async () => {
  answers['attachmentApi.getExpiring'] = async () => ({ data: EXPIRING })
  await openSettings()

  expect(screen.getByRole('link', { name: /old-mot\.pdf/ }).getAttribute('href')).toBe('/vehicles/1/search?open=5')
  expect(screen.getByRole('link', { name: /insurance\.pdf/ }).getAttribute('href')).toBe('/vehicles/1/search?open=6')
  expect(screen.queryByRole('link', { name: /loose\.pdf/ })).toBeNull()
  expect(screen.getByText(texts.documentUnassigned)).toBeTruthy()
})

it('says the check failed instead of an all-clear, and Retry shows the documents', async () => {
  answers['attachmentApi.getExpiring'] = async () => { throw new Error('503') }
  await openSettings()

  expect(screen.getByText(texts.expiringLoadFailed)).toBeTruthy()
  expect(screen.queryByText(texts.noExpiringDocuments)).toBeNull()

  answers['attachmentApi.getExpiring'] = async () => ({ data: EXPIRING })
  await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: translations.en.common.retry })[0]) })
  expect(screen.getByRole('link', { name: /old-mot\.pdf/ })).toBeTruthy()
  expect(screen.queryByText(texts.expiringLoadFailed)).toBeNull()
})

it('gives the all-clear only after a successful empty answer', async () => {
  const held = Promise.withResolvers()
  answers['attachmentApi.getExpiring'] = () => held.promise
  await openSettings()
  expect(screen.queryByText(texts.noExpiringDocuments)).toBeNull()

  await act(async () => held.resolve({ data: NONE }))
  expect(screen.getByText(texts.noExpiringDocuments)).toBeTruthy()
})

// FIX-158: the profile card is a real link, reachable by Tab and opened by Enter like any link.
it('makes the profile card a focusable link to the profile', async () => {
  answers['attachmentApi.getExpiring'] = async () => ({ data: NONE })
  await openSettings()

  const card = screen.getByRole('link', { name: /User/ })
  expect(card.getAttribute('href')).toBe('/settings/profile')
  card.focus()
  expect(document.activeElement).toBe(card)
})
