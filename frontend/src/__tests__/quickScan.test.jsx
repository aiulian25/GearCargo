import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import QuickScan from '../components/dashboard/QuickScan'
import UnsavedChangesProvider from '../components/UnsavedChangesProvider'
import { ConfirmProvider } from '../components/ui/ConfirmDialog'
import { LanguageProvider } from '../contexts/LanguageContext'
import english from '../i18n/locale-en'
import { attachmentApi, vehicleApi } from '../services/api'
import { getBoundIdentity } from '../utils/offlineIdentity'

vi.mock('../services/api', () => ({
  default: {}, vehicleApi: { getHeader: vi.fn() }, attachmentApi: { upload: vi.fn() },
}))
vi.mock('../utils/offlineIdentity', () => ({ getBoundIdentity: vi.fn() }))

const owner = { owner_id: 7, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) }
const van = { id: 4, name: 'Work van', license_plate: 'BLUE', archived: false }
const saved = { data: { attachment: { id: 19, vehicle_id: 4, ocr_state: 'queued' } } }
const onCancel = vi.fn()
const onUnavailable = vi.fn()
const button = name => screen.getByRole('button', { name })
const save = () => button(english.shareTarget.scanButton)
const choose = () => {
  const file = new File(['receipt'], 'private.pdf', { type: 'application/pdf' })
  fireEvent.change(document.querySelector('input[type=file]:not([capture])'), { target: { files: [file] } })
  return file
}
let router
let online

beforeEach(() => {
  localStorage.setItem('language', 'en')
  online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
  getBoundIdentity.mockReturnValue(owner)
  vehicleApi.getHeader.mockResolvedValue({ data: van })
  attachmentApi.upload.mockResolvedValue(saved)
  router = createMemoryRouter([
    { path: '/', element: <ConfirmProvider><UnsavedChangesProvider>
      <QuickScan vehicle={van} onCancel={onCancel} onUnavailable={onUnavailable} />
    </UnsavedChangesProvider></ConfirmProvider> },
    { path: '/vehicles/:id/receipts/:file/review', element: <p>Review</p> },
  ])
  render(<StrictMode><LanguageProvider><RouterProvider router={router} /></LanguageProvider></StrictMode>)
})

afterEach(() => {
  cleanup()
  router.dispose()
  localStorage.removeItem('language')
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

it('shows the selected vehicle and permits camera cancellation without saving or sharing', () => {
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(english.dashboardLayout.scanReceipt)
  expect(screen.getByText(van.name).parentElement.textContent).toContain(van.license_plate)
  const camera = document.querySelector('input[capture=environment]')
  const open = vi.spyOn(camera, 'click')
  fireEvent.click(button(english.receipt.camera))
  expect(open).toHaveBeenCalledOnce()
  fireEvent.change(camera, { target: { files: [] } })
  expect(save().disabled).toBe(true)
  fireEvent.click(button(english.common.cancel))
  expect(onCancel).toHaveBeenCalledOnce()
  expect(onUnavailable).not.toHaveBeenCalled()
  expect(vehicleApi.getHeader).not.toHaveBeenCalled()
  expect(attachmentApi.upload).not.toHaveBeenCalled()
})

it('protects a selection on cancel and clears it on removal', async () => {
  const file = choose()
  fireEvent.click(button(english.common.cancel))
  await act(async () => { fireEvent.click(button(english.unsavedChanges.stay)) })
  expect(onCancel).not.toHaveBeenCalled()
  expect(screen.getByText(file.name)).toBeTruthy()
  fireEvent.click(button(english.receipt.remove))
  expect(save().disabled).toBe(true)
  fireEvent.click(button(english.common.cancel))
  expect(onCancel).toHaveBeenCalledOnce()
  expect(attachmentApi.upload).not.toHaveBeenCalled()
})

it('discards late camera previews and saves only the most recent photo', async () => {
  const reads = []
  vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementation(function () {
    reads.push((url) => {
      Object.defineProperty(this, 'result', { value: url })
      this.dispatchEvent(new Event('loadend'))
    })
  })
  const camera = document.querySelector('input[capture=environment]')
  const capture = name => {
    const file = new File(['photo'], name, { type: 'image/jpeg' })
    fireEvent.change(camera, { target: { files: [file] } })
    return file
  }
  capture('first.jpg')
  act(() => reads[0]('data:image/jpeg;base64,AAAA'))
  expect(screen.getByRole('img').src).toBe('data:image/jpeg;base64,AAAA')
  capture('second.jpg')
  expect(screen.queryByRole('img')).toBeNull()
  const latest = capture('third.jpg')
  act(() => reads[2]('data:image/jpeg;base64,CCCC'))
  act(() => reads[1]('data:image/jpeg;base64,BBBB'))
  expect(screen.getByRole('img').src).toBe('data:image/jpeg;base64,CCCC')
  expect(attachmentApi.upload).not.toHaveBeenCalled()
  fireEvent.click(save())
  await screen.findByText('Review')
  expect(attachmentApi.upload).toHaveBeenCalledExactlyOnceWith(latest, expect.any(Object))
})

it('waits for explicit save, retries with one upload key and opens only the confirmed receipt', async () => {
  attachmentApi.upload.mockRejectedValueOnce(new Error('Lost response'))
  const file = choose()
  expect(vehicleApi.getHeader).not.toHaveBeenCalled()
  expect(attachmentApi.upload).not.toHaveBeenCalled()
  fireEvent.click(save())
  expect((await screen.findByRole('alert')).textContent).toBe(english.vehicleDocuments.uploadError)
  expect(vehicleApi.getHeader).toHaveBeenCalledExactlyOnceWith(van.id)
  expect(attachmentApi.upload).toHaveBeenCalledExactlyOnceWith(file, {
    vehicleId: van.id, identity: owner, category: 'receipt', operationKey: expect.any(String),
  })
  expect(screen.getByText(file.name)).toBeTruthy()
  fireEvent.click(save())
  await screen.findByText('Review')
  expect(attachmentApi.upload).toHaveBeenCalledTimes(2)
  expect(attachmentApi.upload.mock.calls[0]).toEqual(attachmentApi.upload.mock.calls[1])
  expect(router.state.location).toMatchObject({
    pathname: '/vehicles/4/receipts/19/review', search: '', hash: '', state: null,
  })
})

it('keeps the file in the picker offline and never submits automatically on reconnect', async () => {
  online.mockReturnValue(false)
  fireEvent(window, new Event('offline'))
  const file = choose()
  expect(screen.getByRole('status').textContent).toBe(english.dashboardLayout.scanOffline)
  expect(save().disabled).toBe(true)
  online.mockReturnValue(true)
  fireEvent(window, new Event('online'))
  expect(screen.getByText(file.name)).toBeTruthy()
  expect(vehicleApi.getHeader).not.toHaveBeenCalled()
  expect(attachmentApi.upload).not.toHaveBeenCalled()
  fireEvent.click(save())
  await screen.findByText('Review')
})

it.each([{ archived: true }, { id: 9 }, { name: 'Changed' }, { license_plate: 'OTHER' }])(
  'refuses to upload when the vehicle has changed (%j)', async change => {
    vehicleApi.getHeader.mockResolvedValue({ data: { ...van, ...change } })
    choose()
    fireEvent.click(save())
    expect((await screen.findByRole('alert')).textContent).toBe(english.dashboardLayout.vehicleUnavailable)
    expect(attachmentApi.upload).not.toHaveBeenCalled()
  })

it('refreshes a stale vehicle list only when cancellation is confirmed', async () => {
  vehicleApi.getHeader.mockRejectedValue({ response: { status: 404 } })
  const file = choose()
  fireEvent.click(save())
  expect((await screen.findByRole('alert')).textContent).toBe(english.dashboardLayout.vehicleUnavailable)
  fireEvent.click(button(english.common.cancel))
  await act(async () => { fireEvent.click(button(english.unsavedChanges.stay)) })
  expect(screen.getByText(file.name)).toBeTruthy()
  expect(onUnavailable).not.toHaveBeenCalled()
  fireEvent.click(button(english.common.cancel))
  await act(async () => { fireEvent.click(button(english.unsavedChanges.discard)) })
  expect(onUnavailable).toHaveBeenCalledOnce()
  expect(onCancel).toHaveBeenCalledOnce()
  expect(attachmentApi.upload).not.toHaveBeenCalled()
})

it('rejects another vehicle’s receipt even if the upload reports success', async () => {
  attachmentApi.upload.mockResolvedValue({ data: { attachment: { id: 19, vehicle_id: 9 } } })
  choose()
  fireEvent.click(save())
  await screen.findByRole('alert')
  expect(router.state.location.pathname).toBe('/')
})

it.each(['account change', 'unmount'])('ignores a pending vehicle check after %s', async change => {
  const header = Promise.withResolvers()
  vehicleApi.getHeader.mockReturnValue(header.promise)
  const file = choose()
  fireEvent.click(save())
  if (change === 'unmount') cleanup()
  else {
    getBoundIdentity.mockReturnValue({ ...owner, generation: 'c'.repeat(64) })
    fireEvent(window, new Event('offline-identity-changed'))
    expect(screen.queryByText(file.name)).toBeNull()
  }
  await act(async () => { header.resolve({ data: van }) })
  expect(attachmentApi.upload).not.toHaveBeenCalled()
})

it('locks the picker during upload and ignores late acknowledgements after identity changes', async () => {
  const upload = Promise.withResolvers()
  attachmentApi.upload.mockReturnValue(upload.promise)
  choose()
  await act(async () => { fireEvent.click(save()) })
  const saving = button(english.receipt.scanBannerUploading)
  expect(saving.disabled).toBe(true)
  expect(button(english.receipt.remove).disabled).toBe(true)
  fireEvent.click(saving)
  expect(attachmentApi.upload).toHaveBeenCalledOnce()
  getBoundIdentity.mockReturnValue(null)
  fireEvent(window, new Event('offline-identity-changed'))
  await act(async () => { upload.resolve(saved) })
  expect(router.state.location.pathname).toBe('/')
  expect(screen.getByRole('alert').textContent).toBe(english.auth.sessionExpired)
})
