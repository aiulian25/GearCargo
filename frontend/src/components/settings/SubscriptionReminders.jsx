import { useCallback, useEffect, useState } from 'react'
import toast from 'react-hot-toast'
import { calendarApi } from '../../services/api'
import { useTranslation } from '../../contexts/LanguageContext'

// How many reminders the calendar subscription shows, and one step to add the
// pending ones that are not in it. Reminders are chosen one by one in their
// own form; nothing is added here without this button.
export default function SubscriptionReminders() {
  const { t } = useTranslation()
  const [status, setStatus] = useState(null)
  const [adding, setAdding] = useState(false)

  const load = useCallback(async () => {
    try {
      const response = await calendarApi.getSyncStatus()
      setStatus(response.data)
    } catch {
      setStatus(null)
    }
  }, [])

  useEffect(() => { load() }, [load])

  const addAll = async () => {
    setAdding(true)
    try {
      const response = await calendarApi.syncAll()
      toast.success(t('calendar.subscriptionAdded', { count: response.data.updated }))
    } catch {
      toast.error(t('common.error'))
      setAdding(false)
      return
    }
    setAdding(false)
    await load()
  }

  if (!status) return null
  return (
    <div className="mb-3 space-y-2">
      <p className="text-sm">{t('calendar.subscriptionCount', { count: status.in_subscription })}</p>
      {status.can_be_added > 0 && (
        <button type="button" onClick={addAll} disabled={adding}
          className="w-full bg-(--color-bg-tertiary) border border-(--color-border) rounded-lg px-4 py-2 text-sm font-medium hover:bg-(--color-bg-secondary) disabled:opacity-50 min-h-11">
          {t('calendar.subscriptionAddAll', { count: status.can_be_added })}
        </button>
      )}
    </div>
  )
}
