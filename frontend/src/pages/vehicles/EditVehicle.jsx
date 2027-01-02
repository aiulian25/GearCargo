import { isOfflineWriteError, announceOfflineSaved } from '../../utils/offlineWrite'
import { useUnsavedChanges } from '../../hooks/useUnsavedChanges'
import { useMutationIntent } from '../../hooks/useMutationIntent'
import { useState, useRef, useEffect } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useForm } from 'react-hook-form'
import { vehicleApi } from '../../services/api'
import { useLanguage, useCurrency } from '../../contexts/LanguageContext'
import VehiclePhoto from '../../components/vehicles/VehiclePhoto'
import MaintenanceIntervals from '../../components/vehicles/MaintenanceIntervals'
import { hasDistances, intervalFields, intervalOverrides } from '../../utils/maintenanceIntervals'
import { isWholeNumberOrBlank, wholeNumber, withoutFraction } from '../../utils/wholeNumber'

export default function EditVehicle() {
  const { id } = useParams()
  // A selected file and its preview belong only to the vehicle being edited.
  return <EditVehicleForm key={id} id={id} />
}

function EditVehicleForm({ id }) {
  const mutation = useMutationIntent()
  const navigate = useNavigate()
  const { t } = useLanguage()
  const { symbolFor } = useCurrency()
  const [isLoading, setIsLoading] = useState(true)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [storedVehicle, setStoredVehicle] = useState(null)
  const [photoPreview, setPhotoPreview] = useState(null)
  const [photoFile, setPhotoFile] = useState(null)
  const [photoChanged, setPhotoChanged] = useState(false)
  const [showDimensions, setShowDimensions] = useState(false)
  const [showIntervals, setShowIntervals] = useState(false)
  const [templateApplied, setTemplateApplied] = useState(false)
  const [distanceUnit, setDistanceUnit] = useState('km')
  const initialDistanceUnit = useRef('km')
  const [distanceUnitLocked, setDistanceUnitLocked] = useState(false)
  const fileInputRef = useRef(null)
  const cameraInputRef = useRef(null)
  
  const { register, handleSubmit, formState: { errors, isDirty, dirtyFields }, reset, watch, setValue } = useForm()
  const intervals = watch('intervals')
  const supportsExclusions = storedVehicle?.maintenance_template_version === 1
  const unitLocked = distanceUnitLocked || hasDistances(intervals)

  // Changing the display language must not replace a draft or capture a
  // newer revision than the one the user actually started editing.
  useEffect(() => {
    let active = true
    const fetchVehicle = async () => {
      try {
        const response = await vehicleApi.getById(id)
        if (!active) return
        const vehicle = response.data
        mutation.capture(vehicle)
        
        // Reset form with existing values
        reset({
          name: vehicle.name || '',
          make: vehicle.make || '',
          model: vehicle.model || '',
          year: vehicle.year ?? '',
          license_plate: vehicle.license_plate || '',
          vin: vehicle.vin || '',
          fuel_type: vehicle.fuel_type || 'petrol',
          current_mileage: vehicle.current_mileage || '',
          tank_capacity: vehicle.tank_capacity || '',
          engine_cc: vehicle.engine_cc || '',
          vehicle_height_cm: vehicle.vehicle_height_cm || '',
          vehicle_width_cm: vehicle.vehicle_width_cm || '',
          vehicle_length_cm: vehicle.vehicle_length_cm || '',
          vehicle_weight_kg: vehicle.vehicle_weight_kg || '',
          drivetrain: vehicle.drivetrain || '',
          purchase_date: vehicle.purchase_date ? vehicle.purchase_date.split('T')[0] : '',
          purchase_price: vehicle.purchase_price ?? '',
          purchase_currency: vehicle.purchase_currency || '',
          intervals: intervalFields(vehicle.maintenance_intervals),
        })
        
        setDistanceUnitLocked(Boolean(vehicle.distance_unit_locked))
        // Set distance unit from vehicle data
        initialDistanceUnit.current = ['mi', 'miles'].includes(vehicle.distance_unit)
          ? 'miles' : vehicle.distance_unit === 'km' ? 'km' : null
        setDistanceUnit(initialDistanceUnit.current)
        
        setStoredVehicle(vehicle)
        
        // Show dimensions section if any dimension is set
        if (vehicle.vehicle_height_cm || vehicle.vehicle_width_cm || vehicle.vehicle_weight_kg) {
          setShowDimensions(true)
        }

        // Show intervals section if any override is set (F31)
        if (vehicle.maintenance_intervals && Object.keys(vehicle.maintenance_intervals).length > 0) {
          setShowIntervals(true)
        }
      } catch (err) {
        if (!active) return
        console.error('Failed to load vehicle:', err)
      } finally {
        if (active) setIsLoading(false)
      }
    }
    
    fetchVehicle()
    return () => { active = false }
  }, [id, reset, mutation])
  
  // Cancel a previous read if a second file is selected, removed or discarded.
  useEffect(() => {
    if (!photoFile) return
    const reader = new FileReader()
    reader.onload = () => setPhotoPreview(reader.result)
    reader.readAsDataURL(photoFile)
    return () => {
      reader.onload = null
      reader.abort()
    }
  }, [photoFile])

  const handlePhotoSelect = (e) => {
    const file = e.target.files[0]
    if (file && file !== photoFile) {
      setPhotoPreview(null)
      setPhotoFile(file)
      setPhotoChanged(true)
    }
  }

  const hasStoredPhoto = Boolean(storedVehicle?.photo_url || storedVehicle?.photo)
  const handleRemovePhoto = () => {
    setPhotoPreview(null)
    setPhotoFile(null)
    setPhotoChanged(hasStoredPhoto)
    if (fileInputRef.current) fileInputRef.current.value = ''
    if (cameraInputRef.current) cameraInputRef.current.value = ''
  }
  
  const markSaved = useUnsavedChanges(isDirty || photoChanged || distanceUnit !== initialDistanceUnit.current)

  const onSubmit = async ({ intervals, ...data }) => {
    if (isSubmitting || !storedVehicle) return
    setIsSubmitting(true)
    setError('')
    
    try {
      const payload = {
        ...data,
        year: wholeNumber(data.year),
        current_mileage: wholeNumber(data.current_mileage) ?? 0,
        tank_capacity: data.tank_capacity ? parseFloat(data.tank_capacity) : null,
        engine_cc: withoutFraction(data.engine_cc),
        vehicle_height_cm: withoutFraction(data.vehicle_height_cm),
        vehicle_width_cm: withoutFraction(data.vehicle_width_cm),
        vehicle_length_cm: withoutFraction(data.vehicle_length_cm),
        vehicle_weight_kg: withoutFraction(data.vehicle_weight_kg),
        drivetrain: data.drivetrain || null,
        purchase_date: data.purchase_date || null,
        purchase_currency: data.purchase_currency || null,
        purchase_price: data.purchase_price !== '' && data.purchase_price != null
          ? parseFloat(data.purchase_price) : null,
        ...(distanceUnit && { distance_unit: distanceUnit }),
      }
      // Unrelated edits must leave the stored map intact, including exclusions.
      const overrides = intervalOverrides(intervals)
      if (dirtyFields.intervals && !storedVehicle.archived) {
        payload.maintenance_intervals = overrides
      }
      // The stored code travels only with a new price: a code that new input may no
      // longer use must not block unrelated edits.
      if (!dirtyFields.purchase_price) delete payload.purchase_currency
      const response = await vehicleApi.update(id, payload, mutation.options())

      // Keep the acknowledged revision for edits/retries after a photo failure.
      if (response.data?.vehicle?.revision) {
        mutation.capture(response.data.vehicle)
        // If the photo fails, compare further changes with the acknowledged
        // intervals, including a reset back to the original form values.
        if (photoChanged && dirtyFields.intervals) {
          reset({ ...data, intervals })
          if (hasDistances(intervals)) setDistanceUnitLocked(true)
        }
      }

      // Handle photo changes
      if (photoChanged) {
        if (photoFile) {
          // Upload new photo
          await vehicleApi.uploadPhoto(id, photoFile)
        } else {
          // Delete photo if removed
          await vehicleApi.deletePhoto(id)
        }
      }
      
      if (!markSaved()) return
      navigate(`/vehicles/${id}${templateApplied && overrides ? '/health' : ''}`)
    } catch (err) {
      if (isOfflineWriteError(err)) {
        announceOfflineSaved(t)
        if (photoChanged) {
          setError(t('unsavedChanges.fileNotSaved'))
          return
        }
        if (!markSaved()) return
        navigate(`/vehicles/${id}`)
        return
      }
      // Prefer the server's message_key so the reason is shown in the user's
      // language (e.g. a duplicate VIN); fall back to its English text.
      const data = err.response?.data
      setError(data?.code === 'REVISION_CONFLICT' ? t('maintenance.conflict')
        : (data?.message_key && t(data.message_key)) || data?.error || t('vehicles.updateFailed'))
    } finally {
      setIsSubmitting(false)
    }
  }
  
  const submit = handleSubmit(onSubmit, errors => {
    if (errors.intervals) setShowIntervals(true)
  })
  const fuelTypes = [
    { value: 'petrol', label: t('fuel.petrol') },
    { value: 'diesel', label: t('fuel.diesel') },
    { value: 'lpg', label: t('fuel.lpg') },
    { value: 'electric', label: t('fuel.electric') },
    { value: 'hybrid', label: t('fuel.hybrid') },
    { value: 'plugin_hybrid', label: t('fuel.pluginHybrid') },
  ]
  
  if (isLoading) {
    return (
      <div className="pb-4">
        <div className="bg-(--color-bg-card) border-b border-(--color-border) px-4 py-3 flex items-center gap-3">
          <button type="button" onClick={() => navigate(-1)} aria-label={t('common.close')}
            className="btn-icon min-w-11 min-h-11 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--color-text-primary)">
            <span aria-hidden="true" className="material-icons-outlined icon-md">close</span>
          </button>
          <h1 className="text-base font-semibold flex-1">{t('vehicles.edit')}</h1>
        </div>
        <div className="p-4 space-y-4">
          <div className="card flex flex-col items-center py-6">
            <div className="skeleton w-32 h-32 rounded-2xl" />
          </div>
          <div className="card space-y-4">
            <div className="skeleton h-4 w-24 rounded-sm" />
            <div className="skeleton h-10 rounded-xl" />
            <div className="grid grid-cols-2 gap-3">
              <div className="skeleton h-10 rounded-xl" />
              <div className="skeleton h-10 rounded-xl" />
            </div>
          </div>
        </div>
      </div>
    )
  }
  
  const emptyPhoto = (
    <div className="w-full h-full rounded-2xl bg-(--color-bg-tertiary) flex items-center justify-center">
      <span aria-hidden="true" className="material-icons-outlined icon-xl text-(--color-text-muted)">
        directions_car
      </span>
    </div>
  )

  return (
    <div className="pb-4">
      {/* Header */}
      <div className="bg-(--color-bg-card) border-b border-(--color-border) px-4 py-3 flex items-center gap-3">
        <button type="button" onClick={() => navigate(-1)} aria-label={t('common.close')}
          className="btn-icon min-w-11 min-h-11 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--color-text-primary)">
          <span aria-hidden="true" className="material-icons-outlined icon-md">close</span>
        </button>
        <h1 className="text-base font-semibold flex-1">{t('vehicles.edit')}</h1>
        <button 
          onClick={submit}
          aria-label={t(isSubmitting ? 'common.saving' : 'common.save')}
          disabled={isSubmitting || !storedVehicle}
          className="btn btn-primary btn-sm"
        >
          {isSubmitting ? (
            <span aria-hidden="true" className="material-icons-outlined icon-sm animate-spin">sync</span>
          ) : (
            t('common.save')
          )}
        </button>
      </div>
      
      <form onSubmit={submit} className="p-4 space-y-4">
        {/* Edits typed while the save is on its way would be lost when the page moves on (FIX-163). */}
        <fieldset disabled={isSubmitting} className="contents space-y-4">
        {(!storedVehicle || error) && (
          <div role="alert" className="bg-red-500/10 border border-red-500/20 text-red-500 px-4 py-3 rounded-xl text-sm">
            {storedVehicle ? error : t('vehicles.loadFailed')}
          </div>
        )}
        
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
          
          <div className="relative w-32 h-32">
            {storedVehicle && !photoChanged ? (
              <VehiclePhoto vehicle={storedVehicle} size={128} priority fallback={emptyPhoto}
                className="w-full h-full rounded-2xl object-cover" />
            ) : photoPreview ? (
              <img src={photoPreview} alt={storedVehicle?.name || ''} className="w-full h-full rounded-2xl object-cover" />
            ) : emptyPhoto}
            {(photoChanged ? photoFile : hasStoredPhoto) && (
              <button
                type="button"
                onClick={handleRemovePhoto}
                aria-label={t('vehicles.removePhoto')}
                className="absolute -top-2 -right-2 w-11 h-11 rounded-full bg-red-700 text-white flex items-center justify-center focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--color-text-primary)"
              >
                <span aria-hidden="true" className="material-icons-outlined text-sm">close</span>
              </button>
            )}
          </div>
          
          {/* Photo action buttons */}
          <div className="flex gap-2 mt-3">
            <button 
              type="button" 
              className="btn btn-ghost btn-sm flex items-center gap-1"
              onClick={() => cameraInputRef.current?.click()}
            >
              <span aria-hidden="true" className="material-icons-outlined icon-sm">photo_camera</span>
              {t('vehicles.camera')}
            </button>
            <button 
              type="button" 
              className="btn btn-ghost btn-sm flex items-center gap-1"
              onClick={() => fileInputRef.current?.click()}
            >
              <span aria-hidden="true" className="material-icons-outlined icon-sm">photo_library</span>
              {t('vehicles.gallery')}
            </button>
          </div>
        </div>
        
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
          
          <div className="grid grid-cols-2 gap-3">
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
              {errors.year?.message && (
                <p className="text-xs text-red-500 mt-1">{errors.year.message}</p>
              )}
            </div>
            
            <div>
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
          </div>
        </div>
        
        {/* Technical */}
        <div className="card space-y-4">
          <h3 className="text-sm font-medium text-(--color-text-secondary)">{t('vehicles.technical')}</h3>
          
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
                  aria-disabled={unitLocked}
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

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="current_mileage" className="block text-xs text-(--color-text-muted) mb-1">
                {t('vehicles.currentMileage')} ({distanceUnit ? (distanceUnit === 'miles' ? (t('vehicles.miles') || 'miles') : 'km') : t('units.unknown')})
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

          <div>
            <label htmlFor="drivetrain" className="block text-xs text-(--color-text-muted) mb-1">
              {t('vehicles.drivetrain') || 'Drivetrain'}
            </label>
            <select id="drivetrain" {...register('drivetrain')} className="input">
              <option value="">{t('vehicles.selectDrivetrain') || 'Select drivetrain'}</option>
              <option value="fwd">{t('vehicles.drivetrainFwd') || 'Front-wheel drive (FWD)'}</option>
              <option value="rwd">{t('vehicles.drivetrainRwd') || 'Rear-wheel drive (RWD)'}</option>
              <option value="awd">{t('vehicles.drivetrainAwd') || 'All-wheel drive (AWD)'}</option>
            </select>
          </div>

          {/* Purchase info (F23) — stored at create, now visible and editable */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="purchase_date" className="block text-xs text-(--color-text-muted) mb-1">
                {t('vehicles.purchaseDate') || 'Purchase date'}
              </label>
              <input
                id="purchase_date"
                type="date"
                {...register('purchase_date')}
                className="input"
              />
            </div>

            <div>
              <label htmlFor="purchase_price" className="block text-xs text-(--color-text-muted) mb-1">
                {t('vehicles.purchasePrice') || 'Purchase price'} ({symbolFor(watch('purchase_currency'))})
              </label>
              <input
                id="purchase_price"
                type="number" inputMode="decimal"
                step="0.01"
                {...register('purchase_price', { min: 0 })}
                className="input"
                placeholder="0.00"
              />
            </div>
          </div>
        </div>
        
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
            <span aria-hidden="true" className={`material-icons-outlined icon-sm text-(--color-text-muted) transition-transform ${showDimensions ? 'rotate-180' : ''}`}>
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

        <MaintenanceIntervals distanceUnit={distanceUnit} intervals={intervals}
          showIntervals={showIntervals} setShowIntervals={setShowIntervals}
          register={register} setValue={setValue} errors={errors} dirty={dirtyFields.intervals}
          templateApplied={templateApplied} setTemplateApplied={setTemplateApplied}
          supportsExclusions={supportsExclusions} archived={storedVehicle?.archived} />
        </fieldset>
      </form>
    </div>
  )
}
