// The email section of Settings, mounted with the account API stood in.
// FIX-138 consent history, FIX-144 unconfirmed settings, FIX-139 edits settled per field.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { translations } from '../i18n/translations'

const texts = translations.en.settings
const history = vi.hoisted(() => ({ answer: null }))
const account = vi.hoisted(() => ({ settings: null, update: null }))
const CONFIRMED = { email_enabled_on_server: true, notifications_enabled: true, alerts_paused: false, has_notification_email: true,
  notification_email: 'alerts@example.invalid', notification_email_verified: true, email_tax_alerts: true, email_insurance_alerts: true,
  email_service_alerts: true, email_reminder_alerts: true, daily_alerts_enabled: true, monthly_report_enabled: true, alert_days_before: 14 }

vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 1, username: 'driver', is_admin: false }, updateUser: vi.fn(), refreshUser: vi.fn(), logout: vi.fn() }) }))
vi.mock('../contexts/ThemeContext', () => ({ useTheme: () => ({ theme: 'dark', setTheme: vi.fn(), themes: [] }) }))
vi.mock('../contexts/LanguageContext', () => {
  const t = key => key.split('.').reduce((value, part) => value?.[part], translations.en) ?? key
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
    if (name === 'authApi' && method === 'getConsentHistory') return history.answer()
    if (name === 'authApi' && method === 'getEmailSettings') return account.settings()
    if (name === 'authApi' && method === 'updateProfile') return account.update(...arguments_)
    return { data: {} }
  }) })
  const names = ['backupApi', 'vehicleApi', 'authApi', 'calendarApi', 'reportsApi', 'attachmentApi', 'pushApi']
  return { default: answering('api'), ...Object.fromEntries(names.map(name => [name, answering(name)])) }
})

const { default: Settings } = await import('../pages/settings/Settings')

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  account.settings = async () => ({ data: { ...CONFIRMED } })
  account.update = async () => ({ data: {} })
})
afterEach(() => { cleanup(); vi.restoreAllMocks() })

async function openHistory() {
  await act(async () => { render(<MemoryRouter><Settings /></MemoryRouter>) })
  await act(async () => {})
  await act(async () => { fireEvent.click(screen.getByText(texts.emailNotificationsDesc)) })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: texts.notifEmailShowHistory })) })
}

it('lists the entries under the key the server sends, newest first, with translated actions', async () => {
  history.answer = async () => ({ data: { consent_history: [
    { action: 'revoke', created_at: '2026-12-03' }, { action: 'verify', created_at: '2026-12-02' }, { action: 'grant', created_at: '2026-12-01' },
  ] } })

  await openHistory()

  for (const label of [texts.consentAction.revoke, texts.consentAction.verify, texts.consentAction.grant]) expect(screen.getByText(label)).toBeTruthy()
  expect(screen.getAllByText(/^at 2026-12-0/).map(node => node.textContent)).toEqual(['at 2026-12-03', 'at 2026-12-02', 'at 2026-12-01'])
  expect(screen.queryByText(texts.notifEmailNoHistory)).toBeNull()
})

it('says the history is empty only when the server says so', async () => {
  history.answer = async () => ({ data: { consent_history: [] } })

  await openHistory()

  expect(screen.getByText(texts.notifEmailNoHistory)).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
})

it('reports a failed read with a retry that loads the history', async () => {
  history.answer = async () => { throw new Error('offline') }
  await openHistory()
  expect(screen.getByRole('alert').textContent).toContain(texts.consentHistoryFailed)
  expect(screen.queryByText(texts.notifEmailNoHistory)).toBeNull()

  history.answer = async () => ({ data: { consent_history: [{ action: 'grant', created_at: '2026-12-01' }] } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: translations.en.common.retry })) })

  expect(screen.getByText(texts.consentAction.grant)).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
})

// FIX-144: nothing is shown as the account's choice until the server has said what it is.
const pauseSwitch = () => screen.queryByRole('switch', { name: texts.pauseAlerts }) || screen.queryByRole('checkbox', { name: texts.pauseAlerts })

async function mount() {
  await act(async () => { render(<MemoryRouter><Settings /></MemoryRouter>) })
  await act(async () => {})
}

it('shows that the settings are loading, and no switch, while the read is pending', async () => {
  const held = Promise.withResolvers()
  account.settings = () => held.promise
  await mount()

  expect(screen.getAllByText(texts.emailSettingsLoading).length).toBeGreaterThan(0)
  expect(pauseSwitch()).toBeNull()
  expect(screen.queryByText(texts.emailNotConfigured)).toBeNull()

  await act(async () => held.resolve({ data: { ...CONFIRMED, alerts_paused: true } }))
  expect(pauseSwitch().checked).toBe(true)
})

it('reports a failed read instead of an unconfigured server, and Retry brings the paused account back', async () => {
  account.settings = async () => { throw Object.assign(new Error('unavailable'), { response: { status: 503 } }) }
  await mount()

  expect(screen.getAllByRole('alert')[0].textContent).toContain(texts.emailSettingsUnavailable)
  expect(screen.queryByText(texts.emailNotConfigured)).toBeNull()
  expect(pauseSwitch()).toBeNull()

  account.settings = async () => ({ data: { ...CONFIRMED, alerts_paused: true } })
  await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: translations.en.common.retry })[0]) })
  expect(pauseSwitch().checked).toBe(true)
  expect(screen.queryByText(texts.emailSettingsUnavailable)).toBeNull()
})

it('says mail is not configured only when the server says so', async () => {
  account.settings = async () => ({ data: { ...CONFIRMED, email_enabled_on_server: false } })
  await mount()

  expect(screen.getByText(texts.emailNotConfigured)).toBeTruthy()
})

// FIX-139: each edited switch is settled by its own answer.
const taxSwitch = () => screen.getByRole('checkbox', { name: texts.taxAlerts })
const serviceUnavailable = () => Object.assign(new Error('unavailable'), { response: { status: 503, data: {} } })

function heldUpdates() {
  const pending = []
  account.update = changes => {
    const answer = Promise.withResolvers()
    pending.push({ changes, ...answer })
    return answer.promise
  }
  return pending
}

async function openEmailSection() {
  await mount()
  await act(async () => { fireEvent.click(screen.getByText(texts.emailNotificationsDesc)) })
}

it.each([
  ['the pause is saved before the tax change fails', [1, 0]],
  ['the tax change fails before the pause is saved', [0, 1]],
])('keeps a saved pause when a tax change fails, whichever answers first: %s', async (_order, answerOrder) => {
  const pending = heldUpdates()
  await openEmailSection()

  await act(async () => { fireEvent.click(taxSwitch()) })
  await act(async () => { fireEvent.click(pauseSwitch()) })
  expect(pending.map(request => request.changes)).toEqual([{ email_tax_alerts: false }, { alerts_paused: true }])

  for (const index of answerOrder) {
    await act(async () => (index === 0 ? pending[0].reject(serviceUnavailable()) : pending[1].resolve({ data: {} })))
  }

  expect(taxSwitch().checked).toBe(true)
  expect(pauseSwitch().checked).toBe(true)
})

it('lets the newest edit of a switch decide what it shows', async () => {
  const pending = heldUpdates()
  await openEmailSection()

  await act(async () => { fireEvent.click(taxSwitch()) })
  await act(async () => { fireEvent.click(taxSwitch()) })
  await act(async () => pending[1].resolve({ data: {} }))
  await act(async () => pending[0].reject(serviceUnavailable()))

  expect(taxSwitch().checked).toBe(true)
})

it('reads the settings again when a change got no answer at all', async () => {
  const pending = heldUpdates()
  await openEmailSection()
  account.settings = async () => ({ data: { ...CONFIRMED, email_tax_alerts: false } })

  await act(async () => { fireEvent.click(taxSwitch()) })
  await act(async () => pending[0].reject(new Error('connection lost')))
  await act(async () => {})

  expect(taxSwitch().checked).toBe(false)
})

// FIX-140: the interval selector shows the saved interval, presets or not, and saving another field leaves it.
it.each([1, 7, 14, 21, 30, 365])('shows a saved alert interval of %i days and keeps it through another save', async days => {
  account.settings = async () => ({ data: { ...CONFIRMED, alert_days_before: days } })
  const sent = []
  account.update = async changes => { sent.push(changes); return { data: {} } }
  await openEmailSection()
  const interval = screen.getByLabelText(texts.alertDaysBefore)
  expect(interval.value).toBe(String(days))
  expect(interval.selectedOptions[0].textContent).toBe(`${days} ${translations.en.common.days}`)
  expect([...interval.options].map(option => Number(option.value))).toEqual([...new Set([7, 14, 30, days])].sort((a, b) => a - b))

  await act(async () => { fireEvent.click(taxSwitch()) })

  expect(sent).toEqual([{ email_tax_alerts: false }])
  expect(screen.getByLabelText(texts.alertDaysBefore).value).toBe(String(days))
})
