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
import { repairApi } from '../../services/api'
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
  tools: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 21h4L17.5 10.5a2.121 2.121 0 0 0-3-3L4 18v3z"/><path d="M14.5 5.5l4 4"/>
    </svg>
  ),
}

export default function AddVehicleRepair() {
  return <VehicleRecordForm acceptReceipt="repair" form={RepairForm} getRecord={repairApi.get} />
}

function RepairForm({ vehicleId, editId, vehicle, entry, mutation, prefill, owner }) {
  const isEditMode = !!editId
  const navigate = useExpenseNavigation(vehicleId)
  const { t } = useTranslation()
  const { currency, symbolFor } = useCurrency()
  
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [receiptFile, setReceiptFile] = useState(null)
  const [selectedRepairTypes, setSelectedRepairTypes] = useState(() =>
    entry?.repair_types?.length ? entry.repair_types : entry?.repair_type ? [entry.repair_type] : [])
  const receipt = prefill?.receipt
  const review = useInvoiceReview(receipt, owner, navigate)
  const [uploadedAttachmentId, setUploadedAttachmentId] = useState(receipt?.attachmentId ?? null)

  const { register, handleSubmit, formState: { errors, isDirty }, setValue, control, watch } = useForm({
    defaultValues: {
      date: entry?.date?.split('T')[0] || prefill?.date || (receipt ? '' : localDate()),
      mileage: entry?.odometer ?? '',
      description: entry?.description || (receipt && prefill.repairDescription) || '',
      root_cause: entry?.root_cause || '',
      parts_cost: entry?.parts_cost ?? '',
      labor_cost: entry?.labor_cost ?? '',
      labor_hours: entry?.labor_hours ?? '',
      total_cost: entry?.amount ?? prefill?.amount ?? '',
      currency: formCurrency(entry, prefill, currency.code),
      shop_name: entry?.garage_name || entry?.provider || prefill?.vendor || '',
      notes: entry?.notes || '',
      warranty_months: entry?.warranty_months ?? '',
      warranty_km: entry?.warranty_km ?? '',
      warranty_covered: entry?.under_warranty || false,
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
    if (receipt || hasStatedAmount(prefill)) return
    if (entry && partsCost === (entry.parts_cost ?? '') && laborCost === (entry.labor_cost ?? '')) return
    const parts = parseFloat(partsCost) || 0
    const labor = parseFloat(laborCost) || 0
    if (parts > 0 || labor > 0) {
      setValue('total_cost', (parts + labor).toFixed(2))
    }
  }, [partsCost, laborCost, setValue, entry, receipt, prefill])

  const [typesDirty, setTypesDirty] = useState(false)
  const markSaved = useUnsavedChanges(isDirty || prefill || receiptFile || uploadedAttachmentId || typesDirty)

  const onSubmit = async (data) => {
    // Validate multi-select repair types
    if (selectedRepairTypes.length === 0) {
      setError(t('addRepair.repairTypeRequired') || 'Repair type is required')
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
        repair_types: selectedRepairTypes,
        repair_type: selectedRepairTypes[0],
        mileage: data.mileage ? parseInt(data.mileage) : null,
        parts_cost: data.parts_cost ? parseFloat(data.parts_cost) : null,
        labor_cost: data.labor_cost ? parseFloat(data.labor_cost) : null,
        labor_hours: data.labor_hours ? parseFloat(data.labor_hours) : null,
        root_cause: data.root_cause || null,
        total_cost: data.total_cost ? parseFloat(data.total_cost) : null,
        warranty_months: data.warranty_months === '' ? null : parseInt(data.warranty_months),
        warranty_km: data.warranty_km === '' ? null : parseInt(data.warranty_km),
        warranty_covered: !!data.warranty_covered,
      })
      
      if (receiptFile || uploadedAttachmentId) {
        await saveExpenseWithReceipt({ resource: 'repairs', editId,
          payload, config: mutation.options(), file: receiptFile, attachmentId: uploadedAttachmentId })
      } else if (isEditMode) {
        await repairApi.update(editId, payload, mutation.options())
      } else {
        await repairApi.create(payload, mutation.options())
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
      // Translate known backend errors. message_key first — it carries the
      // reason (malformed date, non-numeric mileage or cost) in the user's own
      // language; the repair-type 400 still identifies itself by its text.
      const data = err.response?.data
      const backendError = data?.error || ''
      review.unlock()
      if (err.message === 'RECEIPT_ALREADY_QUEUED') {
        setError(t('receiptReview.pending'))
      } else if (data?.message_key) {
        setError(t(data.message_key) || backendError || t('addRepair.error'))
      } else if (backendError.toLowerCase().includes('repair type')) {
        setError(t('addRepair.repairTypeRequired') || 'Repair type is required')
      } else {
        setError(t('addRepair.error') || 'Failed to add repair entry')
      }
    } finally {
      setIsSubmitting(false)
    }
  }
  
  const repairTypes = [
    { value: 'engine', label: t('repairTypes.engine') || 'Engine' },
    { value: 'transmission', label: t('repairTypes.transmission') || 'Transmission' },
    { value: 'brakes', label: t('repairTypes.brakes') || 'Brakes' },
    { value: 'suspension', label: t('repairTypes.suspension') || 'Suspension' },
    { value: 'electrical', label: t('repairTypes.electrical') || 'Electrical' },
    { value: 'exhaust', label: t('repairTypes.exhaust') || 'Exhaust' },
    { value: 'cooling', label: t('repairTypes.cooling') || 'Cooling System' },
    { value: 'fuel_system', label: t('repairTypes.fuelSystem') || 'Fuel System' },
    { value: 'steering', label: t('repairTypes.steering') || 'Steering' },
    { value: 'body', label: t('repairTypes.body') || 'Body/Paint' },
    { value: 'interior', label: t('repairTypes.interior') || 'Interior' },
    { value: 'ac_heating', label: t('repairTypes.acHeating') || 'A/C & Heating' },
    { value: 'tires_wheels', label: t('repairTypes.tiresWheels') || 'Tires & Wheels' },
    { value: 'clutch', label: t('repairTypes.clutch') || 'Clutch' },
    { value: 'drivetrain', label: t('repairTypes.drivetrain') || 'Drivetrain/Axle' },
    { value: 'windshield', label: t('repairTypes.windshield') || 'Windshield/Glass' },
    { value: 'lights', label: t('repairTypes.lights') || 'Lights/Indicators' },
    { value: 'oil_change', label: t('repairTypes.oilChange') || 'Oil Change' },
    { value: 'filters', label: t('repairTypes.filters') || 'Filters' },
    { value: 'battery', label: t('repairTypes.battery') || 'Battery' },
    { value: 'turbo', label: t('repairTypes.turbo') || 'Turbo/Supercharger' },
    { value: 'timing_belt', label: t('repairTypes.timingBelt') || 'Timing Belt/Chain' },
    { value: 'differential', label: t('repairTypes.differential') || 'Differential' },
    { value: 'other', label: t('repairTypes.other') || 'Other' },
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
            {isEditMode ? (t('common.edit') || 'Edit') + ' ' + (t('expenses.repair') || 'Repair') : (t('addRepair.title') || 'Add Repair')}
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
          <div className="w-12 h-12 rounded-xl bg-red-500/10 flex items-center justify-center text-red-500">
            {Icons.tools}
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
        {/* Repair Details */}
        <div className="card space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="date" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addRepair.date') || 'Date'} *
              </label>
              <input
                id="date"
                type="date"
                {...register('date', {
                  required: t('addRepair.dateRequired') || 'Date is required',
                  ...review.rules.date,
                })}
                className="input"
              />
              {fieldError('date')}
            </div>
            
            <div>
              <label htmlFor="mileage" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addRepair.odometer') || 'Odometer'} ({distUnit})
              </label>
              <input
                id="mileage"
                type="number" inputMode="decimal"
                {...register('mileage', review.rules.mileage)}
                className="input"
                placeholder={receipt ? t('addRepair.optional') : '0'}
              />
              {fieldError('mileage')}
            </div>
          </div>
          
          <div>
            <label className="block text-xs text-(--color-text-muted) mb-1">
              {t('addRepair.repairType') || 'Repair Type'} *
            </label>
            <p className="text-xs text-(--color-text-secondary) mb-2">
              {t('addRepair.multiSelectHint') || 'Tap to select one or more repair types'}
            </p>
            <div className="flex flex-wrap gap-2">
              {repairTypes.map(type => {
                const isSelected = selectedRepairTypes.includes(type.value)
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
                      setSelectedRepairTypes(prev =>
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
            {selectedRepairTypes.length === 0 && error && (
              <p className="text-xs text-red-500 mt-1">{t('addRepair.repairTypeRequired') || 'Repair type is required'}</p>
            )}
          </div>
          
          <div>
            <label htmlFor="description" className="block text-xs text-(--color-text-muted) mb-1">
              {t('addRepair.description') || 'Description'} *
            </label>
            <textarea
              id="description"
              {...register('description', {
                required: t('addRepair.descRequired') || 'Description is required',
                validate: value => !receipt || !!value.trim() || t('addRepair.descRequired'),
              })}
              className="input resize-none"
              rows={3}
              placeholder={t('addRepair.descPlaceholder') || 'What was repaired...'}
            />
            {errors.description && (
              <p role="alert" className="text-xs text-red-500 mt-1">{errors.description.message}</p>
            )}
          </div>

          {/* F56 — root cause: what actually caused the fault (vs. the symptom) */}
          <div>
            <label htmlFor="root_cause" className="block text-xs text-(--color-text-muted) mb-1">
              {t('addRepair.rootCause') || 'Root cause'}
            </label>
            <textarea
              id="root_cause"
              {...register('root_cause')}
              className="input resize-none"
              rows={2}
              placeholder={t('addRepair.rootCausePlaceholder') || 'What caused the fault…'}
            />
          </div>
        </div>

        {/* Costs */}
        <div className="card space-y-4">
          <h3 className="text-sm font-medium text-(--color-text-secondary)">
            {t('addRepair.costs') || 'Costs'}
          </h3>
          
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="parts_cost" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addRepair.partsCost') || 'Parts Cost'} ({entryCurrencySymbol})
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
                {t('addRepair.laborCost') || 'Labor Cost'} ({entryCurrencySymbol})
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
              {t('addRepair.totalCost') || 'Total Cost'} ({entryCurrencySymbol}){receipt && ' *'}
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

          {/* F56 — labor hours (structured; was only expressible in notes) */}
          <div>
            <label htmlFor="labor_hours" className="block text-xs text-(--color-text-muted) mb-1">
              {t('addRepair.laborHours') || 'Labor hours'}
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
                placeholder={t('addRepair.optional') || 'Optional'}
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
                placeholder={t('addRepair.optional') || 'Optional'}
              />
              {fieldError('warranty_km')}
            </div>
          </div>

          <label className="flex items-center gap-3 cursor-pointer">
            <input
              type="checkbox"
              {...register('warranty_covered')}
              className="w-4 h-4 accent-(--color-accent)"
            />
            <span className="text-sm">
              {t('warranty.coveredByWarranty') || 'This repair was covered by an existing warranty'}
            </span>
          </label>
          <p className="text-2xs text-(--color-text-muted)">
            {t('warranty.hint') || 'Optional — whichever limit is reached first ends the coverage.'}
          </p>
        </div>

        {/* Additional */}
        <div className="card space-y-4">
          <h3 className="text-sm font-medium text-(--color-text-secondary)">
            {t('addRepair.additional') || 'Additional'}
          </h3>
          
          <div>
            <label htmlFor="shop_name" className="block text-xs text-(--color-text-muted) mb-1">
              {t('addRepair.shopName') || 'Shop/Mechanic'}
            </label>
            <input
              id="shop_name"
              maxLength={receipt ? 100 : undefined}
              type="text"
              {...register('shop_name')}
              className="input"
              placeholder={t('addRepair.optional') || 'Optional'}
            />
          </div>
          
          <div>
            <label htmlFor="notes" className="block text-xs text-(--color-text-muted) mb-1">
              {t('addRepair.notes') || 'Notes'}
            </label>
            <textarea
              id="notes"
              {...register('notes')}
              className="input resize-none"
              rows={2}
              placeholder={t('addRepair.optionalNotes') || 'Optional notes...'}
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
            label={t('receipt.repairReceipt') || 'Repair Receipt'}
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
