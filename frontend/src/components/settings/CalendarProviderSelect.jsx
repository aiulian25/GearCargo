import { useTranslation } from '../../contexts/LanguageContext'

// A source saved under a provider that is no longer offered keeps its provider
// until the owner changes or removes it; it is shown, with what to do about it.
export default function CalendarProviderSelect({ providers, value, onChange }) {
  const { t } = useTranslation()
  const retired = Boolean(value) && !providers.some(provider => provider.id === value)
  return (
    <>
      <label htmlFor="calendar-source-provider" className="block text-sm font-medium mb-2">
        {t('settings.calendarProvider')}
      </label>
      <select
        id="calendar-source-provider"
        value={value || ''}
        onChange={event => onChange(event.target.value)}
        className="w-full bg-(--color-bg-tertiary) border border-(--color-border) rounded-lg px-3 py-2 text-sm"
      >
        <option value="">{t('settings.selectProvider')}</option>
        {retired && <option value={value} disabled>{t('settings.calendarProviderRetired')}</option>}
        {providers.map(provider => (
          <option key={provider.id} value={provider.id}>{provider.name}</option>
        ))}
      </select>
      {retired && <p role="status" className="mt-2 text-sm text-amber-500">{t('settings.calendarProviderRetiredNotice')}</p>}
    </>
  )
}
