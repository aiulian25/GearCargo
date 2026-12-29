import { useTranslation } from '../../contexts/LanguageContext'

const chargeHints = {
  amount: 'csv.checkCost',
  cost_basis: 'csv.checkCost',
  currency: 'csv.checkLocation',
  location_type: 'csv.checkLocation',
  energy_basis: 'csv.checkBasis',
  measurement_point: 'csv.checkBasis',
  distance_unit: 'csv.checkDistance',
  electric_odometer: 'csv.checkDistance',
}

// Reviewable legacy fuel records may be kept. Invalid rows are excluded.
// Keep both messages visible during preview and after the import.
export default function ImportRowIssues({ data }) {
  const { t } = useTranslation()
  const reviews = data.reviews || []
  const errors = data.errors || []
  const reason = issue => {
    if (issue.message_key === 'csv.reviewCharging' && Object.hasOwn(chargeHints, issue.field)) {
      return t(chargeHints[issue.field])
    }
    return issue.message_key ? t(issue.message_key) : issue.error
  }
  return <>
    {data.review_count > 0 && <div className="text-sm text-(--color-text-secondary) space-y-1">
      <p>{t(reviews[0]?.message_key === 'csv.reviewCoverage' ? 'csv.reviewCoverage' : 'csv.reviewElectric')}</p>
      {reviews.length > 0 && <p>{t('csv.reviewRows', { rows: reviews.map(issue => issue.row).join(', ') })}</p>}
    </div>}
    {errors.length > 0 && <ul className="list-disc pl-5 text-sm space-y-2 max-h-64 overflow-auto wrap-anywhere">
      {errors.map(issue => <li key={issue.row}>
        {t('backup.importReview.row')} {issue.row}{issue.field && <> · <code>{issue.field}</code></>} · {' '}
        {reason(issue)}
      </li>)}
    </ul>}
  </>
}
