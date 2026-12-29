import { serviceApi } from '../../services/api'
import { useTranslation } from '../../contexts/LanguageContext'
import FleetLog from '../../components/fleet/FleetLog'
import { WorkshopRow } from '../../components/fleet/FleetLogRow'

const SERVICE_ICONS = {
  oil_change: 'oil_barrel',
  tire_rotation: 'tire_repair',
  brake_service: 'do_not_disturb_on',
  air_filter: 'air',
  full_service: 'build',
  inspection: 'fact_check',
}
const DEFAULT_ICON = 'build'
const TONE = { background: 'bg-blue-500/10', text: 'text-blue-500' }

const readable = type => type.replace(/_/g, ' ')
const loadPage = (vehicleId, page) => serviceApi.getAll(vehicleId, page)

function serviceTitle(entry) {
  if (entry.service_types?.length > 0) return entry.service_types.map(readable).join(', ')
  return entry.title || entry.description || (entry.service_type ? readable(entry.service_type) : '')
}

export default function Services() {
  const { t } = useTranslation()
  return (
    <FleetLog
      kind="service"
      title={t('fleetLog.serviceTitle')}
      addPath="/services/add"
      loadPage={loadPage}
      empty={{ icon: 'build', title: t('empty.servicesTitle'), description: t('empty.servicesDesc'), actionLabel: t('empty.servicesCta') }}
      renderRow={(entry, context) => (
        <WorkshopRow entry={entry} {...context} tone={TONE} title={serviceTitle(entry)}
          icon={SERVICE_ICONS[entry.service_type] || DEFAULT_ICON} />
      )}
    />
  )
}
