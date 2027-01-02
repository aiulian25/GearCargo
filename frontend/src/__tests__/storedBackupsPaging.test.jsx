// FIX-244: every stored backup is reachable from Settings, a page at a time.
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { translations } from '../i18n/translations'
import BackupSettings from '../components/settings/BackupSettings'

const api = vi.hoisted(() => ({ getStatus: vi.fn(), getRecoveryStatus: vi.fn(), deleteBackup: vi.fn() }))
vi.mock('../services/api', () => ({ backupApi: api }))
vi.mock('react-hot-toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }))
vi.mock('../contexts/LanguageContext', () => ({ useTranslation: () => ({
  t: (key, params = {}) => (key.split('.').reduce((value, part) => value?.[part], translations.en) || key)
    .replace(/\{(\w+)\}/g, (_, name) => params[name] ?? `{${name}}`),
}) }))

const text = translations.en
const stored = number => ({ filename: `storage${number}.zip`, label: `Backup ${number}`, size_human: '1 KB', encrypted: false,
  protection: 'plaintext', created_at: '2026-12-01T10:00:00Z' })
const page = (number, pages, files, total = 12) => ({ data: { schedule: null, available_backups: files.map(stored),
  backups_page: number, backups_pages: pages, total_backup_count: total } })
const FIRST = [12, 11, 10, 9, 8, 7, 6, 5, 4, 3]
const pager = () => screen.getByRole('navigation', { name: text.backup.storedBackupsPages })
const shown = () => screen.queryAllByText(/^Backup \d+$/).map(node => node.textContent)

async function openList() {
  render(<MemoryRouter><BackupSettings /></MemoryRouter>)
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(text.backup.storedBackups) }))
}

beforeEach(() => {
  vi.clearAllMocks()
  api.getRecoveryStatus.mockResolvedValue({ data: { maintenance: false } })
})
afterEach(cleanup)

it('shows the second page of stored backups and goes back', async () => {
  api.getStatus.mockImplementation(async (number = 1) => (number === 2 ? page(2, 2, [2, 1]) : page(1, 2, FIRST)))
  await openList()
  expect(within(pager()).getByText('Page 1 of 2')).toBeTruthy()
  expect(within(pager()).getByRole('button', { name: text.common.previous }).disabled).toBe(true)

  fireEvent.click(within(pager()).getByRole('button', { name: text.common.next }))

  await waitFor(() => expect(shown()).toEqual(['Backup 2', 'Backup 1']))
  expect(api.getStatus).toHaveBeenLastCalledWith(2)
  expect(within(pager()).getByText('Page 2 of 2')).toBeTruthy()
  expect(within(pager()).getByRole('button', { name: text.common.next }).disabled).toBe(true)
  expect(screen.getByText(`12 ${text.backup.backupsAvailable}`)).toBeTruthy()

  fireEvent.click(within(pager()).getByRole('button', { name: text.common.previous }))

  await waitFor(() => expect(shown()).toHaveLength(10))
})

it('shows no page controls when everything fits on one page', async () => {
  api.getStatus.mockResolvedValue(page(1, 1, [3, 2, 1], 3))
  await openList()

  expect(shown()).toEqual(['Backup 3', 'Backup 2', 'Backup 1'])
  expect(screen.queryByRole('navigation', { name: text.backup.storedBackupsPages })).toBeNull()
})
