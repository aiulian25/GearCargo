import { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import { useReceiptRefresh } from '../../hooks/useReceiptConfirmation'
import { useParams, useNavigate, useSearchParams, Link } from 'react-router-dom'
import { vehicleApi } from '../../services/api'
import { useTranslation, useCurrency } from '../../contexts/LanguageContext'
import { useDateFormat } from '../../hooks/useDateFormat'
import ChargingSummary, { ChargingIcon } from '../../components/vehicles/ChargingSummary'
import { electricReviewPath, pendingElectric } from '../../utils/fuelMeasurement'
import EmptyState from '../../components/ui/EmptyState'

const DEFAULT_DISTANCE_UNIT = 'km'

// SVG Icons
const Icons = {
  arrowBack: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M19 12H5M12 19l-7-7 7-7"/>
    </svg>
  ),
  fuel: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 22V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v17"/><path d="M15 22H3"/><path d="M15 11h3a2 2 0 0 1 2 2v4a2 2 0 0 0 4 0V8l-4-3"/>
      <rect x="6" y="6" width="6" height="5" rx="1"/>
    </svg>
  ),
  wrench: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>
    </svg>
  ),
  receipt: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1-2-1z"/>
      <path d="M16 8H8M16 12H8M10 16H8"/>
    </svg>
  ),
  parking: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 17V7h4a3 3 0 0 1 0 6H9"/>
    </svg>
  ),
  tools: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 21h4L17.5 10.5a2.121 2.121 0 0 0-3-3L4 18v3z"/><path d="M14.5 5.5l4 4"/>
      <path d="M12 8L7 3 3 7l5 5"/>
    </svg>
  ),
  bell: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>
    </svg>
  ),
  checkSquare: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>
    </svg>
  ),
  insurance: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
    </svg>
  ),
  box: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M21 8V21H3V8M1 3h22v5H1zM10 12h4"/>
    </svg>
  ),
  filter: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/>
    </svg>
  ),
  calendar: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/>
    </svg>
  ),
  edit: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
      <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
    </svg>
  ),
}

// Entry type configurations
const entryTypes = {
  charging: {
    icon: <ChargingIcon />,
    color: 'text-teal-500',
    bgColor: 'bg-teal-500/10',
    borderColor: 'border-teal-500',
    editPath: null
  },
  fuel: { 
    icon: Icons.fuel, 
    color: 'text-amber-500', 
    bgColor: 'bg-amber-500/10',
    borderColor: 'border-amber-500',
    editPath: 'fuel'
  },
  service: { 
    icon: Icons.wrench, 
    color: 'text-blue-500', 
    bgColor: 'bg-blue-500/10',
    borderColor: 'border-blue-500',
    editPath: 'service'
  },
  tax: { 
    icon: Icons.receipt, 
    color: 'text-rose-500', 
    bgColor: 'bg-rose-500/10',
    borderColor: 'border-rose-500',
    editPath: 'tax'
  },
  parking: { 
    icon: Icons.parking, 
    color: 'text-purple-500', 
    bgColor: 'bg-purple-500/10',
    borderColor: 'border-purple-500',
    editPath: 'parking'
  },
  repair: { 
    icon: Icons.tools, 
    color: 'text-red-500', 
    bgColor: 'bg-red-500/10',
    borderColor: 'border-red-500',
    editPath: 'repair'
  },
  reminder: { 
    icon: Icons.bell, 
    color: 'text-green-500', 
    bgColor: 'bg-green-500/10',
    borderColor: 'border-green-500',
    editPath: 'reminder'
  },
  todo: { 
    icon: Icons.checkSquare, 
    color: 'text-indigo-500', 
    bgColor: 'bg-indigo-500/10',
    borderColor: 'border-indigo-500',
    editPath: 'todo'
  },
  insurance: {
    icon: Icons.insurance,
    color: 'text-teal-500',
    bgColor: 'bg-teal-500/10',
    borderColor: 'border-teal-500',
    editPath: 'insurance'
  },
  consumable: {
    icon: Icons.box,
    color: 'text-cyan-500',
    bgColor: 'bg-cyan-500/10',
    borderColor: 'border-cyan-500',
    editPath: 'consumable'
  },
}

const TASK_TYPES = ['reminder', 'todo']
// Sorts after every "YYYY-MM" key when the groups are ordered newest first.
const UNDATED_GROUP = ''
const INSURANCE_TYPE = 'insurance'
const isTask = entry => TASK_TYPES.includes(entry.type)
const isExpense = entry => !isTask(entry) && entry.type !== INSURANCE_TYPE
// Expenses, policies, reminders and to-dos number their rows independently.
const rowIdentity = entry => `${entry.type}:${entry.id}`
// Expense rows keep the id that existing ?focus= links scroll to; every other kind is named by its
// type too, so a policy no longer shares an expense's element id (FIX-180).
const rowDomId = entry => (isExpense(entry) ? `tx-${entry.id}` : `tx-${entry.type}-${entry.id}`)

// Rows are told apart by kind and number: an expense, a reminder and a task can share a number.
function withoutRepeats(rows) {
  const seen = new Set()
  return rows.filter(row => {
    const key = `${row.type}-${row.id}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export default function VehicleTimeline() {
  const { id } = useParams()
  const [searchParams] = useSearchParams()
  // A link to another record of the same vehicle is a new visit: start it afresh.
  const visit = `${id}:${searchParams.get('type') || ''}:${searchParams.get('focus') || ''}`
  return <VehicleTimelinePage key={visit} id={id} />
}

function VehicleTimelinePage({ id }) {
  const { formatDateShort, formatMonthYear } = useDateFormat()
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const { t } = useTranslation()
  const { formatCurrency } = useCurrency()

  // Deep-link support (from the dashboard Recent Transactions feed):
  //   ?type=<entryType>  → pre-select that filter chip
  //   ?focus=<entryId>   → scroll to + briefly highlight that row
  const _VALID_FILTERS = ['all', 'fuel', 'charging', 'service', 'repair', 'tax', 'parking', 'consumable', 'reminder', 'todo', 'insurance']
  const initialType = (searchParams.get('type') || 'all').toLowerCase()
  const focusId = searchParams.get('focus')

  const [vehicle, setVehicle] = useState(null)
  const [entries, setEntries] = useState([])
  // Insurance policies are a small (< ~20) set the server delivers whole on
  // page 1 of the combined feed (M2). Kept separate from the paginated
  // `entries` so re-fetching a page can never double-count them, then merged
  // into the rendered list below.
  const [insurancePolicies, setInsurancePolicies] = useState([])
  // What the server says about the linked record: { found, entry }, or null without a link.
  const [focusAnswer, setFocusAnswer] = useState(null)
  const [isLoading, setIsLoading] = useState(true)
  const [failedPage, setFailedPage] = useState(null)
  const [isLoadingMore, setIsLoadingMore] = useState(false)
  const [hasCharging, setHasCharging] = useState(initialType === 'charging')
  const initialFilter = _VALID_FILTERS.includes(initialType) ? initialType : 'all'
  const [filter, setFilter] = useState(initialFilter)
  const chargeRefresh = useReceiptRefresh(id, ({ resource }) =>
    resource === 'charging' && (filter === 'all' || filter === 'charging'))
  const [highlightId, setHighlightId] = useState(null)
  const didFocusRef = useRef(false)
  const [showFilters, setShowFilters] = useState(false)
  const [currentPage, setCurrentPage] = useState(1)
  const [hasMore, setHasMore] = useState(false)
  const [total, setTotal] = useState(0)
  const canCharge = vehicle && !vehicle.archived && vehicle.charging_writes_enabled !== false
  const showCharging = hasCharging || ['electric', 'hybrid', 'plugin_hybrid'].includes(vehicle?.fuel_type)
  const timelineReturn = `/vehicles/${id}/timeline?type=${filter}`

  // Rendered feed = paginated entries + the page-1 insurance set, re-sorted
  // newest-first so policies interleave by their start date (M2). When there
  // are no policies this is just `entries` (referentially stable). Array.sort
  // is stable, so equal-dated entries keep the server's order.
  const timelineItems = useMemo(() => {
    if (insurancePolicies.length === 0) return entries
    return [...entries, ...insurancePolicies].sort(
      (a, b) => String(b.date || '').localeCompare(String(a.date || ''))
    )
  }, [entries, insurancePolicies])

  const filterOptions = [
    { id: 'all', label: t('timeline.all') || 'All' },
    ...(showCharging ? [{ id: 'charging', label: t('timeline.charging') }] : []),
    { id: 'fuel', label: t('timeline.fuel') || 'Fuel' },
    { id: 'service', label: t('timeline.service') || 'Service' },
    { id: 'repair', label: t('timeline.repair') || 'Repair' },
    { id: 'tax', label: t('timeline.tax') || 'Tax' },
    { id: 'parking', label: t('timeline.parking') || 'Parking' },
    { id: 'consumable', label: t('timeline.consumable') || 'Consumable' },
    { id: 'reminder', label: t('timeline.reminder') || 'Reminder' },
    { id: 'todo', label: t('timeline.todo') || 'Todo' },
    { id: 'insurance', label: t('timeline.insurance') || 'Insurance' },
  ]

  // The initial header and first page load together. Filters and pagination
  // change the feed only. Ignore superseded reads, including failed ones.
  const latestRequest = useRef(null)
  // How many rows the feed had when the shown pages were read. A different total on a later page
  // means rows were added or removed meanwhile: the pages already shown are read again, or the next
  // page repeated a row and skipped another (FIX-172).
  const shownTotal = useRef(null)
  const fetchPage = useCallback(async (page, type, loadHeader = false) => {
    const request = Symbol()
    latestRequest.current = request
    setFailedPage(null)
    if (page === 1) setIsLoading(true)
    else setIsLoadingMore(true)

    try {
      const [timelineRes, header] = await Promise.all([
        // Only the first page of the linked filter asks the server about the linked record.
        page === 1 && type === initialFilter && focusId
          ? vehicleApi.getTimeline(id, page, type, undefined, focusId)
          : vehicleApi.getTimeline(id, page, type),
        loadHeader ? vehicleApi.getHeader(id) : null,
      ])
      if (request !== latestRequest.current) return
      if (loadHeader) setVehicle(header.data)
      const pageEntries = timelineRes.data?.entries
      if (!Array.isArray(pageEntries)) throw new Error('Missing timeline entries')
      if (page === 1 && type === 'all') setHasCharging(timelineRes.data?.charging_count > 0)
      const pageHasNext = timelineRes.data?.has_next || false
      const pageTotal   = timelineRes.data?.total   || 0

      if (page > 1 && pageTotal !== shownTotal.current) {
        const earlier = []
        for (let previous = 1; previous < page; previous += 1) {
          const { data } = await vehicleApi.getTimeline(id, previous, type)
          if (request !== latestRequest.current) return
          earlier.push(...(data?.entries || []))
        }
        setEntries(withoutRepeats([...earlier, ...pageEntries]))
      } else {
        setEntries(prev => (page === 1 ? pageEntries : withoutRepeats([...prev, ...pageEntries])))
      }
      shownTotal.current = pageTotal
      // Page 1 carries the full insurance set under `insurance`; later pages and
      // filtered views omit it. Setting on every page-1 fetch also clears it
      // when the user switches to a filter that returns no policies.
      if (page === 1) {
        const pageInsurance = timelineRes.data?.insurance
        setInsurancePolicies(Array.isArray(pageInsurance) ? pageInsurance : [])
        setFocusAnswer(timelineRes.data?.focus || null)
      }
      setHasMore(pageHasNext)
      setTotal(pageTotal)
      setCurrentPage(page)
    } catch (error) {
      if (request !== latestRequest.current) return
      console.error('Failed to fetch timeline:', error)
      if (error.response?.status === 404 && loadHeader) navigate('/vehicles')
      else setFailedPage(page)
    } finally {
      if (request === latestRequest.current) {
        setIsLoading(false)
        setIsLoadingMore(false)
      }
    }
  }, [id, navigate, focusId, initialFilter])

  // Initial load
  useEffect(() => {
    fetchPage(1, filter, true)
    return () => { latestRequest.current = null }
  }, [id, chargeRefresh]) // eslint-disable-line react-hooks/exhaustive-deps

  // After the first page loads, scroll to + briefly highlight the deep-linked
  // entry (?focus=). Runs once; honours reduced-motion preferences.
  useEffect(() => {
    // A failed read is not a missing row: keep the link for the retry (FIX-180).
    if (didFocusRef.current || !focusId || isLoading || failedPage != null) return
    // The typed link names one row. Without a type it means an expense: a task or
    // policy with the same number must not take the highlight in the combined feed.
    const linked = e => String(e.id) === String(focusId)
      && (initialFilter === 'all' ? isExpense(e) : e.type === initialFilter)
    const target = timelineItems.find(linked) || (focusAnswer?.found ? focusAnswer.entry : null)
    if (!target) { didFocusRef.current = true; return }
    didFocusRef.current = true
    setHighlightId(rowIdentity(target))
    requestAnimationFrame(() => {
      const el = document.getElementById(rowDomId(target))
      if (el) {
        const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
        el.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'center' })
      }
    })
    const timer = setTimeout(() => setHighlightId(null), 2600)
    return () => clearTimeout(timer)
  }, [focusId, isLoading, timelineItems, focusAnswer, initialFilter, failedPage])

  // Filter change: reset and re-fetch from server
  const handleFilterChange = (newFilter) => {
    setFilter(newFilter)
    setEntries([])
    setInsurancePolicies([])
    setCurrentPage(1)
    setHasMore(false)
    setTotal(0)
    fetchPage(1, newFilter)
  }

  const handleLoadMore = () => {
    fetchPage(currentPage + 1, filter)
  }
  
  const formatDate = (dateStr) => (dateStr ? formatDateShort(dateStr) : t('timeline.noDate'))
  
  const getEntryStyle = (type) => {
    return entryTypes[type] || { 
      icon: Icons.calendar, 
      color: 'text-gray-500', 
      bgColor: 'bg-gray-500/10',
      borderColor: 'border-gray-500',
      editPath: null
    }
  }
  
  const getEditUrl = (entry) => {
    if (entry.type === 'charging') {
      return canCharge && entry.id ? `/vehicles/${id}/charging/${entry.id}/edit` : null
    }
    const style = getEntryStyle(entry.type)
    if (!style.editPath || !entry.id) return null
    return `/vehicles/${id}/${style.editPath}/add?edit=${entry.id}`
  }
  
  // Group timeline by month.
  // We slice the YYYY-MM key directly from the date string to avoid
  // new Date("YYYY-MM-DD") parsing it as UTC midnight, which shifts
  // the month backwards for UTC− users.
  const groupByMonth = (entries) => {
    const groups = {}
    entries.forEach(entry => {
      // A reminder due by mileage or a to-do with no due date has no month: it gets its own group.
      const key = entry.date ? entry.date.slice(0, 7) : UNDATED_GROUP // "YYYY-MM" — no Date, no TZ shift
      if (!groups[key]) {
        groups[key] = { label: entry.date ? formatMonthYear(entry.date) : t('timeline.noDate'), entries: [] }
      }
      groups[key].entries.push(entry)
    })
    // Sort by key descending (newest first)
    return Object.entries(groups)
      .sort(([a], [b]) => b.localeCompare(a))
      .map(([, value]) => value)
  }
  
  // The linked record when it is not among the loaded rows (an older page): shown
  // first, on its own, until loading more brings it into its place.
  const linkedElsewhere = filter === initialFilter && focusAnswer?.found
    && !timelineItems.some(e => rowIdentity(e) === rowIdentity(focusAnswer.entry))
  const linkedUnavailable = filter === initialFilter && focusAnswer?.found === false
  const groupedTimeline = [
    ...(linkedElsewhere ? [{ label: t('timeline.linkedRecord'), entries: [focusAnswer.entry] }] : []),
    ...groupByMonth(timelineItems),
  ]
  
  if (isLoading) {
    return (
      <div className="p-4" role="status">
        <span className="sr-only">{t('common.loading')}</span>
        <div className="skeleton h-14 rounded-xl mb-4" />
        <div className="skeleton h-12 rounded-xl mb-4" />
        <div className="space-y-4">
          {[...Array(5)].map((_, i) => (
            <div key={i} className="skeleton h-24 rounded-xl" />
          ))}
        </div>
      </div>
    )
  }
  
  return (
    <div className="pb-20">
      {/* Header */}
      <div className="sticky top-0 z-10 bg-(--color-bg-primary) border-b border-(--color-border)">
        <div className="flex items-center justify-between p-4">
          <div className="flex items-center gap-3">
            <button 
              aria-label={t('common.back')}
              onClick={() => navigate(`/vehicles/${id}`)}
              className="p-2 -ml-2 rounded-lg hover:bg-(--color-bg-tertiary) transition-colors"
            >
              {Icons.arrowBack}
            </button>
            <div>
              <h1 className="text-lg font-semibold">{t('timeline.title') || 'Timeline'}</h1>
              <p className="text-xs text-(--color-text-secondary)">
                {vehicle?.make} {vehicle?.model} {failedPage !== 1 && `• ${total} ${t('timeline.entries') || 'entries'}`}
                {hasMore && '+'}
              </p>
            </div>
          </div>
          <button
            aria-label={t('common.filter')}
            aria-expanded={showFilters}
            onClick={() => setShowFilters(!showFilters)}
            className={`p-2 rounded-lg transition-colors ${
              showFilters || filter !== 'all' 
                ? 'bg-(--color-accent) text-white' 
                : 'hover:bg-(--color-bg-tertiary)'
            }`}
          >
            {Icons.filter}
          </button>
        </div>
        
        {/* Filter pills */}
        {showFilters && (
          <div className="px-4 pb-4 overflow-x-auto">
            <div className="flex gap-2">
              {filterOptions.map(option => (
                <button
                  key={option.id}
                  aria-pressed={filter === option.id}
                  onClick={() => handleFilterChange(option.id)}
                  className={`focus-visible:outline-2 focus-visible:outline-offset-2 px-3 py-1.5 rounded-full text-xs font-medium whitespace-nowrap transition-colors ${
                    filter === option.id
                      ? 'bg-(--color-accent) text-white'
                      : 'bg-(--color-bg-tertiary) text-(--color-text-secondary) hover:bg-(--color-bg-secondary)'
                  }`}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
      
      {/* Timeline content */}
      <div className="p-4">
        {filter === 'charging' && failedPage !== 1 && (canCharge ? (
          <Link to={`/vehicles/${id}/fuel/add?energy=charging`} state={{ expenseReturnTo: timelineReturn }}
            className="btn btn-primary min-h-11 mb-4 gap-2">
            <ChargingIcon />{t('chargingForm.add')}
          </Link>
        ) : <p role="status" className="mb-4 text-sm">{t(vehicle?.archived ? 'archive.viewingArchived' : 'chargingForm.disabled')}</p>)}
        {failedPage === 1 ? (
          <p role="alert">
            {t('expensePages.loadFailed')}{' '}
            <button className="btn btn-secondary" onClick={() => fetchPage(1, filter, true)}>{t('expensePages.retry')}</button>
          </p>
        ) : linkedUnavailable && groupedTimeline.length === 0 ? (
          <p role="alert" className="card text-sm">{t('timeline.linkedUnavailable')}</p>
        ) : groupedTimeline.length === 0 ? (
          <EmptyState
            icon="timeline"
            title={t('timeline.noEntries') || 'No entries found'}
            description={
              filter !== 'all'
                ? t('timeline.noEntriesFilter') || 'Try changing the filter'
                : t('timeline.noEntriesYet') || 'Start adding expenses to see them here'
            }
            actionLabel={filter === 'all' ? (t('timeline.addEntryCta') || 'Add your first entry') : undefined}
            actionTo={filter === 'all' && !vehicle?.archived ? `/vehicles/${id}/fuel/add` : undefined}
          />
        ) : (
          <div className="space-y-6">
            {linkedUnavailable && <p role="alert" className="card text-sm">{t('timeline.linkedUnavailable')}</p>}
            {groupedTimeline.map((group, groupIdx) => (
              <div key={groupIdx}>
                {/* Month header */}
                <div className="sticky top-[72px] z-5 bg-(--color-bg-primary) py-2 mb-3">
                  <h2 className="text-sm font-semibold text-(--color-text-secondary)">
                    {group.label}
                  </h2>
                </div>
                
                {/* Timeline entries */}
                <div className="relative">
                  {/* Vertical line */}
                  <div className="absolute left-[15px] top-0 bottom-0 w-0.5 bg-(--color-border)" />
                  
                  <div className="space-y-4">
                    {group.entries.map((entry) => {
                      const style = getEntryStyle(entry.type)
                      const pending = entry.type === 'fuel' && pendingElectric(entry)
                      const editUrl = pending ? electricReviewPath(id, entry.id) : getEditUrl(entry)
                      
                      const isHighlighted = highlightId != null && rowIdentity(entry) === highlightId
                      return (
                        <div key={rowIdentity(entry)} id={rowDomId(entry)} className="relative pl-10 scroll-mt-24">
                          {/* Timeline dot */}
                          <div className={`absolute left-0 top-3 w-8 h-8 rounded-full ${style.bgColor} flex items-center justify-center ${style.color} z-1`}>
                            {style.icon}
                          </div>

                          {/* Entry card */}
                          <div className={`bg-(--color-bg-secondary) rounded-xl p-4 border transition-shadow duration-500 ${isHighlighted ? 'border-(--color-accent) ring-2 ring-(--color-accent)' : 'border-(--color-border)'}`}>
                            <div className="flex flex-wrap items-start justify-between gap-2 mb-2">
                              <div className="flex-1 min-w-0 basis-32">
                                <span className={`inline-block px-2 py-0.5 rounded-full text-2xs font-medium ${style.bgColor} ${style.color} mb-1`}>
                                  {t(`timeline.${entry.type}`) || entry.type.charAt(0).toUpperCase() + entry.type.slice(1)}
                                </span>
                                {entry.type === 'charging' ? <ChargingSummary entry={entry} distanceUnit={vehicle?.distance_unit} /> : (
                                  <h3 className="font-medium truncate">{entry.description || entry.title || '-'}</h3>
                                )}
                              </div>
                              {['fuel', 'charging'].includes(entry.type) && entry.cost == null ? (
                                <span className="text-sm text-right text-(--color-text-secondary)">{t('financial.costUnknown')}</span>
                              ) : entry.cost != null && (
                                <span className="font-semibold text-(--color-text-primary) max-w-full wrap-anywhere">
                                  {formatCurrency(entry.cost, { currency: entry.currency })}
                                </span>
                              )}
                            </div>
                            
                            <div className="flex items-center justify-between text-xs text-(--color-text-secondary)">
                              <span>{formatDate(entry.date)}</span>
                              {editUrl && (
                                <Link
                                  to={editUrl}
                                  state={entry.type === 'charging' ? {
                                    // IDs can overlap between categories in the combined feed.
                                    expenseReturnTo: filter === 'charging' ? `${timelineReturn}&focus=${entry.id}` : timelineReturn,
                                  } : undefined}
                                  className={`flex items-center gap-1 hover:underline ${entry.type === 'charging'
                                    ? 'btn btn-secondary min-h-11' : style.color}`}
                                >
                                  {Icons.edit}
                                  <span>{pending ? t('electricReview.review') : t('common.edit') || 'Edit'}</span>
                                </Link>
                              )}
                            </div>
                            
                            {/* Additional details */}
                            {entry.type !== 'charging' && entry.odometer != null && (
                              <div className="mt-2 pt-2 border-t border-(--color-border) text-xs text-(--color-text-secondary)">
                                {t('timeline.mileage') || 'Mileage'}: {entry.odometer.toLocaleString()} {vehicle?.distance_unit || DEFAULT_DISTANCE_UNIT}
                              </div>
                            )}
                            
                            {entry.notes && (
                              <div className="mt-2 pt-2 border-t border-(--color-border) text-xs text-(--color-text-secondary)">
                                {entry.notes}
                              </div>
                            )}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Load more */}
        {failedPage > 1 && <p role="alert">{t('expensePages.loadFailed')}</p>}
        {hasMore && failedPage !== 1 && (
          <div className="mt-6 flex justify-center">
            <button
              onClick={handleLoadMore}
              disabled={isLoadingMore}
              className="px-6 py-2.5 rounded-xl bg-(--color-bg-secondary) border border-(--color-border) text-sm font-medium hover:bg-(--color-bg-tertiary) transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {isLoadingMore
                ? (t('common.loading') || 'Loading…')
                : (t('timeline.loadMore') || 'Load more')}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
