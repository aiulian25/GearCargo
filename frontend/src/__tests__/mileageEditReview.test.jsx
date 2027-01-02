// FIX-160: a mileage typed against one reading is not saved over a reading that arrived meanwhile.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { LanguageProvider } from '../contexts/LanguageContext'
import { vehicleApi } from '../services/api'
import { getBoundIdentity } from '../utils/offlineIdentity'
import VehicleDetail from '../pages/vehicles/VehicleDetail'

vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 7, currency: 'GBP' } }) }))
vi.mock('../hooks/useFuelPrices', () => ({ useFuelPrices: () => ({}) }))
vi.mock('../utils/offlineIdentity', () => ({ getBoundIdentity: vi.fn() }))

const owner = { owner_id: 7, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) }
const shown = { id: 7, revision: 23, name: 'Car 7', current_mileage: 1200, distance_unit: 'km' }
const arrived = { ...shown, revision: 24, current_mileage: 1240 }
const DRAFT = '1205'

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.setItem('language', 'en')
  getBoundIdentity.mockReturnValue(owner)
  Object.defineProperty(navigator, 'serviceWorker', { value: new EventTarget(), configurable: true })
  vi.spyOn(vehicleApi, 'getStats').mockResolvedValue({ data: { display_currency: 'GBP', ytd_spent: 0 } })
  vi.spyOn(vehicleApi, 'getRecentActivity').mockResolvedValue({ data: { entries: [] } })
  vi.spyOn(vehicleApi, 'updateMileage').mockResolvedValue({ data: { revision: 25 } })
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
  localStorage.removeItem('language')
  delete navigator.serviceWorker
})

async function openMileageForm() {
  await act(async () => {
    render(<LanguageProvider><MemoryRouter initialEntries={['/vehicles/7']}>
      <Routes><Route path="/vehicles/:id/*" element={<VehicleDetail />} /></Routes>
    </MemoryRouter></LanguageProvider>)
  })
  fireEvent.click(screen.getByTitle('Update Mileage'))
  fireEvent.change(document.getElementById('new-mileage'), { target: { value: DRAFT } })
}
const flush = () => act(async () => vi.advanceTimersByTimeAsync(200))
const save = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })) })
const fuelParentConfirmed = () => navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: {
  type: 'RECEIPT_PROGRESS', id: `${owner.owner_key}:operation`, identity: owner, stage: 'parent', vehicleId: 7,
  resource: 'fuel', parentId: 8,
} }))
const sent = call => {
  const [, mileage, options] = vehicleApi.updateMileage.mock.calls[call]
  return [mileage, options.headers['If-Match']]
}

it('asks for a look at the reading that a refresh brought in, and saves only after it', async () => {
  vi.spyOn(vehicleApi, 'getById').mockResolvedValueOnce({ data: shown }).mockResolvedValue({ data: arrived })
  await openMileageForm()
  fuelParentConfirmed()
  await flush()

  await save()

  expect(vehicleApi.updateMileage).not.toHaveBeenCalled()
  expect(screen.getByText(/The mileage is now 1,240 km/)).toBeTruthy()
  expect(document.getElementById('new-mileage').value).toBe(DRAFT)

  await save()

  expect(sent(0)).toEqual([1205, '"24"'])
})

it('keeps the draft and shows the newer reading when the server refuses the old revision, with no retry of its own', async () => {
  vi.spyOn(vehicleApi, 'getById').mockResolvedValueOnce({ data: shown }).mockResolvedValue({ data: arrived })
  vehicleApi.updateMileage.mockRejectedValueOnce({ response: { status: 409, data: { code: 'REVISION_CONFLICT', current_revision: 24 } } })
  await openMileageForm()

  await save()

  expect(sent(0)).toEqual([1205, '"23"'])
  expect(vehicleApi.updateMileage).toHaveBeenCalledOnce()
  expect(screen.getByText(/The mileage is now 1,240 km/)).toBeTruthy()
  expect(document.getElementById('new-mileage').value).toBe(DRAFT)

  await save()

  expect(sent(1)).toEqual([1205, '"24"'])
})

it('saves at once when nothing changed, and a cancelled form starts from the current reading again', async () => {
  vi.spyOn(vehicleApi, 'getById').mockResolvedValueOnce({ data: shown }).mockResolvedValue({ data: arrived })
  await openMileageForm()
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  fuelParentConfirmed()
  await flush()

  fireEvent.click(screen.getByTitle('Update Mileage'))
  expect(document.getElementById('new-mileage').value).toBe('1240')
  fireEvent.change(document.getElementById('new-mileage'), { target: { value: '1250' } })
  await save()

  expect(sent(0)).toEqual([1250, '"24"'])
})

// FIX-161: the mileage form reads the whole number that was typed.
it.each([['1e3', 1000], ['1203', 1203], ['0', 0]])('sends %s as %s', async (typed, expected) => {
  vi.spyOn(vehicleApi, 'getById').mockResolvedValue({ data: shown })
  await openMileageForm()
  fireEvent.change(document.getElementById('new-mileage'), { target: { value: typed } })

  await save()

  expect(sent(0)[0]).toBe(expected)
})

it.each(['12.9', '', 'abc'])('refuses "%s" and sends nothing', async typed => {
  vi.spyOn(vehicleApi, 'getById').mockResolvedValue({ data: shown })
  await openMileageForm()
  fireEvent.change(document.getElementById('new-mileage'), { target: { value: typed } })

  await save()

  expect(vehicleApi.updateMileage).not.toHaveBeenCalled()
  expect(screen.getByText('Please enter a valid mileage')).toBeTruthy()
})
