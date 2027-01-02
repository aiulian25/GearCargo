import { useEffect, useRef } from 'react'
import { useTranslation } from '../../contexts/LanguageContext'
import ImportRowIssues from './ImportRowIssues'

const blockedMessageKey = (preview) => {
  if (preview.statement_collision) return 'reconciliation.sourceCollision'
  if (preview.vehicle_ambiguous) return 'backup.importReview.vehicleAmbiguous'
  return 'backup.importReview.unitsBlocked'
}

export default function ImportReview({ preview, csvType, fileName, sourceLabel, chargingDisabled, busy, onApply, onCancel }) {
  const { t } = useTranslation()
  const heading = useRef(null)
  useEffect(() => { if (preview) heading.current?.focus() }, [preview])
  if (!preview) return null
  return (
    <section className="card p-4 space-y-3 border-2 border-(--color-primary)" aria-labelledby="import-review-title">
      <h3 id="import-review-title" ref={heading} tabIndex={-1} className="font-semibold">{t('backup.importReview.title')}</h3>
      {fileName && <p className="text-sm font-medium break-all">{[fileName, sourceLabel].filter(Boolean).join(' · ')}</p>}
      {csvType && <p className="text-sm font-medium">CSV · {t(`backup.csvType_${csvType}`)}</p>}
      {chargingDisabled && <p role="alert" className="text-sm">{t('csv.previewOnly')}</p>}
      <p className="text-sm">{t('backup.importReview.explanation')}</p>
      <dl className="grid grid-cols-2 gap-2 text-sm">
        {['new_records', 'exact_repeats', 'possible_duplicates', 'conflicts', 'error_count'].map(key => (
          <div key={key}><dt>{t(`backup.recordTypes.${key}`)}</dt><dd>{preview[key] || 0}</dd></div>
        ))}
        {preview.review_count > 0 && <div><dt>{t('backup.recordTypes.review_count')}</dt><dd>{preview.review_count}</dd></div>}
      </dl>
      {preview.conflicts > 0 && <p className="text-sm">{t('backup.importReview.keepHint')}</p>}
      {preview.unsupported_recurrence && <p role="status" className="text-sm font-medium">{t('backup.importReview.unsupportedRecurrence', {
        count: preview.unsupported_recurrence.count, intervals: preview.unsupported_recurrence.intervals.join(', ') })}</p>}
      {preview.policy_documents_unlinked > 0 && <p role="status" className="text-sm font-medium">{t('backup.importReview.policyDocumentsUnlinked', {
        count: preview.policy_documents_unlinked })}</p>}
      {preview.reminder_repeats_not_imported > 0 && <p role="status" className="text-sm font-medium">{t('backup.importReview.reminderRepeatsNotImported', {
        count: preview.reminder_repeats_not_imported })}</p>}
      {preview.distance_units_assumed?.length > 0 && <p role="status" className="text-sm font-medium">{t('backup.importReview.distanceUnitsAssumed', {
        units: preview.distance_units_assumed.join(', ') })}</p>}
      {preview.blocked && <p role="alert" className="text-sm text-red-500">{t(blockedMessageKey(preview))}</p>}
      <ul className="text-sm space-y-2 max-h-64 overflow-auto">
        {(preview.records || []).filter(row => row.reason || row.possible_duplicate_ids?.length).map(row => (
          <li key={`${row.kind}-${row.archive_id}`}>
            {t(`backup.recordTypes.${row.kind}`)} · {row.source_id}: {' '}
            {t(row.reason === 'statement_source_collision' ? 'reconciliation.sourceCollision' : `backup.importReview.${row.reason || 'possible'}`)}
            {row.existing_id != null && ` (#${row.existing_id})`}
          </li>
        ))}
      </ul>
      <ImportRowIssues data={preview} />
      {preview.records_truncated && <p className="text-xs">{t('backup.importReview.truncated')}</p>}
      <div className="flex gap-2 flex-wrap">
        <button type="button" className="btn btn-primary" disabled={busy || preview.blocked || chargingDisabled} onClick={onApply}>
          {t(busy ? 'backup.importing' : preview.conflicts ? 'backup.importReview.keepApply' : 'backup.importReview.apply')}
        </button>
        <button type="button" className="btn btn-secondary" disabled={busy} onClick={onCancel}>{t('common.cancel')}</button>
      </div>
    </section>
  )
}
