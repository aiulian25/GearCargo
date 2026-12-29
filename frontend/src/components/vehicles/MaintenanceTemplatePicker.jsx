import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useLanguage } from '../../contexts/LanguageContext'
import { vehicleApi } from '../../services/api'
import { MAINTENANCE_COMPONENTS, defaultIntervalFor, intervalFields } from '../../utils/maintenanceIntervals'

const powertrains = ['petrol', 'diesel', 'hybrid', 'electric']
const checkbox = 'size-5 shrink-0 scroll-my-12 accent-(--color-accent) focus-visible:outline-(--color-text-primary) focus-visible:outline-2 focus-visible:outline-offset-2'

// A partial or mismatched catalogue must never clear an existing override.
function compatible(data, unit) {
  return data?.version === 1 && data.distance_unit === unit && powertrains.every(type => {
    const values = data.templates?.[type]
    return values && Object.keys(values).length === MAINTENANCE_COMPONENTS.length &&
      MAINTENANCE_COMPONENTS.every(([key]) => {
        const value = values[key]
        return value === 'disabled' || (Number.isInteger(value) && value > 0 && value <= 500000)
      })
  })
}

function Preview({ unit, fields, templates, onApply }) {
  const { t } = useLanguage()
  const [type, setType] = useState('')
  const template = templates[type]
  const [choices, setChoices] = useState({})
  const proposed = template && intervalFields(template)
  const rows = !template ? [] : MAINTENANCE_COMPONENTS.map(([key, km]) => {
    const current = fields[key]
    const next = proposed[key]
    const custom = current.excluded || current.amount !== ''
    const same = current.excluded === next.excluded && current.amount === next.amount
    const defaultValue = defaultIntervalFor(km, unit)
    const selected = !same && (choices[key] ?? !custom)
    const action = !selected ? 'preserve' : next.excluded ? 'disable' : custom ? 'replace' : 'add'
    return { key, defaultValue, current, next, custom, same, selected, action }
  })
  const conflicts = rows.filter(row => row.custom && !row.same)
  const changes = rows.filter(row => row.selected)
  const kept = conflicts.filter(row => !row.selected).length

  function keepCustom(keep) {
    const updated = { ...choices }
    for (const { key } of conflicts) updated[key] = !keep
    setChoices(updated)
  }

  function apply() {
    // Keep untouched fields as typed, even if they still need validation.
    const result = { ...fields }
    for (const { key, next } of changes) result[key] = next
    onApply(result)
  }

  const describe = field => field.excluded ? t('maintenance.notApplicable')
    : field.amount + ' ' + t(`common.${unit}`)

  return (
    <>
      <div className="overflow-y-auto overscroll-contain px-4 pt-3 space-y-3 text-sm">
        <p className="text-(--color-text-secondary)">{t('maintenance.examplesHint')}</p>
        <label className="block font-medium pb-3" htmlFor="maintenance-template">
          {t('maintenance.powertrain')}
          <select id="maintenance-template" value={type} onChange={event => { setType(event.target.value); setChoices({}) }}
            className="input mt-1 min-h-11">
            <option value="">{t('maintenance.select')}</option>
            {powertrains.map(name => <option key={name} value={name}>{t(`fuel.${name}`)}</option>)}
          </select>
        </label>
        {template && <p>{t('maintenance.review')}</p>}
        {conflicts.length > 0 && (
          <label className="flex min-h-11 items-center gap-3 text-sm font-medium cursor-pointer">
            <input type="checkbox" id="template-keep" className={checkbox}
              ref={node => { if (node) node.indeterminate = kept > 0 && kept < conflicts.length }}
              checked={kept === conflicts.length} onChange={event => keepCustom(event.target.checked)} />
            {t('maintenance.keepCustom')}
          </label>
        )}
        {template && <ul className="divide-y divide-(--color-border) border-t border-(--color-border)">
          {rows.map(({ key, defaultValue, custom, current, next, selected, same, action }) => (
            <li key={key} data-component={key} data-action={action}>
              <label className={`flex gap-3 items-center py-2.5 text-sm ${same ? '' : 'cursor-pointer'}`}>
                <input id={`template-${key}`} type="checkbox" className={checkbox}
                  checked={selected} disabled={same}
                  onChange={event => setChoices({ ...choices, [key]: event.target.checked })} />
                <span className="flex-1 min-w-0">
                  <span className="flex flex-wrap items-center justify-between gap-x-2">
                    <span className="font-medium">{t(`vehicleHealth.components_${key}`)}</span>
                    <span className={`text-xs font-semibold rounded-md px-2 py-1 ${selected
                      ? 'bg-(--color-accent) text-white'
                      : 'bg-(--color-bg-tertiary) text-(--color-text-primary)'}`}>
                      {t(`maintenance.${action}`)}
                    </span>
                  </span>
                  <span className="block text-(--color-text-secondary) wrap-anywhere">
                    <span className="sr-only">{t('maintenance.current')} </span>
                    {custom ? describe(current) : t('maintenance.inherited', {
                      distance: describe({ amount: defaultValue }),
                    })}
                    {!same && (custom || template[key] !== defaultValue) && <span className="block">
                      {t('maintenance.proposed')} · {describe(next)}
                    </span>}
                  </span>
                </span>
              </label>
            </li>
          ))}
        </ul>}
      </div>
      {template && <div className="shrink-0 flex items-center justify-between gap-3 border-t border-(--color-border) py-3 px-4">
        <p className="text-sm" role="status">{changes.length
          ? t('maintenance.selected', { count: changes.length }) : t('maintenance.noChanges')}</p>
        <button id="template-apply" type="button" className="btn btn-primary min-h-11"
          disabled={!changes.length} onClick={apply}>{t('maintenance.apply')}</button>
      </div>}
    </>
  )
}

function TemplateDialog({ unit, fields, templates, failed, retry, close, onApply }) {
  const { t } = useLanguage()
  const dialog = useRef(null)
  useLayoutEffect(() => {
    const node = dialog.current
    node.showModal()
    return () => node.close()
  }, [])

  return createPortal(
    <dialog ref={dialog} aria-labelledby="template-heading" onCancel={close}
      className="m-auto w-[calc(100%-1.5rem)] max-w-lg max-h-[90dvh] open:flex flex-col overflow-hidden rounded-2xl bg-(--color-bg-card) text-(--color-text-primary) shadow-xl backdrop:bg-black/60">
      <div className="shrink-0 flex items-center justify-between gap-3 px-4 py-2 border-b border-(--color-border) bg-(--color-bg-card)">
        <h2 className="font-semibold" id="template-heading">{t('maintenance.choose')}</h2>
        <button id="template-cancel" type="button" className="btn btn-secondary min-h-11 focus-visible:ring-(--color-accent)"
          onClick={close}>{t('common.cancel')}</button>
      </div>
      {failed ? (
        <div className="p-4 space-y-3 text-sm">
          <p role="alert">{t('maintenance.unavailable')}</p>
          <button type="button" className="btn btn-secondary min-h-11" onClick={retry}>{t('common.retry')}</button>
        </div>
      ) : templates ? (
        <Preview unit={unit} fields={fields} templates={templates} onApply={onApply} />
      ) : <p className="p-4 text-sm" role="status">{t('maintenance.loading')}</p>}
    </dialog>,
    document.body,
  )
}

// Mounted per form and distance unit. Only opening the picker fetches data.
export default function MaintenanceTemplatePicker({ unit, fields, onApply }) {
  const { t } = useLanguage()
  const [open, setOpen] = useState(false)
  const [templates, setTemplates] = useState(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (!open || templates || failed) return
    const request = new AbortController()
    vehicleApi.getMaintenanceTemplates(unit, request.signal).then(({ data }) => {
      if (request.signal.aborted) return
      if (compatible(data, unit)) setTemplates(data.templates)
      else setFailed(true)
    }).catch(() => {
      if (!request.signal.aborted) setFailed(true)
    })
    return () => request.abort()
  }, [open, templates, failed, unit])

  function close() {
    setOpen(false)
    setFailed(false)
  }

  return (
    <>
      <button type="button" id="maintenance-choose" aria-haspopup="dialog"
        className="btn btn-secondary min-h-11 focus-visible:ring-(--color-accent)"
        onClick={() => setOpen(true)}>{t('maintenance.choose')}</button>
      {open && <TemplateDialog unit={unit} fields={fields} templates={templates} failed={failed}
        retry={() => setFailed(false)} close={close}
        onApply={result => { onApply(result); close() }} />}
    </>
  )
}
