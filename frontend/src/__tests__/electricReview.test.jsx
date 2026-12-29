import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import { translations } from '../i18n/translations'
import { LanguageProvider } from '../contexts/LanguageContext'
import ElectricReview from '../pages/vehicles/ElectricReview'
import { vehicleApi } from '../services/api'
import { formatReportTotal } from '../utils/currencyFormat'

vi.mock('../services/db', () => ({ db: { settings: { get: vi.fn().mockResolvedValue(undefined), put: vi.fn() } } }))
vi.mock('../services/api', () => ({
  default: {}, vehicleApi: { getElectricReview: vi.fn(), reviewElectric: vi.fn() },
  attachmentApi: { getViewUrl: id => '/api/attachments/' + id + '/view' },
}))

const row = {
  id: 11, date: '2025-04-30', revision: 5, currency: 'GBP', effective_amount: '5.60', status: 'pending',
  original: { fuel_type: 'electric', liters: '90.92', price_per_liter: '0.062', amount: '5.59',
    total_price: '5.60', currency: 'GBP', full_tank: true, date: '2025-04-30' },
  sources: [{ format: 'csv', source_id: 'ROW-123', kind: 'fuel_entries' }],
  attachments: [{ id: 15, original_filename: 'receipt.jpeg' }],
}
const collection = { entries: [row], total: 1, pages: 1, archived: false, current_page: 1 }
const open = (language = 'en', search = '') => {
  localStorage.setItem('language', language)
  return render(<LanguageProvider>
    <MemoryRouter initialEntries={['/vehicles/3/fuel/review' + search]}>
      <Routes><Route path="/vehicles/:id/fuel/review" element={<ElectricReview />} /></Routes>
    </MemoryRouter>
  </LanguageProvider>)
}
const click = name => fireEvent.click(screen.getByRole('button', { name }))
const change = (name, value) => fireEvent.change(document.querySelector('[name="' + name + '"]'), { target: { value } })
const labels = translations.en.electricReview

beforeEach(() => {
  vi.resetAllMocks()
  vehicleApi.getElectricReview.mockResolvedValue({ data: collection })
})
afterEach(() => { cleanup(); localStorage.clear() })

it('keeps the original currency visible alongside a later currency correction', async () => {
  vehicleApi.getElectricReview.mockResolvedValue({ data: { ...collection, entries: [{ ...row, currency: 'RON' }] } })
  open()
  const card = await screen.findByRole('article')
  expect(within(card).getByText('5.60 RON')).toBeTruthy()
  expect(within(card).getByText('5.60 GBP')).toBeTruthy()
})

it.each(['en', 'ro', 'es'])('previews the stored evidence and cancels without writing in %s', async language => {
  open(language)
  const messages = translations[language]
  expect(Object.keys(messages.electricReview)).toEqual(Object.keys(labels))
  const card = await screen.findByRole('article')
  for (const value of ['2025-04-30', '90.92 L', '0.062 GBP/L', '5.59 GBP', '5.60 GBP', 'ROW-123', 'electric']) {
    expect(card.textContent).toContain(value)
  }
  expect(within(card).getByRole('link').getAttribute('href')).toBe('/api/attachments/15/view')
  click(messages.electricReview.chargeButton)
  const amount = screen.getByRole('spinbutton')
  expect(amount.value).toBe('')
  for (const choice of screen.getAllByRole('combobox')) expect(choice.value).toBe('')
  expect(screen.getByRole('form').checkValidity()).toBe(false)
  change('energy_kwh', '20')
  click(messages.common.cancel)
  expect(screen.queryByRole('form')).toBeNull()
  expect(document.activeElement.textContent).toBe(messages.electricReview.chargeButton)
  expect(vehicleApi.reviewElectric).not.toHaveBeenCalled()
})

it('uses the visible revision, retries exactly the same decision and leaves other rows pending', async () => {
  const charge = { action: 'charging', energy_kwh: '20.005', energy_basis: 'metered', location_type: 'unknown' }
  const saved = { ...row, revision: 6, status: 'charging', can_undo: true, events: [{ ...charge, at: '2026-05-12T13:50:00Z' }] }
  vehicleApi.getElectricReview.mockResolvedValue({ data: { ...collection, entries: [row, { ...row, id: 12 }] } })
  vehicleApi.reviewElectric.mockRejectedValueOnce(new Error('response lost')).mockResolvedValueOnce({ data: { entry: saved } })
    .mockResolvedValueOnce({ data: { entry: { ...row, revision: 7 } } })
  open()
  const cards = await screen.findAllByRole('article')
  fireEvent.click(within(cards[0]).getByText(labels.chargeButton))
  change('energy_kwh', charge.energy_kwh)
  change('energy_basis', charge.energy_basis)
  change('location_type', charge.location_type)
  fireEvent.click(screen.getByRole('checkbox'))
  click(labels.apply)
  expect((await screen.findByRole('alert')).textContent).toContain(labels.failed)
  click('Retry')
  expect(await screen.findByText(labels.charging)).toBeTruthy()
  const [first, second] = vehicleApi.reviewElectric.mock.calls
  expect(first).toEqual(['3', 11, charge, { headers: expect.objectContaining({
    'If-Match': '"5"', 'Idempotency-Key': expect.any(String), 'X-GearCargo-Mutation-Version': '1',
  }) }])
  expect(second).toEqual(first)
  expect(within(cards[1]).getByText(labels.pending)).toBeTruthy()
  expect(cards[0].textContent).toContain('20.005 kWh')
  click(labels.undo)
  click('Confirm')
  await screen.findByText(/Review saved/)
  expect(vehicleApi.reviewElectric.mock.calls[2][2]).toEqual({ action: 'undo' })
  const headers = vehicleApi.reviewElectric.mock.calls[2][3].headers
  expect(headers['If-Match']).toBe('"6"')
  expect(headers['Idempotency-Key']).not.toBe(first[3].headers['Idempotency-Key'])
})

it.each(['us_gallons', 'imperial_gallons', 'liters'])('sends the exact source quantity in %s and blocks stale writes', async unit => {
  vehicleApi.getElectricReview.mockResolvedValue({ data: { entry: row, archived: false } })
  vehicleApi.reviewElectric.mockRejectedValueOnce({ response: { status: 409 } })
  open('en', '?entry=11')
  await screen.findByText(labels.pending)
  expect(vehicleApi.getElectricReview).toHaveBeenCalledWith('3', 1, '11')
  click(labels.fuelButton)
  expect(screen.getByRole('spinbutton').value).toBe('')
  for (const choice of screen.getAllByRole('combobox')) expect(choice.value).toBe('')
  change('volume', '20.250')
  change('volume_unit', unit)
  change('full_tank', 'no')
  change('fuel_type', 'diesel')
  fireEvent.click(screen.getByRole('checkbox'))
  click(labels.apply)
  expect((await screen.findByRole('alert')).textContent).toBe(labels.conflict)
  expect(vehicleApi.reviewElectric.mock.calls[0][2]).toEqual({
    action: 'fuel', fuel_type: 'diesel', volume: '20.250', volume_unit: unit, full_tank: false,
  })
  expect(screen.queryByText(labels.apply)).toBeNull()
  vehicleApi.getElectricReview.mockResolvedValue({ data: { entry: { ...row, status: 'charging' }, archived: true } })
  click(labels.reload)
  expect(await screen.findByText(translations.en.archive.viewingArchived)).toBeTruthy()
  expect(screen.queryByText(labels.undo)).toBeNull()
  expect(screen.queryByText(labels.fuelButton)).toBeNull()
})

it('recovers a failed read and paginates without eager writes', async () => {
  vehicleApi.getElectricReview.mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ data: { ...collection, pages: 2, total: 21 } })
  open()
  expect((await screen.findByRole('alert')).textContent).toContain(translations.en.expensePages.loadFailed)
  expect(screen.queryByText(labels.empty)).toBeNull()
  click('Retry')
  await screen.findByText(labels.pending)
  click(translations.en.expensePages.next)
  await screen.findByText(labels.pending)
  expect(vehicleApi.getElectricReview).toHaveBeenLastCalledWith('3', 2, null)
  expect(vehicleApi.reviewElectric).not.toHaveBeenCalled()
})

it('an unknown fuel cost leaves free charging at zero', () => {
  const report = { totals: { fuel: 0, charging: 0, grand_total: 0 }, unpriced_count: 1,
    unpriced_fuel_count: 1, cost_complete: false, charging_converted: true }
  const read = key => formatReportTotal(report, key, label => label, value => value.toFixed(2))
  expect(read('charging')).toBe('0.00')
  expect(read('fuel')).toBe('financial.costUnknown')
  expect(read('grand_total')).toBe('financial.costUnknown')
})
