import useExpenseNavigation from '../../hooks/useExpenseNavigation'
import VehicleRecordForm from '../../components/vehicles/VehicleRecordForm'
import { TaskOptions } from '../../components/vehicles/TaskOptions'
import TaskWorkshop from '../../components/vehicles/TaskWorkshop'
import { useTaskOptions, validTaskOptions } from '../../hooks/useTaskOptions'
import { useState, useRef } from 'react'
import { isOfflineWriteError, announceOfflineSaved } from '../../utils/offlineWrite'
import { useForm } from 'react-hook-form'
import { useUnsavedChanges } from '../../hooks/useUnsavedChanges'
import { attachmentApi } from '../../services/api'
import { useTranslation } from '../../contexts/LanguageContext'
import api from '../../services/api'
import ReceiptUpload from '../../components/ReceiptUpload'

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
  checkSquare: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>
    </svg>
  ),
}

// Todo API (may need to be added to the backend)
const todoApi = {
  create: (data, config) => api.post('/todos', data, config),
  get: async id => {
    const response = await api.get(`/todos/${id}`)
    if (response.data?.task_options_version === 1 && !validTaskOptions(response.data)) {
      throw new Error('Incomplete task options')
    }
    return response
  },
  update: (id, data, config) => api.put(`/todos/${id}`, data, config),
}

export default function AddVehicleTodo() {
  return <VehicleRecordForm form={TodoForm} getRecord={todoApi.get} />
}

function TodoForm({ vehicleId, editId, vehicle, entry, mutation }) {
  const savedEntry = useRef(null)
  const isEditMode = !!editId
  const navigate = useExpenseNavigation(vehicleId)
  const { t } = useTranslation()
  
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [receiptFile, setReceiptFile] = useState(null)
  
  const options = useTaskOptions((entry ?? vehicle).task_options_version === 1, entry)
  const { register, watch, handleSubmit, formState: { errors, isDirty } } = useForm({
    defaultValues: {
      title: entry?.title || '',
      description: entry?.description || '',
      priority: entry?.priority || 'medium',
      due_date: entry?.due_date?.split('T')[0] || '',
      repeat: entry?.recurring ? (entry?.frequency || '') : '',
    }
  })

  const markSaved = useUnsavedChanges(isDirty || receiptFile || options.dirty)

  const onSubmit = async (data) => {
    if (options.invalid || isSubmitting) return
    setIsSubmitting(true)
    setError('')
    
    try {
      // F15: map the single "Repeats" select onto the recurrence fields.
      const { repeat, ...rest } = data
      const payload = {
        ...rest,
        vehicle_id: parseInt(vehicleId),
        recurring: !!repeat,
        frequency: repeat || null,
        frequency_value: repeat && repeat === entry?.frequency ? entry.frequency_value || 1 : 1,
        ...options.payload,
      }
      
      const targetId = editId || savedEntry.current?.id
      let response
      if (targetId) {
        response = await todoApi.update(targetId, payload, mutation.options())
      } else {
        response = await todoApi.create(payload, mutation.options())
      }
      
      // A document failure keeps the form open; retry against this saved parent.
      if (response.data?.todo) {
        savedEntry.current = response.data.todo
        mutation.capture(savedEntry.current)
      }

      // Upload document if selected (only for new entries or if new file selected)
      const taskId = targetId || savedEntry.current?.id
      if (receiptFile && taskId) {
        await attachmentApi.upload(receiptFile, {
          vehicleId: parseInt(vehicleId),
          todoId: taskId,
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
      setError(err.response?.data?.error || t('addTodo.error') || 'Failed to add todo')
    } finally {
      setIsSubmitting(false)
    }
  }
  
  const priorities = [
    { value: 'low', label: t('priorities.low') || 'Low', color: 'text-green-500' },
    { value: 'medium', label: t('priorities.medium') || 'Medium', color: 'text-amber-500' },
    { value: 'high', label: t('priorities.high') || 'High', color: 'text-red-500' },
  ]

  return (
    <div className="pb-4">
      {/* Header */}
      <div className="bg-(--color-bg-card) border-b border-(--color-border) px-4 py-3 flex items-center gap-3">
        <button aria-label={t('common.close')} onClick={() => navigate(-1)} className="btn-icon">
          {Icons.close}
        </button>
        <div className="flex-1">
          <h1 className="text-base font-semibold">
            {isEditMode ? (t('common.edit') || 'Edit') + ' ' + (t('expenses.todos') || 'Todo') : (t('addTodo.title') || 'Add Todo')}
          </h1>
          <p className="text-xs text-(--color-text-secondary)">{vehicle?.name}</p>
        </div>
        <button 
          onClick={handleSubmit(onSubmit)}
          disabled={isSubmitting || options.invalid}
          className="btn btn-primary btn-sm"
        >
          {isSubmitting ? <>{Icons.spinner}<span role="status" className="sr-only">{t('common.saving')}</span></> : t('common.save')}
        </button>
      </div>
      
      <form onSubmit={handleSubmit(onSubmit)} className="p-4 space-y-4">
        {error && (
          <div role="alert" className="bg-red-500/10 border border-red-500/20 text-red-500 px-4 py-3 rounded-xl text-sm">
            {error}
          </div>
        )}
        
        {/* Vehicle Info */}
        <div className="card flex items-center gap-3">
          <div className="w-12 h-12 rounded-xl bg-indigo-500/10 flex items-center justify-center text-indigo-500">
            {Icons.checkSquare}
          </div>
          <div className="flex-1">
            <p className="font-medium">{vehicle?.name}</p>
            <p className="text-xs text-(--color-text-secondary)">
              {vehicle?.make} {vehicle?.model} • {vehicle?.license_plate}
            </p>
          </div>
        </div>
        
        {/* Todo Details */}
        <div className="card space-y-4">
          <div>
            <label htmlFor="title" className="block text-xs text-(--color-text-muted) mb-1">
              {t('addTodo.taskTitle') || 'Task Title'} *
            </label>
            <input
              id="title"
              type="text"
              {...register('title', { required: t('addTodo.titleRequired') || 'Title is required' })}
              className="input"
              placeholder={t('addTodo.titlePlaceholder') || 'What needs to be done?'}
            />
            {errors.title && (
              <p className="text-xs text-red-500 mt-1">{errors.title.message}</p>
            )}
          </div>
          
          <div>
            <label htmlFor="description" className="block text-xs text-(--color-text-muted) mb-1">
              {t('addTodo.description') || 'Description'}
            </label>
            <textarea
              id="description"
              {...register('description')}
              className="input resize-none"
              rows={3}
              placeholder={t('addTodo.descPlaceholder') || 'Add more details...'}
            />
          </div>
        </div>
        
        {/* Priority & Due Date */}
        <div className="card space-y-4">
          <div className="grid sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="priority" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addTodo.priority') || 'Priority'}
              </label>
              <select id="priority" {...register('priority')} className="input">
                {priorities.map(p => (
                  <option key={p.value} value={p.value}>{p.label}</option>
                ))}
              </select>
            </div>
            
            <div>
              <label htmlFor="due_date" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addTodo.dueDate') || 'Due Date'}
              </label>
              <input
                id="due_date"
                type="date"
                {...register('due_date', { onChange: event => { if (!event.target.value) options.setReminder(false) } })}
                className="input min-w-0 scroll-my-28 dark:scheme-dark focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-(--color-text-primary)"
              />
            </div>
          </div>

          <TaskOptions prefix="todo" options={options} dueDate={watch('due_date')} completed={entry?.completed} busy={isSubmitting} />

          {/* F15: Repeats — a recurring todo respawns its next occurrence on
              completion. Needs a due date to advance from. */}
          <div>
            <label htmlFor="repeat" className="block text-xs text-(--color-text-muted) mb-1">
              {t('todo.repeats') || 'Repeats'}
            </label>
            <select id="repeat" {...register('repeat')} className="input">
              <option value="">{t('addReminder.noRepeat') || 'Does not repeat'}</option>
              {entry?.frequency === 'daily' && <option value="daily">{t('taskOptions.daily')}</option>}
              <option value="weekly">{t('recurring.weekly') || 'Weekly'}</option>
              <option value="monthly">{t('recurring.monthly') || 'Monthly'}</option>
              <option value="yearly">{t('recurring.annual') || 'Yearly'}</option>
            </select>
            {options.supported && watch('repeat') && (options.amount || options.reminder) &&
              <p className="mt-1 text-xs text-(--color-text-secondary)">{t('taskOptions.repeatHint')}</p>}
          </div>
        </div>
        
        {entry?.workshop_version === 1 && entry.vehicle_id === vehicle.id && !isSubmitting &&
          <div className="card">
            <TaskWorkshop vehicleId={vehicle.id} task={entry} open={entry.completed === false && !vehicle.archived} />
          </div>}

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
