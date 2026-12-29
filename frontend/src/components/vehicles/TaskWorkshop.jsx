import { useEffect, useId, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useCurrency, useTranslation } from '../../contexts/LanguageContext'
import { useDateFormat } from '../../hooks/useDateFormat'
import { appointmentApi } from '../../services/api'
import { workshopExpenseTitle } from '../../utils/workshopExpense'
import { appointmentTime } from '../../utils/appointmentTime'
import { parseCalendarDate, parseInstant } from '../../utils/dateFormat'

const button = 'btn btn-secondary min-h-11 scroll-my-28 focus-visible:ring-(--color-text-primary)'
const link = 'block w-fit min-h-11 py-3 underline underline-offset-2 scroll-my-28 rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--color-text-primary)'
const positive = value => Number.isSafeInteger(value) && value > 0
const optionalText = value => value === null || typeof value === 'string'

function validExpense(entry) {
  return positive(entry?.entry_id) && ['service', 'repair'].includes(entry.type)
    && optionalText(entry.title) && parseCalendarDate(entry.date)
    && (entry.amount === null || Number.isFinite(entry.amount)) && optionalText(entry.currency)
    && Array.isArray(entry.receipts) && entry.receipts.every(file => positive(file?.id) && optionalText(file.original_filename))
}

// A failed or incomplete response must never be displayed as a visit with no costs.
function readPage(data, vehicleId, todoId, before, language) {
  let previous = before ?? Infinity
  if (data?.vehicle_id !== vehicleId || data.todo_id !== todoId || !Array.isArray(data.visits)
    || (data.next_before !== null && !(positive(data.next_before) && data.next_before === data.visits.at(-1)?.id))) {
    throw new Error('Invalid workshop page')
  }
  return data.visits.map(visit => {
    if (!positive(visit?.id) || visit.id >= previous || typeof visit.title !== 'string'
      || !['requested', 'confirmed', 'completed', 'cancelled'].includes(visit.status)
      || typeof visit.start_at !== 'string' || !parseInstant(visit.start_at) || typeof visit.time_zone !== 'string' || typeof visit.task_done !== 'boolean'
      || !Array.isArray(visit.expenses) || !visit.expenses.every(validExpense)) {
      throw new Error('Incomplete workshop visit')
    }
    previous = visit.id
    return { ...visit, when: appointmentTime(visit.start_at, visit.time_zone, language) }
  })
}

function Visit({ visit, base }) {
  const { t } = useTranslation()
  const { formatDate } = useDateFormat()
  const { formatCurrency } = useCurrency()
  return (
    <li data-workshop-visit={visit.id} data-task-done={visit.task_done} className="py-2">
      <Link className={link + ' font-medium'} to={`${base}/appointments?visit=${visit.id}`}>
        <bdi>{visit.title}</bdi>
      </Link>
      <p>{t('appointments.' + visit.status)} · <time dateTime={visit.start_at}>{visit.when}</time></p>
      {visit.status === 'completed' && <>
        <p className="font-medium">{t(visit.task_done ? 'taskWorkshop.resolved' : 'taskWorkshop.unresolved')}</p>
        <p className="mt-2 text-(--color-text-secondary)">
          {t(visit.expenses.length ? 'taskWorkshop.expenses' : 'taskWorkshop.noExpenses')}
        </p>
        {visit.expenses.map(entry => (
          <div key={entry.entry_id} className="ps-3 border-s-2 border-(--color-border)">
            <Link className={link} to={`${base}/${entry.type}/add?edit=${entry.entry_id}`}>
              {t('expenses.' + entry.type)}{entry.title && <> · <bdi>{workshopExpenseTitle(entry, t)}</bdi></>} · {formatDate(entry.date)} ·{' '}
              {entry.amount === null ? t('taskWorkshop.unknownAmount') : formatCurrency(entry.amount, { currency: entry.currency })}
            </Link>
            {entry.receipts.map(file => (
              <Link key={file.id} className={link} to={`${base}/search?open=${file.id}`}>
                {t('taskWorkshop.receipt')} · <bdi>{file.original_filename || '#' + file.id}</bdi>
              </Link>
            ))}
          </div>
        ))}
      </>}
    </li>
  )
}

function VisitHistory({ vehicleId, todoId, base }) {
  const { t, language } = useTranslation()
  const [visits, setVisits] = useState([])
  const [before, setBefore] = useState(null)
  const [status, setStatus] = useState('loading')
  const pendingFocus = useRef(null)
  const list = useRef(null)
  useEffect(() => {
    if (status !== 'loading') return
    const controller = new AbortController()
    const { signal } = controller
    appointmentApi.byTask(vehicleId, todoId, before, signal).then(({ data }) => {
      if (signal.aborted) return
      const page = readPage(data, vehicleId, todoId, before, language)
      setVisits(current => [...current, ...page])
      setBefore(data.next_before)
      setStatus('ready')
    }).catch(() => { if (!signal.aborted) setStatus('error') })
    return () => controller.abort()
  }, [vehicleId, todoId, before, status, language])

  useEffect(() => {
    if (status === 'loading' || pendingFocus.current === null) return
    const target = status === 'error' ? list.current.querySelector('button')
      : list.current.querySelectorAll('[data-workshop-visit]')[pendingFocus.current]?.querySelector('a')
    const focusTarget = target ?? list.current
    pendingFocus.current = null
    focusTarget.focus()
  }, [status])

  return (
    <div ref={list} tabIndex={-1} className="mt-2 space-y-2 scroll-my-28 focus-visible:outline-2 focus-visible:outline-offset-2">
      {!!visits.length && <ul className="divide-y divide-(--color-border)">{visits.map(visit =>
        <Visit key={visit.id} visit={visit} base={base} />)}</ul>}
      {status === 'loading' && <p role="status">{t('common.loading')}</p>}
      {status === 'ready' && !visits.length && <p role="status" data-workshop="empty">{t('taskWorkshop.empty')}</p>}
      {status === 'error' && <p role="alert" data-workshop="error">{t('taskWorkshop.error')}</p>}
      {(status === 'error' || (status === 'ready' && before)) &&
        <button type="button" className={button} data-workshop={status === 'error' ? 'retry' : 'older'}
          onClick={() => { pendingFocus.current = visits.length; setStatus('loading') }}>
          {t(status === 'error' ? 'common.retry' : 'taskWorkshop.older')}
        </button>}
    </div>
  )
}

export default function TaskWorkshop({ vehicleId, task, open }) {
  const { t, language } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const id = useId()
  const base = `/vehicles/${vehicleId}`
  return (
    <div className="w-full min-w-0 text-sm wrap-anywhere"
      onFocus={event => event.target.scrollIntoView?.({ block: 'nearest', behavior: 'instant' })}>
      <div className="flex flex-wrap gap-2">
        {open && <Link className={button} data-workshop="plan" to={`${base}/appointments?todo=${task.id}`}
          aria-label={`${t('appointments.plan')} · ${task.title}`}>{t('appointments.plan')}</Link>}
        <button type="button" className={button} data-workshop="history"
          aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(!expanded)}
          aria-label={`${t('taskWorkshop.history')} · ${task.title}`}>
          {t('taskWorkshop.history')} <span aria-hidden="true">{expanded ? '▴' : '▾'}</span>
        </button>
      </div>
      <div id={id} hidden={!expanded}>
        {expanded && <VisitHistory key={language} vehicleId={vehicleId} todoId={task.id} base={base} />}
      </div>
    </div>
  )
}
