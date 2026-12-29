import { useParams } from 'react-router-dom'
import VehicleRecordForm from '../../components/vehicles/VehicleRecordForm'
import ChargingForm from '../../components/vehicles/ChargingForm'
import { chargingApi } from '../../services/chargingApi'
import { useTranslation } from '../../contexts/LanguageContext'
import { validReceiptParam } from '../../utils/receiptReview'

export default function EditCharge() {
  const { id, entryId } = useParams()
  const { t } = useTranslation()
  if (!validReceiptParam(id) || !validReceiptParam(entryId)) return <p role="alert">{t('common.failedToLoad')}</p>
  return <VehicleRecordForm key={id + '/' + entryId} editId={entryId} form={ChargingForm}
    getRecord={key => chargingApi.get(id, key)} />
}
