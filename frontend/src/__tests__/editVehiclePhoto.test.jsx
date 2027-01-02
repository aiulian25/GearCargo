import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import EditVehicle from '../pages/vehicles/EditVehicle'
import { vehicleApi } from '../services/api'

vi.mock('../services/api', () => ({
  vehicleApi: { getById: vi.fn(), update: vi.fn(), uploadPhoto: vi.fn(), deletePhoto: vi.fn() },
}))
vi.mock('../contexts/LanguageContext', () => {
  const t = key => key
  return { useLanguage: () => ({ t }), useCurrency: () => ({ symbolFor: () => '£' }) }
})

const car = {
  id: 1, revision: 1, name: 'My car', make: 'Fixture', model: 'Car', year: 2025,
  photo_url: '/uploads/vehicles/original.jpg',
  photo_thumbnails: { 128: '/uploads/vehicle-thumbnails/preview-128.webp', 640: '/uploads/vehicle-thumbnails/preview-640.webp' },
}

beforeEach(() => {
  vi.clearAllMocks()
  vehicleApi.getById.mockResolvedValue({ data: car })
  vehicleApi.update.mockResolvedValue({ data: { vehicle: { ...car, revision: 2 } } })
})
afterEach(cleanup)

function edit() {
  return render(<MemoryRouter initialEntries={['/vehicles/1/edit']}>
    <Routes>
      <Route path="/vehicles/:id/edit" element={<EditVehicle />} />
      <Route path="/vehicles/:id" element={<p>Saved</p>} />
    </Routes>
  </MemoryRouter>)
}

it('previews the saved thumbnail and uploads only the last local choice', async () => {
  const { container } = edit()
  const preview = await screen.findByRole('img')
  expect(preview.getAttribute('src')).toBe(car.photo_thumbnails[128])
  const file = new File(['latest'], 'latest.png', { type: 'image/png' })
  const [gallery, camera] = container.querySelectorAll('input[type="file"]')
  fireEvent.change(gallery, { target: { files: [new File(['old'], 'old.png', { type: 'image/png' })] } })
  fireEvent.change(camera, { target: { files: [file] } })
  await waitFor(() => expect(screen.getByRole('img').getAttribute('src')).toBe('data:image/png;base64,' + btoa('latest')))
  fireEvent.click(screen.getByRole('button', { name: 'common.save' }))
  await screen.findByText('Saved')
  expect(vehicleApi.uploadPhoto).toHaveBeenCalledExactlyOnceWith('1', file)
  expect(vehicleApi.deletePhoto).not.toHaveBeenCalled()
})

it('keeps removal available after a failed preview and deletes only on save', async () => {
  edit()
  await screen.findByRole('img')
  for (let attempt = 0; attempt < 3 && screen.queryByRole('img'); attempt++) {
    fireEvent.error(screen.getByRole('img'))
  }
  expect(screen.queryByRole('img')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'vehicles.removePhoto' }))
  expect(vehicleApi.deletePhoto).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'common.save' }))
  await screen.findByText('Saved')
  expect(vehicleApi.deletePhoto).toHaveBeenCalledExactlyOnceWith('1')
  expect(vehicleApi.uploadPhoto).not.toHaveBeenCalled()
})

it('does not delete a nonexistent original when a new selection is cancelled', async () => {
  vehicleApi.getById.mockResolvedValueOnce({ data: { ...car, photo_url: null, photo_thumbnails: {} } })
  const { container } = edit()
  await screen.findByDisplayValue(car.name)
  const file = new File(['new'], 'new.png', { type: 'image/png' })
  fireEvent.change(container.querySelector('input[type="file"]'), { target: { files: [file] } })
  fireEvent.click(screen.getByRole('button', { name: 'vehicles.removePhoto' }))
  fireEvent.click(screen.getByRole('button', { name: 'common.save' }))
  await screen.findByText('Saved')
  expect(vehicleApi.uploadPhoto).not.toHaveBeenCalled()
  expect(vehicleApi.deletePhoto).not.toHaveBeenCalled()
})

// FIX-162: a car without a model year keeps none when only its name changes.
it.each([
  ['an unknown year stays unknown', null, null, null],
  ['a known year is kept', 2001, null, 2001],
  ['a cleared year is sent as unknown', 2001, '', null],
])('%s', async (_name, stored, typed, sent) => {
  vehicleApi.getById.mockResolvedValue({ data: { ...car, year: stored } })
  const { container } = edit()
  const name = await screen.findByLabelText(/vehicles.vehicleName/)
  await waitFor(() => expect(name.value).toBe('My car'))
  expect(container.querySelector('#year').value).toBe(stored === null ? '' : String(stored))
  fireEvent.change(name, { target: { value: 'Renamed' } })
  if (typed !== null) fireEvent.change(container.querySelector('#year'), { target: { value: typed } })

  fireEvent.click(screen.getByRole('button', { name: 'common.save' }))
  await screen.findByText('Saved')

  expect(vehicleApi.update.mock.calls[0][1]).toMatchObject({ name: 'Renamed', year: sent })
})

// FIX-163: the fields are locked while the save is on its way.
it('locks the fields while the save is on its way and keeps them after a failure', async () => {
  const answer = Promise.withResolvers()
  vehicleApi.update.mockReturnValueOnce(answer.promise)
  edit()
  const name = await screen.findByLabelText(/vehicles.vehicleName/)
  await waitFor(() => expect(name.value).toBe('My car'))
  fireEvent.change(name, { target: { value: 'Submitted' } })
  fireEvent.click(screen.getByRole('button', { name: 'common.save' }))

  await waitFor(() => expect(name.matches(':disabled')).toBe(true))
  answer.reject({ response: { status: 500, data: {} } })
  await waitFor(() => expect(name.matches(':disabled')).toBe(false))
  expect(name.value).toBe('Submitted')
  expect(screen.queryByText('Saved')).toBeNull()
})
