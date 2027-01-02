import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import GlobalSearch from '../components/ui/GlobalSearch'
import { useAuth } from '../contexts/AuthContext'
import { LanguageProvider } from '../contexts/LanguageContext'
import { translations } from '../i18n/translations'
import api, { searchApi } from '../services/api'

vi.mock('../contexts/AuthContext', () => ({ useAuth: vi.fn() }))

beforeEach(() => {
  vi.useFakeTimers()
  useAuth.mockReturnValue({ user: { id: 7 } })
  localStorage.setItem('language', 'en')
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
  localStorage.removeItem('language')
})

function openSearch(language = 'en') {
  localStorage.setItem('language', language)
  const requests = []
  // Deliberately let an aborted transport resolve or reject to test late completions.
  vi.spyOn(searchApi, 'search').mockImplementation((query, signal, scope) => {
    const request = Promise.withResolvers()
    requests.push({ query, signal, scope, ...request })
    return request.promise
  })
  const view = isOpen => (
    <LanguageProvider>
      <MemoryRouter>
        <GlobalSearch isOpen={isOpen} onClose={() => rerender(view(false))} />
      </MemoryRouter>
    </LanguageProvider>
  )
  const { rerender, unmount } = render(view(true))
  const reopen = () => rerender(view(true))
  const setUser = user => {
    useAuth.mockReturnValue({ user })
    reopen()
  }
  return { requests, reopen, setUser, unmount }
}

const input = () => screen.getByRole('searchbox')
const type = value => fireEvent.change(input(), { target: { value } })
const advance = (ms = 300) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const result = (request, name) => act(async () => {
  request.resolve({ data: { scope: request.scope, results: { vehicles: name ? [{ id: 1, name }] : [] } } })
})
const fail = (request, status) => act(async () => request.reject({ response: { status } }))

it('passes the caller’s signal through the search client without changing the query', async () => {
  const get = vi.spyOn(api, 'get').mockResolvedValue({})
  const { signal } = new AbortController()
  await searchApi.search('a & b?', signal)
  expect(get).toHaveBeenCalledOnce()
  expect(get.mock.calls[0][0]).toBe('/search?q=a%20%26%20b%3F')
  expect(get.mock.calls[0][1]?.signal).toBe(signal)
  await searchApi.search('a & b?', signal, 'quick')
  await searchApi.search('a & b?', signal, 'full')
  expect(get.mock.calls[1]).toEqual(['/search?q=a%20%26%20b%3F&scope=quick', { signal }])
  expect(get.mock.calls[2]).toEqual(get.mock.calls[0])
})

it.each(['en', 'ro', 'es'])('shows the actual scope and lets the document button supersede quick results in %s', async language => {
  const { requests } = openSearch(language)
  const t = translations[language].search
  type('receipt')
  await advance()
  expect(requests[0].scope).toBe('quick')
  await result(requests[0])
  expect(screen.getByRole('status').textContent).toContain(t.quickScope)
  expect(screen.getByText(t.noResults)).toBeTruthy()
  const button = screen.getByRole('button', { name: t.documentAction })
  fireEvent.click(button)
  fireEvent.click(button)
  expect(requests.map(r => r.scope)).toEqual(['quick', 'full'])
  expect(screen.queryByText(t.noResults)).toBeNull()
  await act(async () => requests[1].resolve({ data: { results: { attachments: [
    { id: 42, vehicle_id: 7, filename: 'oil.pdf', ocr_snippet: 'receipt 123' },
  ] } } }))
  expect(screen.getByRole('status').textContent).toContain(t.fullScope)
  expect(screen.getByText('receipt 123')).toBeTruthy()
  type('new query')
  expect(screen.queryByText('receipt 123')).toBeNull()
  await advance()
  expect(requests[2].scope).toBe('quick')
})

it('Enter skips the pending debounce, respects composition, and retries failed full reads', async () => {
  const { requests } = openSearch()
  const enter = options => fireEvent.keyDown(input(), { key: 'Enter', ...options })
  type(' a ')
  enter()
  type(' tax ')
  enter({ isComposing: true })
  enter({ repeat: true })
  await advance(299)
  expect(requests).toHaveLength(0)
  enter()
  expect(requests[0]).toMatchObject({ query: 'tax', scope: 'full' })
  await advance()
  expect(requests).toHaveLength(1)
  await fail(requests[0], 429)
  expect(screen.getByRole('alert').textContent).toContain(translations.en.search.rateLimited)
  enter()
  expect(requests[1].scope).toBe('full')
  expect(screen.queryByRole('alert')).toBeNull()
  await result(requests[1], 'Tax car')
  expect(screen.getByText('Tax car')).toBeTruthy()
})

it('rejects late quick responses after Enter and late document responses after editing', async () => {
  const { requests } = openSearch()
  type('car')
  await advance()
  fireEvent.keyDown(input(), { key: 'Enter' })
  expect(requests[0].signal.aborted).toBe(true)
  await result(requests[0], 'Old quick')
  expect(screen.queryByText('Old quick')).toBeNull()
  expect(screen.getByRole('status').textContent).toContain(translations.en.search.fullScope)
  type('bus')
  expect(requests[1].signal.aborted).toBe(true)
  await advance()
  await result(requests[2], 'Current bus')
  await fail(requests[1], 503)
  expect(screen.getByText('Current bus')).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
})

it('can include documents on every edit until the dialog closes or the account changes', async () => {
  const { requests, reopen, setUser } = openSearch()
  const checkbox = () => screen.getByRole('checkbox', { name: translations.en.search.includeAsTyped })
  expect(checkbox().checked).toBe(false)
  fireEvent.click(checkbox())
  type('fi')
  await advance(250)
  type('file')
  await advance(299)
  expect(requests).toHaveLength(0)
  await advance(1)
  expect(requests[0].scope).toBe('full')
  fireEvent.click(checkbox())
  expect(requests[0].signal.aborted).toBe(true)
  expect(requests[1].scope).toBe('quick')
  fireEvent.click(checkbox())
  expect(requests[1].signal.aborted).toBe(true)
  expect(requests[2].scope).toBe('full')
  fireEvent.keyDown(input(), { key: 'Escape' })
  reopen()
  expect(checkbox().checked).toBe(false)
  fireEvent.click(checkbox())
  setUser({ id: 18 })
  expect(checkbox().checked).toBe(false)
  expect(requests).toHaveLength(3)
})

it('labels an older server response as full if it ignores the quick parameter', async () => {
  const { requests } = openSearch()
  type('garage')
  await advance()
  await act(async () => requests[0].resolve({ data: { results: { attachments: [] } } }))
  expect(screen.getByRole('status').textContent).toContain(translations.en.search.fullScope)
  expect(screen.getByText(translations.en.search.noResults)).toBeTruthy()
})

it('keeps Tab and Escape working after focus leaves the input and returns focus on close', async () => {
  const trigger = render(<button>Open search</button>).getByText('Open search')
  trigger.focus()
  const { requests } = openSearch()
  expect(document.activeElement).toBe(input())
  type('car')
  await advance()
  await result(requests[0], 'My car')
  fireEvent.keyDown(input(), { key: 'Tab', shiftKey: true })
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'My car' }))
  fireEvent.keyDown(document.activeElement, { key: 'Tab' })
  expect(document.activeElement).toBe(input())
  // Clicking a non-interactive part of the panel can leave focus on the body.
  input().blur()
  fireEvent.keyDown(document.body, { key: 'Tab' })
  expect(document.activeElement).toBe(input())
  input().blur()
  fireEvent.keyDown(document.body, { key: 'Escape' })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.activeElement).toBe(trigger)
})

it('waits 300 ms after the last edit and skips trimmed queries shorter than two characters', async () => {
  const { requests } = openSearch()
  type(' a ')
  await advance()
  expect(screen.getByText(translations.en.search.minChars)).toBeTruthy()
  type('ca')
  await advance(250)
  type(' car ')
  await advance(299)
  expect(requests).toHaveLength(0)
  await advance(1)
  expect(requests.map(r => r.query)).toEqual(['car'])
  await result(requests[0], 'First car')
  type('carpet')
  expect(screen.queryByText('First car')).toBeNull()
  type('')
  await advance()
  expect(requests).toHaveLength(1)
})

it('keeps only the newest of three responses resolved in reverse, even for repeated text', async () => {
  const { requests, reopen } = openSearch()
  for (const query of ['car', 'cargo', 'car']) {
    type(query)
    await advance()
  }
  expect(requests.map(r => r.query)).toEqual(['car', 'cargo', 'car'])
  await result(requests[2], 'Newest')
  await result(requests[1], 'Middle')
  await result(requests[0], 'Oldest')
  expect(screen.getByRole('button', { name: 'Newest' })).toBeTruthy()
  expect(screen.queryByText(/Middle|Oldest/)).toBeNull()
  expect(requests.map(r => r.signal.aborted)).toEqual([true, true, false])
  fireEvent.keyDown(input(), { key: 'Escape' })
  expect(screen.queryByRole('searchbox')).toBeNull()
  reopen()
  expect(input().value).toBe('')
  expect(screen.queryByText('Newest')).toBeNull()
})

it('aborts on edit immediately and ignores obsolete errors and loading completions', async () => {
  const { requests } = openSearch()
  type('old')
  await advance()
  type('new')
  expect(requests[0].signal.aborted).toBe(true)
  await advance()
  await fail(requests[0], 429)
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByRole('status').textContent).toContain(translations.en.search.loading)
  await result(requests[1], 'New car')
  expect(screen.getByText('New car')).toBeTruthy()
  expect(screen.queryByText(translations.en.search.loading)).toBeNull()
})

it('stops loading silently when the transport cancels the current search', async () => {
  const { requests } = openSearch()
  type('car')
  await advance()
  await act(async () => requests[0].reject({ code: 'ERR_CANCELED' }))
  expect(screen.queryByText(translations.en.search.loading)).toBeNull()
  expect(screen.queryByText(translations.en.search.error)).toBeNull()
  expect(screen.queryByRole('alert')).toBeNull()
})

it.each(['en', 'ro', 'es'])('announces genuine rate limits, failures and empty results in %s', async language => {
  const { requests } = openSearch(language)
  const labels = translations[language].search
  type('car')
  await advance()
  expect(screen.getByRole('status').textContent).toContain(labels.loading)
  await fail(requests[0], 429)
  expect(screen.getByRole('alert').textContent).toContain(labels.rateLimited)
  type('van')
  expect(screen.queryByRole('alert')).toBeNull()
  await advance()
  await fail(requests[1], 503)
  expect(screen.getByRole('alert').textContent).toContain(labels.error)
  type('bus')
  await advance()
  await result(requests[2])
  expect(screen.getByText(labels.noResults)).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
})

it('keeps the current request when the same account receives a profile update', async () => {
  const { requests, setUser } = openSearch()
  type('car')
  await advance()
  setUser({ id: 7, currency: 'EUR' })
  await advance()
  expect(requests).toHaveLength(1)
  expect(requests[0].signal?.aborted).not.toBe(true)
  await result(requests[0], 'My car')
  expect(screen.getByText('My car')).toBeTruthy()
})

it('closes the search on sign-out and ignores the previous account’s outstanding response', async () => {
  const { requests, setUser } = openSearch()
  type('private')
  await advance()
  setUser(null)
  expect(screen.queryByRole('searchbox')).toBeNull()
  expect(requests[0].signal.aborted).toBe(true)
  setUser({ id: 8 })
  await result(requests[0], 'Previous result')
  expect(screen.queryByText('Previous result')).toBeNull()
})

it('clears a previous account’s visible results and text without resubmitting them', async () => {
  const { requests, setUser } = openSearch()
  type('private')
  await advance()
  await result(requests[0], 'Previous result')
  expect(screen.getByText('Previous result')).toBeTruthy()
  setUser({ id: 8 })
  expect(input().value).toBe('')
  expect(screen.queryByText('Previous result')).toBeNull()
  await advance()
  expect(requests).toHaveLength(1)
})

const interruptions = [
  ['clear', () => type('')],
  ['close and reopen', ({ reopen }) => {
    fireEvent.keyDown(input(), { key: 'Escape' })
    reopen()
  }],
  ['account change', ({ setUser }) => setUser({ id: 8 })],
  ['unmount', ({ unmount }) => unmount()],
]

it.each(interruptions)('cancels the pending debounce on %s', async (_, interrupt) => {
  const dialog = openSearch()
  type('pending')
  await advance(299)
  interrupt(dialog)
  await advance()
  expect(dialog.requests).toHaveLength(0)
})

it.each(interruptions)('aborts the active request and discards late results on %s', async (_, interrupt) => {
  const dialog = openSearch()
  type('private')
  await advance()
  interrupt(dialog)
  expect(screen.queryByText(translations.en.search.loading)).toBeNull()
  await result(dialog.requests[0], 'Previous result')
  expect(screen.queryByText('Previous result')).toBeNull()
  expect(dialog.requests[0].signal.aborted).toBe(true)
})

// FIX-171: a recorded zero is shown as zero, and an unknown cost as no amount.
it('shows a zero cost and leaves an unknown one out', async () => {
  const { requests } = openSearch()
  type('charge')
  await advance()
  await act(async () => requests[0].resolve({ data: { scope: 'quick', results: { entries: [
    { id: 1, type: 'fuel', title: 'Free charge', date: '2026-12-01', amount: 0, currency: 'GBP', vehicle_id: 7 },
    { id: 2, type: 'fuel', title: 'Unknown charge', date: '2026-12-02', amount: null, currency: 'GBP', vehicle_id: 7 },
  ] } } }))

  expect(screen.getByText(/Free charge/).closest('button, a, li').textContent).toMatch(/£0\.00/)
  expect(screen.getByText(/Unknown charge/).closest('button, a, li').textContent).not.toMatch(/£/)
})

// FIX-230: a document of a task without a vehicle opens its file; a vehicle's document keeps its page.
it('opens a vehicle-free task document, which did nothing before', async () => {
  const opened = vi.spyOn(window, 'open').mockImplementation(() => null)
  const { requests } = openSearch()
  type('taskdocument')
  await advance()
  await result(requests[0])
  fireEvent.click(screen.getByRole('button', { name: translations.en.search.documentAction }))
  await act(async () => requests[1].resolve({ data: { results: { attachments: [
    { id: 5, vehicle_id: null, filename: 'taskdocument.png', ocr_snippet: null },
  ] } } }))

  // A button activated by keyboard or pointer fires the same click.
  fireEvent.click(screen.getByText('taskdocument.png').closest('button'))

  expect(opened).toHaveBeenCalledWith('/api/attachments/5/view', '_blank', 'noopener')
  expect(screen.queryByRole('searchbox')).toBeNull()
})
