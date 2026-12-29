import { useTranslation } from '../../contexts/LanguageContext'

// One switch over both channels. It does not depend on a mail server or on this
// device's push permission, so a paused account can always resume from here.
export default function AlertPauseSwitch({ paused, onChange }) {
  const { t } = useTranslation()
  return (
    <div className="flex items-center justify-between py-2">
      <div>
        <span className="text-sm">{t('settings.pauseAlerts')}</span>
        {paused && <p role="status" className="text-2xs text-(--color-text-muted)">{t('settings.alertsPausedDesc')}</p>}
      </div>
      <label className="relative inline-flex items-center cursor-pointer">
        <input
          aria-label={t('settings.pauseAlerts')}
          type="checkbox"
          checked={paused}
          onChange={event => onChange(event.target.checked)}
          className="sr-only peer"
        />
        <div className="w-10 h-6 bg-(--color-bg-tertiary) peer-focus:ring-2 peer-focus:ring-(--color-accent) rounded-full peer peer-checked:after:translate-x-full after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-(--color-accent)"></div>
      </label>
    </div>
  )
}
