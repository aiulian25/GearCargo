// FIX-236: Apply sends the file that is under review, whatever an earlier preview answers later.
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import toast from 'react-hot-toast'
import { LanguageProvider } from '../contexts/LanguageContext'
import { translations } from '../i18n/translations'
import BackupSettings from '../components/settings/BackupSettings'

const api = vi.hoisted(() => ({
  getStatus: vi.fn(), getRecoveryStatus: vi.fn(), import: vi.fn(), importLubelog: vi.fn(), importCsv: vi.fn(),
}))
vi.mock('../services/api', () => ({ backupApi: api, default: {} }))
vi.mock('react-hot-toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }))

const strings = translations.en.backup
const SAME_COUNTS = { new_records: 1, exact_repeats: 0, conflicts: 0, preview_token: 'token' }
const FIRST = { name: 'car.zip', label: 'First garage', input: 'input[accept=".zip"]', method: 'importLubelog' }
const SECOND = { name: 'verified.json', label: 'Second garage', input: 'input[accept=".json,.zip,.gcb"]', method: 'import' }

// A request the test answers when it chooses to.
function held() {
  let answer, fail
  const promise = new Promise((resolve, reject) => { answer = resolve; fail = reject })
  return { promise, answer, fail }
}

async function open() {
  api.getStatus.mockResolvedValue({ data: { enabled: false, available_backups: [], schedule: null, charging_writes_enabled: true } })
  api.getRecoveryStatus.mockResolvedValue({ data: { maintenance: false } })
  localStorage.setItem('language', 'en')
  const view = render(<LanguageProvider><MemoryRouter><BackupSettings /></MemoryRouter></LanguageProvider>)
  await screen.findByLabelText(strings.importReview.sourceLabel)
  return view.container
}

function choose(container, selection) {
  fireEvent.change(screen.getByLabelText(strings.importReview.sourceLabel), { target: { value: selection.label } })
  const file = new File(['content'], selection.name)
  fireEvent.change(container.querySelector(selection.input), { target: { files: [file] } })
}

const reviewTitle = () => screen.queryByRole('heading', { name: strings.importReview.title })
const sent = (method, call) => Object.fromEntries(api[method].mock.calls[call][0].entries())

beforeEach(() => vi.resetAllMocks())
afterEach(() => { cleanup(); localStorage.clear() })

it('applies the later selection when the earlier preview answers after it, with the same counts', async () => {
  const container = await open()
  const earlier = held()
  api.importLubelog.mockReturnValueOnce(earlier.promise)
  api.import.mockResolvedValue({ data: { preview: SAME_COUNTS } })

  choose(container, FIRST)
  choose(container, SECOND)
  await screen.findByText(`${SECOND.name} · ${SECOND.label}`)
  earlier.answer({ data: { preview: SAME_COUNTS } })
  await waitFor(() => expect(api.importLubelog).toHaveBeenCalledOnce())
  await Promise.resolve()

  expect(screen.getByText(`${SECOND.name} · ${SECOND.label}`)).toBeTruthy()
  expect(screen.queryByText(new RegExp(FIRST.name))).toBeNull()

  api.import.mockResolvedValue({ data: { imported: { vehicles: 1 } } })
  fireEvent.click(screen.getByRole('button', { name: strings.importReview.apply }))
  await waitFor(() => expect(api.import).toHaveBeenCalledTimes(2))

  expect(api.importLubelog).toHaveBeenCalledOnce()
  const applied = sent('import', 1)
  expect([applied.file.name, applied.source_label, applied.preview, applied.preview_token])
    .toEqual([SECOND.name, SECOND.label, 'false', 'token'])
})

it('says nothing about a failure of a preview that was replaced', async () => {
  const container = await open()
  const earlier = held()
  api.importLubelog.mockReturnValueOnce(earlier.promise)
  api.import.mockResolvedValue({ data: { preview: SAME_COUNTS } })

  choose(container, FIRST)
  choose(container, SECOND)
  await screen.findByText(`${SECOND.name} · ${SECOND.label}`)
  earlier.fail({ response: { data: { error: 'The first file is not a LubeLogger archive' } } })
  await Promise.resolve()
  await Promise.resolve()

  expect(toast.error).not.toHaveBeenCalled()
  expect(reviewTitle()).toBeTruthy()
})

it('does not reopen a cancelled review when an earlier preview answers', async () => {
  const container = await open()
  const earlier = held()
  api.importLubelog.mockReturnValueOnce(earlier.promise)
  api.import.mockResolvedValue({ data: { preview: SAME_COUNTS } })

  choose(container, FIRST)
  choose(container, SECOND)
  await screen.findByText(`${SECOND.name} · ${SECOND.label}`)
  fireEvent.click(screen.getByRole('button', { name: translations.en.common.cancel }))
  earlier.answer({ data: { preview: SAME_COUNTS } })
  await Promise.resolve()
  await Promise.resolve()

  expect(reviewTitle()).toBeNull()
})

it('ends the review when the source label is edited, so Apply cannot send the old label', async () => {
  const container = await open()
  api.import.mockResolvedValue({ data: { preview: SAME_COUNTS } })
  choose(container, SECOND)
  await screen.findByText(`${SECOND.name} · ${SECOND.label}`)

  fireEvent.change(screen.getByLabelText(strings.importReview.sourceLabel), { target: { value: 'Another garage' } })

  expect(reviewTitle()).toBeNull()
  expect(screen.queryByRole('button', { name: strings.importReview.apply })).toBeNull()
  expect(api.import).toHaveBeenCalledOnce()
})

it('shows the refreshed review when the server asks for another look at the same file', async () => {
  const container = await open()
  api.import.mockResolvedValueOnce({ data: { preview: SAME_COUNTS } })
  choose(container, SECOND)
  await screen.findByText(`${SECOND.name} · ${SECOND.label}`)
  api.import.mockRejectedValueOnce({ response: { data: {
    error: 'Review a fresh preview.', preview: { ...SAME_COUNTS, conflicts: 1, preview_token: 'fresh' } } } })

  fireEvent.click(screen.getByRole('button', { name: strings.importReview.apply }))
  const keep = await screen.findByRole('button', { name: strings.importReview.keepApply })
  api.import.mockResolvedValueOnce({ data: { imported: { vehicles: 1 } } })
  fireEvent.click(keep)
  await waitFor(() => expect(api.import).toHaveBeenCalledTimes(3))

  const retried = sent('import', 2)
  expect([retried.file.name, retried.preview_token, retried.conflict_policy]).toEqual([SECOND.name, 'fresh', 'keep_existing'])
})

// FIX-049: each request carries only what its own review asks for.
const RECURRING_TAX = { count: 1, intervals: ['TwoMonths'] }

it('does not resend the one-off decision with a refreshed review that no longer shows it', async () => {
  const container = await open()
  api.importLubelog.mockResolvedValueOnce({ data: { preview: { ...SAME_COUNTS, unsupported_recurrence: RECURRING_TAX } } })
  choose(container, FIRST)
  await screen.findByText(`${FIRST.name} · ${FIRST.label}`)
  api.importLubelog.mockRejectedValueOnce({ response: { data: {
    error: 'Review a fresh preview.', preview: { ...SAME_COUNTS, preview_token: 'fresh' } } } })
  fireEvent.click(screen.getByRole('button', { name: strings.importReview.apply }))
  await waitFor(() => expect(api.importLubelog).toHaveBeenCalledTimes(2))
  api.importLubelog.mockResolvedValueOnce({ data: { imported: { vehicles: 1 } } })

  fireEvent.click(await screen.findByRole('button', { name: strings.importReview.apply }))
  await waitFor(() => expect(api.importLubelog).toHaveBeenCalledTimes(3))

  expect(sent('importLubelog', 1).unsupported_recurrence).toBe('one_off')
  expect(sent('importLubelog', 2)).not.toHaveProperty('unsupported_recurrence')
  expect([sent('importLubelog', 2).preview_token, sent('importLubelog', 2).file.name]).toEqual(['fresh', FIRST.name])
  expect(sent('importLubelog', 0)).not.toHaveProperty('preview_token')
})

it('shows the notice again in a refreshed review and sends the decision with that review', async () => {
  const container = await open()
  api.importLubelog.mockResolvedValueOnce({ data: { preview: { ...SAME_COUNTS, unsupported_recurrence: RECURRING_TAX } } })
  choose(container, FIRST)
  await screen.findByText(`${FIRST.name} · ${FIRST.label}`)
  api.importLubelog.mockRejectedValueOnce({ response: { data: {
    error: 'Review a fresh preview.', preview: { ...SAME_COUNTS, preview_token: 'fresh', unsupported_recurrence: RECURRING_TAX } } } })
  fireEvent.click(screen.getByRole('button', { name: strings.importReview.apply }))
  await waitFor(() => expect(api.importLubelog).toHaveBeenCalledTimes(2))

  expect(screen.getByRole('status').textContent).toContain('TwoMonths')
  api.importLubelog.mockResolvedValueOnce({ data: { imported: { vehicles: 1 } } })
  fireEvent.click(screen.getByRole('button', { name: strings.importReview.apply }))
  await waitFor(() => expect(api.importLubelog).toHaveBeenCalledTimes(3))

  expect([sent('importLubelog', 2).preview_token, sent('importLubelog', 2).unsupported_recurrence]).toEqual(['fresh', 'one_off'])
})
