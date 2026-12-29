import { useState } from 'react'
import { useTranslation } from '../../contexts/LanguageContext'
import { parseCalendarDate } from '../../utils/dateFormat'
import { matchesChargingEntry } from '../../utils/mutationProtocol'
import { chargeFieldError, sessionValues } from '../../utils/chargingForm'

const labels = {
  date: 'addFuel.date', site_name: 'chargingForm.site', location_type: 'chargingForm.location',
  charger_type: 'chargingForm.charger', energy_kwh: 'chargingForm.energy', energy_basis: 'chargingForm.basis',
  measurement_point: 'chargingForm.point', odometer: 'addFuel.odometer', currency: 'settings.currency',
  end_charge_percent: 'chargingForm.endPercent', session_order: 'chargingForm.order',
  history_complete: 'chargingForm.coverage', electric_odometer: 'chargingForm.electricOdometer',
  tariff_per_kwh: 'chargingForm.tariff', fixed_fee: 'chargingForm.fee', billed_total: 'chargingForm.bill',
  notes: 'addFuel.notes', receipt_attachment_id: 'receiptReview.source', receipt_revision: 'pwa.sync.recovery.receiptRevision',
}
const choices = {
  location_type: { home: 'financial.home', public: 'financial.public' },
  charger_type: { unknown: 'chargingForm.unknown', ac: 'AC', dc: 'DC' },
  energy_basis: { unknown: 'chargingForm.unknown', metered: 'financial.metered', estimated: 'financial.estimated' },
  measurement_point: { unknown: 'chargingForm.unknown', supply: 'chargingForm.supply', charger: 'chargingForm.output' },
  history_complete: { '': 'chargingForm.unknown', true: 'chargingForm.complete', false: 'chargingForm.gap' },
}
const decimals = ['energy_kwh', 'tariff_per_kwh', 'fixed_fee', 'billed_total', 'end_charge_percent']
const meters = ['odometer', 'electric_odometer']
const integers = [...meters, 'session_order']

// Use the same exact decimal and evidence rules as the entry form. For a
// sparse edit, validate against the displayed revision but resend only the
// fields in the draft. The vehicle and receipt references stay fixed.
function prepare(draft, current, creating) {
  if ('date' in draft && !parseCalendarDate(draft.date)) return { error: 'validation.invalidDate', field: 'date' }
  const values = { ...current, ...draft }
  const input = Object.fromEntries(Object.keys(labels).map(key => [key, values[key] ?? '']))
  const { data, invalid } = sessionValues(input, {
    requireCurrency: 'currency' in draft, requireOdometer: creating || 'odometer' in values,
  })
  if (invalid) return {
    field: invalid === 'electric_odometer' && !(invalid in draft) ? 'odometer' : invalid,
    error: invalid === 'currency' ? 'validation.invalidCurrency' : 'chargingForm.' + chargeFieldError(invalid),
  }
  if (creating && (!input.date || !input.location_type)) return { error: 'validation.required' }
  if ((creating || current || ('energy_kwh' in draft && 'billed_total' in draft)) && !data.energy_kwh && data.billed_total === null) {
    return { error: 'chargingForm.required', field: 'energy_kwh' }
  }
  if (data.energy_kwh && input.energy_basis === 'unknown') return { error: 'validation.selectOption', field: 'energy_basis' }
  const body = { ...draft }
  for (const key of [...decimals, ...integers, 'site_name', 'history_complete', 'notes']) {
    if (key in draft) body[key] = data[key]
  }
  if ('energy_basis' in draft && 'energy_kwh' in values) body.energy_basis = data.energy_basis
  if ('measurement_point' in draft && 'energy_basis' in values && 'energy_kwh' in values) body.measurement_point = data.measurement_point
  return { body }
}

export default function ChargingDraftReview({ target, row, draft, busy, onRepair }) {
  const { t } = useTranslation()
  const tr = key => t('pwa.sync.recovery.' + key)
  const [fields, setFields] = useState(draft)
  const [problem, setProblem] = useState(null)
  const current = target.id && matchesChargingEntry(target, row.current) ? row.current : null
  const conflict = row.reason === 'mutation_conflict'
  const allow = row.recoverable && (!('vehicle_id' in draft) || draft.vehicle_id === Number(target.vehicleId))
    && (row.reason === 'validation_failed' || (conflict && row.error?.code === 'REVISION_CONFLICT' && !!current))
  const deleting = row.method === 'DELETE'
  // A sparse edit to one reading still needs the other for comparison.
  // Show the saved counterpart without adding it to the edit or replay.
  const compareMeters = meters.some(key => key in draft) && (draft.electric_odometer != null || current?.electric_odometer != null)
  const keys = Object.keys(labels).filter(key => key in draft ||
    (current && key in current && (deleting || (compareMeters && meters.includes(key)))))
  const option = (key, value) => {
    const label = choices[key] && Object.hasOwn(choices[key], value) ? choices[key][value] : null
    if (!label) return value ?? '—'
    return label.includes('.') ? t(label) : label
  }

  function repair() {
    if (deleting) return onRepair(null)
    const result = prepare(fields, current, row.method === 'POST')
    if (result.error) return setProblem(result)
    onRepair(result.body)
  }

  return <>
    {target.id && <a className="inline-block underline py-2" href={`/vehicles/${target.vehicleId}/charging/${target.id}/edit`}>
      {tr('viewCharge')} #{target.id}
    </a>}
    {conflict && current && <p>{tr('compare')}</p>}
    {!!keys.length && <div className="overflow-x-auto">
      <table className="w-full text-left"><thead><tr>
        <th>{tr('field')}</th>{!deleting && <th>{tr('yourDraft')}</th>}{current && <th>{tr('savedRecord')}</th>}
      </tr></thead>
      <tbody>{keys.map(key => <tr key={key}>
        <th scope="row">{t(labels[key])}</th>
        {!deleting && <td className="p-2 break-all">{option(key, draft[key])}</td>}
        {current && <td className="p-2 break-all">{option(key, current[key])}</td>}
      </tr>)}</tbody></table>
    </div>}
    {allow && <>
      {!deleting && keys.filter(key => key in draft && !key.startsWith('receipt_')).map(key => {
        const input = {
          name: key, value: fields[key] ?? '', disabled: busy, 'aria-invalid': problem?.field === key,
          'aria-describedby': problem?.field === key ? 'charging-repair-error' : undefined,
          className: 'input min-h-11 min-w-0 w-full aria-invalid:ring-2 aria-invalid:ring-red-500',
          onChange: event => {
            const value = event.target.value
            setFields({ ...fields, [key]: key === 'currency' ? value.toUpperCase() : value })
            setProblem(null)
          },
        }
        return <label className="block" key={key}>{t(labels[key])}
          {choices[key] ? <select {...input}>
            {Object.keys(choices[key]).map(value => <option key={value} value={value}>{option(key, value)}</option>)}
          </select> : key === 'notes' ? <textarea {...input} /> :
            <input {...input} type={key === 'date' ? 'date' : 'text'}
              inputMode={decimals.includes(key) ? 'decimal' : integers.includes(key) ? 'numeric' : undefined}
              maxLength={key === 'currency' ? 3 : key === 'site_name' ? 255 : undefined} />}
        </label>
      })}
      {problem && <p id="charging-repair-error" role="alert">{t(problem.error)}</p>}
      <button type="button" disabled={busy || !navigator.onLine} className="btn btn-primary min-h-11" onClick={repair}>{tr('apply')}</button>
    </>}
  </>
}
