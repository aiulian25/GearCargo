/**
 * GlobalSearch — full-text search modal
 *
 * Opens on Ctrl+K / Cmd+K or when the search icon in the header is tapped.
 * Typing searches vehicle records. Enter or the document button includes
 * scanned text immediately. Users can also include documents on every edit.
 *
 * Accessibility: focus is trapped inside the modal; Escape closes it.
 * Performance: input is debounced 300 ms before sending the API call.
 * Security: the API enforces user-scoped results; this component never echoes
 *           raw HTML — all text is rendered via React (XSS-safe by default).
 */
import { useState, useEffect, useLayoutEffect, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { useAuth } from '../../contexts/AuthContext'
import { useTranslation, useCurrency } from '../../contexts/LanguageContext'
import { attachmentApi, searchApi } from '../../services/api'
import { documentPath, recordPath } from '../../utils/recordLinks'

// ── SVG icon helpers ─────────────────────────────────────────────────────────
const SearchIcon = () => (
  <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
    <path strokeLinecap="round" strokeLinejoin="round"
      d="M21 21l-4.35-4.35m0 0A7.5 7.5 0 104.5 4.5a7.5 7.5 0 0012.15 12.15z" />
  </svg>
)

const CarIcon = () => (
  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
    <path strokeLinecap="round" strokeLinejoin="round"
      d="M8.25 18.75a1.5 1.5 0 01-3 0m3 0a1.5 1.5 0 00-3 0m3 0h6m-9 0H3.375a1.125 1.125 0 01-1.125-1.125V14.25m17.25 4.5a1.5 1.5 0 01-3 0m3 0a1.5 1.5 0 00-3 0m3 0h1.125c.621 0 1.129-.504 1.09-1.124a17.902 17.902 0 00-3.213-9.193 2.056 2.056 0 00-1.58-.86H14.25M16.5 18.75h-2.25m0-11.177v-.958c0-.568-.422-1.048-.987-1.106a48.554 48.554 0 00-10.026 0 1.106 1.106 0 00-.987 1.106v7.635m12-6.677v6.677m0 4.5v-4.5m0 0h-12" />
  </svg>
)

const EntryIcon = ({ type }) => {
  if (type === 'fuel') return (
    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
      <path strokeLinecap="round" strokeLinejoin="round"
        d="M3.75 21h10.5M5.25 21V6a2.25 2.25 0 012.25-2.25h3A2.25 2.25 0 0112.75 6v15m-7.5-9h7.5m-7.5 0v4.5m0-4.5V9m7.5 3v4.5m0-4.5V9m4.5-1.5v9a1.5 1.5 0 001.5 1.5h.75a.75.75 0 00.75-.75v-6a.75.75 0 00-.75-.75h-.75m0 0V6.75a.75.75 0 01.75-.75h.75a2.25 2.25 0 012.25 2.25v1.5" />
    </svg>
  )
  if (type === 'repair') return (
    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
      <path strokeLinecap="round" strokeLinejoin="round"
        d="M11.42 15.17L17.25 21A2.652 2.652 0 0021 17.25l-5.877-5.877M11.42 15.17l2.496-3.03c.317-.384.74-.626 1.208-.766M11.42 15.17l-4.655 5.653a2.548 2.548 0 11-3.586-3.586l6.837-5.63m5.108-.233c.55-.164 1.163-.188 1.743-.14a4.5 4.5 0 004.486-6.336l-3.276 3.277a3.004 3.004 0 01-2.25-2.25l3.276-3.276a4.5 4.5 0 00-6.336 4.486c.091 1.076-.071 2.264-.904 2.95l-.102.085m-1.745 1.437L5.909 7.5H4.5L2.25 3.75l1.5-1.5L7.5 4.5v1.409l4.26 4.26m-1.745 1.437l1.745-1.437m6.615 8.206L15.75 15.75M4.867 19.125h.008v.008h-.008v-.008z" />
    </svg>
  )
  if (type === 'service') return (
    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
      <path strokeLinecap="round" strokeLinejoin="round"
        d="M9.594 3.94c.09-.542.56-.94 1.11-.94h2.593c.55 0 1.02.398 1.11.94l.213 1.281c.063.374.313.686.645.87.074.04.147.083.22.127.324.196.72.257 1.075.124l1.217-.456a1.125 1.125 0 011.37.49l1.296 2.247a1.125 1.125 0 01-.26 1.431l-1.003.827c-.293.24-.438.613-.431.992a6.759 6.759 0 010 .255c-.007.378.138.75.43.99l1.005.828c.424.35.534.954.26 1.43l-1.298 2.247a1.125 1.125 0 01-1.369.491l-1.217-.456c-.355-.133-.75-.072-1.076.124a6.57 6.57 0 01-.22.128c-.331.183-.581.495-.644.869l-.213 1.28c-.09.543-.56.941-1.11.941h-2.594c-.55 0-1.02-.398-1.11-.94l-.213-1.281c-.062-.374-.312-.686-.644-.87a6.52 6.52 0 01-.22-.127c-.325-.196-.72-.257-1.076-.124l-1.217.456a1.125 1.125 0 01-1.369-.49l-1.297-2.247a1.125 1.125 0 01.26-1.431l1.004-.827c.292-.24.437-.613.43-.992a6.932 6.932 0 010-.255c.007-.378-.138-.75-.43-.99l-1.004-.828a1.125 1.125 0 01-.26-1.43l1.297-2.247a1.125 1.125 0 011.37-.491l1.216.456c.356.133.751.072 1.076-.124.072-.044.146-.087.22-.128.332-.183.582-.495.644-.869l.214-1.281z" />
      <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
    </svg>
  )
  // Generic icon for tax, parking, etc.
  return (
    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
      <path strokeLinecap="round" strokeLinejoin="round"
        d="M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m0 12.75h7.5m-7.5 3H12M10.5 2.25H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z" />
    </svg>
  )
}

const AttachmentIcon = () => (
  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
    <path strokeLinecap="round" strokeLinejoin="round"
      d="M18.375 12.739l-7.693 7.693a4.5 4.5 0 01-6.364-6.364l10.94-10.94A3 3 0 1119.5 7.372L8.552 18.32m.009-.01l-.01.01m5.699-9.941l-7.81 7.81a1.5 1.5 0 002.112 2.13" />
  </svg>
)

const ReminderIcon = () => (
  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
    <path strokeLinecap="round" strokeLinejoin="round"
      d="M14.857 17.082a23.848 23.848 0 005.454-1.31A8.967 8.967 0 0118 9.75V9A6 6 0 006 9v.75a8.967 8.967 0 01-2.312 6.022c1.733.64 3.56 1.085 5.455 1.31m5.714 0a24.255 24.255 0 01-5.714 0m5.714 0a3 3 0 11-5.714 0" />
  </svg>
)

const TodoIcon = () => (
  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
    <path strokeLinecap="round" strokeLinejoin="round"
      d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
  </svg>
)

const InsuranceIcon = () => (
  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
    <path strokeLinecap="round" strokeLinejoin="round"
      d="M9 12.75L11.25 15 15 9.75m-3-7.036A11.959 11.959 0 013.598 6 11.99 11.99 0 003 9.749c0 5.592 3.824 10.29 9 11.623 5.176-1.332 9-6.03 9-11.622 0-1.31-.21-2.571-.598-3.751h-.152c-3.196 0-6.1-1.248-8.25-3.285z" />
  </svg>
)

const SpinnerIcon = () => (
  <div className="w-4 h-4 border-2 border-(--color-accent) border-t-transparent rounded-full animate-spin" />
)

// ── Entry type → colour mapping ───────────────────────────────────────────────
const TYPE_COLOUR = {
  fuel:    'text-amber-400',
  service: 'text-cyan-400',
  repair:  'text-red-400',
  tax:     'text-purple-400',
  parking: 'text-blue-400',
}

// ── Main component ────────────────────────────────────────────────────────────
export default function GlobalSearch({ isOpen, onClose }) {
  const { user } = useAuth()
  // Each opening and each account owns a fresh query, timer and result set.
  if (!isOpen || !user) return null
  return <SearchDialog key={user.id} onClose={onClose} />
}

function SearchDialog({ onClose }) {
  const { t } = useTranslation()
  const { formatCurrency } = useCurrency()
  const navigate = useNavigate()
  const panelRef = useRef(null)
  const inputRef = useRef(null)
  const [includeDocuments, setIncludeDocuments] = useState(false)
  const [request, setRequest] = useState({ query: '', scope: 'quick' })
  const [{ loading, results, error, scope }, setSearch] = useState({})
  const { query } = request
  const term = query.trim()
  const searchingDocuments = loading && scope === 'full'

  useLayoutEffect(() => {
    const trigger = document.activeElement
    inputRef.current.focus()
    return () => trigger?.focus()
  }, [])

  // Invalidate the previous request on the edit itself, before the next
  // debounce expires. Even a transport that finishes after abort cannot win.
  useLayoutEffect(() => {
    const q = request.query.trim()
    if (q.length < 2) return
    const controller = new AbortController()
    const { signal } = controller
    const run = async () => {
      setSearch({ loading: true, scope: request.scope })
      try {
        const { data } = await searchApi.search(q, signal, request.scope)
        // Older servers ignore scope and return the original full response.
        if (!signal.aborted) setSearch({ results: data.results, scope: data.scope ?? 'full' })
      } catch (err) {
        if (signal.aborted) return
        if (err.code === 'ERR_CANCELED' || err.name === 'AbortError') {
          setSearch({})
          return
        }
        setSearch({ scope: request.scope, error: err.response?.status === 429 ? 'search.rateLimited' : 'search.error' })
      }
    }
    let timer
    if (request.immediate) run()
    else timer = setTimeout(run, 300)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [request])

  const startSearch = (query, scope, immediate = false) => {
    setSearch({})
    setRequest({ query, scope, immediate })
  }

  const searchDocuments = () => {
    if (term.length >= 2 && !searchingDocuments) startSearch(query, 'full', true)
  }

  const changeMode = (event) => {
    const include = event.target.checked
    setIncludeDocuments(include)
    const nextScope = include ? 'full' : 'quick'
    if (nextScope !== request.scope) startSearch(query, nextScope, true)
  }

  useEffect(() => {
    // Focus can fall back to the page when a result disappears.
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
      if (event.key !== 'Tab') return
      const panel = panelRef.current
      const controls = panel.querySelectorAll('input:enabled, button:enabled')
      const last = controls[controls.length - 1]
      const edge = event.shiftKey ? inputRef.current : last
      if (!panel.contains(document.activeElement) || document.activeElement === edge) {
        event.preventDefault()
        const target = event.shiftKey ? last : inputRef.current
        target.focus()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onClose])

  // Navigate to the appropriate page and close modal
  const goTo = (path) => {
    onClose()
    navigate(path)
  }

  const handleVehicleClick = (v) => goTo(`/vehicles/${v.id}`)
  // Deep-link straight to the record on the vehicle Timeline, which scrolls to
  // and briefly highlights ?focus=<id> for its ?type=<type> filter (F49).
  const handleEntryClick = (e) => goTo(recordPath({ kind: e.type, id: e.id, vehicleId: e.vehicle_id }))
  const handleReminderClick = (r) => goTo(recordPath({ kind: 'reminder', id: r.id, vehicleId: r.vehicle_id }))
  const handleInsuranceClick = (p) => goTo(recordPath({ kind: 'insurance', id: p.id, vehicleId: p.vehicle_id }))
  const handleTodoClick = (td) => goTo(recordPath({ kind: 'todo', id: td.id, vehicleId: td.vehicle_id }))
  // A vehicle's document opens in its documents page, even when that page is already open. A document of
  // a task without a vehicle has no page: the file itself opens, where the result did nothing (FIX-230).
  const handleAttachmentClick = (a) => {
    const path = documentPath(a)
    if (path) {
      goTo(path)
      return
    }
    window.open(attachmentApi.getViewUrl(a.id), '_blank', 'noopener')
    onClose()
  }

  const hasVehicles = results?.vehicles?.length > 0
  const hasEntries = results?.entries?.length > 0
  const hasReminders = results?.reminders?.length > 0
  const hasInsurance = results?.insurance?.length > 0
  const hasTodos = results?.todos?.length > 0
  const hasAttachments = results?.attachments?.length > 0
  const hasResults = hasVehicles || hasEntries || hasReminders || hasInsurance || hasTodos || hasAttachments
  const searchedButEmpty = results && !hasResults

  return (
    /* Backdrop */
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/70 pt-[min(4rem,8dvh)] px-4"
      onClick={onClose}
    >
      {/* Modal panel — stop propagation so clicking inside doesn't close */}
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={t('search.title')}
        className="flex flex-col w-full max-w-xl max-h-[88dvh] bg-(--color-bg-secondary) rounded-2xl shadow-2xl border border-(--color-border) overflow-hidden
          [&_button:focus-visible]:outline-2 [&_button:focus-visible]:-outline-offset-2 [&_button:focus-visible]:outline-(--color-text-primary)"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Search input row */}
        <div className="flex items-center gap-3 px-4 py-3 border-b border-(--color-border)">
          <span className="text-(--color-text-secondary) shrink-0">
            {loading ? <SpinnerIcon /> : <SearchIcon />}
          </span>
          <input
            aria-label={t('search.title')}
            ref={inputRef}
            type="search"
            value={query}
            onChange={event => startSearch(event.target.value, includeDocuments ? 'full' : 'quick')}
            onKeyDown={event => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.repeat) return
              event.preventDefault()
              searchDocuments()
            }}
            enterKeyHint="search"
            placeholder={t('search.placeholder')}
            className="min-w-0 flex-1 bg-transparent text-(--color-text-primary) placeholder-(--color-text-secondary) text-base rounded-sm focus-visible:outline-2 focus-visible:outline-offset-4"
            maxLength={100}
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
          />
          <button
            type="button"
            onClick={onClose}
            aria-label={t('common.close')}
            className="flex items-center justify-center shrink-0 size-11 -my-2 -mr-2 rounded-lg text-(--color-text-secondary)"
          >
            <kbd className="hidden sm:block px-1.5 py-0.5 text-2xs border border-(--color-border) rounded-sm">Esc</kbd>
            <span className="sm:hidden text-xl" aria-hidden="true">×</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-x-2 px-4 py-1 border-b border-(--color-border) text-sm">
          <label className="flex items-center gap-2 min-h-11 cursor-pointer">
            <input type="checkbox" checked={includeDocuments} onChange={changeMode}
              className="size-4 accent-(--color-accent) focus-visible:outline-2 focus-visible:outline-offset-2" />
            {t('search.includeAsTyped')}
          </label>
          {term.length >= 2 && !includeDocuments && (
            <button type="button" onClick={searchDocuments} aria-disabled={searchingDocuments}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-(--color-bg-tertiary) hover:bg-(--color-border)
                min-h-11 w-full sm:w-auto px-3 py-1.5 font-medium aria-disabled:opacity-70">
              <AttachmentIcon />
              {t('search.documentAction')}
              <kbd aria-hidden="true" className="hidden sm:inline">↵</kbd>
            </button>
          )}
        </div>

        {/* Keep the searched scope visible even when there were no matches. */}
        <div role="status" aria-atomic="true" className="text-sm text-(--color-text-secondary)">
          {scope && (
            <p className="px-4 pt-3 text-xs font-medium">
              {loading && <span>{t('search.loading')} </span>}
              {scope === 'quick' ? t('search.quickScope') : t('search.fullScope')}
            </p>
          )}
          {searchedButEmpty && <p className="px-4 py-6 text-center">{t('search.noResults')}</p>}
        </div>

        {/* Results area */}
        <div className="min-h-0 max-h-[60vh] overflow-y-auto overscroll-contain">
          {/* Error */}
          {error && (
            <p role="alert" className="px-4 py-3 text-sm text-red-700 dark:text-red-300">{t(error)}</p>
          )}

          {/* Hint before first search */}
          {term.length === 0 && (
            <p className="px-4 py-6 text-sm text-center text-(--color-text-secondary)">
              {t('search.hint')}
            </p>
          )}

          {/* Minimum length hint */}
          {term.length === 1 && (
            <p className="px-4 py-3 text-sm text-(--color-text-secondary)">
              {t('search.minChars') || 'Enter at least 2 characters to search.'}
            </p>
          )}

          {/* Grouped results */}
          {hasResults && (
            <div className="pb-2">
              {/* Vehicles */}
              {hasVehicles && (
                <section>
                  <h3 className="px-4 pt-3 pb-1 text-2xs font-semibold uppercase tracking-wider text-(--color-text-secondary)">
                    {t('search.groupVehicles') || 'Vehicles'}
                  </h3>
                  {results.vehicles.map((v) => (
                    <button
                      key={v.id}
                      onClick={() => handleVehicleClick(v)}
                      className="w-full flex items-center gap-3 px-4 py-2.5 hover:bg-(--color-bg-hover,rgba(255,255,255,0.06)) transition-colors text-left"
                    >
                      <span className="text-cyan-400 shrink-0"><CarIcon /></span>
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-(--color-text-primary) truncate">{v.name}</p>
                        {(v.make || v.year) && (
                          <p className="text-xs text-(--color-text-secondary) truncate">
                            {[v.year, v.make, v.model].filter(Boolean).join(' ')}
                            {v.license_plate && ` · ${v.license_plate}`}
                          </p>
                        )}
                      </div>
                    </button>
                  ))}
                </section>
              )}

              {/* Entries */}
              {hasEntries && (
                <section>
                  <h3 className="px-4 pt-3 pb-1 text-2xs font-semibold uppercase tracking-wider text-(--color-text-secondary)">
                    {t('search.groupEntries') || 'Entries'}
                  </h3>
                  {results.entries.map((e) => (
                    <button
                      key={e.id}
                      onClick={() => handleEntryClick(e)}
                      className="w-full flex items-center gap-3 px-4 py-2.5 hover:bg-(--color-bg-hover,rgba(255,255,255,0.06)) transition-colors text-left"
                    >
                      <span className={`shrink-0 ${TYPE_COLOUR[e.type] || 'text-gray-400'}`}>
                        <EntryIcon type={e.type} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-(--color-text-primary) truncate">
                          {e.title || t(`entryTypes.${e.type}`) || e.type}
                        </p>
                        <p className="text-xs text-(--color-text-secondary) truncate">
                          {e.vehicle_name && `${e.vehicle_name} · `}
                          {e.date}
                          {e.amount != null && ` · ${formatCurrency(e.amount, { currency: e.currency })}`}
                        </p>
                      </div>
                    </button>
                  ))}
                </section>
              )}

              {/* Reminders */}
              {hasReminders && (
                <section>
                  <h3 className="px-4 pt-3 pb-1 text-2xs font-semibold uppercase tracking-wider text-(--color-text-secondary)">
                    {t('search.groupReminders') || 'Reminders'}
                  </h3>
                  {results.reminders.map((r) => (
                    <button
                      key={r.id}
                      onClick={() => handleReminderClick(r)}
                      className="w-full flex items-center gap-3 px-4 py-2.5 hover:bg-(--color-bg-hover,rgba(255,255,255,0.06)) transition-colors text-left"
                    >
                      <span className="text-amber-400 shrink-0"><ReminderIcon /></span>
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-(--color-text-primary) truncate">{r.title}</p>
                        <p className="text-xs text-(--color-text-secondary) truncate">
                          {r.vehicle_name && `${r.vehicle_name} · `}
                          {r.due_date}
                        </p>
                      </div>
                    </button>
                  ))}
                </section>
              )}

              {/* Todos */}
              {hasTodos && (
                <section>
                  <h3 className="px-4 pt-3 pb-1 text-2xs font-semibold uppercase tracking-wider text-(--color-text-secondary)">
                    {t('search.groupTodos') || 'To-dos'}
                  </h3>
                  {results.todos.map((td) => (
                    <button
                      key={td.id}
                      onClick={() => handleTodoClick(td)}
                      className="w-full flex items-center gap-3 px-4 py-2.5 hover:bg-(--color-bg-hover,rgba(255,255,255,0.06)) transition-colors text-left"
                    >
                      <span className="text-green-400 shrink-0"><TodoIcon /></span>
                      <div className="min-w-0 flex-1">
                        <p className={`text-sm font-medium truncate ${td.completed ? 'line-through text-(--color-text-secondary)' : 'text-(--color-text-primary)'}`}>
                          {td.title}
                        </p>
                        <p className="text-xs text-(--color-text-secondary) truncate">
                          {td.vehicle_name && `${td.vehicle_name} · `}
                          {td.due_date}
                        </p>
                      </div>
                    </button>
                  ))}
                </section>
              )}

              {/* Insurance */}
              {hasInsurance && (
                <section>
                  <h3 className="px-4 pt-3 pb-1 text-2xs font-semibold uppercase tracking-wider text-(--color-text-secondary)">
                    {t('search.groupInsurance') || 'Insurance'}
                  </h3>
                  {results.insurance.map((p) => (
                    <button
                      key={p.id}
                      onClick={() => handleInsuranceClick(p)}
                      className="w-full flex items-center gap-3 px-4 py-2.5 hover:bg-(--color-bg-hover,rgba(255,255,255,0.06)) transition-colors text-left"
                    >
                      <span className="text-teal-400 shrink-0"><InsuranceIcon /></span>
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-(--color-text-primary) truncate">{p.provider}</p>
                        <p className="text-xs text-(--color-text-secondary) truncate">
                          {p.vehicle_name && `${p.vehicle_name} · `}
                          {p.policy_number && `${p.policy_number}`}
                          {p.end_date && ` · ${p.end_date}`}
                        </p>
                      </div>
                    </button>
                  ))}
                </section>
              )}

              {/* Attachments / OCR */}
              {hasAttachments && (
                <section>
                  <h3 className="px-4 pt-3 pb-1 text-2xs font-semibold uppercase tracking-wider text-(--color-text-secondary)">
                    {t('search.groupAttachments') || 'Scanned Documents'}
                  </h3>
                  {results.attachments.map((a) => (
                    <button
                      key={a.id}
                      onClick={() => handleAttachmentClick(a)}
                      className="w-full flex items-start gap-3 px-4 py-2.5 hover:bg-(--color-bg-hover,rgba(255,255,255,0.06)) transition-colors text-left"
                    >
                      <span className="text-purple-400 shrink-0 mt-0.5"><AttachmentIcon /></span>
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-(--color-text-primary) truncate">
                          {a.filename}
                        </p>
                        {a.ocr_snippet && (
                          <p className="text-xs text-(--color-text-secondary) line-clamp-2 mt-0.5">
                            {a.ocr_snippet}
                          </p>
                        )}
                        {a.vehicle_name && (
                          <p className="text-xs text-(--color-text-secondary)">{a.vehicle_name}</p>
                        )}
                      </div>
                    </button>
                  ))}
                </section>
              )}
            </div>
          )}
        </div>

        {/* Footer hint */}
        <div className="hidden sm:flex border-t border-(--color-border) px-4 py-2 items-center gap-4 text-xs text-(--color-text-secondary)">
          <span>Tab {t('search.browseHint')}</span>
          <span>Esc {t('search.closeHint')}</span>
        </div>
      </div>
    </div>
  )
}
