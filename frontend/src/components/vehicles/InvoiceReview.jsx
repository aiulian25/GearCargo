import { useTranslation } from '../../contexts/LanguageContext'

const copy = {
  service: { help: 'receiptReview.serviceHelp', confirm: 'receiptReview.confirmService' },
  repair: { help: 'receiptReview.repairHelp', confirm: 'receiptReview.confirmRepair' },
  parking: { help: 'receiptReview.parkingHelp', confirm: 'receiptReview.confirmParking' },
  tax: { help: 'receiptReview.taxHelp', confirm: 'receiptReview.confirmTax' },
  insurance: { help: 'receiptReview.insuranceHelp', confirm: 'receiptReview.confirmInsurance' },
  consumable: { help: 'receiptReview.consumableHelp', confirm: 'receiptReview.confirmConsumable' },
}

export function InvoiceSource({ prefill }) {
  const { t, language } = useTranslation()
  const insurance = prefill.receipt.kind === 'insurance'
  const amount = Number(insurance ? prefill.premium : prefill.amount).toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  return (
    <div className="card space-y-1 text-sm">
      <p className="font-semibold">{t(insurance ? 'receiptReview.insuranceSource' : 'receiptReview.source')} · {amount} {prefill.currency}</p>
      <p>{t(insurance ? 'receiptReview.insuranceAttached' : 'receiptReview.attached')}</p>
      <p>{t(copy[prefill.receipt.kind].help)}</p>
    </div>
  )
}

export function InvoiceConfirmation({ kind, review, error, busy, spinner }) {
  const { t } = useTranslation()
  return (
    <div className="card space-y-3">
      <label htmlFor="confirm_receipt" className="flex min-h-11 items-center gap-3 text-sm cursor-pointer">
        <input id="confirm_receipt" type="checkbox" checked={review.confirmed} className="w-5 h-5 shrink-0"
          onChange={event => review.setConfirmed(event.target.checked)} />
        {t(copy[kind].confirm)}
      </label>
      {error && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn btn-secondary flex-1 min-h-11" onClick={review.close}>
          {t('common.cancel')}
        </button>
        <button type="submit" className="btn btn-primary flex-1 min-h-11" disabled={!review.confirmed || busy}>
          {busy ? spinner : t('common.save')}
        </button>
      </div>
    </div>
  )
}
