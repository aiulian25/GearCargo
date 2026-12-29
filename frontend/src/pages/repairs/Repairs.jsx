import { repairApi } from '../../services/api'
import { useTranslation } from '../../contexts/LanguageContext'
import FleetLog from '../../components/fleet/FleetLog'
import { WorkshopRow } from '../../components/fleet/FleetLogRow'

const REPAIR_ICONS = {
  engine: 'settings',
  transmission: 'sync_alt',
  brakes: 'do_not_disturb_on',
  suspension: 'height',
  electrical: 'electrical_services',
  exhaust: 'air',
  cooling: 'ac_unit',
  ac_heating: 'thermostat',
  steering: 'gesture',
  body: 'directions_car',
  interior: 'event_seat',
  tires_wheels: 'tire_repair',
  clutch: 'swap_vert',
  drivetrain: 'settings_input_component',
  windshield: 'crop_landscape',
  lights: 'lightbulb',
  oil_change: 'water_drop',
  filters: 'filter_alt',
  battery: 'battery_full',
  turbo: 'speed',
  timing_belt: 'rotate_right',
  differential: 'compare_arrows',
}
const DEFAULT_ICON = 'handyman'
const TONE = { background: 'bg-red-500/10', text: 'text-red-500' }

const loadPage = (vehicleId, page) => repairApi.getAll(vehicleId, page)

export default function Repairs() {
  const { t } = useTranslation()
  return (
    <FleetLog
      kind="repair"
      title={t('fleetLog.repairTitle')}
      addPath="/repairs/add"
      loadPage={loadPage}
      empty={{ icon: 'handyman', title: t('empty.repairsTitle'), description: t('empty.repairsDesc'), actionLabel: t('empty.repairsCta') }}
      renderRow={(entry, context) => (
        <WorkshopRow entry={entry} {...context} tone={TONE} title={entry.description || entry.title}
          icon={REPAIR_ICONS[entry.repair_type] || DEFAULT_ICON} />
      )}
    />
  )
}
