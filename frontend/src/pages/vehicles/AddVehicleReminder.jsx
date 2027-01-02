import ReminderDeliveryFields from '../../components/ReminderDeliveryFields'
import useExpenseNavigation from '../../hooks/useExpenseNavigation'
import VehicleRecordForm from '../../components/vehicles/VehicleRecordForm'
import { useState, useRef } from 'react'
import { useSearchParams } from 'react-router-dom'
import { isOfflineWriteError, announceOfflineSaved } from '../../utils/offlineWrite'
import { useForm } from 'react-hook-form'
import { useUnsavedChanges } from '../../hooks/useUnsavedChanges'
import { reminderApi, attachmentApi } from '../../services/api'
import { useTranslation } from '../../contexts/LanguageContext'
import { normalizeDistanceUnit } from '../../utils/fuelEconomy'
import ReceiptUpload from '../../components/ReceiptUpload'
import { isWholeNumberOrBlank, wholeNumber } from '../../utils/wholeNumber'

// SVG Icons
const Icons = {
  close: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
    </svg>
  ),
  spinner: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="animate-spin">
      <path d="M21 12a9 9 0 1 1-6.219-8.56"/>
    </svg>
  ),
  bell: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>
    </svg>
  ),
}

// FIX-045: a schedule the selector cannot express (daily, every two weeks) is its own choice, so that
// an edit of something else does not send "does not repeat" in its place.
const KEEP_SCHEDULE = 'keep'
const SCHEDULE_LABEL_KEYS = { daily: 'everyNDays', weekly: 'everyNWeeks', monthly: 'everyNMonths', yearly: 'everyNYears' }

function hasScheduleOutsideSelector(entry) {
  return Boolean(entry?.recurring && entry.frequency && !entry.repeat_interval)
}

function currentScheduleLabel(entry, t) {
  const count = entry.frequency_value || 1
  const isEveryDay = entry.frequency === 'daily' && count === 1
  if (isEveryDay) return t('addReminder.everyDay')
  const labelKey = SCHEDULE_LABEL_KEYS[entry.frequency]
  return labelKey ? t(`addReminder.${labelKey}`, { count }) : t('addReminder.currentSchedule')
}

export default function AddVehicleReminder() {
  return <VehicleRecordForm form={ReminderForm} getRecord={reminderApi.get} />
}

function ReminderForm({ vehicleId, editId, vehicle, entry, mutation }) {
  const savedEntry = useRef(null)
  const [searchParams] = useSearchParams()
  const isEditMode = !!editId
  const navigate = useExpenseNavigation(vehicleId)
  const { t } = useTranslation()
  
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [receiptFile, setReceiptFile] = useState(null)
  
  const rotation = !isEditMode && searchParams.get('type') === 'tire_rotation'
  const threshold = searchParams.get('due_mileage')
  const { register, handleSubmit, watch, formState: { errors, isDirty }, setValue } = useForm({
    defaultValues: {
      title: entry?.title ?? (rotation ? t('reminderTypes.tireRotation') : ''),
      reminder_type: entry?.reminder_type ?? (rotation ? 'tire_rotation' : ''),
      due_date: entry?.due_date?.split('T')[0] || '',
      due_mileage: entry?.due_mileage ?? (rotation && /^\d+$/.test(threshold) ? threshold : ''),
      repeat_interval: entry?.repeat_interval || (hasScheduleOutsideSelector(entry) ? KEEP_SCHEDULE : ''),
      repeat_mileage: entry?.repeat_mileage ?? '',
      notify_days_before: entry?.notify_days_before ?? 7,
      notify_push: entry?.notify_push ?? true,
      notify_email: entry?.notify_email ?? true,
      calendar_sync: entry?.calendar_sync ?? false,
      notes: entry?.notes || entry?.description || '',
    }
  })
  
  const reminderType = watch('reminder_type')
  // FIX-208: only a reminder kept for a chosen maintenance item may go by mileage alone. For any other
  // the server keeps the saved date when an edit sends none, so an emptied date looked saved and was not.
  const mayHaveNoDate = Boolean(entry?.maintenance_component)
  const reminderTypes = [
    ...(entry?.reminder_type === 'maintenance' ? [{ value: 'maintenance', label: t('vehicleHealth.maintenance') }] : []),
    // Chosen in the main Add Reminder form; offered here only for a reminder that already has it.
    ...(entry?.reminder_type === 'inspection' ? [{ value: 'inspection', label: t('reminders.inspection') }] : []),
    { value: 'oil_change', label: t('reminderTypes.oilChange') || 'Oil Change' },
    { value: 'tire_rotation', label: t('reminderTypes.tireRotation') || 'Tire Rotation' },
    { value: 'brake_inspection', label: t('reminderTypes.brakeInspection') || 'Brake Inspection' },
    { value: 'air_filter', label: t('reminderTypes.airFilter') || 'Air Filter' },
    { value: 'timing_belt', label: t('reminderTypes.timingBelt') || 'Timing Belt' },
    { value: 'mot_inspection', label: t('reminderTypes.motInspection') || 'MOT/Technical Inspection' },
    { value: 'insurance', label: t('reminderTypes.insurance') || 'Insurance Renewal' },
    { value: 'road_tax', label: t('reminderTypes.roadTax') || 'Road Tax' },
    { value: 'service', label: t('reminderTypes.service') || 'Regular Service' },
    { value: 'custom', label: t('reminderTypes.custom') || 'Custom' },
  ]
  const typeLabel = type => reminderTypes.find(item => item.value === type)?.label
  // A saved reminder keeps the title it has: the field is shown so that it is sent back as it is.
  const titleIsShown = isEditMode || reminderType === 'custom' || reminderType === 'maintenance'
  const suggestTitleForType = (event) => {
    const titleWasTheTypeName = watch('title') === typeLabel(reminderType)
    if (titleWasTheTypeName) setValue('title', typeLabel(event.target.value) ?? '', { shouldDirty: true })
  }

  const markSaved = useUnsavedChanges(isDirty || receiptFile)

  const onSubmit = async (data) => {
    setIsSubmitting(true)
    setError('')
    
    const title = (titleIsShown && data.title) || typeLabel(data.reminder_type) || data.reminder_type
    
    try {
      const payload = {
        ...data,
        title,
        vehicle_id: parseInt(vehicleId),
        ...(entry?.maintenance_component && !data.due_date ? { due_date: null } : {}),
        due_mileage: data.due_mileage === '' || data.due_mileage == null ? null : Number(data.due_mileage),
        repeat_mileage: wholeNumber(data.repeat_mileage),
      }
      // Left out, the server keeps the schedule it has; an empty value stops it.
      if (data.repeat_interval === KEEP_SCHEDULE) delete payload.repeat_interval
      
      const targetId = editId || savedEntry.current?.id
      let response
      if (targetId) {
        response = await reminderApi.update(targetId, payload, mutation.options())
      } else {
        response = await reminderApi.create(payload, mutation.options())
      }
      
      // A document failure keeps the form open; retry against this saved parent.
      if (response.data?.reminder) {
        savedEntry.current = response.data.reminder
        mutation.capture(savedEntry.current)
      }

      // Upload document if selected (only for new entries or if new file selected)
      const taskId = targetId || savedEntry.current?.id
      if (receiptFile && taskId) {
        await attachmentApi.upload(receiptFile, {
          vehicleId: parseInt(vehicleId),
          reminderId: taskId,
          category: 'document',
        })
      }
      
      if (!markSaved()) return
      navigate(`/vehicles/${vehicleId}`)
    } catch (err) {
      if (isOfflineWriteError(err)) {
        announceOfflineSaved(t)
        if (receiptFile) {
          setError(t('unsavedChanges.fileNotSaved'))
          return
        }
        if (!markSaved()) return
        navigate(`/vehicles/${vehicleId}`)
        return
      }
      // Prefer the server's message_key so the reason (missing or malformed
      // due date, non-numeric mileage) is shown in the user's own language.
      const data = err.response?.data
      setError((data?.message_key && t(data.message_key))
        || data?.error
        || t('addReminder.error')
        || 'Failed to add reminder')
    } finally {
      setIsSubmitting(false)
    }
  }
  
  
  const repeatIntervals = [
    { value: '', label: t('addReminder.noRepeat') || 'Does not repeat' },
    ...(hasScheduleOutsideSelector(entry) ? [{ value: KEEP_SCHEDULE, label: currentScheduleLabel(entry, t) }] : []),
    { value: '1_week', label: t('reminders.weekly') },
    { value: '1_month', label: t('addReminder.everyMonth') || 'Every month' },
    { value: '3_months', label: t('addReminder.every3Months') || 'Every 3 months' },
    { value: '6_months', label: t('addReminder.every6Months') || 'Every 6 months' },
    { value: '1_year', label: t('addReminder.everyYear') || 'Every year' },
    { value: '2_years', label: t('addReminder.every2Years') || 'Every 2 years' },
  ]

  const distUnit = normalizeDistanceUnit(vehicle?.distance_unit) === 'miles' ? 'mi' : 'km'

  return (
    <div className="pb-4">
      {/* Header */}
      <div className="bg-(--color-bg-card) border-b border-(--color-border) px-4 py-3 flex items-center gap-3">
        <button aria-label={t('common.close')} onClick={() => navigate(-1)} className="btn-icon">
          {Icons.close}
        </button>
        <div className="flex-1">
          <h1 className="text-base font-semibold">
            {isEditMode ? (t('common.edit') || 'Edit') + ' ' + (t('expenses.reminders') || 'Reminder') : (t('addReminder.title') || 'Add Reminder')}
          </h1>
          <p className="text-xs text-(--color-text-secondary)">{vehicle?.name}</p>
        </div>
        <button 
          onClick={handleSubmit(onSubmit)}
          disabled={isSubmitting}
          className="btn btn-primary btn-sm"
        >
          {isSubmitting ? Icons.spinner : (t('common.save') || 'Save')}
        </button>
      </div>
      
      <form onSubmit={handleSubmit(onSubmit)} className="p-4 space-y-4">
        {error && (
          <div className="bg-red-500/10 border border-red-500/20 text-red-500 px-4 py-3 rounded-xl text-sm">
            {error}
          </div>
        )}
        
        {/* Vehicle Info */}
        <div className="card flex items-center gap-3">
          <div className="w-12 h-12 rounded-xl bg-green-500/10 flex items-center justify-center text-green-500">
            {Icons.bell}
          </div>
          <div className="flex-1">
            <p className="font-medium">{vehicle?.name}</p>
            <p className="text-xs text-(--color-text-secondary)">
              {vehicle?.make} {vehicle?.model} • {(vehicle?.current_mileage || 0).toLocaleString()} {vehicle?.distance_unit || 'km'}
            </p>
          </div>
        </div>
        
        {/* Reminder Details */}
        <div className="card space-y-4">
          <div>
            <label htmlFor="reminder_type" className="block text-xs text-(--color-text-muted) mb-1">
              {t('addReminder.reminderType') || 'Reminder Type'} *
            </label>
            <select 
              id="reminder_type"
              {...register('reminder_type', {
                required: t('addReminder.typeRequired') || 'Reminder type is required',
                onChange: suggestTitleForType,
              })}
              className="input"
            >
              <option value="">{t('addReminder.selectType') || 'Select reminder type'}</option>
              {reminderTypes.map(type => (
                <option key={type.value} value={type.value}>{type.label}</option>
              ))}
            </select>
            {errors.reminder_type && (
              <p className="text-xs text-red-500 mt-1">{errors.reminder_type.message}</p>
            )}
          </div>
          
          {titleIsShown && (
            <div>
              <label htmlFor="title" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addReminder.customTitle') || 'Custom Title'} *
              </label>
              <input
                id="title"
                type="text"
                {...register('title', { 
                  required: titleIsShown ? (t('addReminder.titleRequired') || 'Title is required') : false
                })}
                className="input"
                placeholder={t('addReminder.titlePlaceholder') || 'Enter reminder title'}
              />
              {errors.title && (
                <p className="text-xs text-red-500 mt-1">{errors.title.message}</p>
              )}
            </div>
          )}
        </div>
        
        {/* Due Date/Mileage */}
        <div className="card space-y-4">
          <h3 className="text-sm font-medium text-(--color-text-secondary)">
            {t('addReminder.dueWhen') || 'When is it due?'}
          </h3>
          
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="due_date" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addReminder.dueDate') || 'Due Date'}
              </label>
              <input
                id="due_date"
                type="date"
                {...register('due_date', { required: mayHaveNoDate ? false : t('addReminder.dueDateRequired') })}
                className="input"
              />
              {errors.due_date && <p role="alert" className="text-xs text-red-500 mt-1">{errors.due_date.message}</p>}
            </div>
            
            <div>
              <label htmlFor="due_mileage" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addReminder.dueMileage') || 'Due Mileage'} ({distUnit})
              </label>
              <input
                id="due_mileage"
                type="number" inputMode="decimal"
                {...register('due_mileage')}
                className="input"
                placeholder={t('addReminder.orMileage') || 'Or at mileage'}
              />
            </div>
          </div>
          
          <p className="text-xs text-(--color-text-muted)">
            {mayHaveNoDate ? t('addReminder.dueHint') : t('addReminder.dueHintDated')}
          </p>
        </div>
        
        {/* Repeat */}
        <div className="card space-y-4">
          <h3 className="text-sm font-medium text-(--color-text-secondary)">
            {t('addReminder.repeat') || 'Repeat'}
          </h3>
          
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="repeat_interval" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addReminder.repeatInterval') || 'Repeat Interval'}
              </label>
              <select id="repeat_interval" {...register('repeat_interval', { onChange: event => { if (!event.target.value) setValue('repeat_mileage', '') } })} className="input">
                {repeatIntervals.map(interval => (
                  <option key={interval.value} value={interval.value}>{interval.label}</option>
                ))}
              </select>
            </div>
            
            <div>
              <label htmlFor="repeat_mileage" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addReminder.repeatMileage') || 'Repeat Every'} ({distUnit})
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
                placeholder={t('addReminder.everyXKm') || 'e.g., 10000'}
              />
            </div>
          </div>
        </div>
        
        {errors.repeat_mileage && <p role="alert" className="text-sm text-red-500">{errors.repeat_mileage.message}</p>}
        <p className="text-xs text-(--color-text-muted)">{t('reminderDelivery.mileageHint')}</p>
        <ReminderDeliveryFields register={register} errors={errors} />

        {/* Notes */}
        <div className="card space-y-4">
          <div>
            <label htmlFor="notes" className="block text-xs text-(--color-text-muted) mb-1">
              {t('addReminder.notes') || 'Notes'}
            </label>
            <textarea
              id="notes"
              {...register('notes')}
              className="input resize-none"
              rows={2}
              placeholder={t('addReminder.optionalNotes') || 'Optional notes...'}
            />
          </div>
        </div>
        
        {/* Document Upload */}
        <div className="card">
          {entry?.attachments?.map(item => <a key={item.id} className="flex items-center min-h-11 break-all underline"
            href={attachmentApi.getViewUrl(item.id)} target="_blank" rel="noreferrer">{item.original_filename || t('common.attachment')}</a>)}
          <ReceiptUpload
            selectedFile={receiptFile}
            onFileSelect={setReceiptFile}
            onFileRemove={() => setReceiptFile(null)}
            label={t('receipt.document') || 'Attachment / Document'}
            disabled={isSubmitting}
          />
        </div>
      </form>
    </div>
  )
}
