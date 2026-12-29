import { lazy, Suspense, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useTranslation } from '../../contexts/LanguageContext'
import { useConfirm } from '../ui/ConfirmDialog'

const ChargingForm = lazy(() => import('./ChargingForm'))

// The API accepts fuel categories. Preserve legacy grades on unrelated edits.
const liquidTypes = {
  petrol: 'fuel.petrol', diesel: 'fuel.diesel', regular: 'electricReview.regular',
  premium: 'electricReview.premium', gasoline: 'electricReview.gasoline',
  e85: 'E85', lpg: 'fuel.lpg', cng: 'CNG', other: 'electricReview.other',
}

export function LiquidFuelOptions({ original }) {
  const { t } = useTranslation()
  return <>
    <option value="">{t('addFuel.fuelTypeDefault')}</option>
    {original && !Object.hasOwn(liquidTypes, original) && <option value={original}>{original}</option>}
    {Object.entries(liquidTypes).map(([value, label]) =>
      <option key={value} value={value}>{label.includes('.') ? t(label) : label}</option>)}
  </>
}

// The shortcut supplies the whole garage. The vehicle route supplies a single,
// already scoped vehicle and any reviewed receipt or statement prefill.
export default function EnergySource({ vehicles, vehicle, form: FuelForm, ...props }) {
  const { t } = useTranslation()
  const [params] = useSearchParams()
  const [selected, setSelected] = useState(() =>
    params.get('vehicle') || (vehicles?.length === 1 ? String(vehicles[0].id) : ''))
  const car = vehicle || vehicles.find(row => String(row.id) === selected)
  const electricOnly = car?.fuel_type?.trim().toLowerCase() === 'electric'
  const initialSource = params.get('energy') === 'charging' ? 'charging' : 'fuel'
  const [source, setSource] = useState(initialSource)
  const charging = electricOnly || source === 'charging'
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const confirm = useConfirm()
  const focusAfterSwitch = useRef(null)

  const change = async (field, value) => {
    const vehicleChange = field === 'vehicle_id'
    if (saving || (vehicleChange ? value === selected : value === source)) return
    if (dirty && !(await confirm({
      title: t('unsavedChanges.title'),
      message: t(vehicleChange ? 'chargingForm.switchVehicleHint' : 'chargingForm.switchHint'),
      confirmLabel: t('unsavedChanges.discard'), cancelLabel: t('unsavedChanges.stay'),
      destructive: true,
    }))) return
    // The controls move to the new form header when its editor mounts.
    focusAfterSwitch.current = vehicleChange ? field : value
    setDirty(false)
    if (vehicleChange) setSelected(value)
    setSource(vehicleChange ? initialSource : value)
  }

  const restoreFocus = element => {
    if (element && element.id === focusAfterSwitch.current) {
      element.focus()
      focusAfterSwitch.current = null
    }
  }

  const sourceControls = (vehicles || !electricOnly) && <div className="card mx-4 mt-4 space-y-3">
    {vehicles && <div>
      <label htmlFor="vehicle_id" className="label">{t('common.vehicle')} *</label>
      <select id="vehicle_id" name="vehicle_id" className="input min-h-11" ref={restoreFocus}
        value={car ? selected : ''} disabled={saving} onChange={e => change('vehicle_id', e.target.value)}>
        <option value="">{t('common.selectVehicle')}</option>
        {vehicles.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
      </select>
      {selected && !car && <p role="alert">{t('dashboardLayout.vehicleUnavailable')}</p>}
    </div>}
    {car && !electricOnly && <fieldset disabled={saving}>
      <legend className="label">{t('chargingForm.source')}</legend>
      <div className="grid grid-cols-2 gap-2">
        {[['fuel', 'liquid'], ['charging', 'electricity']].map(([value, key]) =>
          <label key={value} className={`flex items-center gap-2 cursor-pointer min-h-11 rounded-lg px-3 py-2 text-sm font-medium
            ${source === value ? 'bg-(--color-accent)/10 ring-1 ring-(--color-accent)' : 'bg-(--color-bg-tertiary)'}`}>
            <input type="radio" name="energy" id={value} value={value} checked={source === value} ref={restoreFocus}
              className="size-4 shrink-0 accent-(--color-accent) focus-visible:ring-2 focus-visible:ring-(--color-accent)"
              onChange={() => change('energy', value)} />
            {t('chargingForm.' + key)}
          </label>)}
      </div>
    </fieldset>}
  </div>

  if (!car) return <>
    <header className="flex items-center gap-2 border-b border-(--color-border) bg-(--color-bg-card) px-4 py-2">
      <h1 className="text-base font-semibold flex-1">{t('addFuel.title')}</h1>
      <button type="button" className="btn btn-secondary min-h-11" onClick={props.onCancel}>{t('common.close')}</button>
    </header>
    {sourceControls}
  </>
  const Editor = charging ? ChargingForm : FuelForm
  return <Suspense fallback={<p className="p-4" role="status">{t('common.loading')}</p>}>
    <Editor key={car.id} {...props} vehicle={car} vehicleId={String(car.id)}
      sourceControls={sourceControls} onDirtyChange={setDirty} onSavingChange={setSaving} />
  </Suspense>
}
