// FIX-217: a document edit is saved to the document on which Edit began.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { translations } from '../i18n/translations'
import { attachmentApi } from '../services/api'
import AttachmentViewer from '../components/ui/AttachmentViewer'

vi.mock('../services/api', () => ({ attachmentApi: {
  getViewUrl: id => `/api/attachments/${id}/view`, update: vi.fn(), download: vi.fn(), downloadClean: vi.fn(),
} }))
vi.mock('../contexts/LanguageContext', () => ({ useTranslation: () => ({
  t: key => key.split('.').reduce((value, part) => value?.[part], translations.en) || key,
}) }))

const invoiceA = () => ({ id: 3, revision: 7, file_type: 'image/png', original_filename: 'invoiceA.png', category: 'photo', description: 'A corrected' })
const receiptB = () => ({ id: 4, revision: 2, file_type: 'image/png', original_filename: 'receiptB.png', category: 'receipt', description: 'B original' })
const viewer = attachments => <AttachmentViewer isOpen onClose={vi.fn()} attachments={attachments} />
const note = () => screen.getByLabelText('Description')
const startEdit = () => fireEvent.click(screen.getByTitle('Edit'))
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }))
const sent = call => {
  const [id, body, options] = attachmentApi.update.mock.calls[call]
  return { id, body, revision: options.headers['If-Match'] }
}
// A request the test answers when it chooses to.
function held() {
  let answer
  const promise = new Promise(resolve => { answer = resolve })
  return { promise, answer }
}

beforeEach(() => vi.resetAllMocks())
afterEach(cleanup)

it('saves the draft to the document being edited after a late link put another document on show', async () => {
  const b = receiptB()
  attachmentApi.update.mockResolvedValue({ data: { attachment: { ...b, revision: 3, description: 'Receipt B replacement' } } })
  const view = render(viewer([b]))
  startEdit()
  fireEvent.change(note(), { target: { value: 'Receipt B replacement' } })

  view.rerender(viewer([invoiceA()]))
  expect(screen.getByText(/receiptB\.png/)).toBeTruthy()
  save()

  await waitFor(() => expect(attachmentApi.update).toHaveBeenCalledOnce())
  expect(sent(0)).toEqual({ id: 4, body: { description: 'Receipt B replacement', category: 'receipt' }, revision: '"2"' })
  expect(b.revision).toBe(3)
})

it('leaves a later edit open and unsaved when an earlier save answers', async () => {
  const a = invoiceA()
  const b = receiptB()
  const first = held()
  attachmentApi.update.mockReturnValueOnce(first.promise)
  const view = render(viewer([a]))
  startEdit()
  fireEvent.change(note(), { target: { value: 'A, saved' } })
  save()

  view.rerender(viewer([b]))
  fireEvent.keyDown(window, { key: 'Escape' })
  startEdit()
  fireEvent.change(note(), { target: { value: 'B, still being typed' } })
  await act(async () => { first.answer({ data: { attachment: { ...a, revision: 8, description: 'A, saved' } } }) })

  expect(note().value).toBe('B, still being typed')
  expect(screen.getByRole('button', { name: 'Save' }).disabled).toBe(false)
  expect(sent(0).id).toBe(3)

  attachmentApi.update.mockResolvedValueOnce({ data: { attachment: { ...b, revision: 3 } } })
  save()
  await waitFor(() => expect(attachmentApi.update).toHaveBeenCalledTimes(2))
  expect(sent(1)).toEqual({ id: 4, body: { description: 'B, still being typed', category: 'receipt' }, revision: '"2"' })
})

it('does not throw a typed draft away on Escape or a click outside, only on Cancel', () => {
  render(viewer([receiptB()]))
  startEdit()
  fireEvent.keyDown(window, { key: 'Escape' })
  expect(screen.queryByLabelText('Description')).toBeNull()

  startEdit()
  fireEvent.change(note(), { target: { value: 'Half a sentence' } })
  fireEvent.keyDown(window, { key: 'Escape' })
  fireEvent.click(note().closest('.fixed'))
  expect(note().value).toBe('Half a sentence')

  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByLabelText('Description')).toBeNull()
  expect(attachmentApi.update).not.toHaveBeenCalled()
})

it('shows a failed save only on the edit that sent it', async () => {
  const a = invoiceA()
  const first = held()
  attachmentApi.update.mockReturnValueOnce(new Promise((_resolve, reject) => { first.answer = reject }))
  const view = render(viewer([a]))
  startEdit()
  save()

  view.rerender(viewer([receiptB()]))
  fireEvent.keyDown(window, { key: 'Escape' })
  startEdit()
  await act(async () => { first.answer({ response: { data: { error: 'The document changed. Refresh it.' } } }) })

  expect(screen.queryByText('The document changed. Refresh it.')).toBeNull()
  expect(note().value).toBe('B original')
})

// FIX-229: the editor shows the saved category, whatever it is, and a note edit sends it back unchanged.
it.each([
  ['invoice', translations.en.attachments.category.invoice, 'invoice'],
  ['manual', translations.en.attachments.category.manual, 'manual'],
  ['insurance_document', translations.en.attachments.category.insurance_document, 'insurance_document'],
  [null, translations.en.attachments.category.none, null],
])('shows and keeps a saved %s category', async (category, label, sentCategory) => {
  const document = { ...receiptB(), category }
  attachmentApi.update.mockResolvedValue({ data: { attachment: { ...document, revision: 3, description: 'Only the note' } } })
  render(viewer([document]))
  startEdit()
  const select = screen.getByLabelText(translations.en.common.category)
  expect(select.value).toBe(category ?? '')
  expect(select.selectedOptions[0].textContent).toBe(label)

  fireEvent.change(note(), { target: { value: 'Only the note' } })
  save()

  await waitFor(() => expect(attachmentApi.update).toHaveBeenCalledOnce())
  expect(sent(0).body).toEqual({ description: 'Only the note', category: sentCategory })
})
