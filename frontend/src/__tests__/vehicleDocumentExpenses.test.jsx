import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LanguageProvider } from '../contexts/LanguageContext'
import VehicleDocuments from '../pages/vehicles/VehicleDocuments'
import { attachmentApi, vehicleApi } from '../services/api'

vi.mock('../services/api', () => ({
  default: {},
  vehicleApi: { getHeader: vi.fn() },
  attachmentApi: { getAll: vi.fn(), upload: vi.fn(), update: vi.fn(), retryOcr: vi.fn() },
}))

const van = { id: 4, name: 'Van', archived: false }
const receipt = {
  id: 17, vehicle_id: 4, entry_id: null, expense_link: null,
  filename: 'private.jpg', category: 'receipt', is_image: true, ocr_snippet: 'Private merchant',
}

beforeEach(() => {
  localStorage.setItem('language', 'en')
  vehicleApi.getHeader.mockResolvedValue({ data: van })
})

afterEach(() => {
  cleanup()
  localStorage.removeItem('language')
  vi.resetAllMocks()
})

async function documents(attachments) {
  attachmentApi.getAll.mockResolvedValue({ data: { attachments, total: attachments.length, pages: 1 } })
  const router = createMemoryRouter([
    { path: '/vehicles/:id/search', element: <VehicleDocuments /> },
    { path: '/vehicles/:id/receipts/:attachmentId/review', element: <div>Review</div> },
    { path: '/vehicles/:id/:kind/add', element: <div>Edit</div> },
  ], { initialEntries: ['/vehicles/4/search'] })
  render(<LanguageProvider><RouterProvider router={router} /></LanguageProvider>)
  await screen.findByText(attachments[0].filename)
  return router
}

it.each([
  { ...receipt, ocr_state: 'queued' },
  { ...receipt, id: 23, filename: 'invoice.pdf', category: 'invoice', is_image: false, is_pdf: true, ocr_state: 'failed' },
  { ...receipt, id: 24, filename: 'policy.pdf', category: 'insurance', is_image: false, is_pdf: true, ocr_state: 'failed' },
  { ...receipt, id: 25, filename: 'policy.png', category: 'insurance_document', ocr_state: 'queued' },
])('reviews an unlinked $filename even when OCR is $ocr_state', async file => {
  const router = await documents([file])
  expect(screen.queryByRole('button', { name: 'Open expense' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Create expense' }))
  expect(router.state.location).toMatchObject({
    pathname: `/vehicles/4/receipts/${file.id}/review`, search: '', hash: '', state: null,
  })
  expect(attachmentApi.upload).not.toHaveBeenCalled()
  expect(attachmentApi.update).not.toHaveBeenCalled()
  expect(attachmentApi.retryOcr).not.toHaveBeenCalled()
})

it.each(['fuel', 'insurance'])('opens the resolved %s parent even if the category changed', async kind => {
  const router = await documents([{
    ...receipt, category: 'photo', entry_id: kind === 'insurance' ? null : 40, expense_link: { kind, id: 40 },
  }])
  expect(screen.queryByRole('button', { name: 'Create expense' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Open expense' }))
  expect(router.state.location).toMatchObject({
    pathname: `/vehicles/4/${kind}/add`, search: '?edit=40', hash: '', state: null,
  })
})

it('keeps existing expenses accessible on archived vehicles but hides creation while loading and after archive confirmation', async () => {
  const header = Promise.withResolvers()
  vehicleApi.getHeader.mockReturnValueOnce(header.promise)
  await documents([receipt, { ...receipt, id: 18, filename: 'linked.jpg', entry_id: 20, expense_link: { kind: 'service', id: 20 } }])
  expect(screen.queryByRole('button', { name: /expense/i })).toBeNull()
  await act(async () => header.resolve({ data: { ...van, archived: true } }))
  expect(screen.getByRole('button', { name: 'Open expense' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Create expense' })).toBeNull()
})

it('offers neither action for ambiguous links, unrelated files or unsupported documents', async () => {
  const cases = [
    { expense_link: undefined }, // cached response from before policy links were included
    { entry_id: 40 },
    { expense_link: { kind: 'unavailable', id: 40 } },
    { expense_link: { kind: 'fuel', id: 0 } },
    { vehicle_id: 5 },
    { vehicle_id: 5, expense_link: { kind: 'repair', id: 40 } },
    { category: 'manual' },
    { category: 'photo' },
    { is_image: false, is_pdf: false },
  ]
  await documents(cases.map((details, index) => ({ ...receipt, id: index + 1, filename: `file-${index}`, ...details })))
  expect(screen.getAllByText(/^file-/)).toHaveLength(cases.length)
  expect(screen.queryByRole('button', { name: /expense/i })).toBeNull()
})

it('shows the newly uploaded receipt even if it did not match the previous search', async () => {
  const router = await documents([{ ...receipt, category: 'manual', filename: 'handbook.pdf', id: 22 }])
  const search = screen.getByRole('searchbox')
  fireEvent.change(search, { target: { value: 'handbook' } })
  await screen.findByText(/"handbook"/)
  attachmentApi.getAll.mockResolvedValue({ data: { attachments: [receipt], total: 1, pages: 1 } })
  attachmentApi.upload.mockResolvedValue({ data: { attachment: receipt, ocr_status: 'pending' } })
  fireEvent.click(screen.getByRole('button', { name: 'Upload' }))
  const invoice = new File(['saved'], 'private.pdf', { type: 'application/pdf' })
  fireEvent.change(document.querySelector('input[type=file]'), { target: { files: [invoice] } })
  fireEvent.click(screen.getAllByRole('button', { name: 'Upload' }).at(-1))
  fireEvent.click(await screen.findByRole('button', { name: 'Create expense' }))
  expect(attachmentApi.upload).toHaveBeenCalledOnce()
  expect(attachmentApi.getAll.mock.calls.at(-1)[0].q).toBeUndefined()
  expect(router.state.location.pathname).toBe('/vehicles/4/receipts/17/review')
})
