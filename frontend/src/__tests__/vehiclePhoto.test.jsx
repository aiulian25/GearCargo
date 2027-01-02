import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import VehiclePhoto from '../components/vehicles/VehiclePhoto'
import { LanguageProvider } from '../contexts/LanguageContext'
import Vehicles from '../pages/vehicles/Vehicles'
import { vehicleApi } from '../services/api'
import { translations } from '../i18n/translations'

const original = '/uploads/vehicles/car.jpg?sig=original'
const small = '/uploads/vehicle-thumbnails/car-128.webp?sig=list'
const large = '/uploads/vehicle-thumbnails/car-640.webp?sig=card'
const car = { id: 1, name: 'Test car', photo_url: original, photo_thumbnails: { 128: small, 640: large } }
const image = () => screen.getByRole('img', { name: car.name })

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

it('reserves the list slot and offers only thumbnails for density selection', async () => {
  vi.spyOn(vehicleApi, 'getAll').mockResolvedValue({ data: { vehicles: [
    { id: 4, name: 'No photo' }, car, { ...car, id: 2, name: 'Next car' },
  ] } })
  render(<LanguageProvider><MemoryRouter><Vehicles /></MemoryRouter></LanguageProvider>)
  await screen.findByText(car.name)
  const first = image()
  expect(first.width).toBe(56)
  expect(first.height).toBe(56)
  expect(first.getAttribute('sizes')).toBe('56px')
  expect(first.getAttribute('srcset')).toBe(`${small} 128w, ${large} 640w`)
  expect(first.getAttribute('src')).toBe(small)
  expect(first.getAttribute('loading')).toBe('eager')
  expect(first.getAttribute('fetchpriority')).toBe('high')
  expect(screen.getByRole('img', { name: 'Next car' }).getAttribute('loading')).toBe('lazy')
})

it('drops the actual failed density candidate, then falls back once per URL and resets on replacement', () => {
  const { rerender } = render(<VehiclePhoto vehicle={car} size={48} fallback="No preview" />)
  expect(image().getAttribute('sizes')).toBe('48px')
  Object.defineProperty(image(), 'currentSrc', { value: new URL(large, document.baseURI).href })
  fireEvent.error(image())
  expect(image().getAttribute('srcset')).toBeNull()
  expect(image().getAttribute('src')).toBe(small)
  fireEvent.error(image())
  expect(image().getAttribute('src')).toBe(original)
  fireEvent.error(image())
  expect(screen.queryByRole('img')).toBeNull()
  expect(screen.getByText('No preview')).toBeTruthy()
  const replacement = { ...car, photo_thumbnails: { 640: '/new.webp' } }
  rerender(<VehiclePhoto vehicle={replacement} size={48} />)
  expect(image().getAttribute('src')).toBe('/new.webp')
})

it('keeps the card on available previews, including older or partially restored garages', () => {
  const { rerender } = render(<VehiclePhoto vehicle={car} />)
  expect(image().getAttribute('src')).toBe(large)
  expect(image().getAttribute('srcset')).toBeNull()
  fireEvent.error(image())
  expect(image().getAttribute('src')).toBe(small)
  rerender(<VehiclePhoto vehicle={{ ...car, photo_thumbnails: { 128: small } }} />)
  expect(image().getAttribute('src')).toBe(small)
  rerender(<VehiclePhoto vehicle={{ name: car.name, photo: original }} />)
  expect(image().getAttribute('src')).toBe(original)
  rerender(<VehiclePhoto vehicle={{ name: car.name, photo_thumbnails: {} }} fallback="No preview" />)
  expect(screen.getByText('No preview')).toBeTruthy()
})

it('skips expired candidates online and leaves cached URLs intact offline', () => {
  const expired = { ...car, photo_thumbnails: { 640: large + '&exp=1', 128: small + '&exp=1' } }
  const { rerender } = render(<VehiclePhoto vehicle={expired} />)
  expect(image().getAttribute('src')).toBe(original)
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
  rerender(<VehiclePhoto vehicle={expired} />)
  expect(image().getAttribute('src')).toBe(expired.photo_thumbnails[640])
})

// FIX-086: a failed garage read says so and offers Retry, instead of the first-vehicle prompt.
it('tells a failed garage read from an empty garage and retries it', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const read = vi.spyOn(vehicleApi, 'getAll')
    .mockRejectedValueOnce({ response: { status: 503 } })
    .mockResolvedValueOnce({ data: { vehicles: [] } })
  localStorage.setItem('language', 'en')
  render(<LanguageProvider><MemoryRouter><Vehicles /></MemoryRouter></LanguageProvider>)

  expect((await screen.findByRole('alert')).textContent).toBe(translations.en.empty.vehiclesLoadError)
  expect(screen.queryByText(translations.en.empty.vehiclesTitle)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: translations.en.common.retry }))

  expect(await screen.findByText(translations.en.empty.vehiclesTitle)).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(read).toHaveBeenCalledTimes(2)
  localStorage.removeItem('language')
})
