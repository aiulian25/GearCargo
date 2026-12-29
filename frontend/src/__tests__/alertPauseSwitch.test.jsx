import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { translations } from '../i18n/translations'
import AlertPauseSwitch from '../components/settings/AlertPauseSwitch'

vi.mock('../contexts/LanguageContext', () => ({ useTranslation: () => ({
  t: key => key.split('.').reduce((value, part) => value?.[part], translations.en) || key,
}) }))
afterEach(cleanup)

it('offers the pause without a mail server or push permission and explains it only while paused (FIX-011)', () => {
  const onChange = vi.fn()
  render(<AlertPauseSwitch paused={false} onChange={onChange} />)
  const control = screen.getByRole('checkbox', { name: 'Pause all alerts' })
  expect(control.checked).toBe(false)
  expect(control.disabled).toBe(false)
  expect(screen.queryByRole('status')).toBeNull()
  fireEvent.click(control)
  expect(onChange).toHaveBeenCalledWith(true)
})

it('shows what is paused and lets the owner resume', () => {
  const onChange = vi.fn()
  render(<AlertPauseSwitch paused onChange={onChange} />)
  expect(screen.getByRole('status').textContent).toBe(translations.en.settings.alertsPausedDesc)
  fireEvent.click(screen.getByRole('checkbox', { name: 'Pause all alerts' }))
  expect(onChange).toHaveBeenCalledWith(false)
})

it('has the four strings in every language', () => {
  for (const language of ['en', 'ro', 'es']) {
    for (const key of ['pauseAlerts', 'alertsPausedDesc', 'alertsPaused', 'alertsResumed']) {
      expect(translations[language].settings[key]).toBeTruthy()
    }
  }
})
