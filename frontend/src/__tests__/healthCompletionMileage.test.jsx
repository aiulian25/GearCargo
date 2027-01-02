// FIX-085: Mark as Done on the health page sends the odometer as typed when it is a whole number of
// zero or more, and refuses it otherwise, like the same action on the checklists page.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import VehicleHealth from '../pages/vehicles/VehicleHealth'
import { vehicleApi } from '../services/api'
import { translations } from '../i18n/translations'

vi.mock('../services/api', () => ({
  vehicleApi: { getHealth: vi.fn(), getWarranties: vi.fn(), getMaintenancePreview: vi.fn(), completeHealthAction: vi.fn() },
  reminderApi: {},
  serviceApi: {},
}))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { distance_unit: 'km' } }) }))
vi.mock('../db/mutationQueue', () => ({ getQueueState: async () => ({ revision: 'signed-in' }) }))
vi.mock('../contexts/LanguageContext', () => {
  const t = (key, args) => {
    const text = key.split('.').reduce((value, part) => value?.[part], translations.en)
    return typeof text === 'string' ? text.replace(/\{(\w+)\}/g, (match, arg) => args?.[arg] ?? match) : ''
  }
  return { useTranslation: () => ({ t, language: 'en' }), useCurrency: () => ({ formatCurrency: String }) }
})

const health = translations.en.vehicleHealth

beforeEach(() => {
  vehicleApi.getHealth.mockResolvedValue({ data: {
    vehicle_id: 7, vehicle_name: 'Car 7', vehicle_info: { distance_unit: 'km' }, scores: { components: 40 },
    components: { oil_change: { status: 'overdue', interval: 10000 } },
    recommended_actions: [{ type: 'maintenance', component: 'oil_change', priority: 'high' }],
  } })
  vehicleApi.getWarranties.mockResolvedValue({ data: { items: [] } })
  vehicleApi.completeHealthAction.mockResolvedValue({ data: { success: true, service_entry_id: 9 } })
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

it.each([
  ['', undefined, false],
  ['0', 0, false],
  ['1', 1, false],
  ['9999999', 9999999, false],
  ['1e3', 1000, false],
  ['4.99', undefined, true],
  ['-1', undefined, true],
])('sends the odometer %j as %j', async (typed, sent, refused) => {
  render(<MemoryRouter initialEntries={['/vehicles/7/health']}>
    <Routes><Route path="/vehicles/:id/health" element={<VehicleHealth />} /></Routes>
  </MemoryRouter>)
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(`^${health.markDone}:`) }))
  const dialog = within(screen.getByRole('dialog'))
  fireEvent.change(dialog.getByRole('spinbutton'), { target: { value: typed } })
  await act(async () => { fireEvent.click(dialog.getByRole('button', { name: health.markDoneConfirm })) })

  if (refused) {
    expect(vehicleApi.completeHealthAction).not.toHaveBeenCalled()
    expect(dialog.getByText(translations.en.validation.wholeNumber)).toBeTruthy()
    return
  }
  const expected = sent === undefined ? { component: 'oil_change' } : { component: 'oil_change', mileage: sent }
  expect(vehicleApi.completeHealthAction).toHaveBeenCalledWith('7', expected, expect.anything())
})

// FIX-086: a failed warranty read says so and can be retried; an empty answer still says there are none.
it('tells a failed warranty read from an empty one and retries it', async () => {
  vehicleApi.getWarranties.mockRejectedValueOnce({ response: { status: 503 } })
    .mockResolvedValueOnce({ data: { items: [] } })
  const view = render(<MemoryRouter initialEntries={['/vehicles/7/health']}>
    <Routes><Route path="/vehicles/:id/health" element={<VehicleHealth />} /></Routes>
  </MemoryRouter>)
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(health.vehicleInfo) }))

  expect((await screen.findByRole('alert')).textContent).toBe(translations.en.warranty.loadError)
  expect(screen.queryByText(translations.en.warranty.none)).toBeNull()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: translations.en.common.retry })) })
  expect(await screen.findByText(translations.en.warranty.none)).toBeTruthy()
  expect(screen.queryByText(translations.en.warranty.loadError)).toBeNull()
  view.unmount()
})

// FIX-182: a service recommendation is translated by its issue id, and keeps the server's text otherwise.
it.each([
  ['overdue', { issue_id: 'overdue_service', title: 'Service overdue', description: 'Last service was 410 days ago.' },
    health.issue_overdue_service_title, health.issue_overdue_service_desc],
  ['due soon', { issue_id: 'service_due_soon', title: 'Service due soon', description: 'Last service was 300 days ago.' },
    health.issue_service_due_soon_title, health.issue_service_due_soon_desc],
  ['unknown', { issue_id: 'brand_new_check', title: 'Check the tyres', description: 'Pressure looks low.' },
    'Check the tyres', 'Pressure looks low.'],
  ['from an older server', { title: 'Service overdue', description: 'Last service was 410 days ago.' },
    'Service overdue', 'Last service was 410 days ago.'],
])('shows the %s service recommendation with its text', async (_name, action, title, description) => {
  vehicleApi.getHealth.mockResolvedValue({ data: {
    vehicle_id: 7, vehicle_name: 'Car 7', vehicle_info: { distance_unit: 'km' }, scores: { components: 40 }, components: {},
    recommended_actions: [{ type: 'service', priority: 'high', ...action }],
  } })
  render(<MemoryRouter initialEntries={['/vehicles/7/health']}>
    <Routes><Route path="/vehicles/:id/health" element={<VehicleHealth />} /></Routes>
  </MemoryRouter>)
  expect(await screen.findByText(title)).toBeTruthy()
  expect(screen.getByText(description)).toBeTruthy()
})
