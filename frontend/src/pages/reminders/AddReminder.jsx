import { isOfflineWriteError, announceOfflineSaved } from '../../utils/offlineWrite'
import ReminderDeliveryFields from '../../components/ReminderDeliveryFields'
import { useMutationIntent } from '../../hooks/useMutationIntent'
import { useState, useEffect } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { useForm } from 'react-hook-form'
import { useUnsavedChanges } from '../../hooks/useUnsavedChanges'
import { reminderApi, vehicleApi } from '../../services/api'
import { addDays, addMonths, format } from 'date-fns'
import { useTranslation } from '../../contexts/LanguageContext'
import { DEFAULT_REMINDER_TYPE, GLOBAL_REMINDER_TYPES, defaultReminderTitle, reminderCreatePayload } from '../../utils/reminderTypes'
import { isWholeNumberOrBlank, wholeNumber } from '../../utils/wholeNumber'
import { normalizeDistanceUnit } from '../../utils/fuelEconomy'

const FALLBACK_TITLE = 'Reminder'

const DISTANCE_UNIT_LABELS = { miles: 'mi', km: 'km' }

export default function AddReminder() {
  const mutation = useMutationIntent()
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const preselectedVehicle = searchParams.get('vehicle')
  
  const [vehicles, setVehicles] = useState([])
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [error, setError] = useState('')
  
  const { register, handleSubmit, watch, setValue, formState: { errors, isDirty } } = useForm({
    defaultValues: {
      vehicle_id: preselectedVehicle || '',
      title: '',
      type: DEFAULT_REMINDER_TYPE,
      due_date: '',
      due_mileage: '',
      repeat_interval: '',
      repeat_mileage: '',
      notify_days_before: 7,
      notify_push: true,
      notify_email: true,
      calendar_sync: false,
      notes: '',
      priority: 'medium',
    }
  })
  
  const reminderType = watch('type')

  useEffect(() => {
    const fetchVehicles = async () => {
      try {
        const response = await vehicleApi.getAll()
        const vehicleList = response.data.vehicles || []
        setVehicles(vehicleList)
        
        if (vehicleList.length === 1 && !preselectedVehicle) {
          setValue('vehicle_id', vehicleList[0].id.toString())
        }
      } catch (error) {
        console.error('Failed to fetch vehicles:', error)
      }
    }
    
    fetchVehicles()
  }, [preselectedVehicle, setValue])
  
  // Auto-set title based on type
  useEffect(() => {
    const offered = defaultReminderTitle(reminderType)
    if (offered && !watch('title')) {
      setValue('title', offered)
    }
  }, [reminderType, setValue, watch])
  
  // FIX-209: a threshold is in the selected vehicle's own unit, so the labels name that unit. With no
  // vehicle chosen yet, or one whose unit is not set, they name none.
  const selectedVehicle = vehicles.find(vehicle => String(vehicle.id) === String(watch('vehicle_id')))
  const distanceUnit = selectedVehicle?.distance_unit
    ? DISTANCE_UNIT_LABELS[normalizeDistanceUnit(selectedVehicle.distance_unit)] : null

  const markSaved = useUnsavedChanges(isDirty)

  const onSubmit = async (data) => {
    setIsSubmitting(true)
    setError('')
    
    // Ensure title is always set
    const title = data.title || defaultReminderTitle(data.type) || FALLBACK_TITLE
    
    try {
      await reminderApi.create({
        ...reminderCreatePayload(data),
        title,
        vehicle_id: parseInt(data.vehicle_id),
        due_mileage: data.due_mileage === '' || data.due_mileage == null ? null : Number(data.due_mileage),
        repeat_interval: data.repeat_interval || null,
        repeat_mileage: wholeNumber(data.repeat_mileage),
      }, mutation.options())
      
      if (!markSaved()) return
      navigate(-1)
    } catch (err) {
      if (isOfflineWriteError(err)) {
        announceOfflineSaved(t)
        if (!markSaved()) return
        navigate(-1)
        return
      }
      // Prefer the server's message_key so the reason (missing or malformed
      // due date, non-numeric mileage) is shown in the user's own language.
      const data = err.response?.data
      setError((data?.message_key && t(data.message_key))
        || data?.error
        || 'Failed to add reminder')
    } finally {
      setIsSubmitting(false)
    }
  }
  
  const quickDates = [
    { label: t('reminders.oneWeek'), date: format(addDays(new Date(), 7), 'yyyy-MM-dd') },
    { label: t('reminders.oneMonth'), date: format(addMonths(new Date(), 1), 'yyyy-MM-dd') },
    { label: t('reminders.threeMonths'), date: format(addMonths(new Date(), 3), 'yyyy-MM-dd') },
    { label: t('reminders.sixMonths'), date: format(addMonths(new Date(), 6), 'yyyy-MM-dd') },
    { label: t('reminders.oneYear'), date: format(addMonths(new Date(), 12), 'yyyy-MM-dd') },
  ]
  
  const reminderTypes = GLOBAL_REMINDER_TYPES.map(type => ({ ...type, label: t(type.labelKey) }))
  
  return (
    <div className="pb-4">
      {/* Header */}
      <div className="bg-(--color-bg-card) border-b border-(--color-border) px-4 py-3 flex items-center gap-3">
        <button aria-label={t('common.close')} onClick={() => navigate(-1)} className="btn-icon">
          <span aria-hidden="true" className="material-icons-outlined icon-md">close</span>
        </button>
        <h1 className="text-base font-semibold flex-1">{t('reminders.addReminder')}</h1>
        <button 
          onClick={handleSubmit(onSubmit)}
          disabled={isSubmitting}
          className="btn btn-primary btn-sm"
        >
          {isSubmitting ? (
            <span className="material-icons-outlined icon-sm animate-spin">sync</span>
          ) : (
            t('reminders.save')
          )}
        </button>
      </div>
      
      <form onSubmit={handleSubmit(onSubmit)} className="p-4 space-y-4">
        {error && (
          <div className="bg-red-500/10 border border-red-500/20 text-red-500 px-4 py-3 rounded-xl text-sm">
            {error}
          </div>
        )}

        {/* Type Selection */}
        <div className="card">
          <label className="block text-xs text-(--color-text-muted) mb-2">
            {t('reminders.reminderType')}
          </label>
          <div className="grid grid-cols-4 gap-2">
            {reminderTypes.map(type => (
              <label
                key={type.value}
                className={`flex flex-col items-center gap-1 p-2 rounded-lg border cursor-pointer transition-colors ${
                  reminderType === type.value
                    ? 'border-(--color-accent) bg-(--color-accent)/10'
                    : 'border-(--color-border)'
                }`}
              >
                <input
                  type="radio"
                  {...register('type')}
                  value={type.value}
                  className="sr-only"
                />
                <span className={`material-icons-outlined icon-sm ${
                  reminderType === type.value ? 'text-(--color-accent)' : 'text-(--color-text-muted)'
                }`}>
                  {type.icon}
                </span>
                <span className="text-2xs text-center">{type.label}</span>
              </label>
            ))}
          </div>
        </div>
        
        {/* Basic Info */}
        <div className="card space-y-4">
          <div>
            <label htmlFor="vehicle_id" className="block text-xs text-(--color-text-muted) mb-1">
              {t('reminders.vehicle')} *
            </label>
            <select 
              id="vehicle_id"
              {...register('vehicle_id', { required: t('reminders.selectVehicleRequired') })}
              className="input"
            >
              <option value="">{t('reminders.selectVehicle')}</option>
              {vehicles.map(v => (
                <option key={v.id} value={v.id}>{v.name}</option>
              ))}
            </select>
            {errors.vehicle_id && (
              <p className="text-xs text-red-500 mt-1">{errors.vehicle_id.message}</p>
            )}
          </div>
          
          <div>
            <label htmlFor="title" className="block text-xs text-(--color-text-muted) mb-1">
              {t('reminders.titleLabel')} *
            </label>
            <input
              id="title"
              type="text"
              {...register('title', { required: t('reminders.titleRequired') })}
              className="input"
              placeholder={t('reminders.titlePlaceholder')}
            />
            {errors.title && (
              <p className="text-xs text-red-500 mt-1">{errors.title.message}</p>
            )}
          </div>
        </div>
        
        {/* Due Date */}
        <div className="card space-y-4">
          <h3 className="text-sm font-medium text-(--color-text-secondary)">{t('reminders.dueWhen')}</h3>
          
          <div>
            <label htmlFor="due_date" className="block text-xs text-(--color-text-muted) mb-1">
              {t('reminders.dueDateLabel')}
            </label>
            <input
              id="due_date"
              type="date"
              {...register('due_date', { required: t('reminders.dueDateRequired') })}
              className="input"
            />
            {errors.due_date && <p role="alert" className="text-xs text-red-500 mt-1">{errors.due_date.message}</p>}
            
            {/* Quick dates */}
            <div className="flex flex-wrap gap-2 mt-2">
              {quickDates.map(qd => (
                <button
                  key={qd.label}
                  type="button"
                  onClick={() => setValue('due_date', qd.date, { shouldDirty: true })}
                  className="px-2 py-1 text-2xs bg-(--color-bg-tertiary) rounded-md hover:bg-(--color-accent)/10 hover:text-(--color-accent)"
                >
                  {qd.label}
                </button>
              ))}
            </div>
          </div>
          
          <div>
            <label htmlFor="due_mileage" className="block text-xs text-(--color-text-muted) mb-1">
              {distanceUnit ? t('reminders.dueAtMileage', { unit: distanceUnit }) : t('reminders.dueAtMileagePlain')}
            </label>
            <input
              id="due_mileage"
              type="number" inputMode="decimal"
              {...register('due_mileage')}
              className="input"
              placeholder={t('reminders.mileagePlaceholder')}
            />
            <p className="text-2xs text-(--color-text-muted) mt-1">
              {t('reminders.mileageHint')}
            </p>
          </div>
        </div>
        
        {/* Repeat */}
        <div className="card space-y-4">
          <h3 className="text-sm font-medium text-(--color-text-secondary)">{t('reminders.repeat')}</h3>
          
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="repeat_interval" className="block text-xs text-(--color-text-muted) mb-1">
                {t('reminders.interval')}
              </label>
              <select id="repeat_interval" {...register('repeat_interval', { onChange: event => { if (!event.target.value) setValue('repeat_mileage', '') } })} className="input">
                <option value="">{t('reminders.dontRepeat')}</option>
                <option value="weekly">{t('reminders.weekly')}</option>
                <option value="monthly">{t('reminders.monthly')}</option>
                <option value="quarterly">{t('reminders.quarterly')}</option>
                <option value="biannually">{t('reminders.biannually')}</option>
                <option value="yearly">{t('reminders.yearly')}</option>
              </select>
            </div>
            
            <div>
              <label htmlFor="repeat_mileage" className="block text-xs text-(--color-text-muted) mb-1">
                {distanceUnit ? t('reminders.everyXKm', { unit: distanceUnit }) : t('reminders.everyXDistance')}
              </label>
              <input
                id="repeat_mileage"
                type="number" inputMode="decimal"
                {...register('repeat_mileage', { min: { value: 1, message: t('validation.invalidNumber') },
                  validate: {
                    whole: value => isWholeNumberOrBlank(value) || t('validation.wholeNumber'),
                    interval: value => !value || (watch('repeat_interval') && watch('due_mileage') !== '') || t('reminderDelivery.intervalRequired'),
                  } })}
                className="input"
                placeholder="e.g., 15000"
              />
            </div>
          </div>
        </div>
        
        {errors.repeat_mileage && <p role="alert" className="text-sm text-red-500">{errors.repeat_mileage.message}</p>}
        <p className="text-xs text-(--color-text-muted)">{t('reminderDelivery.mileageHint')}</p>
        <ReminderDeliveryFields register={register} errors={errors} />

        {/* Priority & Notes */}
        <div className="card space-y-4">
          <div>
            <label className="block text-xs text-(--color-text-muted) mb-1">
              {t('reminders.priority')}
            </label>
            <div className="flex gap-2">
              {['low', 'medium', 'high'].map(p => (
                <label
                  key={p}
                  className={`flex-1 text-center py-2 rounded-lg border cursor-pointer text-xs font-medium capitalize ${
                    watch('priority') === p
                      ? p === 'high' 
                        ? 'border-red-500 bg-red-500/10 text-red-500'
                        : p === 'medium'
                        ? 'border-amber-500 bg-amber-500/10 text-amber-500'
                        : 'border-green-500 bg-green-500/10 text-green-500'
                      : 'border-(--color-border)'
                  }`}
                >
                  <input
                    type="radio"
                    {...register('priority')}
                    value={p}
                    className="sr-only"
                  />
                  {t(`reminders.${p}`)}
                </label>
              ))}
            </div>
          </div>
          
          <div>
            <label htmlFor="notes" className="block text-xs text-(--color-text-muted) mb-1">
              {t('reminders.notes')}
            </label>
            <textarea
              id="notes"
              {...register('notes')}
              className="input resize-none"
              rows={2}
              placeholder={t('reminders.notesPlaceholder')}
            />
          </div>
        </div>
      </form>
    </div>
  )
}
