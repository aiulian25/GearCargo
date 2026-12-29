import { StrictMode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import ScanReceiptBanner from '../components/ui/ScanReceiptBanner'
import AttachmentViewer from '../components/ui/AttachmentViewer'
import { attachmentApi } from '../services/api'
import { translations } from '../i18n/translations'
import { getBoundIdentity } from '../utils/offlineIdentity'
import { ocrFinished, ocrLabel } from '../utils/ocrStatus'

vi.mock('../services/api', () => ({ attachmentApi: { upload: vi.fn(), getOcr: vi.fn(), retryOcr: vi.fn(),
  getViewUrl: () => '/receipt.pdf', download: vi.fn().mockResolvedValue({ data: new Blob(['pdf']) }) } }))
vi.mock('../contexts/LanguageContext', () => ({ useTranslation: () => ({ t: key => key.split('.').reduce((v, k) => v?.[k], translations.en) || key }) }))
vi.mock('../utils/offlineIdentity', () => ({ getBoundIdentity: vi.fn(() => null) }))
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  attachmentApi.upload.mockReset()
  attachmentApi.getOcr.mockReset()
  attachmentApi.retryOcr.mockReset()
  getBoundIdentity.mockReset()
})

const pdf = () => new File(['pdf'], 'receipt.pdf', { type: 'application/pdf' })
const savedFile = id => ({ data: { attachment: { id, vehicle_id: 1, ocr_state: 'queued', ocr_processed: false } } })
const finished = text => ({ data: { ocr_state: 'done', ocr_processed: true, has_text: !!text, ocr_text: text } })
const advance = ms => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const scan = (attachmentId, status, canRetry, text = '') =>
  expect.objectContaining({ attachmentId, status, canRetry, text })

it('reports the saved ID before recognition and only publishes text once processing finishes', async () => {
  vi.useFakeTimers()
  const saved = vi.fn(), change = vi.fn()
  const lastRead = Promise.withResolvers()
  attachmentApi.upload.mockResolvedValue(savedFile(17))
  attachmentApi.getOcr
    .mockResolvedValueOnce({ data: { ocr_state: 'retry', ocr_processed: false, ocr_text: 'old text' } })
    .mockReturnValueOnce(lastRead.promise)
  render(<StrictMode>
    <ScanReceiptBanner receiptFile={pdf()} vehicleId={1} onUploadComplete={saved} onScanChange={change} />
  </StrictMode>)
  await advance(0)
  expect(saved).toHaveBeenCalledWith(17)
  expect(change).toHaveBeenLastCalledWith(scan(17, 'processing', false))
  expect(attachmentApi.getOcr).not.toHaveBeenCalled()
  await advance(3000)
  expect(change).toHaveBeenLastCalledWith(scan(17, 'processing', false))
  expect(document.body.textContent).toContain(translations.en.ocrQueue.retry)
  expect(screen.queryByRole('button', { name: 'Re-scan' })).toBeNull()
  await advance(15000)
  expect(attachmentApi.getOcr.mock.calls.map(([id]) => id)).toEqual([17, 17])
  await act(async () => lastRead.resolve(finished('Fuel\n£48.20')))
  expect(change).toHaveBeenLastCalledWith(scan(17, 'ready', false, 'Fuel\n£48.20'))
  await advance(60000)
  expect(attachmentApi.getOcr).toHaveBeenCalledTimes(2)
  expect(attachmentApi.retryOcr).not.toHaveBeenCalled()
  expect(saved).toHaveBeenCalledOnce()
  expect(attachmentApi.upload).toHaveBeenCalledOnce()
})

it('reads completed text from the OCR endpoint when upload metadata omits it', async () => {
  vi.useFakeTimers()
  const change = vi.fn(), saved = vi.fn()
  attachmentApi.upload.mockResolvedValue({ data: { attachment: {
    id: 17, vehicle_id: 1, ocr_state: 'done', ocr_processed: true, has_text: true,
  } } })
  attachmentApi.getOcr.mockResolvedValue(finished('Previously processed receipt'))
  render(<ScanReceiptBanner receiptFile={pdf()} vehicleId={1} onUploadComplete={saved} onScanChange={change} />)
  await advance(0)
  await advance(3000)
  expect(saved.mock.calls).toEqual([[17]])
  expect(change).toHaveBeenLastCalledWith(scan(17, 'ready', false, 'Previously processed receipt'))
  expect(change.mock.calls.some(([value]) => value?.status === 'empty')).toBe(false)
  expect(attachmentApi.getOcr.mock.calls.map(([id]) => id)).toEqual([17])
  expect(attachmentApi.upload).toHaveBeenCalledOnce()
  expect(attachmentApi.retryOcr).not.toHaveBeenCalled()
})

it('pauses after twelve unanswered polls and checks the existing job on request', async () => {
  vi.useFakeTimers()
  const change = vi.fn()
  attachmentApi.upload.mockResolvedValue(savedFile(17))
  attachmentApi.getOcr.mockResolvedValue({ data: { ocr_state: 'running', ocr_processed: false } })
  render(<ScanReceiptBanner receiptFile={pdf()} vehicleId={1} onScanChange={change} />)
  await advance(0)
  await advance(60000)
  expect(attachmentApi.getOcr).toHaveBeenCalledTimes(12)
  expect(change).toHaveBeenLastCalledWith(scan(17, 'paused', false))
  attachmentApi.getOcr.mockResolvedValueOnce(finished('Late invoice'))
  fireEvent.click(screen.getByRole('button', { name: 'Check status' }))
  await advance(0)
  expect(change).toHaveBeenLastCalledWith(scan(17, 'ready', false, 'Late invoice'))
  expect(attachmentApi.getOcr).toHaveBeenCalledTimes(13)
  expect(attachmentApi.retryOcr).not.toHaveBeenCalled()
  expect(attachmentApi.upload).toHaveBeenCalledOnce()
})

it('ignores an old upload, a superseded poll and a late result after removal, even for identical file names', async () => {
  vi.useFakeTimers()
  const saved = vi.fn(), change = vi.fn()
  const firstUpload = Promise.withResolvers(), secondRead = Promise.withResolvers(), thirdRead = Promise.withResolvers()
  attachmentApi.upload.mockReturnValueOnce(firstUpload.promise)
    .mockResolvedValueOnce(savedFile(18)).mockResolvedValueOnce(savedFile(19))
  attachmentApi.getOcr.mockReturnValueOnce(secondRead.promise).mockReturnValueOnce(thirdRead.promise)
  const view = file => <ScanReceiptBanner receiptFile={file} vehicleId={1} onUploadComplete={saved} onScanChange={change} />
  const { rerender } = render(view(pdf()))
  await advance(0)
  rerender(view(pdf()))
  await advance(0)
  await advance(3000)
  rerender(view(pdf()))
  await advance(0)
  await act(async () => {
    firstUpload.resolve(savedFile(17))
    secondRead.resolve(finished('Wrong receipt'))
  })
  expect(saved.mock.calls).toEqual([[18], [19]])
  expect(change).toHaveBeenLastCalledWith(scan(19, 'processing', false))
  await advance(3000)
  rerender(view(null))
  await act(async () => thirdRead.resolve(finished('Removed receipt')))
  await advance(60000)
  expect(change).toHaveBeenLastCalledWith(null)
  expect(change.mock.calls.some(([value]) => value?.text)).toBe(false)
  expect(attachmentApi.getOcr.mock.calls.map(([id]) => id)).toEqual([18, 19])
})

it('cannot restart polling after the page closes with a read in flight', async () => {
  vi.useFakeTimers()
  const change = vi.fn(), read = Promise.withResolvers()
  attachmentApi.getOcr.mockReturnValueOnce(read.promise)
  const { unmount } = render(<ScanReceiptBanner attachmentId={17} vehicleId={1} onScanChange={change} />)
  await advance(0)
  expect(attachmentApi.getOcr).toHaveBeenCalledOnce()
  const [, signal] = attachmentApi.getOcr.mock.calls[0]
  unmount()
  expect(signal.aborted).toBe(true)
  change.mockClear()
  await act(async () => read.resolve({ data: { ocr_state: 'running' } }))
  await advance(60000)
  expect(change).not.toHaveBeenCalled()
  expect(attachmentApi.getOcr).toHaveBeenCalledOnce()
})

it('clears a pending scan and ignores its response after the signed-in session changes', async () => {
  vi.useFakeTimers()
  const change = vi.fn(), read = Promise.withResolvers()
  const identity = { owner_id: 1, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) }
  getBoundIdentity.mockReturnValue(identity)
  attachmentApi.upload.mockResolvedValue(savedFile(17))
  attachmentApi.getOcr.mockReturnValueOnce(read.promise)
  render(<ScanReceiptBanner receiptFile={pdf()} vehicleId={1} onScanChange={change} />)
  await advance(0)
  await advance(3000)
  expect(change).toHaveBeenLastCalledWith(scan(17, 'processing', false))
  getBoundIdentity.mockReturnValue({ ...identity, generation: 'c'.repeat(64) })
  act(() => { window.dispatchEvent(new Event('offline-identity-changed')) })
  await act(async () => read.resolve(finished('Previous session')))
  expect(change).toHaveBeenLastCalledWith(null)
  expect(change.mock.calls.some(([value]) => value?.text)).toBe(false)
  expect(attachmentApi.getOcr).toHaveBeenCalledOnce()
})

it('reopens a saved document read-only and recovers a failed status read without a new scan', async () => {
  const change = vi.fn(), saved = vi.fn()
  attachmentApi.getOcr.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(finished('Original receipt'))
  render(<ScanReceiptBanner attachmentId={17} vehicleId={1} onUploadComplete={saved} onScanChange={change} />)
  await waitFor(() => expect(change).toHaveBeenLastCalledWith(scan(17, 'error', false)))
  fireEvent.click(screen.getByRole('button', { name: 'Check status' }))
  await waitFor(() => expect(change).toHaveBeenLastCalledWith(scan(17, 'ready', false, 'Original receipt')))
  expect(attachmentApi.getOcr.mock.calls.map(([id]) => id)).toEqual([17, 17])
  expect(attachmentApi.upload).not.toHaveBeenCalled()
  expect(attachmentApi.retryOcr).not.toHaveBeenCalled()
  expect(saved).not.toHaveBeenCalled()
})

it('treats a missing text payload as an incomplete read and keeps Check status read-only', async () => {
  vi.useFakeTimers()
  const change = vi.fn(), check = Promise.withResolvers()
  attachmentApi.getOcr.mockResolvedValueOnce({ data: { ocr_state: 'done', has_text: true } })
    .mockReturnValueOnce(check.promise)
  render(<ScanReceiptBanner attachmentId={17} vehicleId={1} receiptFile={pdf()} onScanChange={change} />)
  await advance(0)
  expect(change).toHaveBeenLastCalledWith(scan(17, 'error', false))
  fireEvent.click(screen.getByRole('button', { name: 'Check status' }))
  expect(change).toHaveBeenLastCalledWith(scan(17, 'checking', false))
  expect(screen.queryByRole('button')).toBeNull()
  await act(async () => check.resolve(finished('Recovered text')))
  expect(change).toHaveBeenLastCalledWith(scan(17, 'ready', false, 'Recovered text'))
  expect(attachmentApi.upload).not.toHaveBeenCalled()
  expect(attachmentApi.retryOcr).not.toHaveBeenCalled()
})

it.each([
  ['empty', finished('')],
  ['failed', { data: { ocr_state: 'failed', ocr_error: 'processing_failed' } }],
  ['unavailable', { data: { ocr_state: 'unavailable' } }],
])('offers an explicit retry for a saved %s result and reuses the attachment', async (status, response) => {
  vi.useFakeTimers()
  const change = vi.fn(), retry = Promise.withResolvers()
  attachmentApi.getOcr.mockResolvedValueOnce(response).mockResolvedValueOnce(finished('Re-scanned receipt'))
  attachmentApi.retryOcr.mockReturnValueOnce(retry.promise)
  render(<ScanReceiptBanner attachmentId={17} vehicleId={1} onScanChange={change} />)
  await advance(0)
  expect(change).toHaveBeenLastCalledWith(scan(17, status, true))
  if (status === 'empty') expect(document.body.textContent).toContain(translations.en.attachments.ocrEmpty)
  expect(attachmentApi.retryOcr).not.toHaveBeenCalled()
  const button = screen.getByRole('button', { name: 'Re-scan' })
  fireEvent.click(button)
  fireEvent.click(button)
  expect(attachmentApi.retryOcr.mock.calls.map(([id]) => id)).toEqual([17])
  await act(async () => retry.resolve({ data: { ocr_state: 'queued', ocr_status: 'pending' } }))
  expect(change).toHaveBeenLastCalledWith(scan(17, 'processing', false))
  await advance(3000)
  expect(change).toHaveBeenLastCalledWith(scan(17, 'ready', false, 'Re-scanned receipt'))
  expect(attachmentApi.getOcr.mock.calls.map(([id]) => id)).toEqual([17, 17])
  expect(attachmentApi.upload).not.toHaveBeenCalled()
})

it('keeps a different document’s text when a manual retry finishes late', async () => {
  vi.useFakeTimers()
  const change = vi.fn(), retry = Promise.withResolvers()
  attachmentApi.getOcr.mockResolvedValueOnce(finished('')).mockResolvedValueOnce(finished('New receipt'))
  attachmentApi.retryOcr.mockReturnValueOnce(retry.promise)
  const view = id => <ScanReceiptBanner attachmentId={id} vehicleId={1} onScanChange={change} />
  const { rerender } = render(view(17))
  await advance(0)
  fireEvent.click(screen.getByRole('button', { name: 'Re-scan' }))
  rerender(view(18))
  await advance(0)
  await act(async () => retry.resolve({ data: { ocr_state: 'queued' } }))
  await advance(60000)
  expect(change).toHaveBeenLastCalledWith(scan(18, 'ready', false, 'New receipt'))
  expect(attachmentApi.getOcr.mock.calls.map(([id]) => id)).toEqual([17, 18])
  expect(attachmentApi.retryOcr.mock.calls.map(([id]) => id)).toEqual([17])
  expect(attachmentApi.upload).not.toHaveBeenCalled()
})

it('keeps a saved empty result retryable if a manual retry is rate limited', async () => {
  vi.useFakeTimers()
  const change = vi.fn()
  attachmentApi.getOcr.mockResolvedValue(finished(''))
  attachmentApi.retryOcr.mockRejectedValueOnce({ response: { status: 429 } })
  render(<ScanReceiptBanner attachmentId={17} vehicleId={1} onScanChange={change} />)
  await advance(0)
  fireEvent.click(screen.getByRole('button', { name: 'Re-scan' }))
  await advance(60000)
  expect(screen.getByRole('alert').textContent).toContain(translations.en.attachments.ocrRetryRateLimited)
  expect(change).toHaveBeenLastCalledWith(scan(17, 'empty', true))
  expect(screen.getByRole('button', { name: 'Re-scan' }).disabled).toBe(false)
  expect(attachmentApi.getOcr).toHaveBeenCalledOnce()
  expect(attachmentApi.retryOcr).toHaveBeenCalledOnce()
  expect(attachmentApi.upload).not.toHaveBeenCalled()
})

it('keeps the saved attachment when scanning is full and explains retry', async () => {
  attachmentApi.upload.mockResolvedValue({ data: { attachment: { id: 17, ocr_state: 'failed', ocr_error: 'queue_full' } } })
  const saved = vi.fn()
  render(<ScanReceiptBanner receiptFile={pdf()}
    vehicleId={1} onUploadComplete={saved} />)
  await waitFor(() => expect(saved).toHaveBeenCalledWith(17))
  expect(screen.getByText(/File saved.*Scan queue is full.*Documents/)).toBeTruthy()
  expect(attachmentApi.getOcr).not.toHaveBeenCalled()
})

it.each([false, true])('shows PDF scan failure with a retry (auto-open=%s)', async (initialShowOcr) => {
  attachmentApi.getOcr.mockResolvedValue({ data: { ocr_state: 'failed', ocr_processed: false, ocr_error: 'processing_failed' } })
  render(<AttachmentViewer isOpen initialShowOcr={initialShowOcr} onClose={() => {}} attachments={[
    { id: 18, filename: 'receipt.pdf', file_type: 'application/pdf', is_pdf: true, view_url: '/receipt.pdf' },
  ]} />)
  if (!initialShowOcr) fireEvent.click(screen.getByTitle(translations.en.attachments.ocrText))
  expect(await screen.findByText('Scan failed')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Re-scan' })).toBeTruthy()
})

it('discards a late viewer read on document change and stops polling on close', async () => {
  vi.useFakeTimers()
  const first = Promise.withResolvers()
  attachmentApi.getOcr.mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce(finished('Second document'))
    .mockResolvedValueOnce({ data: { ocr_state: 'running' } })
  const view = (id, isOpen = true) => <AttachmentViewer isOpen={isOpen} initialShowOcr onClose={() => {}}
    attachment={{ id, filename: 'receipt.jpg', file_type: 'image/jpeg', is_image: true }} />
  const { rerender } = render(view(17))
  await advance(0)
  rerender(view(18))
  await advance(0)
  await act(async () => first.resolve(finished('First document')))
  expect(screen.queryByText('First document')).toBeNull()
  expect(screen.getByText('Second document')).toBeTruthy()
  rerender(view(19))
  await advance(0)
  expect(screen.queryByText('Second document')).toBeNull()
  rerender(view(19, false))
  await advance(60000)
  expect(attachmentApi.getOcr.mock.calls.map(([id]) => id)).toEqual([17, 18, 19])
  expect(attachmentApi.upload).not.toHaveBeenCalled()
  expect(attachmentApi.retryOcr).not.toHaveBeenCalled()
})

it('distinguishes queued, running, retrying and terminal states in every language', () => {
  for (const lang of ['en', 'ro', 'es']) {
    const t = key => key.split('.').reduce((value, part) => value?.[part], translations[lang])
    for (const key of ['checking', 'complete', 'paused', 'readError', 'check']) {
      expect(t(`ocrQueue.${key}`)).toBeTruthy()
    }
    for (const state of ['queued', 'running', 'retry', 'failed', 'unavailable']) {
      expect(ocrLabel({ ocr_state: state }, t)).toBeTruthy()
      expect(ocrFinished({ ocr_state: state })).toBe(['failed', 'unavailable'].includes(state))
    }
    expect(ocrFinished({ ocr_processed: true })).toBe(true)
  }
})
