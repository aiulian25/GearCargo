import { localDate } from '../../utils/dateFormat'
import useExpenseNavigation from '../../hooks/useExpenseNavigation'
import { saveExpenseWithReceipt } from '../../utils/receiptExpense'
import VehicleRecordForm from '../../components/vehicles/VehicleRecordForm'
import { useState, useEffect } from 'react'
import useInvoiceReview from '../../hooks/useInvoiceReview'
import { InvoiceSource, InvoiceConfirmation } from '../../components/vehicles/InvoiceReview'
import { isOfflineWriteError, announceOfflineSaved } from '../../utils/offlineWrite'
import { useForm, useWatch } from 'react-hook-form'
import { useUnsavedChanges } from '../../hooks/useUnsavedChanges'
import { serviceApi } from '../../services/api'
import { useTranslation, useCurrency } from '../../contexts/LanguageContext'
import { normalizeDistanceUnit } from '../../utils/fuelEconomy'
import ReceiptUpload from '../../components/ReceiptUpload'
import ScanReceiptBanner from '../../components/ui/ScanReceiptBanner'
import { UNKNOWN_CURRENCY_SYMBOL, formCurrency, withoutUnknownCurrency } from '../../utils/entryCurrency'
import { hasStatedAmount } from '../../utils/statedAmount'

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
  wrench: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>
    </svg>
  ),
}

export default function AddVehicleService() {
  return <VehicleRecordForm acceptReceipt="service" form={ServiceForm} getRecord={serviceApi.get} />
}

function ServiceForm({ vehicleId, editId, vehicle, entry, mutation, prefill, owner }) {
  const isEditMode = !!editId
  const navigate = useExpenseNavigation(vehicleId)
  const { t } = useTranslation()
  const { currency, symbolFor } = useCurrency()
  
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [receiptFile, setReceiptFile] = useState(null)
  const [selectedServiceTypes, setSelectedServiceTypes] = useState(() =>
    entry?.service_types?.length ? entry.service_types : entry?.service_type ? [entry.service_type] : [])
  const receipt = prefill?.receipt
  const review = useInvoiceReview(receipt, owner, navigate)
  const [uploadedAttachmentId, setUploadedAttachmentId] = useState(receipt?.attachmentId ?? null)

  const { register, handleSubmit, control, setValue, watch, formState: { isDirty, errors } } = useForm({
    defaultValues: {
      date: entry?.date?.split('T')[0] || prefill?.date || (receipt ? '' : localDate()),
      mileage: entry?.odometer ?? '',
      description: entry?.description || (receipt && prefill.serviceDescription) || '',
      parts_cost: entry?.parts_cost ?? '',
      labor_cost: entry?.labor_cost ?? '',
      total_cost: entry?.amount ?? prefill?.amount ?? '',
      currency: formCurrency(entry, prefill, currency.code),
      work_order_number: entry?.work_order_number || '',
      labor_hours: entry?.labor_hours ?? '',
      shop_name: entry?.garage_name || entry?.provider || prefill?.vendor || '',
      notes: entry?.notes || '',
      next_due_date: entry?.next_due_date?.split('T')[0] || '',
      warranty_months: entry?.warranty_months ?? '',
      warranty_km: entry?.warranty_km ?? '',
      warranty_expires: entry?.warranty_expires?.split('T')[0] || '',
    }
  })
  const entryCurrencySymbol = watch('currency') ? symbolFor(watch('currency')) : UNKNOWN_CURRENCY_SYMBOL
  const fieldError = name => receipt && errors[name] && (
    <p role="alert" className="text-xs text-red-500 mt-1">{errors[name].message}</p>
  )
  
  // Watch parts_cost and labor_cost for auto-calculation
  const partsCost = useWatch({ control, name: 'parts_cost' })
  const laborCost = useWatch({ control, name: 'labor_cost' })
  
  // Opening a saved record must preserve its total, including any adjustments.
  useEffect(() => {
    // A reviewed invoice may include tax, fees or discounts outside these lines,
    // and an amount handed over with the draft is the statement's, refunds included.
    if (receipt || hasStatedAmount(prefill)) return
    if (entry && partsCost === (entry.parts_cost ?? '') && laborCost === (entry.labor_cost ?? '')) return
    const parts = parseFloat(partsCost) || 0
    const labor = parseFloat(laborCost) || 0
    const total = parts + labor
    if (total > 0) {
      setValue('total_cost', total.toFixed(2))
    }
  }, [partsCost, laborCost, setValue, entry, receipt, prefill])

  const [typesDirty, setTypesDirty] = useState(false)
  const markSaved = useUnsavedChanges(isDirty || prefill || receiptFile || uploadedAttachmentId || typesDirty)

  const onSubmit = async (data) => {
    // Validate multi-select service types
    if (selectedServiceTypes.length === 0) {
      setError(t('addService.typeRequired') || 'Service type is required')
      return
    }
    if (!review.beginSave()) return
    setIsSubmitting(true)
    setError('')

    try {
      const payload = withoutUnknownCurrency({
        ...data,
        ...review.link,
        vehicle_id: parseInt(vehicleId),
        service_types: selectedServiceTypes,
        service_type: selectedServiceTypes[0],
        mileage: data.mileage ? parseInt(data.mileage) : null,
        parts_cost: data.parts_cost ? parseFloat(data.parts_cost) : null,
        labor_cost: data.labor_cost ? parseFloat(data.labor_cost) : null,
        labor_hours: data.labor_hours ? parseFloat(data.labor_hours) : null,
        work_order_number: data.work_order_number || null,
        total_cost: data.total_cost ? parseFloat(data.total_cost) : null,
        next_due_date: data.next_due_date || null,
        warranty_months: data.warranty_months === '' ? null : parseInt(data.warranty_months),
        warranty_km: data.warranty_km === '' ? null : parseInt(data.warranty_km),
        warranty_expires: data.warranty_expires || null,
      })

      if (receiptFile || uploadedAttachmentId) {
        await saveExpenseWithReceipt({ resource: 'services', editId,
          payload, config: mutation.options(), file: receiptFile, attachmentId: uploadedAttachmentId })
      } else if (isEditMode) {
        await serviceApi.update(editId, payload, mutation.options())
      } else {
        await serviceApi.create(payload, mutation.options())
      }

      if (!markSaved()) return
      navigate(`/vehicles/${vehicleId}`)
    } catch (err) {
      if (isOfflineWriteError(err)) {
        announceOfflineSaved(t)
        if (!markSaved()) return
        navigate(`/vehicles/${vehicleId}`)
        return
      }
      // Prefer the server's message_key so the reason (malformed date,
      // non-numeric mileage or cost) is shown in the user's own language.
      const data = err.response?.data
      review.unlock()
      setError((err.message === 'RECEIPT_ALREADY_QUEUED' && t('receiptReview.pending'))
        || (data?.message_key && t(data.message_key))
        || data?.error
        || err.message
        || t('addService.error')
        || 'Failed to add service entry')
    } finally {
      setIsSubmitting(false)
    }
  }
  
  const serviceTypes = [
    { value: 'oil_change', label: t('serviceTypes.oilChange') || 'Oil Change' },
    { value: 'tire_rotation', label: t('serviceTypes.tireRotation') || 'Tire Rotation' },
    { value: 'brake_service', label: t('serviceTypes.brakeService') || 'Brake Service' },
    { value: 'air_filter', label: t('serviceTypes.airFilter') || 'Air Filter' },
    { value: 'cabin_filter', label: t('serviceTypes.cabinFilter') || 'Cabin Filter' },
    { value: 'transmission', label: t('serviceTypes.transmission') || 'Transmission Service' },
    { value: 'coolant', label: t('serviceTypes.coolant') || 'Coolant Flush' },
    { value: 'spark_plugs', label: t('serviceTypes.sparkPlugs') || 'Spark Plugs' },
    { value: 'timing_belt', label: t('serviceTypes.timingBelt') || 'Timing Belt' },
    { value: 'inspection', label: t('serviceTypes.inspection') || 'Inspection' },
    { value: 'full_service', label: t('serviceTypes.fullService') || 'Full Service' },
    { value: 'other', label: t('serviceTypes.other') || 'Other' },
  ]

  const distUnit = normalizeDistanceUnit(vehicle?.distance_unit) === 'miles' ? 'mi' : 'km'
  const selectedTypeClass = receipt
    ? 'bg-(--color-accent) text-white border-(--color-accent)'
    : 'bg-(--color-primary) text-white border-(--color-primary)'

  return (
    <div className="pb-4">
      {/* Header */}
      <div className="bg-(--color-bg-card) border-b border-(--color-border) px-4 py-3 flex items-center gap-3">
        <button aria-label={t('common.close')} onClick={review.close} disabled={!!receipt && isSubmitting} className="btn-icon">
          {Icons.close}
        </button>
        <div className="flex-1">
          <h1 className="text-base font-semibold">
            {isEditMode ? (t('common.edit') || 'Edit') + ' ' + (t('expenses.service') || 'Service') : (t('addService.title') || 'Add Service')}
          </h1>
          <p className="text-xs text-(--color-text-secondary)">{vehicle?.name}</p>
        </div>
        {!receipt && <button
          onClick={handleSubmit(onSubmit)}
          disabled={isSubmitting}
          className="btn btn-primary btn-sm"
        >
          {isSubmitting ? Icons.spinner : (t('common.save') || 'Save')}
        </button>}
      </div>
      
      <form onSubmit={handleSubmit(onSubmit)} className="p-4 space-y-4"
        onChange={review.onChange}>
        {error && !receipt && (
          <div role="alert" className="bg-red-500/10 border border-red-500/20 text-red-500 px-4 py-3 rounded-xl text-sm">
            {error}
          </div>
        )}
        
        {/* Vehicle Info */}
        <div className="card flex items-center gap-3">
          <div className="w-12 h-12 rounded-xl bg-blue-500/10 flex items-center justify-center text-blue-500">
            {Icons.wrench}
          </div>
          <div className="flex-1">
            <p className="font-medium">{vehicle?.name}</p>
            <p className="text-xs text-(--color-text-secondary)">
              {vehicle?.make} {vehicle?.model} • {(vehicle?.current_mileage || 0).toLocaleString()} {vehicle?.distance_unit || 'km'}
            </p>
          </div>
        </div>
        
        {receipt && <InvoiceSource prefill={prefill} />}

        <fieldset className="min-w-0 space-y-4" disabled={!!receipt && isSubmitting}>
        {/* Service Details */}
        <div className="card space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="date" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addService.date') || 'Date'} *
              </label>
              <input
                id="date"
                type="date"
                {...register('date', {
                  required: t('addService.dateRequired') || 'Date is required',
                  ...review.rules.date,
                })}
                className="input"
              />
              {fieldError('date')}
            </div>
            
            <div>
              <label htmlFor="mileage" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addService.odometer') || 'Odometer'} ({distUnit})
              </label>
              <input
                id="mileage"
                type="number" inputMode="decimal"
                {...register('mileage', review.rules.mileage)}
                className="input"
                placeholder={receipt ? t('addService.optional') : '0'}
              />
              {fieldError('mileage')}
            </div>
          </div>
          
          <div>
            <label className="block text-xs text-(--color-text-muted) mb-1">
              {t('addService.serviceType') || 'Service Type'} *
            </label>
            <p className="text-xs text-(--color-text-secondary) mb-2">
              {t('addService.multiSelectHint') || 'Tap to select one or more service types'}
            </p>
            <div className="flex flex-wrap gap-2">
              {serviceTypes.map(type => {
                const isSelected = selectedServiceTypes.includes(type.value)
                return (
                  <button
                    key={type.value}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => {
                      if (receipt) {
                        review.setConfirmed(false)
                        setError('')
                      }
                      setTypesDirty(true)
                      setSelectedServiceTypes(prev =>
                        prev.includes(type.value)
                          ? prev.filter(v => v !== type.value)
                          : [...prev, type.value]
                      )
                    }}
                    className={`px-3 py-1.5 rounded-full text-sm font-medium border transition-all ${receipt ? 'min-h-11' : ''} ${
                      isSelected
                        ? selectedTypeClass
                        : 'bg-(--color-bg-tertiary) text-(--color-text-secondary) border-(--color-border) hover:border-(--color-primary) hover:text-(--color-primary)'
                    }`}
                  >
                    {isSelected && (
                      <svg className="inline-block w-3.5 h-3.5 mr-1 -mt-0.5" fill="none" stroke="currentColor" strokeWidth="2.5" viewBox="0 0 24 24">
                        <polyline points="20 6 9 17 4 12"/>
                      </svg>
                    )}
                    {type.label}
                  </button>
                )
              })}
            </div>
            {selectedServiceTypes.length === 0 && error && (
              <p className="text-xs text-red-500 mt-1">{t('addService.typeRequired') || 'Service type is required'}</p>
            )}
          </div>
          
          <div>
            <label htmlFor="description" className="block text-xs text-(--color-text-muted) mb-1">
              {t('addService.description') || 'Description'}
            </label>
            <textarea
              id="description"
              {...register('description')}
              className="input resize-none"
              rows={2}
              placeholder={t('addService.descriptionPlaceholder') || 'What was done...'}
            />
          </div>
          
          <div>
            <label htmlFor="next_due_date" className="block text-xs text-(--color-text-muted) mb-1">
              {t('addService.nextServiceDue') || 'Next Service Due'}
            </label>
            <input
              id="next_due_date"
              type="date"
              {...register('next_due_date')}
              className="input"
            />
            <p className="text-2xs text-(--color-text-muted) mt-1">
              {t('addService.nextServiceDueHint') || 'Optional - When should this service be done again?'}
            </p>
          </div>
        </div>
        
        {/* Costs */}
        <div className="card space-y-4">
          <h3 className="text-sm font-medium text-(--color-text-secondary)">
            {t('addService.costs') || 'Costs'}
          </h3>
          
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="parts_cost" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addService.partsCost') || 'Parts Cost'} ({entryCurrencySymbol})
              </label>
              <input
                id="parts_cost"
                type="number" inputMode="decimal"
                step="0.01"
                {...register('parts_cost', review.rules.parts_cost)}
                className="input"
                placeholder="0.00"
              />
              {fieldError('parts_cost')}
            </div>
            
            <div>
              <label htmlFor="labor_cost" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addService.laborCost') || 'Labor Cost'} ({entryCurrencySymbol})
              </label>
              <input
                id="labor_cost"
                type="number" inputMode="decimal"
                step="0.01"
                {...register('labor_cost', review.rules.labor_cost)}
                className="input"
                placeholder="0.00"
              />
              {fieldError('labor_cost')}
            </div>
          </div>
          
          <div>
            <label htmlFor="total_cost" className="block text-xs text-(--color-text-muted) mb-1">
              {t('addService.totalCost') || 'Total Cost'} ({entryCurrencySymbol}){receipt && ' *'}
            </label>
            <input
              id="total_cost"
              type="number" inputMode="decimal"
              step="0.01"
              {...register('total_cost', review.rules.total_cost)}
              className="input"
              placeholder="0.00"
            />
            {fieldError('total_cost')}
          </div>

          {/* F56 — structured workshop fields (previously only fit in notes) */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="work_order_number" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addService.workOrder') || 'Work order #'}
              </label>
              <input
                id="work_order_number"
                type="text"
                maxLength={receipt ? 50 : undefined}
                {...register('work_order_number')}
                className="input"
                placeholder={t('addService.workOrder') || 'Work order #'}
              />
            </div>
            <div>
              <label htmlFor="labor_hours" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addService.laborHours') || 'Labor hours'}
              </label>
              <input
                id="labor_hours"
                type="number" inputMode="decimal"
                step="0.5" min="0"
                {...register('labor_hours', review.rules.labor_hours)}
                className="input"
                placeholder="0"
              />
              {fieldError('labor_hours')}
            </div>
          </div>
        </div>

        {/* Warranty (F2) — feeds the "Under warranty" ledger in Vehicle Health */}
        <div className="card space-y-4">
          <h3 className="text-sm font-medium text-(--color-text-secondary)">
            {t('warranty.section') || 'Warranty'}
          </h3>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="warranty_months" className="block text-xs text-(--color-text-muted) mb-1">
                {t('warranty.months') || 'Warranty (months)'}
              </label>
              <input
                id="warranty_months"
                type="number" inputMode="numeric" min="0"
                {...register('warranty_months', review.rules.warranty_months)}
                className="input"
                placeholder={t('addService.optional') || 'Optional'}
              />
              {fieldError('warranty_months')}
            </div>

            <div>
              <label htmlFor="warranty_km" className="block text-xs text-(--color-text-muted) mb-1">
                {(t('warranty.distance') || 'Warranty ({unit})').replace('{unit}', vehicle?.distance_unit || 'km')}
              </label>
              <input
                id="warranty_km"
                type="number" inputMode="numeric" min="0"
                {...register('warranty_km', review.rules.warranty_km)}
                className="input"
                placeholder={t('addService.optional') || 'Optional'}
              />
              {fieldError('warranty_km')}
            </div>
          </div>

          <div>
            <label htmlFor="warranty_expires" className="block text-xs text-(--color-text-muted) mb-1">
              {t('warranty.expiresOn') || 'Warranty expires on'}
            </label>
            <input
              id="warranty_expires"
              type="date"
              {...register('warranty_expires')}
              className="input"
            />
            <p className="text-2xs text-(--color-text-muted) mt-1">
              {t('warranty.hint') || 'Optional — whichever limit is reached first ends the coverage.'}
            </p>
          </div>
        </div>

        {/* Additional */}
        <div className="card space-y-4">
          <h3 className="text-sm font-medium text-(--color-text-secondary)">
            {t('addService.additional') || 'Additional'}
          </h3>
          
          <div>
            <label htmlFor="shop_name" className="block text-xs text-(--color-text-muted) mb-1">
              {t('addService.shopName') || 'Shop/Mechanic'}
            </label>
            <input
              id="shop_name"
              type="text"
              maxLength={receipt ? 100 : undefined}
              {...register('shop_name')}
              className="input"
              placeholder={t('addService.optional') || 'Optional'}
            />
          </div>
          
          <div>
            <label htmlFor="notes" className="block text-xs text-(--color-text-muted) mb-1">
              {t('addService.notes') || 'Notes'}
            </label>
            <textarea
              id="notes"
              {...register('notes')}
              className="input resize-none"
              rows={2}
              placeholder={t('addService.optionalNotes') || 'Optional notes...'}
            />
          </div>
        </div>
        
        {receipt && <InvoiceConfirmation kind={receipt.kind} review={review} error={error}
          busy={isSubmitting} spinner={Icons.spinner} />}
        </fieldset>

        {/* Receipt Upload + OCR Scan Banner */}
        {!receipt && <div className="card">
          <ReceiptUpload
            durableDraft
            selectedFile={receiptFile}
            onFileSelect={(f) => { setReceiptFile(f); setUploadedAttachmentId(null) }}
            onFileRemove={() => { setReceiptFile(null); setUploadedAttachmentId(null) }}
            label={t('receipt.serviceReceipt') || 'Service Receipt'}
            disabled={isSubmitting}
          />
          <ScanReceiptBanner
            receiptFile={receiptFile}
            vehicleId={parseInt(vehicleId)}
            onUploadComplete={(id) => setUploadedAttachmentId(id)}
          />
        </div>}
      </form>
    </div>
  )
}
