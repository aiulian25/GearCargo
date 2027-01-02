import { addCalendarYears, localDate, parseCalendarDate } from '../../utils/dateFormat'
import useExpenseNavigation from '../../hooks/useExpenseNavigation'
import useInvoiceReview from '../../hooks/useInvoiceReview'
import { InvoiceSource, InvoiceConfirmation } from '../../components/vehicles/InvoiceReview'
import { saveExpenseWithReceipt } from '../../utils/receiptExpense'
import VehicleRecordForm from '../../components/vehicles/VehicleRecordForm'
import { useState } from 'react'
import { isOfflineWriteError, announceOfflineSaved } from '../../utils/offlineWrite'
import { useForm, useWatch } from 'react-hook-form'
import { useUnsavedChanges } from '../../hooks/useUnsavedChanges'
import { taxApi, insuranceApi } from '../../services/api'
import { useTranslation, useCurrency } from '../../contexts/LanguageContext'
import ReceiptUpload from '../../components/ReceiptUpload'
import { UNKNOWN_CURRENCY_SYMBOL, formCurrency, withoutUnknownCurrency } from '../../utils/entryCurrency'
import { withSavedOption } from '../../utils/savedOption'
import { lowestAmount } from '../../utils/statedAmount'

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
  receipt: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1-2-1z"/>
      <path d="M16 8H8M16 12H8M10 16H8"/>
    </svg>
  ),
  recurring: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M17 2.1l4 4-4 4"/>
      <path d="M3 12.2v-2a4 4 0 0 1 4-4h12.8"/>
      <path d="M7 21.9l-4-4 4-4"/>
      <path d="M21 11.8v2a4 4 0 0 1-4 4H4.2"/>
    </svg>
  ),
  shield: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
    </svg>
  ),
}

// Types the server accepts and this form does not offer for a new record.
const SAVED_TYPE_LABELS = { insurance: 'taxTypes.insurance' }

export default function AddVehicleTax() {
  return <VehicleRecordForm acceptReceipt="tax" form={TaxForm} getRecord={taxApi.get} getPolicies={insuranceApi.getAll} />
}

function validTaxDate(value) {
  // Use the server's UTC calendar bounds before committing an offline draft.
  const latest = addCalendarYears(new Date().toISOString().slice(0, 10), 50)
  return parseCalendarDate(value) && value >= '1900-01-01' && value <= latest
}

function TaxForm({ vehicleId, editId, vehicle, entry, mutation, prefill, insurancePolicies, owner }) {
  const isEditMode = !!editId
  const navigate = useExpenseNavigation(vehicleId)
  const { t } = useTranslation()
  const { currency, symbolFor } = useCurrency()
  
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [receiptFile, setReceiptFile] = useState(null)
  
  const receipt = prefill?.receipt
  const review = useInvoiceReview(receipt, owner, navigate)
  // Entry.to_dict falls back to the title when description is empty. Leave an
  // indistinguishable value untouched on edit instead of writing the fallback.
  const hasDescription = !!entry?.description && entry.description !== entry.title
  const { register, resetField, clearErrors, handleSubmit, formState: { errors, isDirty }, control, watch } = useForm({
    defaultValues: {
      date: entry?.date?.split('T')[0] || prefill?.date || (receipt ? '' : localDate()),
      ...(receipt && { description: prefill.taxDescription || '' }),
      ...(hasDescription && { description: entry.description }),
      tax_type: entry?.tax_type || '',
      amount: entry?.amount ?? prefill?.amount ?? '',
      currency: formCurrency(entry, prefill, currency.code),
      status: entry?.status || 'paid',
      // The API returns the valid-until date as due_date.
      valid_until: entry?.due_date?.split('T')[0] || '',
      reference_number: entry?.reference_number || '',
      notes: entry?.notes || '',
      recurring: entry?.recurring || false,
      recurrence_type: entry?.recurrence_type || (receipt ? '' : 'annual'),
      insurance_policy_id: entry?.insurance_policy_id || '',
    }
  })
  const entryCurrencySymbol = watch('currency') ? symbolFor(watch('currency')) : UNKNOWN_CURRENCY_SYMBOL
  
  // Watch recurring toggle
  const isRecurring = useWatch({ control, name: 'recurring' })

  function validateValidity(value, data) {
    if (!value) return !data.recurring || t('receiptReview.taxExpiryRequired')
    return (validTaxDate(value) && value >= data.date) || t('receiptReview.invalidTaxExpiry')
  }

  function clearRenewal() {
    resetField('recurrence_type')
    clearErrors('valid_until')
  }

  const markSaved = useUnsavedChanges(isDirty || prefill || receiptFile)

  const onSubmit = async (data) => {
    if (!review.beginSave()) return
    setIsSubmitting(true)
    setError('')

    try {
      const payload = withoutUnknownCurrency({
        ...data,
        ...review.link,
        vehicle_id: parseInt(vehicleId),
        amount: parseFloat(data.amount),
        insurance_policy_id: data.insurance_policy_id ? parseInt(data.insurance_policy_id) : null,
      })
      if (receipt) {
        payload.status = 'paid'
        payload.valid_until = data.valid_until || null
        payload.recurring = data.recurring === true
        if (!payload.recurring) delete payload.recurrence_type
      }

      if (receiptFile || receipt) {
        await saveExpenseWithReceipt({ resource: 'taxes', editId,
          payload, config: mutation.options(), file: receiptFile, attachmentId: receipt?.attachmentId })
      } else if (isEditMode) {
        await taxApi.update(editId, payload, mutation.options())
      } else {
        await taxApi.create(payload, mutation.options())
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
      const body = err.response?.data
      review.unlock()
      setError((err.message === 'RECEIPT_ALREADY_QUEUED' && t('receiptReview.pending'))
        || (body?.message_key && t(body.message_key))
        || body?.error
        || err.message
        || t('addTax.error')
        || 'Failed to add tax entry')
    } finally {
      setIsSubmitting(false)
    }
  }
  
  // A record keeps the type it was saved with, also one this list does not offer for new records.
  const taxTypes = withSavedOption([
    { value: 'road_tax', label: t('taxTypes.roadTax') || 'Road Tax' },
    { value: 'registration', label: t('taxTypes.registration') || 'Registration' },
    { value: 'inspection', label: t('taxTypes.inspection') || 'Technical Inspection (MOT/ITV)' },
    { value: 'emissions', label: t('taxTypes.emissions') || 'Emissions Test' },
    { value: 'toll', label: t('taxTypes.toll') || 'Toll/Vignette' },
    { value: 'other', label: t('taxTypes.other') || 'Other Tax/Fee' },
  ], entry?.tax_type, entry?.tax_type && SAVED_TYPE_LABELS[entry.tax_type] && t(SAVED_TYPE_LABELS[entry.tax_type]))

  return (
    <div className="pb-4">
      {/* Header */}
      <div className="bg-(--color-bg-card) border-b border-(--color-border) px-4 py-3 flex items-center gap-3">
        <button aria-label={t('common.close')} onClick={review.close} disabled={!!receipt && isSubmitting} className="btn-icon">
          {Icons.close}
        </button>
        <div className="flex-1">
          <h1 className="text-base font-semibold">
            {isEditMode ? (t('common.edit') || 'Edit') + ' ' + (t('expenses.tax') || 'Tax') : (t('addTax.title') || 'Add Tax/Fee')}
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
      
      <form onSubmit={handleSubmit(onSubmit)} onChange={review.onChange} className="p-4 space-y-4">
        {error && !receipt && (
          <div role="alert" className="bg-red-500/10 border border-red-500/20 text-red-500 px-4 py-3 rounded-xl text-sm">
            {error}
          </div>
        )}
        
        {/* Vehicle Info */}
        <div className="card flex items-center gap-3">
          <div className="w-12 h-12 rounded-xl bg-rose-500/10 flex items-center justify-center text-rose-500">
            {Icons.receipt}
          </div>
          <div className="flex-1">
            <p className="font-medium">{vehicle?.name}</p>
            <p className="text-xs text-(--color-text-secondary)">
              {vehicle?.make} {vehicle?.model} • {vehicle?.license_plate}
            </p>
          </div>
        </div>
        
        {receipt && <InvoiceSource prefill={prefill} />}
        <fieldset className="min-w-0 space-y-4" disabled={!!receipt && isSubmitting}>
        {/* Tax Details */}
        <div className="card space-y-4">
          <div>
            <label htmlFor="tax_type" className="block text-xs text-(--color-text-muted) mb-1">
              {t('addTax.taxType') || 'Tax Type'} *
            </label>
            <select 
              id="tax_type"
              {...register('tax_type', {
                required: t('addTax.typeRequired') || 'Tax type is required',
                onChange: () => {
                  // Opting in can replace an existing schedule for this type.
                  if (receipt && isRecurring) {
                    resetField('recurring')
                    clearRenewal()
                  }
                },
              })}
              className="input"
            >
              <option value="">{t('addTax.selectType') || 'Select tax type'}</option>
              {taxTypes.map(type => (
                <option key={type.value} value={type.value}>{type.label}</option>
              ))}
            </select>
            {errors.tax_type && (
              <p role="alert" className="text-xs text-red-500 mt-1">{errors.tax_type.message}</p>
            )}
          </div>
          
          {(receipt || hasDescription) && <div>
            <label htmlFor="description" className="block text-xs text-(--color-text-muted) mb-1">
              {t('receiptReview.taxDescription')}
            </label>
            <textarea id="description" {...register('description')} rows={2} className="input resize-none" />
          </div>}

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="date" className="block text-xs text-(--color-text-muted) mb-1">
                {receipt ? t('receiptReview.taxDate') : (t('addTax.paymentDate') || 'Payment Date')} *
              </label>
              <input
                id="date"
                type="date"
                {...register('date', {
                  required: t('addTax.dateRequired') || 'Date is required',
                  validate: receipt ? value => validTaxDate(value) || t('validation.invalidDate') : undefined,
                })}
                className="input"
              />
              {receipt && errors.date && <p role="alert" className="text-xs text-red-500 mt-1">{errors.date.message}</p>}
            </div>
            
            <div>
              <label htmlFor="amount" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addTax.amount') || 'Amount'} ({entryCurrencySymbol}) *
              </label>
              <input
                id="amount"
                type="number" inputMode="decimal"
                step="0.01"
                {...register('amount', {
                  ...review.rules.total_cost,
                  required: t('addTax.amountRequired') || 'Amount is required',
                  min: { value: lowestAmount(entry, prefill), message: t('addTax.invalidAmount') || 'Invalid amount' }
                })}
                className="input"
                placeholder="0.00"
              />
              {errors.amount && (
                <p role="alert" className="text-xs text-red-500 mt-1">{errors.amount.message}</p>
              )}
            </div>
          </div>

          {/* F47 — payment status. 'paid' keeps today's behaviour; 'pending'
              creates an unpaid tax that ranks in the Coming-up feed until paid. */}
          {receipt ? <p className="text-sm">{t('taxes.status')} · {t('taxes.paid')}</p> : <div>
            <label htmlFor="status" className="block text-xs text-(--color-text-muted) mb-1">
              {t('taxes.status') || 'Status'}
            </label>
            <select id="status" {...register('status')} className="input">
              <option value="paid">{t('taxes.paid') || 'Paid'}</option>
              <option value="pending">{t('taxes.unpaid') || 'Unpaid'}</option>
            </select>
          </div>}
        </div>

        {/* Validity Period */}
        <div className="card space-y-4">
          <h3 className="text-sm font-medium text-(--color-text-secondary)">
            {t('addTax.validityPeriod') || 'Validity Period'}
          </h3>
          
          <div>
            <label htmlFor="valid_until" className="block text-xs text-(--color-text-muted) mb-1">
              {receipt ? t('receiptReview.taxValidity') : (t('addTax.validUntil') || 'Valid Until')}{receipt && isRecurring && ' *'}
            </label>
            <input
              id="valid_until"
              type="date"
              {...register('valid_until', receipt ? { validate: validateValidity } : undefined)}
              aria-describedby={receipt ? 'tax_validity_help' : undefined}
              className="input"
            />
            {receipt && <p id="tax_validity_help" className="mt-1 text-xs text-(--color-text-secondary)">{t('receiptReview.taxValidityHelp')}</p>}
            {errors.valid_until && <p role="alert" className="text-xs text-red-500 mt-1">{errors.valid_until.message}</p>}
          </div>
        </div>
        
        {/* Linked Insurance Policy */}
        {insurancePolicies === null && <p role="status" className="card text-sm">{t('receiptReview.taxPoliciesOffline')}</p>}
        {insurancePolicies?.length > 0 && (
          <div className="card space-y-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-emerald-500/10 flex items-center justify-center text-emerald-500">
                {Icons.shield}
              </div>
              <div className="flex-1">
                <p className="font-medium text-sm">{t('addTax.linkedInsurance') || 'Linked Insurance'}</p>
                <p className="text-xs text-(--color-text-muted)">
                  {t('addTax.linkedInsuranceHint') || 'Link this tax to an insurance policy (optional)'}
                </p>
              </div>
            </div>
            
            <div>
              <label htmlFor="insurance_policy_id" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addTax.selectInsurance') || 'Select Insurance Policy'}
              </label>
              <select
                id="insurance_policy_id"
                {...register('insurance_policy_id')}
                className="input"
              >
                <option value="">{t('addTax.noInsurance') || 'None'}</option>
                {insurancePolicies.map(policy => (
                  <option key={policy.id} value={policy.id}>
                    {policy.provider} - {policy.policy_type} ({policy.policy_number || t('common.noPolicyNumber') || 'No Policy #'})
                  </option>
                ))}
              </select>
            </div>
            
            <div className="bg-emerald-500/5 border border-emerald-500/20 rounded-xl p-3">
              <p className="text-xs text-emerald-600 dark:text-emerald-400">
                {t('addTax.insuranceNote') || 'Linking to an insurance policy helps you track tax payments related to your coverage.'}
              </p>
            </div>
          </div>
        )}
        
        {/* Recurring Option */}
        <div className="card space-y-4">
          {receipt ? (
            <label htmlFor="recurring" className="flex min-h-11 items-center gap-3 text-sm cursor-pointer">
              <input id="recurring" type="checkbox" className="w-5 h-5 shrink-0"
                aria-describedby={isRecurring ? 'tax_renewal_help' : undefined}
                {...register('recurring', { onChange: event => { if (!event.target.checked) clearRenewal() } })} />
              {t('receiptReview.repeatTax')}
            </label>
          ) : <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-blue-500/10 flex items-center justify-center text-blue-500">
                {Icons.recurring}
              </div>
              <div>
                <p className="font-medium text-sm">{t('recurring.enableRecurring') || 'Recurring Payment'}</p>
                <p className="text-xs text-(--color-text-muted)">
                  {t('recurring.taxDescription') || 'Automatically remind you when this tax is due again'}
                </p>
              </div>
            </div>
            <label className="relative inline-flex items-center cursor-pointer">
              <input
                aria-label={t('recurring.enableRecurring')}
                type="checkbox"
                {...register('recurring')}
                className="sr-only peer"
              />
              <div className="w-11 h-6 bg-gray-200 dark:bg-gray-700 peer-focus:outline-hidden rounded-full peer peer-checked:after:translate-x-full peer-checked:rtl:after:-translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:inset-s-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-blue-500"></div>
            </label>
          </div>}
          
          {isRecurring && (
            <div className="space-y-4 pt-2 border-t border-(--color-border)">
              {receipt && <p id="tax_renewal_help" role="status" className="text-sm text-amber-800 dark:text-amber-300">
                {t('receiptReview.taxRenewalHelp')}
              </p>}
              <div>
                <label htmlFor="recurrence_type" className="block text-xs text-(--color-text-muted) mb-1">
                  {t('recurring.frequency') || 'Frequency'}{receipt && ' *'}
                </label>
                <select
                  id="recurrence_type"
                  {...register('recurrence_type', receipt ? { required: t('receiptReview.frequencyRequired') } : undefined)}
                  className="input"
                >
                  {receipt && <option value="">{t('receiptReview.chooseFrequency')}</option>}
                  <option value="monthly">{t('recurring.monthly') || 'Monthly'}</option>
                  <option value="quarterly">{t('recurring.quarterly') || 'Quarterly (every 3 months)'}</option>
                  <option value="semi_annual">{t('recurring.semiAnnual') || 'Semi-Annual (every 6 months)'}</option>
                  <option value="annual">{t('recurring.annual') || 'Annual (yearly)'}</option>
                </select>
                {errors.recurrence_type && <p role="alert" className="text-xs text-red-500 mt-1">{errors.recurrence_type.message}</p>}
              </div>
              
              <div className="bg-blue-500/5 border border-blue-500/20 rounded-xl p-3">
                <p className="text-xs text-blue-600 dark:text-blue-400">
                  <strong>{t('recurring.note') || 'Note'}:</strong> {t('recurring.taxNote') || 'A reminder will be created automatically based on the validity period and frequency you selected.'}
                </p>
              </div>
            </div>
          )}
        </div>
        
        {/* Additional */}
        <div className="card space-y-4">
          <h3 className="text-sm font-medium text-(--color-text-secondary)">
            {t('addTax.additional') || 'Additional'}
          </h3>
          
          <div>
            <label htmlFor="reference_number" className="block text-xs text-(--color-text-muted) mb-1">
              {t('addTax.referenceNumber') || 'Reference Number'}
            </label>
            <input
              id="reference_number"
              maxLength={receipt ? 50 : undefined}
              type="text"
              {...register('reference_number')}
              className="input"
              placeholder={t('addTax.optional') || 'Optional'}
            />
          </div>
          
          <div>
            <label htmlFor="notes" className="block text-xs text-(--color-text-muted) mb-1">
              {t('addTax.notes') || 'Notes'}
            </label>
            <textarea
              id="notes"
              {...register('notes')}
              className="input resize-none"
              rows={2}
              placeholder={t('addTax.optionalNotes') || 'Optional notes...'}
            />
          </div>
        </div>
        
        {receipt && <InvoiceConfirmation kind={receipt.kind} review={review} error={error}
          busy={isSubmitting} spinner={Icons.spinner} />}
        </fieldset>

        {/* Receipt Upload */}
        {!receipt && <div className="card">
          <ReceiptUpload
            durableDraft
            selectedFile={receiptFile}
            onFileSelect={setReceiptFile}
            onFileRemove={() => setReceiptFile(null)}
            label={t('receipt.taxDocument') || 'Tax Document'}
            disabled={isSubmitting}
          />
        </div>}
      </form>
    </div>
  )
}
