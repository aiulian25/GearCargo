import { useState } from 'react'
import { Link } from 'react-router-dom'
import { useTranslation } from '../../contexts/LanguageContext'
import { useDateFormat } from '../../hooks/useDateFormat'
import { useUnsavedChanges } from '../../hooks/useUnsavedChanges'
import { useTaskOptions } from '../../hooks/useTaskOptions'
import { TaskOptions, TaskSummary } from '../vehicles/TaskOptions'
import TaskWorkshop from '../vehicles/TaskWorkshop'
import { addCalendarYears, localDate, parseCalendarDate } from '../../utils/dateFormat'

const priorities = ['low', 'medium', 'high']
const field = 'input min-h-11 min-w-0 scroll-my-28 focus-visible:ring-(--color-text-primary)'
const button = 'btn min-h-11 scroll-my-28 focus-visible:ring-(--color-text-primary)'

export function TaskEditor({ item, title, vehicleName, supportsOptions, busy, disabled, onSave, onCancel }) {
  const { t } = useTranslation()
  const [initial] = useState(() => ({
    title, description: item.note ?? '', priority: 'medium', due_date: localDate(),
  }))
  const [draft, setDraft] = useState(initial)
  const options = useTaskOptions(supportsOptions)
  useUnsavedChanges(options.dirty || Object.keys(initial).some(key => draft[key] !== initial[key]))
  const max = addCalendarYears(new Date().toISOString().slice(0, 10), 50)
  const ready = !disabled && !options.invalid && draft.title.trim() && draft.title.length <= 255 && draft.description.length <= 2000
    && priorities.includes(draft.priority) && parseCalendarDate(draft.due_date)
    && draft.due_date >= '1900-01-01' && draft.due_date <= max

  function submit(event) {
    event.preventDefault()
    if (!ready) return
    onSave({
      item_id: item.item_id, result_id: item.id, result_revision: item.revision,
      ...draft, title: draft.title.trim(), description: draft.description.trim(),
      ...options.payload,
    })
  }

  function control(key) {
    return {
      className: key === 'due_date'
        ? field + ' focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-(--color-text-primary) dark:scheme-dark'
        : field,
      value: draft[key],
      onChange: event => {
        if (key === 'due_date' && !event.target.value) options.setReminder(false)
        setDraft({ ...draft, [key]: event.target.value })
      },
    }
  }

  return (
    <form onSubmit={submit} onKeyDown={event => { if (!busy && event.key === 'Escape') onCancel() }}>
      {/* Respect each control's scroll margin when tabbing past fixed mobile navigation. */}
      <fieldset disabled={busy} className="space-y-3 min-w-0 border-t border-(--color-border) mt-3 pt-2"
        onFocus={event => event.target.scrollIntoView?.({ block: 'nearest', behavior: 'instant' })}>
        <legend className="font-semibold pe-2">{t('inspections.taskOffer')} · <bdi>{vehicleName}</bdi></legend>
        <div>
          <label htmlFor="inspection-task-title" className="label">{t('addTodo.taskTitle')}</label>
          <input id="inspection-task-title" {...control('title')} autoFocus required maxLength={255} />
        </div>
        <div>
          <label htmlFor="inspection-task-description" className="label">{t('addTodo.description')}</label>
          <textarea id="inspection-task-description" {...control('description')} maxLength={2000} rows={2} />
        </div>
        <div className="grid sm:grid-cols-2 gap-3">
          <div className="min-w-0">
            <label htmlFor="inspection-task-priority" className="label">{t('addTodo.priority')}</label>
            <select id="inspection-task-priority" {...control('priority')} required>
              {priorities.map(value => <option key={value} value={value}>{t(`priorities.${value}`)}</option>)}
            </select>
          </div>
          <div className="min-w-0">
            <label htmlFor="inspection-task-date" className="label">{t('addTodo.dueDate')}</label>
            <input id="inspection-task-date" {...control('due_date')} type="date" min="1900-01-01" max={max} required />
          </div>
        </div>
        <TaskOptions prefix="inspection-task" options={options} dueDate={draft.due_date} busy={busy} />
        <p className="text-xs text-(--color-text-secondary)">{t('inspections.taskHint')}</p>
        <div className="flex flex-wrap gap-2">
          <button id="inspection-task-save" className={button + ' btn-primary'} disabled={!ready}>
            {t('inspections.taskCreate')}
          </button>
          <button id="inspection-task-cancel" type="button" className={button + ' btn-secondary'} onClick={onCancel}>
            {t('inspections.taskDecline')}
          </button>
        </div>
      </fieldset>
    </form>
  )
}

export function LinkedTask({ task, vehicle, disabled, resultId, workshop }) {
  const { t } = useTranslation()
  const { formatDate } = useDateFormat()
  if (task.state === 'deleted') {
    return <span data-inspection-task="deleted" className="block mt-2 text-xs text-(--color-text-secondary)">
      {t('inspections.taskDeleted')}
    </span>
  }
  const state = t(task.state === 'completed' ? 'inspections.taskCompleted' : 'inspections.taskPending')
  return (
    <div className="flex flex-wrap gap-2 items-center justify-between border-t border-(--color-border) mt-2 pt-2">
      <div className="min-w-0">
        <bdi className="font-medium wrap-anywhere">{task.title}</bdi>
        <p className="text-xs text-(--color-text-secondary)">
          {state}{task.priority && <> · {t(`priorities.${task.priority}`)}</>}
          {task.due_date && <> · <time dateTime={task.due_date}>{formatDate(task.due_date)}</time></>}
        </p>
        <TaskSummary task={task} />
      </div>
      {disabled ? <span data-inspection-task={task.state} aria-disabled="true">{t('inspections.taskOpen')}</span>
        : <Link id={`inspection-link-${resultId}`} data-inspection-task={task.state} className={button + ' btn-secondary'}
          aria-label={`${t('inspections.taskOpen')} · ${task.title} · ${state}`}
          to={`/vehicles/${vehicle}/todo/add?edit=${task.id}`}>{t('inspections.taskOpen')}</Link>}
      {workshop && !disabled && <TaskWorkshop key={task.id} vehicleId={vehicle} task={task} open={task.state === 'open'} />}
    </div>
  )
}
