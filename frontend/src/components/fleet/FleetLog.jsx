import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { vehicleApi } from '../../services/api'
import { useTranslation } from '../../contexts/LanguageContext'
import EmptyState from '../ui/EmptyState'
import { recordPath } from '../../utils/recordLinks'

const FIRST_PAGE = 1
const ALL_VEHICLES = 'all'
const SKELETON_ROWS = 5

// One fleet-wide history list: every vehicle or one of them, a page at a time.
// The fuel, service and repair pages give it their own reader and row.
export default function FleetLog({ kind, title, addPath, loadPage, empty, renderRow, rowPath, children }) {
  const { t } = useTranslation()
  const [searchParams] = useSearchParams()
  const linkedVehicle = searchParams.get('vehicle')
  const [vehicles, setVehicles] = useState([])
  const [selectedVehicle, setSelectedVehicle] = useState(/^[1-9]\d*$/.test(linkedVehicle || '') ? linkedVehicle : ALL_VEHICLES)
  const [entries, setEntries] = useState([])
  const [page, setPage] = useState(FIRST_PAGE)
  const [pageCount, setPageCount] = useState(FIRST_PAGE)
  const [isLoading, setIsLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  // Only the answer to the newest request may change the list.
  const newestRequest = useRef(0)

  useEffect(() => {
    vehicleApi.getAll()
      .then(response => setVehicles(response.data.vehicles || []))
      .catch(error => console.error('Failed to fetch vehicles:', error))
  }, [])

  const read = useCallback(async (vehicle, wanted) => {
    const request = ++newestRequest.current
    setIsLoading(true)
    try {
      const response = await loadPage(vehicle === ALL_VEHICLES ? null : vehicle, wanted)
      if (request !== newestRequest.current) return
      // Records removed since the page count was read can leave this page past the end. That is not
      // an empty history: go to the last page there is (FIX-172).
      const lastPage = response.data.pages || FIRST_PAGE
      if (wanted > lastPage && response.data.total > 0) {
        setPage(lastPage)
        return
      }
      setEntries(response.data.entries || [])
      setPageCount(Math.max(FIRST_PAGE, response.data.pages || FIRST_PAGE))
      setLoadFailed(false)
    } catch (error) {
      if (request !== newestRequest.current) return
      console.error(`Failed to fetch ${kind} records:`, error)
      // Rows of another vehicle or page must not stay on screen as if they were this one's.
      setEntries([])
      setLoadFailed(true)
    } finally {
      if (request === newestRequest.current) setIsLoading(false)
    }
  }, [loadPage, kind])

  useEffect(() => { read(selectedVehicle, page) }, [read, selectedVehicle, page])

  const chooseVehicle = (vehicle) => {
    setSelectedVehicle(vehicle)
    setPage(FIRST_PAGE)
  }

  const vehicleOf = entry => vehicles.find(vehicle => vehicle.id === entry.vehicle_id)
  const showVehicle = vehicles.length > 1
  const pathOf = entry => (rowPath && rowPath(entry)) || recordPath({ kind, id: entry.id, vehicleId: entry.vehicle_id })

  return (
    <div className="p-4">
      <div className="flex items-center justify-between mb-4">
        <h1 className="text-lg font-semibold">{title}</h1>
        <Link to={addPath} className="btn btn-primary btn-sm">
          <span className="material-icons-outlined icon-sm" aria-hidden="true">add</span>
          {t('common.add')}
        </Link>
      </div>

      {showVehicle && (
        <div className="mb-4">
          <select aria-label={t('common.vehicle')} value={selectedVehicle}
            onChange={event => chooseVehicle(event.target.value)} className="input">
            <option value={ALL_VEHICLES}>{t('calendar.allVehicles')}</option>
            {vehicles.map(vehicle => <option key={vehicle.id} value={vehicle.id}>{vehicle.name}</option>)}
          </select>
        </div>
      )}

      {children?.({ selectedVehicle: selectedVehicle === ALL_VEHICLES ? null : selectedVehicle, vehicles })}

      {isLoading ? (
        <div className="space-y-2" role="status">
          <span className="sr-only">{t('common.loading')}</span>
          {Array.from({ length: SKELETON_ROWS }, (_, index) => <div key={index} className="skeleton h-16 rounded-xl" />)}
        </div>
      ) : loadFailed ? (
        <div role="alert" className="card text-sm space-y-3">
          <p>{t('expensePages.loadFailed')}</p>
          <button type="button" className="btn btn-secondary btn-sm min-h-11" onClick={() => read(selectedVehicle, page)}>
            {t('expensePages.retry')}
          </button>
        </div>
      ) : entries.length === 0 ? (
        <EmptyState icon={empty.icon} title={empty.title} description={empty.description}
          actionLabel={empty.actionLabel} actionTo={addPath} />
      ) : (
        <div className="space-y-2">
          {entries.map(entry => (
            <Link key={entry.id} to={pathOf(entry)} className="card flex items-center gap-3 touch-manipulation">
              {renderRow(entry, { vehicle: vehicleOf(entry), showVehicle })}
              <span className="material-icons-outlined icon-sm text-(--color-text-muted)" aria-hidden="true">chevron_right</span>
            </Link>
          ))}
        </div>
      )}

      {pageCount > FIRST_PAGE && !loadFailed && (
        <nav aria-label={t('fleetLog.pages')} className="flex items-center justify-between gap-2 mt-4">
          <button type="button" className="btn btn-secondary btn-sm min-h-11" disabled={isLoading || page <= FIRST_PAGE}
            onClick={() => setPage(page - 1)}>
            {t('common.previous')}
          </button>
          <span className="text-xs text-(--color-text-muted)" aria-live="polite">
            {t('fleetLog.pageOf', { page, pages: pageCount })}
          </span>
          <button type="button" className="btn btn-secondary btn-sm min-h-11" disabled={isLoading || page >= pageCount}
            onClick={() => setPage(page + 1)}>
            {t('common.next')}
          </button>
        </nav>
      )}
    </div>
  )
}
