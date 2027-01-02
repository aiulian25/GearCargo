import { isOfflineWriteError, announceOfflineSaved } from '../../utils/offlineWrite'
import { localDate } from '../../utils/dateFormat'
import { useMutationIntent } from '../../hooks/useMutationIntent'
import { useState, useEffect } from 'react'
import EnergySource, { LiquidFuelOptions } from '../../components/vehicles/EnergySource'
import { useNavigate } from 'react-router-dom'
import { useForm } from 'react-hook-form'
import { useUnsavedChanges } from '../../hooks/useUnsavedChanges'
import { fuelApi, vehicleApi } from '../../services/api'
import { useTranslation } from '../../contexts/LanguageContext'
import { useAuth } from '../../contexts/AuthContext'
import {
  normalizeDistanceUnit,
  displayVolumeToLiters, volumeUnitLabel, displayPriceToPerLiter, inferredFuelTotal,
} from '../../utils/fuelEconomy'
import { ODOMETER_HINT_ID, announceFuelWarnings, belowLatestReadingHint } from '../../utils/fuelMeasurement'
import { isWholeNumberOrBlank, wholeNumber } from '../../utils/wholeNumber'

export default function AddFuel() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [vehicles, setVehicles] = useState(null)
  const [attempt, setAttempt] = useState(0)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let active = true
    vehicleApi.getAll().then(({ data }) => {
      if (!Array.isArray(data.vehicles)) throw new Error('Incomplete vehicle list')
      if (active) setVehicles(data.vehicles.filter(vehicle => !vehicle.archived))
    }).catch(() => { if (active) setFailed(true) })
    return () => { active = false }
  }, [attempt])

  const close = () => navigate(-1)
  if (!vehicles?.length) return <div className="card m-4 space-y-3">
    {failed ? <>
      <p role="alert">{t('common.failedToLoad')}</p>
      <button className="btn btn-primary min-h-11" onClick={() => {
        setFailed(false)
        setAttempt(n => n + 1)
      }}>{t('common.retry')}</button>
    </> : <p role="status">{t(vehicles ? 'validation.addVehicleFirst' : 'common.loading')}</p>}
    <button className="btn btn-secondary min-h-11" onClick={close}>{t('common.close')}</button>
  </div>

  return <EnergySource vehicles={vehicles} form={FuelForm} onCancel={close} onSaved={close} />
}

function FuelForm({ vehicle: selectedVehicle, sourceControls, onDirtyChange, onSavingChange, onCancel, onSaved }) {
  const mutation = useMutationIntent()
  const { t } = useTranslation()
  const { user } = useAuth()
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [enteredOdometer, setEnteredOdometer] = useState('')

  const { register, handleSubmit, watch, setValue, formState: { errors, isDirty } } = useForm({
    defaultValues: {
      date: localDate(),
      mileage: '',
      liters: '',
      price_per_liter: '',
      total_cost: '',
      is_full_tank: true,
      fuel_type: '',
      station_name: '',
      notes: '',
    }
  })
  
  const liters = watch('liters')
  const pricePerLiter = watch('price_per_liter')
  const distUnit = normalizeDistanceUnit(selectedVehicle?.distance_unit || user?.distance_unit) === 'miles' ? 'mi' : 'km'
  const odometerHint = belowLatestReadingHint(enteredOdometer, selectedVehicle?.current_mileage, distUnit, t)

  // Auto-calculate total cost
  useEffect(() => {
    if (liters && pricePerLiter) {
      setValue('total_cost', inferredFuelTotal(displayVolumeToLiters(liters, user), displayPriceToPerLiter(pricePerLiter, user)))
    }
  }, [liters, pricePerLiter, setValue, user])
  
  useEffect(() => { onDirtyChange(isDirty) }, [isDirty, onDirtyChange])
  useEffect(() => { onSavingChange(isSubmitting) }, [isSubmitting, onSavingChange])
  const markSaved = useUnsavedChanges(isDirty)

  const onSubmit = async (data) => {
    setIsSubmitting(true)
    setError('')
    
    try {
      const response = await fuelApi.create({
        ...data,
        vehicle_id: selectedVehicle.id,
        mileage: wholeNumber(data.mileage),
        // F27 — storage is always litres; convert from the user's unit.
        liters: displayVolumeToLiters(parseFloat(data.liters), user),
        price_per_liter: displayPriceToPerLiter(parseFloat(data.price_per_liter), user),
        total_cost: parseFloat(data.total_cost),
      }, mutation.options())
      announceFuelWarnings(response?.data?.warnings, t, distUnit)

      if (!markSaved()) return
      onSaved()
    } catch (err) {
      if (isOfflineWriteError(err)) {
        announceOfflineSaved(t)
        if (!markSaved()) return
        onSaved()
        return
      }
      // Prefer the server's message_key so the reason (malformed date,
      // non-numeric litres, price or odometer) is shown in the user's own language.
      const data = err.response?.data
      setError((data?.message_key && t(data.message_key))
        || data?.error
        || t('addFuel.error')
        || 'Failed to add fuel entry')
    } finally {
      setIsSubmitting(false)
    }
  }
  
  return (
    <div className="pb-4">
      {/* Header */}
      <div className="bg-(--color-bg-card) border-b border-(--color-border) px-4 py-3 flex items-center gap-3">
        <button aria-label={t('common.close')} onClick={onCancel} className="btn-icon">
          <span aria-hidden="true" className="material-icons-outlined icon-md">close</span>
        </button>
        <h1 className="text-base font-semibold flex-1">{t('addFuel.title') || 'Add Fuel'}</h1>
        <button 
          onClick={handleSubmit(onSubmit)}
          disabled={isSubmitting}
          className="btn btn-primary btn-sm"
        >
          {isSubmitting ? (
            <span className="material-icons-outlined icon-sm animate-spin">sync</span>
          ) : (
            t('common.save') || 'Save'
          )}
        </button>
      </div>
      
      {sourceControls}
      <form onSubmit={handleSubmit(onSubmit)} className="p-4 space-y-4">
        {error && (
          <div className="bg-red-500/10 border border-red-500/20 text-red-500 px-4 py-3 rounded-xl text-sm">
            {error}
          </div>
        )}
        
        {/* Date and odometer */}
        <div className="card space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="date" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addFuel.date') || 'Date'} *
              </label>
              <input
                id="date"
                type="date"
                {...register('date', { required: t('addFuel.dateRequired') || 'Date is required' })}
                className="input"
              />
            </div>
            
            <div>
              <label htmlFor="mileage" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addFuel.odometer') || 'Odometer'} ({distUnit}) *
              </label>
              <input
                id="mileage"
                type="number" inputMode="decimal"
                {...register('mileage', {
                  required: t('addFuel.mileageRequired') || 'Mileage is required',
                  min: { value: 0, message: t('addFuel.invalidMileage') || 'Invalid mileage' },
                  validate: value => isWholeNumberOrBlank(value) || t('addFuel.invalidMileage') || 'Invalid mileage',
                  // Checked on blur: every prefix of a normal reading is below the latest one.
                  onBlur: event => setEnteredOdometer(event.target.value),
                })}
                aria-describedby={ODOMETER_HINT_ID}
                className="input"
                placeholder="0"
              />
              {errors.mileage && (
                <p className="text-xs text-red-500 mt-1">{errors.mileage.message}</p>
              )}
              <p id={ODOMETER_HINT_ID} role="status" aria-live="polite" className="text-xs text-amber-700 dark:text-amber-400 mt-1 empty:mt-0">
                {odometerHint}
              </p>
            </div>
          </div>
        </div>
        
        {/* Fuel Details */}
        <div className="card space-y-4">
          <h3 className="text-sm font-medium text-(--color-text-secondary)">{t('addFuel.fuelDetails') || 'Fuel Details'}</h3>
          
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="liters" className="block text-xs text-(--color-text-muted) mb-1">
                {volumeUnitLabel(user, t)} *
              </label>
              <input
                id="liters"
                type="number" inputMode="decimal"
                step="0.01"
                {...register('liters', { 
                  required: t('addFuel.litersRequired') || 'Liters is required',
                  min: { value: 0.01, message: t('addFuel.invalidAmount') || 'Invalid amount' }
                })}
                className="input"
                placeholder="0.00"
              />
              {errors.liters && (
                <p className="text-xs text-red-500 mt-1">{errors.liters.message}</p>
              )}
            </div>
            
            <div>
              <label htmlFor="price_per_liter" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addFuel.pricePerUnit', { unit: volumeUnitLabel(user, t) })} *
              </label>
              <input
                id="price_per_liter"
                type="number" inputMode="decimal"
                step="0.001"
                {...register('price_per_liter', { 
                  required: t('addFuel.priceRequired') || 'Price is required',
                  min: { value: 0.01, message: t('addFuel.invalidPrice') || 'Invalid price' }
                })}
                className="input"
                placeholder="0.000"
              />
              {errors.price_per_liter && (
                <p className="text-xs text-red-500 mt-1">{errors.price_per_liter.message}</p>
              )}
            </div>
          </div>
          
          <div>
            <label htmlFor="total_cost" className="block text-xs text-(--color-text-muted) mb-1">
              {t('addFuel.totalCost') || 'Total Cost'}
            </label>
            <input
              id="total_cost"
              type="number" inputMode="decimal"
              step="0.01"
              {...register('total_cost')}
              className="input bg-(--color-bg-tertiary)"
              placeholder={t('addFuel.calculatedAuto') || 'Calculated automatically'}
            />
          </div>
          
          <div className="flex items-center gap-3">
            <input
              type="checkbox"
              id="is_full_tank"
              {...register('is_full_tank')}
              className="w-5 h-5 rounded-sm border-(--color-border) text-(--color-accent) focus:ring-(--color-accent)"
            />
            <label htmlFor="is_full_tank" className="text-sm">
              {t('addFuel.fullTank') || 'Full tank fill-up'}
            </label>
          </div>
        </div>
        
        {/* Additional */}
        <div className="card space-y-4">
          <h3 className="text-sm font-medium text-(--color-text-secondary)">{t('addFuel.additional') || 'Additional'}</h3>
          
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="fuel_type" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addFuel.fuelType') || 'Fuel Type'}
              </label>
              <select id="fuel_type" {...register('fuel_type')} className="input">
                <LiquidFuelOptions />
              </select>
            </div>
            
            <div>
              <label htmlFor="station_name" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addFuel.station') || 'Station'}
              </label>
              <input
                id="station_name"
                type="text"
                {...register('station_name')}
                className="input"
                placeholder={t('addFuel.optional') || 'Optional'}
              />
            </div>
          </div>
          
          <div>
            <label htmlFor="notes" className="block text-xs text-(--color-text-muted) mb-1">
              {t('addFuel.notes') || 'Notes'}
            </label>
            <textarea
              id="notes"
              {...register('notes')}
              className="input resize-none"
              rows={2}
              placeholder={t('addFuel.optionalNotes') || 'Optional notes...'}
            />
          </div>
        </div>
      </form>
    </div>
  )
}
