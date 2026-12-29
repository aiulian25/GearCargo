import { useTranslation } from '../../contexts/LanguageContext'
import { localeFor } from '../../utils/dateFormat'
import { validTaskOptions } from '../../hooks/useTaskOptions'

export function TaskOptions({ prefix, options, dueDate, completed, busy }) {
  const { t } = useTranslation()
  if (!options.supported) return null
  const { code, amount, setAmount, reminder, setReminder, invalid } = options
  const estimate = prefix + '-estimate'
  const alert = prefix + '-reminder'
  const help = !dueDate ? 'needsDate' : completed ? 'reminderPaused' : 'reminderHint'
  return (
    <>
      <div>
        <label className="label" htmlFor={estimate}>{t('taskOptions.estimate')} · {code} ({t('common.optional')})</label>
        <input id={estimate} type="text" inputMode="decimal" name="estimate_amount" value={amount}
          disabled={busy} aria-invalid={invalid} aria-describedby={estimate + '-hint'}
          onChange={event => setAmount(event.target.value)}
          className="input min-h-11 min-w-0 scroll-my-28 focus-visible:ring-(--color-text-primary)" />
        {invalid
          ? <p id={estimate + '-hint'} role="alert" className="mt-1 text-xs text-red-700 dark:text-red-300">{t('taskOptions.invalid')}</p>
          : <p id={estimate + '-hint'} className="mt-1 text-xs text-(--color-text-secondary)">{t('taskOptions.estimateHint')}</p>}
      </div>
      <div>
        <label htmlFor={alert} className="flex items-center gap-3 min-h-11 font-medium">
          <input id={alert} type="checkbox" name="reminder_enabled" checked={reminder} disabled={busy || !dueDate}
            onChange={event => setReminder(event.target.checked)} aria-describedby={alert + '-hint'}
            className="h-5 w-5 shrink-0 scroll-my-28 accent-(--color-accent) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--color-text-primary)" />
          {t('taskOptions.reminder')}
        </label>
        <p id={alert + '-hint'} className="text-xs text-(--color-text-secondary)">{t('taskOptions.' + help)}</p>
      </div>
    </>
  )
}

export function TaskSummary({ task }) {
  const { t, language } = useTranslation()
  if (!validTaskOptions(task) || (task.estimate_amount === null && !task.reminder_enabled)) return null
  const completed = task.completed || task.state === 'completed'
  return (
    <div className="mt-1 text-xs text-(--color-text-secondary)">
      {task.estimate_amount !== null && <p data-task-estimate>
        {t('taskOptions.estimate')} · <bdi>{Number(task.estimate_amount).toLocaleString(localeFor(language), {
          minimumFractionDigits: 2, maximumFractionDigits: 2,
        })} {task.estimate_currency}</bdi>
      </p>}
      {task.reminder_enabled && <p data-task-reminder>{t(completed ? 'taskOptions.reminderPaused' : 'taskOptions.reminderPending')}</p>}
    </div>
  )
}
