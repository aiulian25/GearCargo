import { useRef, useState } from 'react'
import { useTranslation } from '../contexts/LanguageContext'
import { getBoundIdentity } from '../utils/offlineIdentity'
import { sameIdentity } from '../utils/offlinePolicy'
import { parseCalendarDate } from '../utils/dateFormat'

// Reject invalid reviewed fields before a durable save can outlive the form.
const wholeNumber = value => /^\d+$/.test(value) && +value <= 2147483647
const invoiceAmount = value => /^\d{0,8}(?:\.\d{1,2})?$/.test(value) && +value >= 0

export default function useInvoiceReview(receipt, owner, navigate) {
  const { t } = useTranslation()
  const [confirmed, setConfirmed] = useState(false)
  const saving = useRef(false)
  const close = () => receipt
    ? navigate(`/vehicles/${receipt.vehicleId}/search?open=${receipt.attachmentId}`, { replace: true })
    : navigate(-1)

  const optionalNumber = (isValid, message = 'validation.invalidNumber') => ({
    validate: value => value === '' || isValid(value) || t(message),
  })
  const rules = receipt ? {
    date: { validate: value => !!parseCalendarDate(value) || t('validation.invalidDate') },
    mileage: optionalNumber(wholeNumber, 'addFuel.invalidMileage'),
    parts_cost: optionalNumber(invoiceAmount),
    labor_cost: optionalNumber(invoiceAmount),
    total_cost: { validate: value => (invoiceAmount(value) && +value > 0) || t('addFuel.invalidAmount') },
    labor_hours: optionalNumber(value => invoiceAmount(value) && +value < 1000),
    warranty_months: optionalNumber(wholeNumber),
    warranty_km: optionalNumber(wholeNumber),
  } : {}

  function beginSave() {
    if (saving.current || (receipt && (!confirmed || !sameIdentity(owner, getBoundIdentity())))) return false
    saving.current = true
    return true
  }

  return {
    rules, close, confirmed, setConfirmed, beginSave,
    unlock: () => { saving.current = false },
    onChange: event => { if (receipt && event.target.id !== 'confirm_receipt') setConfirmed(false) },
    link: receipt && { receipt_attachment_id: receipt.attachmentId, receipt_revision: receipt.revision },
  }
}
