import { INITIAL_REMINDER_FILTER } from '../../utils/reminderUrls'
import { mutationOptions } from '../../utils/mutationProtocol'
import { useState, useEffect, useRef, useCallback } from 'react'
import { Link } from 'react-router-dom'
import { reminderApi } from '../../services/api'
import { formatDistanceToNow, isPast, isToday, isTomorrow, parseISO } from 'date-fns'
import { useTranslation } from '../../contexts/LanguageContext'
import toast from 'react-hot-toast'
import EmptyState from '../../components/ui/EmptyState'
import { reminderPath } from '../../utils/reminderRoutes'
import { reminderTypeIcon } from '../../utils/reminderTypes'

const FIRST_PAGE = 1

export default function Reminders() {
  const { t } = useTranslation()
  const [reminders, setReminders] = useState([])
  const [filter, setFilter] = useState(INITIAL_REMINDER_FILTER)
  const [page, setPage] = useState(FIRST_PAGE)
  const [pageCount, setPageCount] = useState(FIRST_PAGE)
  const [isLoading, setIsLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [stats, setStats] = useState(null)
  const [snoozingId, setSnoozingId] = useState(null)
  // Only the answer to the newest request may change the list.
  const newestRequest = useRef(0)

  const refreshStats = useCallback(async () => {
    try {
      const response = await reminderApi.getStats()
      setStats(response.data)
    } catch (error) {
      console.error('Failed to fetch reminder stats:', error)
    }
  }, [])

  useEffect(() => { refreshStats() }, [refreshStats])

  // Reads one page. It never writes, so it is also what Retry and the refresh after a save call.
  const loadPage = useCallback(async (status, wanted) => {
    const request = ++newestRequest.current
    setIsLoading(true)
    try {
      const response = await reminderApi.getAll({ status, page: wanted })
      if (request !== newestRequest.current) return
      const lastPage = Math.max(FIRST_PAGE, response.data.pages || FIRST_PAGE)
      setPageCount(lastPage)
      setLoadFailed(false)
      // The last row of the last page was completed or snoozed away: step back to the new last page.
      if (wanted > lastPage) {
        setPage(lastPage)
        return
      }
      setReminders(response.data.reminders || [])
      setIsLoading(false)
    } catch (error) {
      if (request !== newestRequest.current) return
      console.error('Failed to fetch reminders:', error)
      // Rows of another tab or page must not stay on screen as if they were this one's.
      setReminders([])
      setLoadFailed(true)
      setIsLoading(false)
    }
  }, [])

  // A save can finish after the tab or page changed: its refresh reads what is selected then,
  // not what was selected when the save began (FIX-082).
  const selectedView = useRef({ filter, page })
  useEffect(() => { selectedView.current = { filter, page } }, [filter, page])
  useEffect(() => { loadPage(filter, page) }, [filter, page, loadPage])

  const chooseFilter = (next) => {
    setFilter(next)
    setPage(FIRST_PAGE)
  }

  // After a save that succeeded: a failed refresh is a reading problem, shown as one.
  const refreshAfterSave = () => Promise.all([loadPage(selectedView.current.filter, selectedView.current.page), refreshStats()])

  const handleComplete = async (id, e, completion = null) => {
    if (e) {
      e.preventDefault()
      e.stopPropagation()
    }
    
    try {
      await reminderApi.complete(id, completion, mutationOptions(reminders.find(r => r.id === id)))
    } catch (error) {
      console.error('Failed to complete reminder:', error)
      const data = error.response?.data
      if (data?.code === 'MILEAGE_RECURRENCE_REQUIRED' && !completion) {
        const reminder = reminders.find(r => r.id === id)
        const answer = window.prompt(t('reminderDelivery.nextMileagePrompt')
          .replace('{minimum}', String(data.minimum_next_mileage))
          .replace('{unit}', reminder?.vehicle_distance_unit || 'km'))
        if (answer === null) return
        const value = Number(answer)
        if (!Number.isInteger(value) || value < data.minimum_next_mileage) {
          toast.error(t('validation.invalidNumber'))
          return
        }
        return handleComplete(id, null, { next_due_mileage: value })
      }
      toast.error(data?.message_key ? t(data.message_key) : data?.error || t('common.error'))
      return
    }
    await refreshAfterSave()
  }
  
  const handleSnooze = async (id, days, e) => {
    if (e) {
      e.preventDefault()
      e.stopPropagation()
    }
    
    setSnoozingId(id)
    try {
      await reminderApi.snooze(id, days, mutationOptions(reminders.find(r => r.id === id)))
    } catch (error) {
      console.error('Failed to snooze reminder:', error)
      toast.error(t('reminders.snoozeFailed') || 'Failed to snooze reminder')
      setSnoozingId(null)
      return
    }
    toast.success(t('reminders.snoozedSuccess') || `Reminder snoozed for ${days} days`)
    setSnoozingId(null)
    await refreshAfterSave()
  }
  
  const getDueDateLabel = (dateStr) => {
    if (!dateStr) return { text: t('reminderDetail.dueMileage'), className: 'text-(--color-text-muted)' }
    const date = parseISO(dateStr)
    
    if (isPast(date) && !isToday(date)) {
      return { overdue: true, text: t('reminders.overdue'), className: 'text-red-500' }
    }
    if (isToday(date)) {
      return { text: t('common.today'), className: 'text-amber-500' }
    }
    if (isTomorrow(date)) {
      return { text: t('common.tomorrow'), className: 'text-blue-500' }
    }
    
    return { 
      text: formatDistanceToNow(date, { addSuffix: true }),
      className: 'text-(--color-text-muted)'
    }
  }
  
  const filters = [
    { id: 'upcoming', label: t('reminders.upcoming') },
    { id: 'overdue', label: t('reminders.overdue') },
    { id: 'completed', label: t('reminders.completed') },
  ]
  
  return (
    <div className="p-4">
      {/* Header */}
      <div className="flex items-center justify-between mb-4">
        <h1 className="text-lg font-semibold">{t('reminders.title')}</h1>
        <Link to="/reminders/add" className="btn btn-primary btn-sm">
          <span className="material-icons-outlined icon-sm">add</span>
          {t('reminders.add')}
        </Link>
      </div>
      
      {/* Stats Cards */}
      {stats && (
        <div className="grid grid-cols-4 gap-2 mb-4">
          <div className="bg-(--color-bg-tertiary) rounded-lg p-3 text-center">
            <div className="text-lg font-bold text-(--color-accent)">{stats.total || 0}</div>
            <div className="text-2xs text-(--color-text-muted)">{t('reminders.statsTotal') || 'Total'}</div>
          </div>
          <div className="bg-(--color-bg-tertiary) rounded-lg p-3 text-center">
            <div className="text-lg font-bold text-blue-500">{stats.pending || 0}</div>
            <div className="text-2xs text-(--color-text-muted)">{t('reminders.statsPending') || 'Pending'}</div>
          </div>
          <div className="bg-(--color-bg-tertiary) rounded-lg p-3 text-center">
            <div className={`text-lg font-bold ${stats.overdue > 0 ? 'text-red-500' : 'text-(--color-text-secondary)'}`}>{stats.overdue || 0}</div>
            <div className="text-2xs text-(--color-text-muted)">{t('reminders.statsOverdue') || 'Overdue'}</div>
          </div>
          <div className="bg-(--color-bg-tertiary) rounded-lg p-3 text-center">
            <div className="text-lg font-bold text-green-500">{stats.completed || 0}</div>
            <div className="text-2xs text-(--color-text-muted)">{t('reminders.statsCompleted') || 'Done'}</div>
          </div>
        </div>
      )}
      
      {/* Filters */}
      <div className="flex bg-(--color-bg-tertiary) rounded-lg p-1 mb-4">
        {filters.map(f => (
          <button
            key={f.id}
            onClick={() => chooseFilter(f.id)}
            className={`flex-1 py-2 rounded-md text-xs font-medium transition-colors ${
              filter === f.id 
                ? 'bg-(--color-bg-card) text-(--color-accent) shadow-xs' 
                : 'text-(--color-text-secondary)'
            }`}
          >
            {f.label}
          </button>
        ))}
      </div>
      
      {/* Reminders List */}
      {isLoading ? (
        <div className="space-y-2">
          {[1, 2, 3, 4].map(i => (
            <div key={i} className="skeleton h-20 rounded-xl" />
          ))}
        </div>
      ) : loadFailed ? (
        <div role="alert" className="card text-sm space-y-3">
          <p>{t('reminders.listLoadFailed')}</p>
          <button type="button" className="btn btn-secondary btn-sm min-h-11" onClick={() => loadPage(filter, page)}>
            {t('common.retry')}
          </button>
        </div>
      ) : reminders.length === 0 ? (
        <EmptyState
          icon={filter === 'completed' ? 'task_alt' : 'notifications_none'}
          title={filter === 'completed' ? t('reminders.noCompletedReminders') : t('reminders.noReminders')}
          description={
            filter === 'upcoming'
              ? t('reminders.addRemindersHint')
              : filter === 'overdue'
              ? t('reminders.nothingOverdue')
              : t('reminders.completedAppearHere')
          }
          actionLabel={filter !== 'completed' ? t('reminders.addReminder') : undefined}
          actionTo={filter !== 'completed' ? '/reminders/add' : undefined}
        />
      ) : (
        <div className="space-y-2">
          {reminders.map(reminder => {
            const dueDate = getDueDateLabel(reminder.due_date)
            
            return (
              <Link
                key={reminder.id}
                to={reminderPath(reminder.id)}
                className="card flex items-start gap-3 touch-manipulation"
              >
                {/* Icon */}
                <div className={`w-10 h-10 rounded-lg flex items-center justify-center shrink-0 ${
                  dueDate.overdue
                    ? 'bg-red-500/10' 
                    : 'bg-(--color-accent)/10'
                }`}>
                  <span className={`material-icons-outlined icon-sm ${
                    dueDate.overdue
                      ? 'text-red-500' 
                      : 'text-(--color-accent)'
                  }`}>
                    {reminderTypeIcon(reminder.reminder_type)}
                  </span>
                </div>
                
                {/* Content */}
                <div className="flex-1 min-w-0">
                  <h3 className="text-sm font-medium truncate">{reminder.title}</h3>
                  <p className="text-2xs text-(--color-text-secondary) truncate">
                    {reminder.vehicle_name || t('reminders.noVehicle') || 'No vehicle'}
                    {reminder.due_mileage != null && ` • ${reminder.due_mileage.toLocaleString()} ${reminder.vehicle_distance_unit || 'km'}`}
                  </p>
                  <p className={`text-2xs mt-0.5 ${dueDate.className}`}>
                    {dueDate.text}
                  </p>
                  {reminder.source_service_id && (
                    <p className="text-2xs mt-0.5 text-(--color-text-muted) truncate">
                      {t('reminders.autoFromService') || 'Auto-created from a scheduled service'}
                    </p>
                  )}
                </div>
                
                {/* Actions */}
                {filter !== 'completed' && (
                  <div className="flex items-center gap-1 shrink-0" onClick={(e) => e.preventDefault()}>
                    <button
                      type="button"
                      onClick={(e) => { e.preventDefault(); e.stopPropagation(); handleSnooze(reminder.id, 7, e); }}
                      className="btn-icon w-8 h-8"
                      disabled={snoozingId === reminder.id}
                      title={t('reminders.snooze7Days')}
                    >
                      {snoozingId === reminder.id ? (
                        <span aria-hidden="true" className="material-icons-outlined icon-xs animate-spin">sync</span>
                      ) : (
                        <span aria-hidden="true" className="material-icons-outlined icon-xs">snooze</span>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={(e) => { e.preventDefault(); e.stopPropagation(); handleComplete(reminder.id, e); }}
                      className="btn-icon w-8 h-8"
                      title={t('reminders.markComplete')}
                    >
                      <span aria-hidden="true" className="material-icons-outlined icon-xs">check</span>
                    </button>
                  </div>
                )}
              </Link>
            )
          })}
        </div>
      )}

      {pageCount > FIRST_PAGE && !loadFailed && (
        <nav aria-label={t('reminders.pages')} className="flex items-center justify-between gap-2 mt-4">
          <button type="button" className="btn btn-secondary btn-sm min-h-11" disabled={isLoading || page <= FIRST_PAGE}
            onClick={() => setPage(page - 1)}>
            {t('common.previous')}
          </button>
          <span className="text-xs text-(--color-text-muted)" aria-live="polite">
            {t('reminders.pageOf', { page, pages: pageCount })}
          </span>
          <button type="button" className="btn btn-secondary btn-sm min-h-11" disabled={isLoading || page >= pageCount}
            onClick={() => setPage(page + 1)}>
            {t('common.next')}
          </button>
        </nav>
      )}
    </div>
  )
}
