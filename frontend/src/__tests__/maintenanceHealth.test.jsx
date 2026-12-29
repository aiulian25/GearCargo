import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import VehicleHealth from '../pages/vehicles/VehicleHealth'
import { translations } from '../i18n/translations'
import { vehicleApi } from '../services/api'

vi.mock('../services/api', () => ({
  vehicleApi: { getHealth: vi.fn(), getWarranties: vi.fn() },
}))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { distance_unit: 'km' } }) }))
vi.mock('../contexts/LanguageContext', () => ({
  useTranslation: () => ({ t: key => key.split('.').reduce((obj, k) => obj?.[k], translations.en) }),
  useCurrency: () => ({ formatCurrency: String }),
}))

const { maintenance, vehicleHealth, financial, common } = translations.en
afterEach(cleanup)

async function health(distance_unit, components, score) {
  vehicleApi.getHealth.mockResolvedValue({ data: {
    vehicle_info: { distance_unit }, components, scores: { components: score },
  } })
  vehicleApi.getWarranties.mockResolvedValue({ data: { items: [] } })
  render(<MemoryRouter initialEntries={['/vehicles/1/health']}><Routes>
    <Route path="/vehicles/:id/health" element={<VehicleHealth />} />
  </Routes></MemoryRouter>)
  const toggle = await screen.findByRole('button', { name: vehicleHealth.componentStatus })
  const wear = screen.getByText(vehicleHealth.components).nextElementSibling.textContent
  fireEvent.click(toggle)
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  return wear
}

it('shows brake fluid even when all six original priority parts are excluded', async () => {
  const score = await health('miles', {
    brake_fluid: { status: 'overdue', interval: 1234, km_since_last: 1240, distance_unit: 'miles', wear_percentage: 100 },
  }, 85)
  expect(score).toBe('85%')
  expect(screen.getByText(vehicleHealth.components_brake_fluid)).toBeTruthy()
  expect(screen.queryByText(vehicleHealth.components_oil_change)).toBeNull()
  expect(screen.queryByText(vehicleHealth.components_spark_plugs)).toBeNull()
  expect(screen.getByText(maintenance.examplesHint)).toBeTruthy()
  expect(screen.getByText(new RegExp(common.miles + ' / '))).toBeTruthy()
})

it('does not score a fully excluded schedule as zero or 100%', async () => {
  expect(await health('km', {}, null)).toBe(maintenance.notApplicable)
  expect(screen.queryByText(maintenance.unknownUnit)).toBeNull()
})

it('distinguishes unknown units from an intentionally disabled schedule', async () => {
  expect(await health(null, {}, null)).toBe(financial.unavailable)
  expect(screen.getByText(maintenance.unknownUnit)).toBeTruthy()
  expect(screen.queryByText(maintenance.notApplicable)).toBeNull()
})
