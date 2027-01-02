// FIX-224: Load more continues after the last file shown, and a failed continuation hides nothing.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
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
vi.mock('../components/ui/AttachmentViewer', () => ({ default: () => null }))

const file = id => ({ id, revision: 1, vehicle_id: 4, filename: `scan${id}.png`, category: 'photo', is_image: true })
const window = (ids, hasMore, total = 23) => ({ data: { attachments: ids.map(file), total, pages: 2, has_more: hasMore } })
const FIRST = [23, 22, 21]
const REST = [20, 19]
const shownFiles = () => [...document.querySelectorAll('.card')].map(card => card.textContent.match(/scan\d+\.png/)?.[0]).filter(Boolean)
const loadMore = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Load more' })) })
const unavailable = () => Object.assign(new Error('unavailable'), { response: { status: 503, data: {} } })
let router

async function open() {
  router = createMemoryRouter([{ path: '/vehicles/:id/search', element: <VehicleDocuments /> }], { initialEntries: ['/vehicles/4/search'] })
  render(<LanguageProvider><RouterProvider router={router} /></LanguageProvider>)
  await screen.findByText('scan23.png')
}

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

it('asks for what follows the last file shown and adds it once', async () => {
  attachmentApi.getAll.mockResolvedValueOnce(window(FIRST, true)).mockResolvedValueOnce(window([21, ...REST], false))
  await open()

  await loadMore()

  expect(attachmentApi.getAll.mock.calls[1][0]).toMatchObject({ afterId: 21, vehicleId: '4' })
  expect(attachmentApi.getAll.mock.calls[1][0].page).toBeUndefined()
  expect(shownFiles()).toEqual(['scan23.png', 'scan22.png', 'scan21.png', 'scan20.png', 'scan19.png'])
  expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
})

it('keeps the files already shown when loading more fails, and the same button tries again', async () => {
  attachmentApi.getAll.mockResolvedValueOnce(window(FIRST, true)).mockRejectedValueOnce(unavailable())
    .mockResolvedValueOnce(window(REST, false))
  await open()

  await loadMore()

  expect(shownFiles()).toEqual(['scan23.png', 'scan22.png', 'scan21.png'])
  expect(screen.getByRole('alert').textContent).toContain('Could not load more files')
  expect(screen.queryByText('Failed to load documents')).toBeNull()

  await loadMore()

  expect(attachmentApi.getAll.mock.calls[2][0].afterId).toBe(21)
  expect(shownFiles()).toHaveLength(5)
  expect(screen.queryByRole('alert')).toBeNull()
})

it('reads the list again from the start when the last file shown was deleted elsewhere', async () => {
  const anchorGone = Object.assign(new Error('gone'), { response: { status: 409, data: { code: 'LIST_ANCHOR_GONE' } } })
  attachmentApi.getAll.mockResolvedValueOnce(window(FIRST, true)).mockRejectedValueOnce(anchorGone)
    .mockResolvedValueOnce(window([23, 22, 20], true, 22))
  await open()

  await loadMore()

  await waitFor(() => expect(shownFiles()).toEqual(['scan23.png', 'scan22.png', 'scan20.png']))
  expect(attachmentApi.getAll.mock.calls[2][0].afterId).toBeUndefined()
  expect(screen.queryByRole('alert')).toBeNull()
})
