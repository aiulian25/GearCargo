// FIX-133: the security panel reads each answer's body, as the client returns it, and tells a failed
// read apart from an empty list.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import SecurityBlocking from '../components/admin/SecurityBlocking'
import { adminApi } from '../services/api'
import { translations } from '../i18n/translations'

const en = translations.en
const translate = (key, values = {}) => Object.entries(values).reduce((text, [name, value]) =>
  text.replace(`{${name}}`, value), key.split('.').reduce((value, part) => value?.[part], en) || key)
vi.mock('react-hot-toast', () => ({ default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }))
vi.mock('../contexts/LanguageContext', () => ({ useTranslation: () => ({ t: translate }), useLanguage: () => ({ t: translate }) }))
vi.mock('../services/api', () => ({
  adminApi: { getBlockedSummary: vi.fn(), getBlockedIPs: vi.fn(), getBlockedDevices: vi.fn(), getFailedLogins: vi.fn() },
}))

const SUMMARY = { blocked_ips: { total: 8, auto: 5, manual: 3 }, blocked_devices: { total: 3 },
  recent_failed_logins: 5, failed_logins_24h: 11 }
const answer = data => ({ data, status: 200, headers: {} })

beforeEach(() => {
  adminApi.getBlockedSummary.mockResolvedValue(answer(SUMMARY))
  adminApi.getBlockedIPs.mockResolvedValue(answer({ blocked_ips: [{ id: 1, ip_address: '192.0.2.7', block_type: 'auto', is_active: true }] }))
  adminApi.getBlockedDevices.mockResolvedValue(answer({ blocked_devices: [{ id: 2, browser: 'Firefox', os: 'Linux', device_fingerprint: 'abcdef1234567890', is_active: true }] }))
  adminApi.getFailedLogins.mockResolvedValue(answer({ failed_logins: [{ id: 3, ip_address: '198.51.100.4', extra_data: { email: 'driver@example.invalid' } }],
    summary: { total: 18 } }))
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

const openTab = name => act(async () => { fireEvent.click(screen.getByRole('button', { name: new RegExp(name) })) })

it('shows the summary counts and every list from the answer bodies', async () => {
  render(<SecurityBlocking />)
  expect(await screen.findByText('8')).toBeTruthy()

  await openTab(en.admin.security.blockedIPs)
  expect(await screen.findByText('192.0.2.7')).toBeTruthy()
  await openTab(en.admin.security.blockedDevices)
  expect(await screen.findByText('Firefox / Linux')).toBeTruthy()
  await openTab(en.admin.security.failedLogins)
  expect(await screen.findByText('driver@example.invalid')).toBeTruthy()
})

it('says a list could not be read, unlike an empty one, and retries it', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  adminApi.getBlockedIPs.mockRejectedValueOnce(new Error('Server error')).mockResolvedValueOnce(answer({ blocked_ips: [] }))
  render(<SecurityBlocking />)
  await screen.findByText('8')

  await openTab(en.admin.security.blockedIPs)
  expect((await screen.findByRole('alert')).textContent).toBe(en.admin.security.loadFailed)
  expect(screen.queryByText('No blocked IPs')).toBeNull()

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: en.common.retry })) })
  expect(await screen.findByText('No blocked IPs')).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
})

// FIX-103: each figure says what it counts, and the empty device list no longer promises automatic blocks.
it('names the scope of every total and describes who blocks devices', async () => {
  const labels = en.admin.security
  adminApi.getBlockedSummary.mockResolvedValue(answer({ blocked_ips: { total: 2, auto: 1, manual: 1 },
    blocked_devices: { total: 0, auto: 0, manual: 0 }, failed_logins: { last_24h: 4, last_7d: 9 } }))
  adminApi.getBlockedIPs.mockResolvedValue(answer({ blocked_ips: [] }))
  adminApi.getBlockedDevices.mockResolvedValue(answer({ blocked_devices: [] }))
  adminApi.getFailedLogins.mockResolvedValue(answer({ failed_logins: [],
    summary: { total_failed: 23, days_included: 7, top_ips: [{ ip: '203.0.113.9', count: 6 }] } }))
  render(<SecurityBlocking />)

  expect((await screen.findByText(labels.failed24h)).parentElement.parentElement.textContent).toContain('4')
  expect(screen.getByText(labels.failed7d).parentElement.parentElement.textContent).toContain('9')
  await openTab(labels.blockedIPs)
  expect(await screen.findByText(labels.ipsBlockedAfterFailures)).toBeTruthy()
  await openTab(labels.blockedDevices)
  expect(await screen.findByText(labels.devicesBlockedByAdministrator)).toBeTruthy()
  expect(document.body.textContent).not.toMatch(/auto-blocked after/)
  await openTab(labels.failedLogins)
  expect(await screen.findByText('Failed or refused sign-ins, last 7 days')).toBeTruthy()
  expect(screen.getByText('23 events')).toBeTruthy()
  expect(screen.getByText(`${labels.topFailedPasswordIPs}: 203.0.113.9 (6)`)).toBeTruthy()
  expect(screen.getByText(labels.noFailedLogins)).toBeTruthy()
})
