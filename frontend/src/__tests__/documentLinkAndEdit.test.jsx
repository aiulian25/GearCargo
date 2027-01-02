// FIX-217 on the documents page: a link that answers late does not replace what the person opened,
// and a save that answers late does not close the edit of another document.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LanguageProvider } from '../contexts/LanguageContext'
import VehicleDocuments from '../pages/vehicles/VehicleDocuments'
import { attachmentApi, vehicleApi } from '../services/api'

vi.mock('../services/api', () => ({
  default: {},
  vehicleApi: { getHeader: vi.fn() },
  attachmentApi: { getAll: vi.fn(), get: vi.fn(), update: vi.fn(), upload: vi.fn(), retryOcr: vi.fn(),
    getViewUrl: id => `/api/attachments/${id}/view` },
}))
vi.mock('../components/ui/AttachmentViewer', () => ({
  default: ({ isOpen, attachments }) => (isOpen ? <div role="dialog" aria-label="Viewer">{attachments[0].filename}</div> : null),
}))

const invoiceA = { id: 3, revision: 7, vehicle_id: 4, filename: 'invoiceA.png', category: 'photo', description: 'A corrected', is_image: true }
const receiptB = { id: 4, revision: 2, vehicle_id: 4, filename: 'receiptB.png', category: 'receipt', description: 'B original', is_image: true }
function held() {
  let answer
  const promise = new Promise(resolve => { answer = resolve })
  return { promise, answer }
}
let router

async function open(path) {
  attachmentApi.getAll.mockResolvedValue({ data: { attachments: [invoiceA, receiptB], total: 2, pages: 1 } })
  router = createMemoryRouter([{ path: '/vehicles/:id/search', element: <VehicleDocuments /> }], { initialEntries: [path] })
  render(<LanguageProvider><RouterProvider router={router} /></LanguageProvider>)
  await screen.findByText(receiptB.filename)
}
const row = file => screen.getByText(file.filename).closest('.card')

beforeEach(() => {
  localStorage.setItem('language', 'en')
  vehicleApi.getHeader.mockResolvedValue({ data: { id: 4, name: 'Van', archived: false } })
})
afterEach(() => {
  cleanup()
  router?.dispose()
  localStorage.removeItem('language')
  vi.resetAllMocks()
})

it('keeps the document the person opened when a link to another one answers afterwards', async () => {
  const link = held()
  attachmentApi.get.mockReturnValue(link.promise)
  await open('/vehicles/4/search?open=3')

  fireEvent.click(within(row(receiptB)).getByRole('button', { name: 'Open file' }))
  await act(async () => { link.answer({ data: invoiceA }) })

  expect(screen.getByRole('dialog', { name: 'Viewer' }).textContent).toBe(receiptB.filename)
  await waitFor(() => expect(router.state.location.search).toBe(''))
})

it('still opens the linked document when nothing else was opened', async () => {
  attachmentApi.get.mockResolvedValue({ data: invoiceA })
  await open('/vehicles/4/search?open=3')

  expect((await screen.findByRole('dialog', { name: 'Viewer' })).textContent).toBe(invoiceA.filename)
})

it('leaves the edit of another document open when an earlier save answers', async () => {
  const firstSave = held()
  attachmentApi.update.mockReturnValueOnce(firstSave.promise)
  await open('/vehicles/4/search')

  fireEvent.click(within(row(invoiceA)).getByRole('button', { name: 'Edit details' }))
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  fireEvent.click(within(row(receiptB)).getByRole('button', { name: 'Edit details' }))
  const note = () => screen.getByDisplayValue(/B /)
  fireEvent.change(screen.getByDisplayValue('B original'), { target: { value: 'B being typed' } })
  await act(async () => { firstSave.answer({ data: { attachment: { ...invoiceA, revision: 8 } } }) })

  expect(note().value).toBe('B being typed')
  expect(screen.getByRole('button', { name: 'Save' }).disabled).toBe(false)
  expect(attachmentApi.update.mock.calls[0][0]).toBe(invoiceA.id)

  attachmentApi.update.mockResolvedValueOnce({ data: { attachment: { ...receiptB, revision: 3, description: 'B being typed' } } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(attachmentApi.update).toHaveBeenCalledTimes(2))
  const [id, body, options] = attachmentApi.update.mock.calls[1]
  expect([id, body.description, options.headers['If-Match']]).toEqual([receiptB.id, 'B being typed', '"2"'])
})


// FIX-223: a save refused because the document changed shows what is saved now and keeps the draft.
const conflict = () => Object.assign(new Error('conflict'), { response: { status: 409, data: { code: 'REVISION_CONFLICT' } } })
async function editDescription(file, text) {
  fireEvent.click(within(row(file)).getByRole('button', { name: 'Edit details' }))
  const dialog = await screen.findByRole('dialog')
  fireEvent.change(within(dialog).getByLabelText('Notes'), { target: { value: text } })
  return dialog
}
const save = dialog => act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Save' })) })
const sentVersion = call => attachmentApi.update.mock.calls[call][2].headers['If-Match']

it('shows the value saved elsewhere beside the draft and saves again only when asked', async () => {
  await open('/vehicles/4/search')
  const dialog = await editDescription(receiptB, 'My draft')
  attachmentApi.update.mockRejectedValueOnce(conflict())
  attachmentApi.get.mockResolvedValue({ data: { ...receiptB, revision: 3, description: 'Saved by someone else' } })

  await save(dialog)

  expect(attachmentApi.update).toHaveBeenCalledTimes(1)
  expect(within(dialog).getByRole('alert').textContent).toContain('Notes: Saved by someone else')
  expect(within(dialog).getByLabelText('Notes').value).toBe('My draft')

  attachmentApi.update.mockResolvedValue({ data: { attachment: { ...receiptB, revision: 4, description: 'My draft' } } })
  await save(dialog)

  expect([sentVersion(0), sentVersion(1)]).toEqual(['"2"', '"3"'])
  expect(attachmentApi.update.mock.calls[1][1].description).toBe('My draft')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

it('reopens on the current value after a refused save is cancelled', async () => {
  await open('/vehicles/4/search')
  const dialog = await editDescription(receiptB, 'My draft')
  attachmentApi.update.mockRejectedValueOnce(conflict())
  attachmentApi.get.mockResolvedValue({ data: { ...receiptB, revision: 3, description: 'Saved by someone else' } })
  await save(dialog)

  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  fireEvent.click(within(row(receiptB)).getByRole('button', { name: 'Edit details' }))

  const reopened = await screen.findByRole('dialog')
  expect(within(reopened).getByLabelText('Notes').value).toBe('Saved by someone else')
  expect(within(reopened).queryByRole('alert')).toBeNull()
})

it('saves straight away when only a finished scan changed the version', async () => {
  await open('/vehicles/4/search')
  const dialog = await editDescription(receiptB, 'My draft')
  attachmentApi.update.mockRejectedValueOnce(conflict())
    .mockResolvedValue({ data: { attachment: { ...receiptB, revision: 5, description: 'My draft' } } })
  attachmentApi.get.mockResolvedValue({ data: { ...receiptB, revision: 4, ocr_state: 'done' } })

  await save(dialog)

  expect([sentVersion(0), sentVersion(1)]).toEqual(['"2"', '"4"'])
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

it('says so and drops the row when the document was deleted meanwhile', async () => {
  await open('/vehicles/4/search')
  const dialog = await editDescription(receiptB, 'My draft')
  attachmentApi.update.mockRejectedValueOnce(conflict())
  attachmentApi.get.mockRejectedValue(Object.assign(new Error('gone'), { response: { status: 404 } }))

  await save(dialog)

  expect(within(dialog).getByText('This document has been deleted.')).toBeTruthy()
  expect(within(dialog).getByLabelText('Notes').value).toBe('My draft')
  expect(attachmentApi.update).toHaveBeenCalledTimes(1)
})

it('keeps the draft and asks to try again when the connection fails', async () => {
  await open('/vehicles/4/search')
  const dialog = await editDescription(receiptB, 'My draft')
  attachmentApi.update.mockRejectedValueOnce(new Error('Network Error'))

  await save(dialog)

  expect(within(dialog).getByText('Could not save — please try again')).toBeTruthy()
  expect(within(dialog).queryByRole('alert')).toBeNull()
  expect(attachmentApi.get).not.toHaveBeenCalled()
  expect(within(dialog).getByLabelText('Notes').value).toBe('My draft')
})

// FIX-070: only a changed search reads the list again; an edit while searching rechecks the matches.
const wait = milliseconds => act(async () => { await new Promise(resolve => setTimeout(resolve, milliseconds)) })
const DEBOUNCE_SETTLED = 450

it('keeps the matches when only a space is added to the search', async () => {
  await open('/vehicles/4/search')
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'invoice' } })
  attachmentApi.getAll.mockResolvedValue({ data: { attachments: [invoiceA], total: 1, pages: 1 } })
  await wait(DEBOUNCE_SETTLED)
  await waitFor(() => expect(screen.queryByText(receiptB.filename)).toBeNull())
  const reads = attachmentApi.getAll.mock.calls.length

  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'invoice ' } })
  await wait(DEBOUNCE_SETTLED)

  expect(screen.getByText(invoiceA.filename)).toBeTruthy()
  expect(attachmentApi.getAll).toHaveBeenCalledTimes(reads)
})

it('keeps the list when a search is cleared before it runs, and reads it again for a changed search', async () => {
  await open('/vehicles/4/search')
  const reads = attachmentApi.getAll.mock.calls.length
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'abc' } })
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } })
  await wait(DEBOUNCE_SETTLED)
  expect(screen.getByText(invoiceA.filename) && screen.getByText(receiptB.filename)).toBeTruthy()
  expect(attachmentApi.getAll).toHaveBeenCalledTimes(reads)

  attachmentApi.getAll.mockResolvedValue({ data: { attachments: [receiptB], total: 1, pages: 1 } })
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'receipt' } })
  await wait(DEBOUNCE_SETTLED)
  await waitFor(() => expect(screen.queryByText(invoiceA.filename)).toBeNull())
  expect(attachmentApi.getAll.mock.calls.at(-1)[0].q).toBe('receipt')
})

it('reads the matches again after an edit while searching, so a file that no longer matches leaves', async () => {
  await open('/vehicles/4/search')
  attachmentApi.getAll.mockResolvedValue({ data: { attachments: [invoiceA], total: 1, pages: 1 } })
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'corrected' } })
  await wait(DEBOUNCE_SETTLED)
  await waitFor(() => expect(screen.queryByText(receiptB.filename)).toBeNull())
  attachmentApi.update.mockResolvedValueOnce({ data: { attachment: { ...invoiceA, revision: 8, description: 'Decommissioned' } } })
  attachmentApi.getAll.mockResolvedValue({ data: { attachments: [], total: 0, pages: 0 } })

  fireEvent.click(within(row(invoiceA)).getByRole('button', { name: 'Edit details' }))
  fireEvent.change(screen.getByDisplayValue('A corrected'), { target: { value: 'Decommissioned' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })) })

  await waitFor(() => expect(screen.queryByText(invoiceA.filename)).toBeNull())
  expect(attachmentApi.getAll.mock.calls.at(-1)[0].q).toBe('corrected')
})

// FIX-229: Details shows the saved category and a note edit sends it back unchanged.
it.each([['invoice', 'Invoice'], ['manual', 'Manual'], [null, 'No category']])('Details keeps a saved %s category', async (category, label) => {
  const saved = { ...invoiceA, category }
  attachmentApi.update.mockResolvedValueOnce({ data: { attachment: { ...saved, revision: 8, description: 'Only the note' } } })
  attachmentApi.getAll.mockResolvedValue({ data: { attachments: [saved, receiptB], total: 2, pages: 1 } })
  router = createMemoryRouter([{ path: '/vehicles/:id/search', element: <VehicleDocuments /> }], { initialEntries: ['/vehicles/4/search'] })
  render(<LanguageProvider><RouterProvider router={router} /></LanguageProvider>)
  await screen.findByText(receiptB.filename)

  fireEvent.click(within(row(saved)).getByRole('button', { name: 'Edit details' }))
  const select = document.querySelector('#edit-document-category')
  expect(select.value).toBe(category ?? '')
  expect(select.selectedOptions[0].textContent).toBe(label)
  fireEvent.change(screen.getByDisplayValue('A corrected'), { target: { value: 'Only the note' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })) })

  expect(attachmentApi.update.mock.calls[0][1].category).toBe(category)
})
