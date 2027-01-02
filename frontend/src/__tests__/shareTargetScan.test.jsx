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
  expect(workerMessage.mock.calls).toEqual([['TAKE_SHARED_RECEIPT', { handle: undefined }]])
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

// FIX-145: the redirect that brought a file names it, and the page reads that file.
const HANDLE = '3f2b8c1e-5d4a-4b6f-9a7c-0e1d2f3a4b5c'
it.each([
  [`?share=${HANDLE}`, HANDLE],
  ['?share=../../other', undefined],
  ['', undefined],
])('asks the worker for the share its address names (%s)', async (search, handle) => {
  workerMessage.mockResolvedValue({ receipt: null })
  vehicleApi.getAll.mockResolvedValue({ data: { vehicles: [] } })
  const router = createMemoryRouter([{ path: '/share-target', element: <ShareTarget /> }], { initialEntries: [`/share-target${search}`] })

  await act(async () => { render(<RouterProvider router={router} />) })

  expect(workerMessage.mock.calls).toEqual([['TAKE_SHARED_RECEIPT', { handle }]])
})

// FIX-146: reading the file is its own step, and a refusal says why.
const shareRoute = search => createMemoryRouter([{ path: '/share-target', element: <ShareTarget /> }], { initialEntries: [`/share-target${search}`] })
const texts = translations.en.shareTarget

it('shows that the file is being read while the worker has not answered, then the file', async () => {
  vi.stubGlobal('URL', class extends URL { static createObjectURL = () => 'blob:preview'; static revokeObjectURL = vi.fn() })
  const reply = Promise.withResolvers()
  workerMessage.mockReturnValue(reply.promise)
  vehicleApi.getAll.mockResolvedValue({ data: { vehicles: [{ id: 4, name: 'Van' }] } })

  await act(async () => { render(<RouterProvider router={shareRoute(`?share=${HANDLE}`)} />) })
  expect(screen.getByRole('status').textContent).toBe(texts.reading)
  expect(screen.queryByText(texts.noReceiptDesc)).toBeNull()

  await act(async () => reply.resolve({ receipt: { name: 'late.jpg', blob: new Blob(['receipt'], { type: 'image/jpeg' }) } }))
  expect(screen.getByRole('button', { name: texts.scanButton })).toBeTruthy()
})

it('offers to read again when the worker does not answer, and reads the same share', async () => {
  workerMessage.mockRejectedValueOnce(new Error('Offline storage did not acknowledge the change.'))
    .mockResolvedValueOnce({ receipt: null })
  vehicleApi.getAll.mockResolvedValue({ data: { vehicles: [] } })

  await act(async () => { render(<RouterProvider router={shareRoute(`?share=${HANDLE}`)} />) })
  expect(screen.getByRole('alert').textContent).toContain(texts.readFailed)

  await act(async () => { fireEvent.click(button(translations.en.common.retry)) })
  expect(workerMessage.mock.calls).toEqual(Array(2).fill(['TAKE_SHARED_RECEIPT', { handle: HANDLE }]))
  expect(screen.getByText(texts.noReceiptDesc)).toBeTruthy()
})

it.each(['tooLarge', 'empty', 'notKept'])('says why a share was not kept (%s) without asking the worker', async reason => {
  vehicleApi.getAll.mockResolvedValue({ data: { vehicles: [] } })

  await act(async () => { render(<RouterProvider router={shareRoute(`?refused=${reason}`)} />) })

  expect(screen.getByRole('alert').textContent).toBe(texts.refused[reason])
  expect(workerMessage).not.toHaveBeenCalled()
})

it('treats an unknown reason and an old worker reply without a file as nothing shared', async () => {
  workerMessage.mockResolvedValue(null)
  vehicleApi.getAll.mockResolvedValue({ data: { vehicles: [] } })

  await act(async () => { render(<RouterProvider router={shareRoute('?refused=<script>')} />) })

  expect(screen.getByText(texts.noReceiptDesc)).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
})
