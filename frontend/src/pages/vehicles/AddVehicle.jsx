import { isOfflineWriteError, announceOfflineSaved } from '../../utils/offlineWrite'
import { useUnsavedChanges } from '../../hooks/useUnsavedChanges'
import { useMutationIntent } from '../../hooks/useMutationIntent'
import { useState, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { useForm } from 'react-hook-form'
import { vehicleApi } from '../../services/api'
import { useAuth } from '../../contexts/AuthContext'
import { useLanguage, useCurrency } from '../../contexts/LanguageContext'
import MaintenanceIntervals from '../../components/vehicles/MaintenanceIntervals'
import { hasDistances, intervalFields, intervalOverrides } from '../../utils/maintenanceIntervals'
import { isWholeNumberOrBlank, wholeNumber, withoutFraction } from '../../utils/wholeNumber'

export default function AddVehicle() {
  const { user } = useAuth()
  const mutation = useMutationIntent()
  const createdVehicle = useRef(null)
  const navigate = useNavigate()
  const { t } = useLanguage()
  const { currency } = useCurrency()
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [photoPreview, setPhotoPreview] = useState(null)
  const [photoFile, setPhotoFile] = useState(null)
  const [showDimensions, setShowDimensions] = useState(false)
  const [showIntervals, setShowIntervals] = useState(false)
  const [templateApplied, setTemplateApplied] = useState(false)
  const [distanceUnit, setDistanceUnit] = useState('km')
  const fileInputRef = useRef(null)
  const cameraInputRef = useRef(null)
  const moreDetailsRef = useRef(null)

  const { register, handleSubmit, setValue, watch, formState: { errors, isDirty, dirtyFields } } = useForm({
    defaultValues: {
      intervals: intervalFields(),
      purchase_price: '', purchase_date: '', purchase_currency: user?.currency || 'GBP',
      name: '',
      make: '',
      model: '',
      year: new Date().getFullYear(),
      license_plate: '',
      vin: '',
      fuel_type: 'petrol',
      current_mileage: '',
      tank_capacity: '',
      engine_cc: '',
      vehicle_height_cm: '',
      vehicle_width_cm: '',
      vehicle_length_cm: '',
      vehicle_weight_kg: '',
    }
  })
  
  const intervals = watch('intervals')
  const unitLocked = hasDistances(intervals) || Boolean(createdVehicle.current &&
    (createdVehicle.current.current_mileage || Object.values(createdVehicle.current.maintenance_intervals ?? {})
      .some(value => typeof value === 'number')))

  const handlePhotoSelect = (e) => {
    const file = e.target.files[0]
    if (file) {
      setPhotoFile(file)
      const reader = new FileReader()
      reader.onloadend = () => {
        setPhotoPreview(reader.result)
      }
      reader.readAsDataURL(file)
    }
  }
  
  const markSaved = useUnsavedChanges(isDirty || photoFile || distanceUnit !== 'km')

  const onSubmit = async ({ intervals, ...data }) => {
    if (isSubmitting) return   // guard against rapid double-click before React re-render
    setIsSubmitting(true)
    setError('')
    
    try {
      const payload = {
        ...data,
        purchase_price: data.purchase_price === '' ? null : Number(data.purchase_price),
        purchase_date: data.purchase_date || null,
        year: wholeNumber(data.year),
        current_mileage: wholeNumber(data.current_mileage) ?? 0,
        tank_capacity: data.tank_capacity ? parseFloat(data.tank_capacity) : null,
        engine_cc: withoutFraction(data.engine_cc),
        vehicle_height_cm: withoutFraction(data.vehicle_height_cm),
        vehicle_width_cm: withoutFraction(data.vehicle_width_cm),
        vehicle_length_cm: withoutFraction(data.vehicle_length_cm),
        vehicle_weight_kg: withoutFraction(data.vehicle_weight_kg),
        distance_unit: distanceUnit,
      }
      // A retry after a failed photo is an update of the created vehicle.
      // Explicitly clear any intervals saved by the first request on reset.
      const overrides = intervalOverrides(intervals)
      if (overrides || createdVehicle.current?.maintenance_intervals) {
        payload.maintenance_intervals = overrides
      }
      const response = createdVehicle.current
        ? await vehicleApi.update(createdVehicle.current.id, payload, mutation.options())
        : await vehicleApi.create(payload, mutation.options())
      const savedVehicle = response.data.vehicle || response.data
      createdVehicle.current = savedVehicle
      if (savedVehicle.revision) mutation.capture(savedVehicle)

      // Upload photo if selected
      if (photoFile && savedVehicle.id) {
        await vehicleApi.uploadPhoto(savedVehicle.id, photoFile)
      }
      
      if (!markSaved()) return
      navigate(`/vehicles/${savedVehicle.id}${overrides ? '/health' : ''}`)
    } catch (err) {
      if (isOfflineWriteError(err)) {
        announceOfflineSaved(t)
        if (photoFile) {
          setError(t('unsavedChanges.fileNotSaved'))
          return
        }
        if (!markSaved()) return
        navigate('/vehicles')
        return
      }
      // Prefer the server's message_key so the reason is shown in the user's
      // language (e.g. a duplicate VIN); fall back to its English text.
      const data = err.response?.data
      setError(data?.code === 'REVISION_CONFLICT' ? t('maintenance.conflict')
        : (data?.message_key && t(data.message_key)) || data?.error || t('vehicles.addFailed'))
      focusRefusedHiddenField(data?.field)
    } finally {
      setIsSubmitting(false)
    }
  }

  // react-hook-form focuses the first invalid field right after this callback,
  // so a collapsed section holding that field must open here.
  const openMoreDetailsOnHiddenError = (fieldErrors) => {
    if (fieldErrors.intervals) setShowIntervals(true)
    const hasHiddenError = fieldErrors.intervals ||
      Object.values(fieldErrors).some(fieldError => moreDetailsRef.current.contains(fieldError.ref))
    if (!hasHiddenError) return
    moreDetailsRef.current.open = true
  }
  const focusRefusedHiddenField = (fieldName) => {
    const refusedControl = fieldName && moreDetailsRef.current?.querySelector(`[name="${fieldName}"]`)
    if (!refusedControl) return
    moreDetailsRef.current.open = true
    refusedControl.focus()
  }
  const submitVehicle = handleSubmit(onSubmit, openMoreDetailsOnHiddenError)

  const fuelTypes = [
    { value: 'petrol', label: t('fuel.petrol') },
    { value: 'diesel', label: t('fuel.diesel') },
    { value: 'lpg', label: t('fuel.lpg') },
    { value: 'electric', label: t('fuel.electric') },
    { value: 'hybrid', label: t('fuel.hybrid') },
    { value: 'plugin_hybrid', label: t('fuel.pluginHybrid') },
  ]
  
  return (
    <div className="pb-4">
      {/* Header */}
      <div className="bg-(--color-bg-card) border-b border-(--color-border) px-4 py-3 flex items-center gap-3">
        <button aria-label={t('common.close')} onClick={() => navigate(-1)} className="btn-icon">
          <span aria-hidden="true" className="material-icons-outlined icon-md">close</span>
        </button>
        <h1 className="text-base font-semibold flex-1">{t('vehicles.add')}</h1>
        <button 
          onClick={submitVehicle}
          disabled={isSubmitting}
          aria-label={t(isSubmitting ? 'common.saving' : 'common.save')}
          className="btn btn-primary btn-sm"
        >
          {isSubmitting ? (
            <span className="material-icons-outlined icon-sm animate-spin">sync</span>
          ) : (
            t('common.save')
          )}
        </button>
      </div>
      
      <form onSubmit={submitVehicle} className="p-4 space-y-4">
        {/* Edits typed while the save is on its way would be lost when the page moves on (FIX-163). */}
        <fieldset disabled={isSubmitting} className="contents space-y-4">
        {error && (
          <div role="alert" className="bg-red-500/10 border border-red-500/20 text-red-500 px-4 py-3 rounded-xl text-sm">
            {error}
          </div>
        )}
        
        {/* Basic Info */}
        <div className="card space-y-4">
          <h3 className="text-sm font-medium text-(--color-text-secondary)">{t('vehicles.basicInfo')}</h3>
          
          <div>
            <label htmlFor="name" className="block text-xs text-(--color-text-muted) mb-1">
              {t('vehicles.vehicleName')} *
            </label>
            <input
              id="name"
              type="text"
              {...register('name', { required: t('vehicles.nameRequired') })}
              className="input"
              placeholder={t('vehicles.vehicleNamePlaceholder')}
            />
            {errors.name && (
              <p className="text-xs text-red-500 mt-1">{errors.name.message}</p>
            )}
          </div>
          
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="make" className="block text-xs text-(--color-text-muted) mb-1">
                {t('vehicles.make')} *
              </label>
              <input
                id="make"
                type="text"
                {...register('make', { required: t('vehicles.makeRequired') })}
                className="input"
                placeholder={t('vehicles.makePlaceholder')}
              />
              {errors.make && (
                <p className="text-xs text-red-500 mt-1">{errors.make.message}</p>
              )}
            </div>
            
            <div>
              <label htmlFor="model" className="block text-xs text-(--color-text-muted) mb-1">
                {t('vehicles.model')} *
              </label>
              <input
                id="model"
                type="text"
                {...register('model', { required: t('vehicles.modelRequired') })}
                className="input"
                placeholder={t('vehicles.modelPlaceholder')}
              />
              {errors.model && (
                <p className="text-xs text-red-500 mt-1">{errors.model.message}</p>
              )}
            </div>
          </div>
          
          <div>
            <label htmlFor="year" className="block text-xs text-(--color-text-muted) mb-1">
              {t('vehicles.year')}
            </label>
            <input
              id="year"
              type="number" inputMode="decimal"
              {...register('year', { 
                min: { value: 1900, message: t('vehicles.invalidYear') },
                max: { value: new Date().getFullYear() + 1, message: t('vehicles.invalidYear') },
                validate: value => isWholeNumberOrBlank(value) || t('validation.wholeNumber'),
              })}
              className="input"
              placeholder="2024"
            />
            {errors.year && (
              <p className="text-xs text-red-500 mt-1">{errors.year.message}</p>
            )}
          </div>
            
          <div>
            <label htmlFor="fuel_type" className="block text-xs text-(--color-text-muted) mb-1">
              {t('vehicles.fuelType')}
            </label>
            <select id="fuel_type" {...register('fuel_type')} className="input">
              {fuelTypes.map(type => (
                <option key={type.value} value={type.value}>{type.label}</option>
              ))}
            </select>
          </div>
          
          {/* Distance Unit Toggle */}
          <div>
            <label className="block text-xs text-(--color-text-muted) mb-1">
              {t('vehicles.distanceUnit') || 'Distance Unit'}
            </label>
            <div className="flex rounded-xl overflow-hidden border border-(--color-border)">
              {['km', 'miles'].map(unit => (
                <button
                  key={unit}
                  type="button"
                  onClick={() => setDistanceUnit(unit)}
                  disabled={unitLocked}
                  className={`flex-1 py-2 text-sm font-medium transition-colors ${
                    distanceUnit === unit
                      ? 'bg-(--color-accent) text-white'
                      : 'bg-(--color-bg-tertiary) text-(--color-text-secondary) hover:bg-(--color-bg-elevated)'
                  }`}
                >
                  {unit === 'km' ? (t('vehicles.kilometres') || 'Kilometres') : (t('vehicles.miles') || 'Miles')}
                </button>
              ))}
            </div>
            {unitLocked && <p className="text-xs text-(--color-text-muted) mt-2">{t('vehicles.distanceUnitLocked')}</p>}
          </div>

          <div>
            <label htmlFor="current_mileage" className="block text-xs text-(--color-text-muted) mb-1">
              {t('vehicles.currentMileage')} ({distanceUnit === 'miles' ? (t('vehicles.miles') || 'miles') : 'km'})
            </label>
            <input
              id="current_mileage"
              type="number" inputMode="decimal"
              {...register('current_mileage', {
                min: 0, validate: value => isWholeNumberOrBlank(value) || t('validation.wholeNumber'),
              })}
              className="input"
              placeholder="0"
            />
            {errors.current_mileage?.message && (
              <p className="text-xs text-red-500 mt-1">{errors.current_mileage.message}</p>
            )}
          </div>
        </div>
        
        <details ref={moreDetailsRef}>
          <summary className="min-h-11 py-3 px-1 cursor-pointer rounded-sm
            focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--color-text-primary)">
            <span className="text-sm font-medium text-(--color-text-secondary)">{t('vehicles.moreDetails')}</span>
            <span className="block text-xs text-(--color-text-secondary)">{t('vehicles.moreDetailsHint')}</span>
          </summary>
          <div className="space-y-4 mt-2">
            {/* Photo Upload */}
            <div className="card flex flex-col items-center py-6">
              {/* Hidden file inputs */}
              <input
                type="file"
                ref={fileInputRef}
                accept="image/*"
                onChange={handlePhotoSelect}
                className="hidden"
              />
              <input
                type="file"
                ref={cameraInputRef}
                accept="image/*"
                capture="environment"
                onChange={handlePhotoSelect}
                className="hidden"
              />
          
              {photoPreview ? (
                <div className="relative">
                  <img
                    src={photoPreview}
                    alt="Vehicle preview"
                    className="w-32 h-32 rounded-2xl object-cover"
                  />
                  <button
                    aria-label={t('vehicles.removePhoto')}
                    type="button"
                    onClick={() => {
                      setPhotoPreview(null)
                      setPhotoFile(null)
                      if (fileInputRef.current) fileInputRef.current.value = ''
                      if (cameraInputRef.current) cameraInputRef.current.value = ''
                    }}
                    className="absolute -top-2 -right-2 w-6 h-6 rounded-full bg-red-500 text-white flex items-center justify-center"
                  >
                    <span aria-hidden="true" className="material-icons-outlined text-sm">close</span>
                  </button>
                </div>
              ) : (
                <div className="w-24 h-24 rounded-2xl bg-(--color-bg-tertiary) flex items-center justify-center mb-3">
                  <span className="material-icons-outlined icon-xl text-(--color-text-muted)">
                    directions_car
                  </span>
                </div>
              )}
          
              {/* Photo action buttons */}
              <div className="flex gap-2 mt-3">
                <button 
                  type="button" 
                  className="btn btn-ghost btn-sm flex items-center gap-1"
                  onClick={() => cameraInputRef.current?.click()}
                >
                  <span className="material-icons-outlined icon-sm">photo_camera</span>
                  {t('vehicles.camera')}
                </button>
                <button 
                  type="button" 
                  className="btn btn-ghost btn-sm flex items-center gap-1"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <span className="material-icons-outlined icon-sm">photo_library</span>
                  {t('vehicles.gallery')}
                </button>
              </div>
            </div>

            <div className="card">
              <label htmlFor="license_plate" className="block text-xs text-(--color-text-muted) mb-1">
                {t('vehicles.licensePlate')}
              </label>
              <input
                id="license_plate"
                type="text"
                {...register('license_plate')}
                className="input uppercase"
                placeholder={t('vehicles.licensePlatePlaceholder')}
              />
            </div>

            {/* Technical */}
            <div className="card space-y-4">
              <h3 className="text-sm font-medium text-(--color-text-secondary)">{t('vehicles.technical')}</h3>
          
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="tank_capacity" className="block text-xs text-(--color-text-muted) mb-1">
                    {t('vehicles.tankCapacity')}
                  </label>
                  <input
                    id="tank_capacity"
                    type="number" inputMode="decimal"
                    step="0.1"
                    {...register('tank_capacity', { min: 0 })}
                    className="input"
                    placeholder="50"
                  />
                </div>
            
                <div>
                  <label htmlFor="engine_cc" className="block text-xs text-(--color-text-muted) mb-1">
                    {t('vehicles.engineSize')}
                  </label>
                  <input
                    id="engine_cc"
                    type="number" inputMode="decimal"
                    {...register('engine_cc', { min: 0 })}
                    className="input"
                    placeholder={t('vehicles.engineSizePlaceholder')}
                  />
                </div>
              </div>

              <div>
                <label htmlFor="vin" className="block text-xs text-(--color-text-muted) mb-1">
                  {t('vehicles.vinOptional')}
                </label>
                <input
                  id="vin"
                  type="text"
                  {...register('vin')}
                  className="input uppercase"
                  placeholder={t('vehicles.vinPlaceholder')}
                  maxLength={17}
                />
              </div>
            </div>

            <div className="card grid grid-cols-2 gap-3">
              <div><label htmlFor="purchase_price" className="block text-xs mb-1">{t('vehicles.purchasePrice')} ({currency.symbol})</label>
                <input id="purchase_price" type="number" step="0.01" {...register('purchase_price', { min: 0 })} className="input" /></div>
              <div><label htmlFor="purchase_date" className="block text-xs mb-1">{t('vehicles.purchaseDate')}</label>
                <input id="purchase_date" type="date" {...register('purchase_date')} className="input" /></div>
            </div>
            <MaintenanceIntervals creating distanceUnit={distanceUnit} intervals={intervals}
              showIntervals={showIntervals} setShowIntervals={setShowIntervals}
              register={register} setValue={setValue} errors={errors} dirty={dirtyFields.intervals}
              templateApplied={templateApplied} setTemplateApplied={setTemplateApplied} />
            {/* Dimensions (Collapsible) */}
            <div className="card">
              <button
                type="button"
                onClick={() => setShowDimensions(!showDimensions)}
                className="w-full flex items-center justify-between py-1"
              >
                <h3 className="text-sm font-medium text-(--color-text-secondary)">
                  {t('vehicles.dimensionsOptional')}
                </h3>
                <span className={`material-icons-outlined icon-sm text-(--color-text-muted) transition-transform ${showDimensions ? 'rotate-180' : ''}`}>
                  expand_more
                </span>
              </button>
          
              {showDimensions && (
                <div className="space-y-4 mt-4 pt-4 border-t border-(--color-border)">
                  <p className="text-xs text-(--color-text-muted)">
                    {t('vehicles.dimensionsHelp')}
                  </p>
              
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label htmlFor="vehicle_height_cm" className="block text-xs text-(--color-text-muted) mb-1">
                        {t('vehicles.height')}
                      </label>
                      <input
                        id="vehicle_height_cm"
                        type="number" inputMode="decimal"
                        {...register('vehicle_height_cm', { min: 0 })}
                        className="input"
                        placeholder={t('vehicles.heightPlaceholder')}
                      />
                    </div>
                
                    <div>
                      <label htmlFor="vehicle_width_cm" className="block text-xs text-(--color-text-muted) mb-1">
                        {t('vehicles.width')}
                      </label>
                      <input
                        id="vehicle_width_cm"
                        type="number" inputMode="decimal"
                        {...register('vehicle_width_cm', { min: 0 })}
                        className="input"
                        placeholder={t('vehicles.widthPlaceholder')}
                      />
                    </div>

                    <div>
                      <label htmlFor="vehicle_length_cm" className="block text-xs text-(--color-text-muted) mb-1">
                        {t('vehicles.length') || 'Length (cm)'}
                      </label>
                      <input
                        id="vehicle_length_cm"
                        type="number" inputMode="decimal"
                        {...register('vehicle_length_cm', { min: 0 })}
                        className="input"
                        placeholder={t('vehicles.lengthPlaceholder') || 'e.g., 430'}
                      />
                    </div>

                    <div>
                      <label htmlFor="vehicle_weight_kg" className="block text-xs text-(--color-text-muted) mb-1">
                        {t('vehicles.weight')}
                      </label>
                      <input
                        id="vehicle_weight_kg"
                        type="number" inputMode="decimal"
                        {...register('vehicle_weight_kg', { min: 0 })}
                        className="input"
                        placeholder={t('vehicles.weightPlaceholder')}
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        </details>
        </fieldset>
      </form>
    </div>
  )
}
