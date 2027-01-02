// FIX-203: switching or closing a statement row with unsaved input asks before dropping it.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import UnsavedChangesProvider from '../components/UnsavedChangesProvider'
import { ConfirmProvider } from '../components/ui/ConfirmDialog'
import Reconciliation from '../pages/Reconciliation'
import { reconciliationApi, vehicleApi } from '../services/api'
import { translations } from '../i18n/translations'

const en = translations.en
const translate = key => key.split('.').reduce((value, part) => value?.[part], en) || key
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 1 } }) }))
vi.mock('../contexts/LanguageContext', () => ({ useTranslation: () => ({ t: translate }), useLanguage: () => ({ t: translate }) }))
vi.mock('../services/api', () => ({
  reconciliationApi: { list: vi.fn(), get: vi.fn(), candidates: vi.fn(), match: vi.fn() },
  vehicleApi: { getAll: vi.fn() },
}))

const row = (id, amount, vendor) => ({ id, date: '2026-10-01', vendor, amount, currency: 'GBP', allocated: '0.00', remaining: amount,
  status: 'unmatched', exclusion_reason: null, matches: [] })
const BATCH = { id: 3, revision: 1, name: 'October', status: 'open', effective_status: 'open', resolved: false, totals: {},
  transactions: [row(10, '100.00', 'Garage'), row(11, '-20.00', 'Refund')] }
const INVOICE = { id: 40, revision: 1, title: 'Invoice A', vehicle_id: 1, date: '2026-10-01', currency: 'GBP', amount: '40.00',
  available: '40.00', vendor: 'Garage', exact: false, vendor_match: true, attachments: [] }

beforeEach(() => {
  reconciliationApi.list.mockResolvedValue({ data: { batches: [], more: false } })
  reconciliationApi.get.mockResolvedValue({ data: BATCH })
  reconciliationApi.candidates.mockResolvedValue({ data: { candidates: [INVOICE], more: false } })
  vehicleApi.getAll.mockResolvedValue({ data: { vehicles: [{ id: 1, name: 'Car' }] } })
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

async function openRowWithInput() {
  const router = createMemoryRouter([{ path: '*', element: <ConfirmProvider><UnsavedChangesProvider><Reconciliation /></UnsavedChangesProvider></ConfirmProvider> }],
    { initialEntries: ['/reconciliation?batch=3'] })
  render(<RouterProvider router={router} />)
  const [first] = await screen.findAllByRole('button', { name: en.reconciliation.review })
  fireEvent.click(first)
  const amount = await screen.findByLabelText(`${en.reconciliation.amount} Invoice A`)
  fireEvent.change(amount, { target: { value: '40.00' } })
  return amount
}
const reviewSecondRow = () => act(async () => { fireEvent.click(screen.getAllByRole('button', { name: en.reconciliation.review })[1]) })
const answer = label => act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: label })) })

it('keeps the typed allocation when the switch is cancelled', async () => {
  await openRowWithInput()
  await reviewSecondRow()
  await answer(en.unsavedChanges.stay)
  expect(screen.getByLabelText(`${en.reconciliation.amount} Invoice A`).value).toBe('40.00')
  expect(reconciliationApi.candidates).toHaveBeenCalledTimes(1)
})

it('opens the other row once the change is discarded', async () => {
  await openRowWithInput()
  await reviewSecondRow()
  await answer(en.unsavedChanges.discard)
  await waitFor(() => expect(reconciliationApi.candidates).toHaveBeenLastCalledWith(3, 11, 1, ''))
  expect(screen.getByLabelText(`${en.reconciliation.amount} Invoice A`).value).toBe('')
})

it('asks before Close drops the typed allocation', async () => {
  await openRowWithInput()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: en.reconciliation.close })) })
  await answer(en.unsavedChanges.stay)
  expect(screen.getByLabelText(`${en.reconciliation.amount} Invoice A`).value).toBe('40.00')
})

it('switches at once when nothing was typed', async () => {
  const router = createMemoryRouter([{ path: '*', element: <ConfirmProvider><UnsavedChangesProvider><Reconciliation /></UnsavedChangesProvider></ConfirmProvider> }],
    { initialEntries: ['/reconciliation?batch=3'] })
  render(<RouterProvider router={router} />)
  fireEvent.click((await screen.findAllByRole('button', { name: en.reconciliation.review }))[0])
  await screen.findByLabelText(`${en.reconciliation.amount} Invoice A`)
  await reviewSecondRow()
  expect(screen.queryByRole('dialog')).toBeNull()
  await waitFor(() => expect(reconciliationApi.candidates).toHaveBeenLastCalledWith(3, 11, 1, ''))
})
