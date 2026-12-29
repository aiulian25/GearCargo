import { localDate, addCalendarYears, parseCalendarDate } from '../../utils/dateFormat'
import useExpenseNavigation from '../../hooks/useExpenseNavigation'
import useInvoiceReview from '../../hooks/useInvoiceReview'
import { InvoiceSource, InvoiceConfirmation } from '../../components/vehicles/InvoiceReview'
import { saveExpenseWithReceipt } from '../../utils/receiptExpense'
import VehicleRecordForm from '../../components/vehicles/VehicleRecordForm'
import { useState } from 'react'
import { isOfflineWriteError, announceOfflineSaved } from '../../utils/offlineWrite'
import { useForm } from 'react-hook-form'
import { useUnsavedChanges } from '../../hooks/useUnsavedChanges'
import { insuranceApi } from '../../services/api'
import { useTranslation, useCurrency } from '../../contexts/LanguageContext'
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
  shield: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
    </svg>
  ),
  calendar: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/>
    </svg>
  ),
  phone: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/>
    </svg>
  ),
}

const PREMIUM_BREAKDOWN_KEYS = {
  monthly: 'addInsurance.monthlyBreakdown',
  quarterly: 'addInsurance.quarterlyBreakdown',
  semi_annual: 'addInsurance.semiAnnualBreakdown',
}

export default function AddVehicleInsurance() {
  return <VehicleRecordForm acceptReceipt="insurance" form={InsuranceForm} getRecord={insuranceApi.get} />
}

function validCoverageDate(value) {
  // Match the server's UTC calendar bounds before storing a durable draft.
  const latest = addCalendarYears(new Date().toISOString().slice(0, 10), 50)
  return parseCalendarDate(value) && value >= '1900-01-01' && value <= latest
}

function InsuranceForm({ vehicleId, editId, vehicle, entry: policy, mutation, prefill, owner }) {
  const isEditMode = !!editId
  const navigate = useExpenseNavigation(vehicleId)
  const { t } = useTranslation()
  const { symbolFor, formatCurrency } = useCurrency()

  const [isSubmitting, setIsSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [receiptFile, setReceiptFile] = useState(null)
  const receipt = prefill?.receipt
  const review = useInvoiceReview(receipt, owner, navigate)
  
  // Calculate default dates
  const today = localDate()
  const oneYearLater = addCalendarYears(today, 1)
  
  const { register, handleSubmit, formState: { errors, isDirty }, watch } = useForm({
    defaultValues: {
      provider: policy?.provider || (receipt && prefill.provider) || '',
      policy_number: policy?.policy_number || '',
      policy_type: policy?.policy_type || (receipt ? '' : 'comprehensive'),
      premium: policy?.premium ?? (receipt ? prefill.premium : ''),
      payment_frequency: policy?.payment_frequency || (receipt ? '' : 'annual'),
      start_date: policy?.start_date?.split('T')[0] || (receipt ? '' : today),
      end_date: policy?.end_date?.split('T')[0] || (receipt ? '' : oneYearLater),
      coverage_amount: policy?.coverage_amount ?? '',
      deductible: policy?.deductible ?? '',
      agent_name: policy?.agent_name || '',
      agent_phone: policy?.agent_phone || '',
      agent_email: policy?.agent_email || '',
      claims_phone: policy?.claims_phone || '',
      auto_renew: policy?.auto_renew || false,
      notes: policy?.notes || '',
    }
  })
  const currency = receipt ? prefill.currency : policy?.currency
  const entryCurrencySymbol = symbolFor(currency)
  const formatPremium = amount => formatCurrency(amount, currency ? { currency } : undefined)
  const fieldError = name => receipt && errors[name] && (
    <p role="alert" className="text-xs text-red-500 mt-1">{errors[name].message}</p>
  )
  function validateProvider(value) {
    const provider = value.trim()
    if (!provider) return t('addInsurance.providerRequired')
    return provider.length <= 255 || t('validation.maxLength', { max: 255 })
  }
  const optionalAmount = limit => receipt ? {
    validate: value => value === '' || (/^\d{0,10}(?:\.\d{1,2})?$/.test(value) && +value < limit)
      || t('addInsurance.invalidAmount'),
  } : undefined
  
  const paymentFrequency = watch('payment_frequency')
  const premiumBreakdownKey = PREMIUM_BREAKDOWN_KEYS[paymentFrequency]

  const markSaved = useUnsavedChanges(isDirty || receiptFile || receipt)

  const onSubmit = async (data) => {
    if (!review.beginSave()) return
    setIsSubmitting(true)
    setError('')
    
    try {
      const payload = {
        ...data,
        ...review.link,
        ...(receipt && { provider: data.provider.trim(), currency }),
        vehicle_id: parseInt(vehicleId),
        premium: parseFloat(data.premium),
        coverage_amount: data.coverage_amount ? parseFloat(data.coverage_amount) : null,
        deductible: data.deductible ? parseFloat(data.deductible) : null,
      }
      
      if (receiptFile || receipt) {
        await saveExpenseWithReceipt({ resource: 'insurance', editId,
          payload, config: mutation.options(), file: receiptFile, attachmentId: receipt?.attachmentId ?? null })
      } else if (isEditMode) {
        await insuranceApi.update(editId, payload, mutation.options())
      } else {
        await insuranceApi.create(payload, mutation.options())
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
      // Prefer the server's message_key so the reason (bad date, bad premium,
      // bad currency code) is shown in the user's own language.
      const data = err.response?.data
      review.unlock()
      setError((err.message === 'RECEIPT_ALREADY_QUEUED' && t('receiptReview.pending'))
        || (data?.message_key && t(data.message_key))
        || data?.error
        || err.message
        || t('addInsurance.error')
        || 'Failed to add insurance policy')
    } finally {
      setIsSubmitting(false)
    }
  }
  
  const policyTypes = [
    { value: 'comprehensive', label: t('insuranceTypes.comprehensive') || 'Comprehensive (Full Coverage)' },
    { value: 'third_party', label: t('insuranceTypes.thirdParty') || 'Third Party Liability' },
    { value: 'collision', label: t('insuranceTypes.collision') || 'Collision' },
    { value: 'liability', label: t('insuranceTypes.liability') || 'Liability Only' },
    { value: 'casco', label: t('insuranceTypes.casco') || 'CASCO' },
    { value: 'rca', label: t('insuranceTypes.rca') || 'RCA (Mandatory)' },
    { value: 'other', label: t('insuranceTypes.other') || 'Other' },
  ]
  
  const paymentFrequencies = [
    { value: 'monthly', label: t('addInsurance.monthly') || 'Monthly' },
    { value: 'quarterly', label: t('addInsurance.quarterly') || 'Quarterly (every 3 months)' },
    { value: 'semi_annual', label: t('addInsurance.semiAnnual') || 'Semi-Annual (every 6 months)' },
    { value: 'annual', label: t('addInsurance.annual') || 'Annual (yearly)' },
    { value: 'one_time', label: t('addInsurance.oneTime') || 'One-Time Payment' },
  ]
  
  // Only the original premium per payment is stored.
  const getAnnualCost = () => {
    const premium = watch('premium')
    if (!premium || (receipt && (!paymentFrequency || paymentFrequency === 'one_time'))) return null
    const amount = parseFloat(premium)
    switch (paymentFrequency) {
      case 'monthly': return amount * 12
      case 'quarterly': return amount * 4
      case 'semi_annual': return amount * 2
      case 'annual': 
      case 'one_time':
      default: return amount
    }
  }

  const annualCost = getAnnualCost()
  // Give long translated choices room on phones.
  const choiceRow = receipt ? 'grid sm:grid-cols-2 gap-3' : 'grid grid-cols-2 gap-3'
  return (
    <div className="pb-4">
      {/* Header */}
      <div className="bg-(--color-bg-card) border-b border-(--color-border) px-4 py-3 flex items-center gap-3">
        <button aria-label={t('common.close')} onClick={review.close} disabled={!!receipt && isSubmitting} className="btn-icon">
          {Icons.close}
        </button>
        <div className="flex-1">
          <h1 className="text-base font-semibold">
            {isEditMode ? (t('common.edit') || 'Edit') + ' ' + (t('nav.insurance') || 'Insurance') : (t('addInsurance.title') || 'Add Insurance')}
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
          <div className="w-12 h-12 rounded-xl bg-emerald-500/10 flex items-center justify-center text-emerald-500">
            {Icons.shield}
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
        {/* Provider & Policy Details */}
        <div className="card space-y-4">
          <h3 className="text-sm font-medium text-(--color-text-secondary)">
            {t('addInsurance.policyDetails') || 'Policy Details'}
          </h3>
          
          <div>
            <label htmlFor="provider" className="block text-xs text-(--color-text-muted) mb-1">
              {t('addInsurance.provider') || 'Insurance Provider'} *
            </label>
            <input
              id="provider"
              type="text"
              maxLength={receipt ? 255 : undefined}
              {...register('provider', {
                required: t('addInsurance.providerRequired') || 'Provider is required',
                validate: receipt ? validateProvider : undefined,
              })}
              className="input"
              placeholder={t('addInsurance.providerPlaceholder') || 'e.g., Allianz, GEICO, State Farm'}
            />
            {errors.provider && (
              <p role="alert" className="text-xs text-red-500 mt-1">{errors.provider.message}</p>
            )}
          </div>
          
          <div className={choiceRow}>
            <div>
              <label htmlFor="policy_number" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addInsurance.policyNumber') || 'Policy Number'}
              </label>
              <input
                id="policy_number"
                maxLength={receipt ? 100 : undefined}
                type="text"
                {...register('policy_number')}
                className="input"
                placeholder={t('addInsurance.optional') || 'Optional'}
              />
            </div>
            
            <div>
              <label htmlFor="policy_type" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addInsurance.policyType') || 'Policy Type'} *
              </label>
              <select 
                id="policy_type"
                {...register('policy_type', { required: receipt ? t('receiptReview.policyTypeRequired') : true })}
                className="input"
              >
                {receipt && <option value="">{t('receiptReview.choosePolicyType')}</option>}
                {policyTypes.map(type => (
                  <option key={type.value} value={type.value}>{type.label}</option>
                ))}
              </select>
              {fieldError('policy_type')}
            </div>
          </div>
        </div>
        
        {/* Premium & Payment */}
        <div className="card space-y-4">
          <h3 className="text-sm font-medium text-(--color-text-secondary)">
            {t('addInsurance.costDetails') || 'Cost & Payment'}
          </h3>
          
          <div className={choiceRow}>
            <div>
              <label htmlFor="premium" className="block text-xs text-(--color-text-muted) mb-1">
                {receipt ? t('receiptReview.insurancePremium') : (t('addInsurance.premium') || 'Premium')} ({entryCurrencySymbol}) *
              </label>
              <input
                id="premium"
                type="number" inputMode="decimal"
                step="0.01"
                {...register('premium', {
                  ...review.rules.total_cost,
                  required: t('addInsurance.premiumRequired') || 'Premium is required',
                  min: { value: 0.01, message: t('addInsurance.invalidAmount') || 'Invalid amount' }
                })}
                className="input"
                placeholder="0.00"
              />
              {errors.premium && (
                <p role="alert" className="text-xs text-red-500 mt-1">{errors.premium.message}</p>
              )}
            </div>
            
            <div>
              <label htmlFor="payment_frequency" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addInsurance.paymentFrequency') || 'Payment Frequency'}{receipt && ' *'}
              </label>
              <select
                id="payment_frequency"
                {...register('payment_frequency', receipt ? { required: t('receiptReview.frequencyRequired') } : undefined)}
                className="input"
              >
                {receipt && <option value="">{t('receiptReview.chooseFrequency')}</option>}
                {paymentFrequencies.map(freq => (
                  <option key={freq.value} value={freq.value}>{freq.label}</option>
                ))}
              </select>
              {fieldError('payment_frequency')}
            </div>
          </div>
          
          {/* Annual cost summary */}
          {annualCost > 0 && (
            <div className="bg-emerald-500/5 border border-emerald-500/20 rounded-xl p-3">
              <p className="text-xs text-emerald-600 dark:text-emerald-400">
                <strong>{t('addInsurance.annualCost') || 'Annual Cost'}:</strong> {formatPremium(annualCost)}
                {premiumBreakdownKey && ` (${t(premiumBreakdownKey, { amount: formatPremium(watch('premium')) })})`}
              </p>
            </div>
          )}
          
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="coverage_amount" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addInsurance.coverageAmount') || 'Coverage Amount'} ({entryCurrencySymbol})
              </label>
              <input
                id="coverage_amount"
                type="number" inputMode="decimal"
                step="0.01"
                {...register('coverage_amount', optionalAmount(1e10))}
                className="input"
                placeholder={t('addInsurance.optional') || 'Optional'}
              />
              {fieldError('coverage_amount')}
            </div>
            
            <div>
              <label htmlFor="deductible" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addInsurance.deductible') || 'Deductible'} ({entryCurrencySymbol})
              </label>
              <input
                id="deductible"
                type="number" inputMode="decimal"
                step="0.01"
                {...register('deductible', optionalAmount(1e8))}
                className="input"
                placeholder={t('addInsurance.optional') || 'Optional'}
              />
              {fieldError('deductible')}
            </div>
          </div>
        </div>
        
        {/* Policy Period */}
        <div className="card space-y-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-blue-500/10 flex items-center justify-center text-blue-500">
              {Icons.calendar}
            </div>
            <div>
              <p className="font-medium text-sm">{t('addInsurance.policyPeriod') || 'Policy Period'}</p>
              <p className="text-xs text-(--color-text-muted)">
                {t('addInsurance.policyPeriodHint') || 'When does the coverage start and end?'}
              </p>
            </div>
          </div>
          
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="start_date" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addInsurance.startDate') || 'Start Date'} *
              </label>
              <input
                id="start_date"
                type="date"
                {...register('start_date', {
                  required: receipt ? t('receiptReview.coverageDateRequired') : true,
                  validate: receipt ? value => validCoverageDate(value) || t('receiptReview.invalidCoverage') : undefined,
                })}
                className="input"
              />
              {fieldError('start_date')}
            </div>
            
            <div>
              <label htmlFor="end_date" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addInsurance.endDate') || 'End Date'} *
              </label>
              <input
                id="end_date"
                type="date"
                {...register('end_date', {
                  required: receipt ? t('receiptReview.coverageDateRequired') : true,
                  validate: receipt ? (value, data) => (validCoverageDate(value) && value >= data.start_date)
                    || t('receiptReview.invalidCoverage') : undefined,
                })}
                className="input"
              />
              {fieldError('end_date')}
            </div>
          </div>
          
          <div className="flex items-center justify-between pt-2 border-t border-(--color-border)">
            <div>
              <p className="font-medium text-sm">{t('addInsurance.autoRenew') || 'Auto-Renew'}</p>
              <p className="text-xs text-(--color-text-muted)">
                {t('addInsurance.autoRenewHint') || 'Policy renews automatically'}
              </p>
            </div>
            <label className="relative inline-flex items-center cursor-pointer">
              <input
                id="auto_renew"
                aria-label={t('addInsurance.autoRenew')}
                type="checkbox"
                {...register('auto_renew')}
                className="sr-only peer"
              />
              <div className="w-11 h-6 bg-gray-200 dark:bg-gray-700 peer-focus-visible:ring-2 peer-focus-visible:ring-blue-500 peer-focus-visible:ring-offset-2 rounded-full peer peer-checked:after:translate-x-full peer-checked:rtl:after:-translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:inset-s-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-emerald-500"></div>
            </label>
          </div>
        </div>
        
        {/* Agent Contact (Optional) */}
        <div className="card space-y-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-purple-500/10 flex items-center justify-center text-purple-500">
              {Icons.phone}
            </div>
            <div>
              <p className="font-medium text-sm">{t('addInsurance.agentContact') || 'Agent Contact'}</p>
              <p className="text-xs text-(--color-text-muted)">
                {t('addInsurance.agentContactHint') || 'Optional - for quick reference'}
              </p>
            </div>
          </div>
          
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="agent_name" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addInsurance.agentName') || 'Agent Name'}
              </label>
              <input
                id="agent_name"
                maxLength={receipt ? 255 : undefined}
                type="text"
                {...register('agent_name')}
                className="input"
                placeholder={t('addInsurance.optional') || 'Optional'}
              />
            </div>
            
            <div>
              <label htmlFor="agent_phone" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addInsurance.agentPhone') || 'Agent Phone'}
              </label>
              <input
                id="agent_phone"
                maxLength={receipt ? 50 : undefined}
                type="tel"
                {...register('agent_phone')}
                className="input"
                placeholder={t('addInsurance.optional') || 'Optional'}
              />
            </div>
          </div>
          
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="agent_email" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addInsurance.agentEmail') || 'Agent Email'}
              </label>
              <input
                id="agent_email"
                maxLength={receipt ? 255 : undefined}
                type="email"
                {...register('agent_email')}
                className="input"
                placeholder={t('addInsurance.optional') || 'Optional'}
              />
            </div>
            
            <div>
              <label htmlFor="claims_phone" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addInsurance.claimsPhone') || 'Claims Phone'}
              </label>
              <input
                id="claims_phone"
                maxLength={receipt ? 50 : undefined}
                type="tel"
                {...register('claims_phone')}
                className="input"
                placeholder={t('addInsurance.optional') || 'Optional'}
              />
            </div>
          </div>
        </div>
        
        {/* Notes */}
        <div className="card space-y-4">
          <div>
            <label htmlFor="notes" className="block text-xs text-(--color-text-muted) mb-1">
              {t('addInsurance.notes') || 'Notes'}
            </label>
            <textarea
              id="notes"
              {...register('notes')}
              className="input resize-none"
              rows={2}
              placeholder={t('addInsurance.optionalNotes') || 'Optional notes...'}
            />
          </div>
        </div>
        
        {receipt && <InvoiceConfirmation kind={receipt.kind} review={review} error={error}
          busy={isSubmitting} spinner={Icons.spinner} />}
        </fieldset>

        {/* Document Upload */}
        {!receipt && <div className="card">
          <ReceiptUpload
            durableDraft
            selectedFile={receiptFile}
            onFileSelect={setReceiptFile}
            onFileRemove={() => setReceiptFile(null)}
            label={t('addInsurance.document') || 'Policy Document'}
            disabled={isSubmitting}
          />
        </div>}
      </form>
    </div>
  )
}
