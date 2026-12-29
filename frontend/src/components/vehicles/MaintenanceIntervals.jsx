import { useLanguage } from '../../contexts/LanguageContext'
import { MAINTENANCE_COMPONENTS, defaultIntervalFor, intervalFields, hasDistances } from '../../utils/maintenanceIntervals'
import MaintenanceTemplatePicker from './MaintenanceTemplatePicker'

export default function MaintenanceIntervals({
  distanceUnit, intervals, showIntervals, setShowIntervals, register, setValue, errors, dirty,
  templateApplied, setTemplateApplied, creating = false, supportsExclusions = true, archived = false,
}) {
  const { t } = useLanguage()
  const hasIntervals = hasDistances(intervals) || (intervals && Object.values(intervals).some(item => item.excluded))
  // Older servers ignore intervals on create. Require a compatible catalogue
  // before offering the fields on a new vehicle.
  const showFields = !creating || templateApplied

  function stage(fields, applied) {
    setValue('intervals', fields, { shouldDirty: true, shouldValidate: true })
    setTemplateApplied(applied)
  }

  return (
    <div className="card">
      <button
        type="button"
        onClick={() => setShowIntervals(!showIntervals)}
        aria-expanded={showIntervals}
        aria-controls="maintenance-controls"
        className="w-full flex items-center justify-between min-h-11 rounded-lg focus-visible:ring-2 focus-visible:ring-(--color-accent)"
      >
        <h3 className="text-sm font-medium text-(--color-text-secondary)">
          {t('maintenance.intervalsTitle')}
        </h3>
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
          className={`size-5 shrink-0 text-(--color-text-secondary) transition-transform ${showIntervals ? 'rotate-180' : ''}`}>
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>

      {/* Keep edited inputs registered when collapsed so Save still validates them. */}
      <div id="maintenance-controls" hidden={!showIntervals} className="space-y-4 mt-3 pt-4 border-t border-(--color-border)">
        <div id="maintenance-hint" className="space-y-1 text-sm text-(--color-text-secondary)">
          <p>{t('maintenance.examplesHint')}</p>
          {showFields && <p>{distanceUnit ? t('maintenance.intervalsHint') : t('maintenance.unknownUnit')}</p>}
        </div>
        {distanceUnit && supportsExclusions && !archived && (
          <MaintenanceTemplatePicker key={distanceUnit} unit={distanceUnit} fields={intervals}
            onApply={fields => stage(fields, true)} />
        )}
        {templateApplied && hasIntervals && (
          <p className="text-sm font-medium" role="status">{t('maintenance.staged')}</p>
        )}
        {showFields && distanceUnit && intervals && (showIntervals || dirty) && (
          <div className="grid gap-3 min-[380px]:grid-cols-2 lg:grid-cols-3">
            {MAINTENANCE_COMPONENTS.map(([key, km]) => {
              const id = `mi_${key}`
              const name = t(`vehicleHealth.components_${key}`)
              const amount = `intervals.${key}.amount`
              const error = errors.intervals?.[key]?.amount
              const excluded = intervals[key].excluded
              return (
                <div key={key} className="min-w-0">
                  <label htmlFor={id} className="flex items-end text-sm font-medium mb-1 min-[380px]:min-h-10">
                    {name} ({t(`common.${distanceUnit}`)})
                  </label>
                  <input
                    id={id} type="text" inputMode="numeric"
                    disabled={excluded || archived}
                    {...register(amount, { validate: value => value === '' ||
                      (/^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 500000) ||
                      t('maintenance.invalidInterval') })}
                    aria-invalid={Boolean(error)}
                    aria-describedby={error ? `${id}-error` : 'maintenance-hint'}
                    className="input min-h-11 scroll-my-24 placeholder:text-(--color-text-secondary) disabled:opacity-50"
                    placeholder={excluded ? '' : String(defaultIntervalFor(km, distanceUnit))}
                  />
                  {error && <p id={`${id}-error`} role="alert" className="text-sm text-red-700 dark:text-red-300">{error.message}</p>}
                  {supportsExclusions && (
                    <label className="inline-flex min-h-11 items-center gap-2 text-sm text-(--color-text-secondary)">
                      <input
                        id={`${id}_disabled`} type="checkbox" disabled={archived}
                        className="size-5 accent-(--color-accent) scroll-my-24 focus-visible:outline-2 focus-visible:outline-offset-2"
                        {...register(`intervals.${key}.excluded`, {
                          onChange: e => {
                            if (e.target.checked) setValue(amount, '', { shouldDirty: true, shouldValidate: true })
                          },
                        })}
                      />
                      <span>{t('maintenance.notApplicable')}<span className="sr-only"> · {name}</span></span>
                    </label>
                  )}
                </div>
              )
            })}
          </div>
        )}
        {showFields && supportsExclusions && (
          <button type="button" id="maintenance-reset" className="btn btn-secondary min-h-11 scroll-my-24 focus-visible:ring-(--color-accent)"
            disabled={archived || !hasIntervals}
            onClick={() => stage(intervalFields(), false)}>
            {t('maintenance.resetIntervals')}
          </button>
        )}
        {!creating && dirty && !hasIntervals && <p role="status" className="text-sm">{t('maintenance.resetPending')}</p>}
      </div>
    </div>
  )
}
