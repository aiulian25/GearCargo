// FIX-094: a completed cleanup says what was removed and what could not be.
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import MaintenanceCleanup from '../components/admin/MaintenanceCleanup'
import en from '../i18n/locale-en'
import { adminApi } from '../services/api'

vi.mock('../services/api', () => ({
  adminApi: { previewCleanup: vi.fn(), runCleanup: vi.fn() },
}))
vi.mock('../contexts/LanguageContext', () => ({
  useTranslation: () => ({
    t: (key, values = {}) => Object.entries(values).reduce(
      (text, [name, value]) => text.replace(`{${name}}`, value),
      key.split('.').reduce((node, part) => node?.[part], en) ?? key,
    ),
  }),
}))

const orphans = (count, size, failed = 0) => ({
  type: 'orphaned_attachments', label: 'Orphaned attachment files', count, size, failed,
})

describe('maintenance cleanup result', () => {
  it('reports the completed removals and the files that stayed', async () => {
    adminApi.previewCleanup.mockResolvedValue({
      data: { preview: true, items: [orphans(2, 16)], total_count: 2, total_size: 16, failed_count: 0 },
    })
    adminApi.runCleanup.mockResolvedValue({
      data: { preview: false, items: [orphans(1, 13, 1)], total_count: 1, total_size: 13, failed_count: 1 },
    })
    render(<MaintenanceCleanup />)

    fireEvent.click(await screen.findByRole('button', { name: /run cleanup/i }))
    const buttons = await screen.findAllByRole('button')
    fireEvent.click(buttons[buttons.length - 1])

    await waitFor(() => expect(adminApi.runCleanup).toHaveBeenCalledTimes(1))
    expect((await screen.findByRole('alert')).textContent).toContain('1 file(s) could not be removed')
    expect(screen.getByText(/1 items removed/)).toBeTruthy()
  })
})

// FIX-097: the all-clear and the run belong to a loaded, current preview; a run is bound to it.
describe('maintenance cleanup preview', () => {
  const preview = (count, selection) => ({
    data: { preview: true, items: [orphans(count, count * 3)], total_count: count, total_size: count * 3, failed_count: 0, selection },
  })
  const confirmRun = async () => {
    fireEvent.click(await screen.findByRole('button', { name: en.admin.runCleanup }))
    fireEvent.click(await screen.findByRole('button', { name: new RegExp(en.admin.confirmCleanup) }))
  }

  it('shows no all-clear while the preview loads or after it failed', async () => {
    vi.clearAllMocks()
    const held = Promise.withResolvers()
    adminApi.previewCleanup.mockReturnValueOnce(held.promise)
    render(<MaintenanceCleanup />)
    expect(screen.queryByText(en.admin.nothingToClean)).toBeNull()

    held.reject({ response: { data: { error: 'Preview failed' } } })

    expect(await screen.findByText('Preview failed')).toBeTruthy()
    expect(screen.queryByText(en.admin.nothingToClean)).toBeNull()
    expect(screen.queryByRole('button', { name: en.admin.runCleanup })).toBeNull()
  })

  it('shows the all-clear for a loaded preview with nothing to clean', async () => {
    vi.clearAllMocks()
    adminApi.previewCleanup.mockResolvedValueOnce(preview(0, 'empty'))
    render(<MaintenanceCleanup />)
    expect(await screen.findByText(en.admin.nothingToClean)).toBeTruthy()
  })

  it('sends the selection it showed and, when the files changed, shows the new list to confirm again', async () => {
    vi.clearAllMocks()
    adminApi.previewCleanup.mockResolvedValueOnce(preview(1, 'first'))
    adminApi.runCleanup.mockRejectedValueOnce({ response: { status: 409, data: {
      code: 'CLEANUP_PREVIEW_CHANGED', preview: preview(1, 'second').data } } })
    render(<MaintenanceCleanup />)

    await confirmRun()

    await waitFor(() => expect(adminApi.runCleanup).toHaveBeenCalledWith('first'))
    expect(await screen.findByText(en.admin.cleanupChanged)).toBeTruthy()
    expect(screen.queryByRole('button', { name: new RegExp(en.admin.confirmCleanup) })).toBeNull()
    adminApi.runCleanup.mockResolvedValueOnce({ data: { preview: false, items: [orphans(1, 3)], total_count: 1, total_size: 3, failed_count: 0 } })
    adminApi.previewCleanup.mockResolvedValue(preview(0, 'empty'))
    await confirmRun()
    await waitFor(() => expect(adminApi.runCleanup).toHaveBeenLastCalledWith('second'))
  })

  it('withdraws a confirmation when the preview is refreshed', async () => {
    vi.clearAllMocks()
    adminApi.previewCleanup.mockResolvedValueOnce(preview(1, 'first'))
    const refreshed = Promise.withResolvers()
    adminApi.previewCleanup.mockReturnValueOnce(refreshed.promise)
    render(<MaintenanceCleanup />)
    fireEvent.click(await screen.findByRole('button', { name: en.admin.runCleanup }))
    expect(await screen.findByRole('button', { name: new RegExp(en.admin.confirmCleanup) })).toBeTruthy()

    fireEvent.click(screen.getByTitle(en.common.refresh))
    refreshed.reject({ response: { data: { error: 'Preview failed' } } })

    expect(await screen.findByText('Preview failed')).toBeTruthy()
    expect(screen.queryByRole('button', { name: new RegExp(en.admin.confirmCleanup) })).toBeNull()
    expect(adminApi.runCleanup).not.toHaveBeenCalled()
  })
})
