import { StrictMode } from 'react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import ShareTarget from '../pages/ShareTarget'
import { translations } from '../i18n/translations'
import { attachmentApi, vehicleApi } from '../services/api'
import { workerMessage } from '../utils/offlineIdentity'

vi.mock('../contexts/LanguageContext', () => ({
  useTranslation: () => ({ t: key => key.split('.').reduce((v, k) => v?.[k], translations.en) }),
}))
vi.mock('../services/api', () => ({
  vehicleApi: { getAll: vi.fn() },
  attachmentApi: { upload: vi.fn(), getOcr: vi.fn(), retryOcr: vi.fn() },
}))
vi.mock('../utils/offlineIdentity', () => ({ getBoundIdentity: () => null, workerMessage: vi.fn() }))

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

const advance = ms => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const button = name => screen.getByRole('button', { name })
const saved = { data: { attachment: { id: 17, vehicle_id: 4, ocr_state: 'queued' } } }

async function share({ retryVehicles = false } = {}) {
  vi.useFakeTimers()
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = () => 'blob:preview'
    static revokeObjectURL = vi.fn()
  })
  workerMessage.mockResolvedValueOnce({
    receipt: { name: 'private.jpg', blob: new Blob(['receipt'], { type: 'image/jpeg' }) },
  })
  if (retryVehicles) vehicleApi.getAll.mockRejectedValue(new Error('Offline'))
  else vehicleApi.getAll.mockResolvedValue({ data: { vehicles: [{ id: 2, name: 'Old', archived: true }, { id: 4, name: 'Van' }] } })
  const router = createMemoryRouter([
    { path: '/share-target', element: <ShareTarget /> },
    { path: '/vehicles/:id/search', element: <div>Documents</div> },
    { path: '/vehicles/:id/receipts/:attachmentId/review', element: <div>Review</div> },
  ], { initialEntries: ['/share-target'] })
  render(<StrictMode><RouterProvider router={router} /></StrictMode>)
  await advance(0)
  expect(workerMessage.mock.calls).toEqual([['TAKE_SHARED_RECEIPT']])
  expect(attachmentApi.upload).not.toHaveBeenCalled()
  expect(screen.queryByText('Create expense')).toBeNull()
  if (retryVehicles) {
    expect(screen.getByRole('alert').textContent).toContain(translations.en.common.failedToLoad)
    expect(screen.queryByText(translations.en.validation.addVehicleFirst)).toBeNull()
    vehicleApi.getAll.mockResolvedValue({ data: { vehicles: [{ id: 4, name: 'Van' }] } })
    fireEvent.click(button(translations.en.common.retry))
    await advance(0)
  }
  fireEvent.click(button('Save receipt'))
  await advance(0)
  return router
}

const destinations = ['pending', 'ready', 'failed'].flatMap(phase => [
  { phase, action: 'View documents', pathname: '/vehicles/4/search', search: '?open=17' },
  { phase, action: 'Create expense', pathname: '/vehicles/4/receipts/17/review', search: '' },
])

it.each(destinations)('$action opens the exact saved receipt while $phase without OCR text in history', async ({ phase, action, pathname, search }) => {
  attachmentApi.upload.mockResolvedValueOnce(saved)
  attachmentApi.getOcr.mockResolvedValue({ data: phase === 'failed'
    ? { ocr_state: 'failed' }
    : { ocr_state: 'done', ocr_processed: true, ocr_text: 'Private total' } })
  const router = await share()
  expect(screen.getByText('Receipt saved to Van.')).toBeTruthy()
  expect(screen.getByText('Scan queued')).toBeTruthy()
  expect(attachmentApi.getOcr).not.toHaveBeenCalled()
  if (phase !== 'pending') {
    await advance(3000)
    expect(screen.getByText(phase === 'ready' ? 'Scan complete' : /Scan failed/)).toBeTruthy()
  }
  fireEvent.click(button(action))
  await advance(60000)
  expect(router.state.location).toMatchObject({ pathname, search, hash: '', state: null })
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview')
  expect(workerMessage).toHaveBeenCalledOnce()
  expect(attachmentApi.upload).toHaveBeenCalledOnce()
  expect(attachmentApi.getOcr).toHaveBeenCalledTimes(phase === 'pending' ? 0 : 1)
  expect(attachmentApi.retryOcr).not.toHaveBeenCalled()
})

it('retries a failed upload only on request with the same operation key and vehicle', async () => {
  attachmentApi.upload.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(saved)
  await share()
  await advance(60000)
  expect(attachmentApi.upload).toHaveBeenCalledOnce()
  expect(screen.queryByText('View documents')).toBeNull()
  expect(screen.queryByText('Create expense')).toBeNull()
  fireEvent.click(button(translations.en.common.retry))
  await advance(0)
  const [first, retry] = attachmentApi.upload.mock.calls
  expect(first[1]).toMatchObject({ vehicleId: 4, operationKey: expect.any(String) })
  expect(retry).toEqual(first)
  expect(screen.getByText('Receipt saved to Van.')).toBeTruthy()
  expect(attachmentApi.retryOcr).not.toHaveBeenCalled()
})

it('retries a failed vehicle read without discarding the shared file or showing an empty garage', async () => {
  attachmentApi.upload.mockResolvedValueOnce(saved)
  await share({ retryVehicles: true })
  expect(workerMessage).toHaveBeenCalledOnce()
  expect(attachmentApi.upload).toHaveBeenCalledOnce()
  expect(button('Create expense')).toBeTruthy()
})

it('reopens the document on a reload immediately after Save without consuming a second share', async () => {
  attachmentApi.upload.mockResolvedValueOnce(saved)
  const { state: { location } } = await share()
  expect(location).toMatchObject({ pathname: '/share-target', search: '?vehicle=4&receipt=17', hash: '', state: null })
  cleanup()
  const router = createMemoryRouter([
    { path: '/share-target', element: <ShareTarget /> },
    { path: '/vehicles/:id/search', element: <div>Saved file</div> },
  ], { initialEntries: [location] })
  render(<StrictMode><RouterProvider router={router} /></StrictMode>)
  await advance(0)
  expect(router.state.location).toMatchObject({ pathname: '/vehicles/4/search', search: '?open=17' })
  expect(workerMessage).toHaveBeenCalledOnce()
  expect(attachmentApi.upload).toHaveBeenCalledOnce()
  expect(attachmentApi.getOcr).not.toHaveBeenCalled()
})
