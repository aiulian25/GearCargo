// FIX-161: a number typed with an exponent is read whole, and a fraction is refused where it cannot be stored.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import UnsavedChangesProvider from '../components/UnsavedChangesProvider'
import { ConfirmProvider } from '../components/ui/ConfirmDialog'
import AddVehicle from '../pages/vehicles/AddVehicle'
import EditVehicle from '../pages/vehicles/EditVehicle'
import { vehicleApi } from '../services/api'
import { translations } from '../i18n/translations'
import { isWholeNumberOrBlank, wholeNumber, withoutFraction } from '../utils/wholeNumber'

vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 1, currency: 'GBP', volume_unit: 'liters' } }) }))
vi.mock('../contexts/LanguageContext', () => {
  const t = key => key.split('.').reduce((value, part) => value?.[part], translations.en) || key
  return { useTranslation: () => ({ t, language: 'en' }), useLanguage: () => ({ t, language: 'en' }),
    useCurrency: () => ({ currency: { code: 'GBP', symbol: '£' }, symbolFor: () => '£', formatCurrency: String }) }
})
vi.mock('../services/api', () => ({ default: { get: vi.fn(), post: vi.fn(), put: vi.fn() }, attachmentApi: { upload: vi.fn() },
  vehicleApi: { getHeader: vi.fn(), getById: vi.fn(), create: vi.fn(), update: vi.fn(), uploadPhoto: vi.fn(), deletePhoto: vi.fn() } }))

const saved = { id: 1, revision: 4, name: 'Acme Road', make: 'Acme', model: 'Road', year: 2019, current_mileage: 1200, distance_unit: 'km' }
const FORMS = {
  add: { path: '/vehicles/add', route: '/vehicles/add', page: AddVehicle, call: () => vehicleApi.create.mock.calls[0]?.[0], api: () => vehicleApi.create },
  edit: { path: '/vehicles/1/edit', route: '/vehicles/:id/edit', page: EditVehicle, call: () => vehicleApi.update.mock.calls[0]?.[1], api: () => vehicleApi.update },
}
let router, view

async function open(form) {
  const { path, route, page: Page } = FORMS[form]
  router = createMemoryRouter([
    { path: route, element: <ConfirmProvider><UnsavedChangesProvider><Page /></UnsavedChangesProvider></ConfirmProvider> },
    { path: '*', element: <p>Elsewhere</p> },
  ], { initialEntries: [path] })
  view = render(<RouterProvider router={router} />)
  await input('year')
}
const input = name => waitFor(() => {
  const element = view.container.querySelector(`[name="${name}"]`)
  expect(element).toBeTruthy()
  return element
})
const type = async (name, value) => { const element = await input(name); await act(async () => { fireEvent.change(element, { target: { value } }) }) }
const submit = () => act(async () => { fireEvent.submit(view.container.querySelector('form')) })

beforeEach(() => {
  vi.resetAllMocks()
  vehicleApi.getById.mockResolvedValue({ data: saved })
  vehicleApi.getHeader.mockResolvedValue({ data: saved })
  vehicleApi.create.mockResolvedValue({ data: { vehicle: saved } })
  vehicleApi.update.mockResolvedValue({ data: { vehicle: saved } })
})
afterEach(() => { cleanup(); router?.dispose() })

describe.each(Object.keys(FORMS))('the %s vehicle form', (form) => {
  it('sends the year and the mileage that an exponent stands for', async () => {
    await open(form)
    for (const [name, value] of Object.entries({ name: 'Acme Road', make: 'Acme', model: 'Road', year: '2e3', current_mileage: '1e3' })) {
      await type(name, value)
    }

    await submit()

    await waitFor(() => expect(FORMS[form].api()).toHaveBeenCalledOnce())
    expect([FORMS[form].call().year, FORMS[form].call().current_mileage]).toEqual([2000, 1000])
  })

  it('refuses a mileage with a fraction and says why', async () => {
    await open(form)
    for (const [name, value] of Object.entries({ name: 'Acme Road', make: 'Acme', model: 'Road', year: '2019', current_mileage: '12.9' })) {
      await type(name, value)
    }

    await submit()

    expect(await screen.findByText(translations.en.validation.wholeNumber)).toBeTruthy()
    expect(FORMS[form].api()).not.toHaveBeenCalled()
  })
})

describe('reading a whole number', () => {
  it('reads exponents and plain digits whole, keeps blank apart from zero and refuses fractions and text', () => {
    expect(['1e3', '1000', 0, '0', '', null, undefined].map(wholeNumber)).toEqual([1000, 1000, 0, 0, null, null, null])
    expect(['12.9', 'abc', '1e-1'].map(value => Number.isNaN(wholeNumber(value)))).toEqual([true, true, true])
    expect(['', '5', '1e3', '12.9'].map(isWholeNumberOrBlank)).toEqual([true, true, true, false])
  })

  it('drops the fraction of a measurement without shortening its value', () => {
    expect(['1e3', '180.5', '', null].map(withoutFraction)).toEqual([1000, 180, null, null])
  })
})
