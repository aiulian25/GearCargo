import { useState, useEffect } from 'react'
import { Link } from 'react-router-dom'
import { vehicleApi } from '../../services/api'
import { useTranslation } from '../../contexts/LanguageContext'
import { hasVehiclePhoto } from '../../utils/vehiclePhotos'
import VehiclePhoto from '../../components/vehicles/VehiclePhoto'
import EmptyState from '../../components/ui/EmptyState'

const FLEET_LOGS = [
  { path: '/fuel', icon: 'local_gas_station', label: 'fleetLog.fuelTitle' },
  { path: '/services', icon: 'build', label: 'fleetLog.serviceTitle' },
  { path: '/repairs', icon: 'handyman', label: 'fleetLog.repairTitle' },
]

export default function Vehicles() {
  const { t } = useTranslation()
  const [vehicles, setVehicles] = useState([])
  const [isLoading, setIsLoading] = useState(true)
  // A failed read is not an empty garage: it says so and offers Retry (FIX-086).
  const [loadFailed, setLoadFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let active = true
    setIsLoading(true)
    setLoadFailed(false)
    vehicleApi.getAll()
      .then(response => { if (active) setVehicles(response.data.vehicles || []) })
      .catch(error => {
        console.error('Failed to fetch vehicles:', error)
        if (active) setLoadFailed(true)
      })
      .finally(() => { if (active) setIsLoading(false) })
    return () => { active = false }
  }, [attempt])
  
  if (isLoading) {
    return (
      <div className="p-4 space-y-3">
        {[1, 2, 3].map(i => (
          <div key={i} className="skeleton h-20 rounded-xl" />
        ))}
      </div>
    )
  }
  
  const firstPhoto = vehicles.findIndex(hasVehiclePhoto)
  return (
    <div className="p-4">
      {/* Header */}
      <div className="flex items-center justify-between mb-4">
        <h1 className="text-lg font-semibold">My Vehicles</h1>
        <Link to="/vehicles/add" className="btn btn-primary btn-sm">
          <span className="material-icons-outlined icon-sm">add</span>
          Add
        </Link>
      </div>
      
      {/* Fleet-wide histories: every vehicle's fuel, services and repairs in one list each */}
      {vehicles.length > 0 && (
        <nav aria-label={t('fleetLog.heading')} className="flex flex-wrap gap-2 mb-4">
          {FLEET_LOGS.map(log => (
            <Link key={log.path} to={log.path} className="btn btn-secondary btn-sm min-h-11">
              <span className="material-icons-outlined icon-sm" aria-hidden="true">{log.icon}</span>
              {t(log.label)}
            </Link>
          ))}
        </nav>
      )}

      {/* Vehicle List */}
      {loadFailed ? (
        <div className="card p-4">
          <p role="alert">{t('empty.vehiclesLoadError')}</p>
          <button className="btn btn-secondary mt-2" onClick={() => setAttempt(value => value + 1)}>{t('common.retry')}</button>
        </div>
      ) : vehicles.length === 0 ? (
        <EmptyState
          icon="directions_car"
          title={t('empty.vehiclesTitle') || 'No vehicles yet'}
          description={t('empty.vehiclesDesc') || 'Add your first vehicle to start tracking fuel, services and costs.'}
          actionLabel={t('empty.vehiclesCta') || 'Add your first vehicle'}
          actionTo="/vehicles/add"
        />
      ) : (
        <div className="space-y-3">
          {vehicles.map((vehicle, index) => (
            <Link 
              key={vehicle.id} 
              to={`/vehicles/${vehicle.id}`}
              className="card flex items-center gap-4 touch-manipulation"
            >
              {/* Icon/Photo */}
              <div className="w-14 h-14 rounded-xl bg-(--color-bg-tertiary) flex items-center justify-center shrink-0">
                <VehiclePhoto
                  vehicle={vehicle}
                  size={56}
                  priority={index === firstPhoto}
                  className="w-full h-full object-cover rounded-xl"
                  fallback={(
                    <span aria-hidden="true" className="material-icons-outlined icon-lg text-(--color-text-muted)">
                      directions_car
                    </span>
                  )}
                />
              </div>
              
              {/* Info */}
              <div className="flex-1 min-w-0">
                <h3 className="text-sm font-medium truncate">{vehicle.name}</h3>
                <p className="text-xs text-(--color-text-secondary)">
                  {vehicle.make} {vehicle.model}
                  {vehicle.year && ` • ${vehicle.year}`}
                </p>
                {vehicle.license_plate && (
                  <p className="text-xs text-(--color-text-muted) mt-0.5">
                    {vehicle.license_plate}
                  </p>
                )}
              </div>
              
              {/* Mileage */}
              <div className="text-right shrink-0">
                <p className="text-sm font-semibold">
                  {vehicle.current_mileage?.toLocaleString() || 0}
                </p>
                <p className="text-2xs text-(--color-text-muted)">{vehicle.distance_unit || 'km'}</p>
              </div>
              
              {/* Arrow */}
              <span className="material-icons-outlined icon-sm text-(--color-text-muted)">
                chevron_right
              </span>
            </Link>
          ))}
        </div>
      )}
    </div>
  )
}
