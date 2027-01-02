/**
 * L-12: deleting an expense asks whether its documents go too. Unticked (the default), the dialog says
 * they stay under the vehicle; ticked, the delete request asks the server to remove them as well.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import toast from 'react-hot-toast'
import { ConfirmProvider } from '../components/ui/ConfirmDialog'
import VehicleConsumables from '../pages/vehicles/VehicleConsumables'
import { consumableApi, vehicleApi } from '../services/api'
import { translations } from '../i18n/translations'
import { documentsChoice, notifyKeptDocuments } from '../utils/expenseDocuments'

const translate = (key, params = {}) => Object.entries(params).reduce(
  (text, [name, value]) => text.replace(`{${name}}`, value),
  key.split('.').reduce((value, part) => value?.[part], translations.en) || key)

vi.mock('react-hot-toast', () => {
  const notify = Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() })
  return { default: notify }
})
vi.mock('../contexts/LanguageContext', () => ({
  useTranslation: () => ({ t: translate, language: 'en' }),
  useCurrency: () => ({ formatCurrency: amount => `£${amount}` }),
}))
vi.mock('../hooks/useDateFormat', () => ({ useDateFormat: () => ({ formatDate: value => value }) }))
vi.mock('../services/api', () => ({
  vehicleApi: { getHeader: vi.fn() },
  consumableApi: { getByVehicle: vi.fn(), delete: vi.fn() },
}))

const texts = translations.en.expenseDocuments
const DELETE = translations.en.common.delete
const WITH_DOCUMENT = { id: 11, consumable_type: 'wipers', date: '2026-06-01', amount: 20, currency: 'GBP', revision: 1,
  attachments: [{ id: 5 }] }
const WITHOUT_DOCUMENT = { id: 12, consumable_type: 'battery', date: '2026-06-02', amount: 90, currency: 'GBP', revision: 1,
  attachments: [] }

beforeEach(() => {
  vehicleApi.getHeader.mockResolvedValue({ data: { id: 7, name: 'Car', distance_unit: 'km' } })
  consumableApi.getByVehicle.mockResolvedValue({ data: { entries: [WITH_DOCUMENT, WITHOUT_DOCUMENT] } })
  consumableApi.delete.mockResolvedValue({ data: {} })
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

async function openDeleteDialog(entryIndex) {
  render(
    <ConfirmProvider>
      <MemoryRouter initialEntries={['/vehicles/7/consumables']}>
        <Routes><Route path="/vehicles/:id/consumables" element={<VehicleConsumables />} /></Routes>
      </MemoryRouter>
    </ConfirmProvider>,
  )
  fireEvent.click((await screen.findAllByRole('button', { name: DELETE }))[entryIndex])
  return screen.findByRole('dialog')
}

async function deleteRequest(dialog) {
  fireEvent.click(within(dialog).getByRole('button', { name: DELETE }))
  await waitFor(() => expect(consumableApi.delete).toHaveBeenCalledTimes(1))
  return consumableApi.delete.mock.calls[0]
}

it('deletes the documents with the entry when the box is ticked', async () => {
  const dialog = await openDeleteDialog(0)
  expect(within(dialog).getByText(texts.staysOne)).toBeTruthy()

  fireEvent.click(within(dialog).getByRole('checkbox', { name: texts.deleteOne }))
  const [entryId, config] = await deleteRequest(dialog)

  expect(entryId).toBe(WITH_DOCUMENT.id)
  expect(config.params).toEqual({ documents: 'delete' })
})

it('keeps the documents when the box stays unticked, as the dialog says', async () => {
  const dialog = await openDeleteDialog(0)

  const [, config] = await deleteRequest(dialog)

  expect(config.params).toBeUndefined()
  expect(config.headers['Idempotency-Key']).toBeTruthy()
})

it('asks nothing about documents for an entry without any', async () => {
  const dialog = await openDeleteDialog(1)
  expect(within(dialog).queryByRole('checkbox')).toBeNull()

  const [entryId, config] = await deleteRequest(dialog)

  expect(entryId).toBe(WITHOUT_DOCUMENT.id)
  expect(config.params).toBeUndefined()
})

it('counts several documents in the question', () => {
  const choice = documentsChoice({ attachments: [{ id: 1 }, { id: 2 }] }, translate)

  expect(choice.message).toBe(texts.stayMany.replace('{count}', 2))
  expect(choice.choice.label).toBe('Also delete its 2 documents')
})

it('says when a policy document stayed because another policy uses it', () => {
  notifyKeptDocuments({ data: { documents_kept: 0 } }, { choice: true }, translate)
  notifyKeptDocuments({ data: { documents_kept: 1 } }, true, translate)
  expect(toast).not.toHaveBeenCalled()

  notifyKeptDocuments({ data: { documents_kept: 1 } }, { choice: true }, translate)
  expect(toast).toHaveBeenCalledWith(texts.keptShared, expect.anything())
})

// FIX-213: a task row with documents gets the choice; a reminder its service keeps does not.
it('offers the document choice for a task with a file, and none for a reminder its service keeps', () => {
  const translate = key => key
  expect(documentsChoice({ attachments: [{ id: 1 }], keeps_documents_on_delete: false }, translate).choice).toBeTruthy()
  expect(documentsChoice({ attachments: [{ id: 1 }], keeps_documents_on_delete: true }, translate)).toEqual({})
  expect(documentsChoice({ attachments: [] }, translate)).toEqual({})
})
