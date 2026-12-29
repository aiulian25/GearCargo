import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { translations } from '../i18n/translations'
import { attachmentApi } from '../services/api'
import AttachmentViewer from '../components/ui/AttachmentViewer'

vi.mock('../services/api', () => ({ attachmentApi: {
  getViewUrl: id => `/api/attachments/${id}/view`, download: vi.fn(), downloadClean: vi.fn(),
} }))
vi.mock('../contexts/LanguageContext', () => ({ useTranslation: () => ({
  t: key => key.split('.').reduce((v, k) => v?.[k], translations.en) || key,
}) }))

const photo = { id: 1, file_type: 'image/jpeg', original_filename: 'private-receipt-12345678901234567890.jpg' }
const pdf = { id: 2, file_type: 'application/pdf', original_filename: 'employer.pdf' }
const copy = new Blob(['clean image'], { type: 'image/jpeg' })
const labels = translations.en.attachments
const button = name => screen.getByRole('button', { name })
const view = (attachments = [photo]) => render(<AttachmentViewer isOpen onClose={vi.fn()} attachments={attachments} />)
const saved = vi.fn()

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('navigator', { share: vi.fn(), canShare: vi.fn(() => true) })
  vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:copy'), revokeObjectURL: vi.fn() })
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () {
    saved(this.href, this.download)
  })
  attachmentApi.download.mockResolvedValue({ data: new Blob(['original PDF'], { type: 'application/pdf' }) })
  attachmentApi.downloadClean.mockResolvedValue({ data: copy })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('keeps keyboard access to the viewer actions and restores focus on close', () => {
  const trigger = document.createElement('button')
  document.body.appendChild(trigger)
  trigger.focus()
  const { unmount } = view()
  expect(document.activeElement).toBe(button('Close'))
  fireEvent.keyDown(document.activeElement, { key: 'Tab', shiftKey: true })
  expect(document.activeElement).toBe(button(labels.shareFile))
  fireEvent.keyDown(document.activeElement, { key: 'Tab' })
  expect(document.activeElement).toBe(button('Close'))
  unmount()
  expect(document.activeElement).toBe(trigger)
  trigger.remove()
})

it('downloads the generated copy with a neutral name even when native file sharing is unavailable', async () => {
  vi.useFakeTimers()
  navigator.canShare.mockReturnValue(false)
  view()
  expect(screen.queryByRole('button', { name: labels.shareFile })).toBeNull()
  expect(attachmentApi.downloadClean).not.toHaveBeenCalled()
  fireEvent.error(screen.getByRole('img'))
  expect(screen.getByText(labels.previewFailed)).toBeTruthy()
  await act(async () => fireEvent.click(button('Download')))
  expect(attachmentApi.downloadClean).toHaveBeenCalledWith(photo.id, expect.any(AbortSignal))
  expect(attachmentApi.download).not.toHaveBeenCalled()
  expect(URL.createObjectURL).toHaveBeenCalledWith(copy)
  expect(saved).toHaveBeenCalledWith('blob:copy', 'attachment.jpg')
  expect(document.querySelector('a[download]')).toBeNull()
  expect(URL.revokeObjectURL).not.toHaveBeenCalled()
  vi.runAllTimers()
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:copy')
})

it.each([
  [photo, 'image/jpeg', 'attachment.jpg'],
  [{ ...photo, file_type: 'image/webp' }, 'image/png', 'attachment.png'],
  [pdf, 'application/pdf', 'attachment.pdf'],
  [{ ...pdf, file_type: 'application/octet-stream', original_filename: 'client.xlsx' }, 'application/pdf', 'attachment.pdf'],
])('shares only a clean file for $0.file_type', async (attachment, type, name) => {
  const data = new Blob(['ready to share'], { type })
  attachmentApi.downloadClean.mockResolvedValue({ data })
  view([attachment])
  expect(screen.getByText(type === 'application/pdf' ? labels.cleanPdf : labels.cleanImage)).toBeTruthy()
  fireEvent.click(button(labels.shareFile))
  await waitFor(() => expect(navigator.share).toHaveBeenCalledTimes(1))
  const [payload] = navigator.share.mock.calls[0]
  expect(Object.keys(payload)).toEqual(['files'])
  expect(payload.files).toHaveLength(1)
  expect(payload.files[0]).toBeInstanceOf(File)
  expect(payload.files[0]).toMatchObject({ type, name, size: data.size, lastModified: 0 })
  expect(navigator.canShare).toHaveBeenLastCalledWith(payload)
  expect(saved).not.toHaveBeenCalled()
})

it('requires a new tap if mobile user activation expires, without fetching a second time', async () => {
  navigator.share.mockRejectedValueOnce(new DOMException('User gesture needed', 'NotAllowedError'))
  view()
  fireEvent.click(button(labels.shareFile))
  await screen.findByText(labels.shareReady)
  const first = navigator.share.mock.calls[0][0].files[0]
  fireEvent.click(button(labels.shareFile))
  expect(navigator.share.mock.calls[1][0].files[0]).toBe(first)
  await screen.findByText(labels.cleanImage)
  expect(attachmentApi.downloadClean).toHaveBeenCalledTimes(1)
})

it('keeps one pair of navigation buttons beside the scrolling thumbnails', () => {
  view([photo, { ...photo, id: 7, original_filename: 'second.jpg' }])
  const strip = screen.getByRole('tablist')
  expect(strip.previousElementSibling).toBe(button('Previous'))
  expect(strip.nextElementSibling).toBe(button('Next'))
  expect(button('Previous').disabled).toBe(true)
  fireEvent.keyDown(window, { key: 'ArrowRight' })
  expect(screen.getByRole('tab', { selected: true }).title).toBe('second.jpg')
  expect(button('Next').disabled).toBe(true)
  fireEvent.click(button('Previous'))
  expect(screen.getByRole('tab', { selected: true }).title).toBe(photo.original_filename)
})

it('discards the prepared file when the selection changes and treats cancellation as a no-op', async () => {
  navigator.userActivation = { isActive: false }
  view([photo, { ...photo, id: 7 }])
  fireEvent.click(button(labels.shareFile))
  await screen.findByText(labels.shareReady)
  expect(navigator.share).not.toHaveBeenCalled()
  fireEvent.click(button('Next'))
  navigator.userActivation.isActive = true
  navigator.share.mockRejectedValueOnce(new DOMException('Cancelled', 'AbortError'))
  await act(async () => fireEvent.click(button(labels.shareFile)))
  expect(attachmentApi.downloadClean).toHaveBeenLastCalledWith(7, expect.any(AbortSignal))
  expect(navigator.share).toHaveBeenCalledTimes(1)
  expect(screen.getByText(labels.cleanImage)).toBeTruthy()
  expect(saved).not.toHaveBeenCalled()
})

it.each(['Download', labels.shareFile])('cancels a slow %s on navigation or close', async action => {
  let finish
  attachmentApi.downloadClean.mockImplementation(() => new Promise(resolve => { finish = resolve }))
  const { unmount } = view([photo, { ...photo, id: 8 }])
  fireEvent.click(button(action))
  const signal = attachmentApi.downloadClean.mock.calls[0][1]
  expect(button('Download').disabled).toBe(true)
  expect(button(labels.shareFile).disabled).toBe(true)
  if (action === 'Download') fireEvent.click(button('Next'))
  else unmount()
  expect(signal.aborted).toBe(true)
  await act(async () => finish({ data: copy }))
  expect(navigator.share).not.toHaveBeenCalled()
  expect(saved).not.toHaveBeenCalled()
})

it('does not substitute the PDF preview if a clean copy fails or the response is invalid', async () => {
  attachmentApi.downloadClean.mockRejectedValueOnce(new Error('busy'))
    .mockResolvedValueOnce({ data: new Blob(['unexpected'], { type: 'text/html' }) })
  view([pdf])
  await waitFor(() => expect(document.querySelector('iframe')?.getAttribute('src')).toBe('blob:copy#toolbar=0'))
  fireEvent.click(button('Download'))
  await screen.findByText(labels.cleanFailed)
  fireEvent.click(button(labels.shareFile))
  await screen.findByText(labels.cleanFailed)
  expect(attachmentApi.download).toHaveBeenCalledTimes(1)
  expect(navigator.share).not.toHaveBeenCalled()
  expect(saved).not.toHaveBeenCalled()
})

it.each([[415, 'cleanUnsupported'], [422, 'cleanInvalid'], [503, 'cleanUnavailable']])(
  'explains conversion error %i without using the original', async (status, label) => {
    attachmentApi.downloadClean.mockRejectedValueOnce({ response: { status } })
    view()
    fireEvent.click(button('Download'))
    await screen.findByText(labels[label])
    expect(attachmentApi.download).not.toHaveBeenCalled()
    expect(saved).not.toHaveBeenCalled()
  },
)

it('checks the actual file against device limits and offers a download when rejected', async () => {
  navigator.canShare.mockImplementation(({ files }) => files[0].size < copy.size)
  view()
  fireEvent.click(button(labels.shareFile))
  await screen.findByText(labels.shareFailed)
  expect(navigator.share).not.toHaveBeenCalled()
  fireEvent.click(button('Download'))
  await waitFor(() => expect(saved).toHaveBeenCalledTimes(1))
})
