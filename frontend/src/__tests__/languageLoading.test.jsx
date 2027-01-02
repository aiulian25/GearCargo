import { StrictMode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import UserPreferencesSync from '../components/UserPreferencesSync'
import { LanguageProvider, useLanguage } from '../contexts/LanguageContext'
import { loadLocale } from '../i18n/loadLocale'
import { translations } from '../i18n/translations'
import api from '../services/api'
import { db } from '../services/db'

const auth = vi.hoisted(() => ({ isAuthenticated: false, user: null }))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => auth }))
vi.mock('../contexts/ThemeContext', () => ({ useTheme: () => ({}) }))
vi.mock('../services/db', () => ({ db: { settings: { get: vi.fn(), put: vi.fn() } } }))
vi.mock('../services/api', () => ({ default: { put: vi.fn() } }))
vi.mock('../i18n/loadLocale', () => ({ loadLocale: vi.fn() }))

beforeEach(() => {
  localStorage.setItem('language', 'en')
  loadLocale.mockImplementation(async lang => translations[lang])
})

afterEach(() => {
  cleanup()
  auth.isAuthenticated = false
  auth.user = null
  localStorage.clear()
  document.documentElement.lang = 'en'
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

const open = () => renderHook(useLanguage, { wrapper: LanguageProvider })

it('uses the complete English fallback immediately without a locale request', async () => {
  const { result } = open()
  expect(result.current.isLoaded).toBe(true)
  expect(result.current.t('reconciliation.title')).toBe('Statement reconciliation')
  await act(() => result.current.setLanguage('unsupported'))
  expect(loadLocale).not.toHaveBeenCalled()
  expect(db.settings.get).not.toHaveBeenCalled()
  expect(localStorage.getItem('language')).toBe('en')
})

it.each([
  ['ro', 'es-MX', 'ro'],
  ['unsupported', 'es-MX', 'es'],
  [undefined, 'de-DE', 'en'],
])('falls back from an invalid local preference via IndexedDB %s and browser %s to %s', async (saved, browser, lang) => {
  localStorage.setItem('language', 'unsupported')
  db.settings.get.mockResolvedValue({ value: saved })
  vi.spyOn(navigator, 'language', 'get').mockReturnValue(browser)
  const { result } = open()
  await waitFor(() => expect(result.current.isLoaded).toBe(true))
  expect(document.documentElement.lang).toBe(lang)
  expect(result.current.t('settings.languageRegion')).toBe(translations[lang].settings.languageRegion)
  expect(loadLocale.mock.calls).toEqual(lang === 'en' ? [] : [[lang]])
  expect(db.settings.put).not.toHaveBeenCalled()
})

it('uses English with parameters for a missing localized key and warns for a completely unknown key', async () => {
  loadLocale.mockResolvedValueOnce({ ...translations.ro, expensePages: {} })
  const { result } = open()
  await act(() => result.current.setLanguage('ro'))
  expect(result.current.t('common.save')).toBe(translations.ro.common.save)
  expect(result.current.t('expensePages.page', { page: 1, pages: 2, total: 4 })).toBe('Page 1 of 2 · 4 records')
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  expect(result.current.t('missing.key')).toBe('missing.key')
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('missing.key'))
})

it('keeps the last complete locale until a successful retry and never persists a failed selection', async () => {
  localStorage.setItem('auth_session', '1')
  const { result } = open()
  await act(() => result.current.setLanguage('es'))
  const slow = Promise.withResolvers()
  loadLocale.mockReturnValueOnce(slow.promise)
  let switching
  act(() => { switching = result.current.setLanguage('ro') })
  expect(result.current.pendingLanguage).toBe('ro')
  expect(result.current.t('reconciliation.title')).toBe(translations.es.reconciliation.title)
  expect(result.current.currency.code).toBe('EUR')
  expect(document.documentElement.lang).toBe('es')
  await act(async () => { slow.reject(new Error('unavailable')); await switching })
  expect(result.current.failedLanguage).toBe('ro')
  expect(result.current.pendingLanguage).toBeNull()
  expect(result.current.language).toBe('es')
  expect(localStorage.getItem('language')).toBe('es')
  expect(db.settings.put).toHaveBeenCalledTimes(1)
  expect(api.put).toHaveBeenCalledTimes(1)
  await act(() => result.current.setLanguage('ro'))
  expect(result.current.failedLanguage).toBeNull()
  expect(result.current.currency.code).toBe('RON')
  expect(document.documentElement.lang).toBe('ro')
  expect(localStorage.getItem('language')).toBe('ro')
  expect(db.settings.put).toHaveBeenLastCalledWith({ key: 'language', value: 'ro' })
  expect(api.put).toHaveBeenLastCalledWith('/auth/me', { language: 'ro' })
})

it('keeps a failed startup preference for next time and renders English', async () => {
  localStorage.setItem('language', 'es')
  loadLocale.mockRejectedValueOnce(new Error('unavailable'))
  const { result } = open()
  await waitFor(() => expect(result.current.isLoaded).toBe(true))
  expect(result.current.failedLanguage).toBe('es')
  expect(result.current.t('settings.languageRegion')).toBe('Language & Region')
  expect(document.documentElement.lang).toBe('en')
  expect(localStorage.getItem('language')).toBe('es')
})

it.each(['resolve', 'reject'])('ignores a superseded import when it settles late (%s)', async outcome => {
  localStorage.setItem('auth_session', '1')
  const slow = Promise.withResolvers()
  loadLocale.mockReturnValueOnce(slow.promise)
  const { result } = open()
  let first
  act(() => { first = result.current.setLanguage('ro') })
  await act(() => result.current.setLanguage('es'))
  await act(async () => {
    if (outcome === 'resolve') slow.resolve(translations.ro)
    else slow.reject(new Error('unavailable'))
    await first
  })
  expect(result.current.failedLanguage).toBeNull()
  expect(document.documentElement.lang).toBe('es')
  expect(localStorage.getItem('language')).toBe('es')
  expect(db.settings.put.mock.calls).toEqual([[{ key: 'language', value: 'es' }]])
  expect(api.put.mock.calls).toEqual([['/auth/me', { language: 'es' }]])
})

it('applies an arriving profile before a slow startup download and preserves a newer manual choice', async () => {
  localStorage.setItem('language', 'ro')
  const slow = Promise.withResolvers()
  loadLocale.mockImplementation(lang => lang === 'ro' ? slow.promise : Promise.resolve(translations[lang]))
  const { result, rerender } = renderHook(useLanguage, {
    wrapper: ({ children }) => <StrictMode><LanguageProvider>
      <UserPreferencesSync>{children}</UserPreferencesSync>
    </LanguageProvider></StrictMode>,
  })
  expect(result.current.pendingLanguage).toBe('ro')
  auth.isAuthenticated = true
  auth.user = { id: 1, language: 'en', currency: 'GBP' }
  localStorage.setItem('auth_session', '1')
  rerender()
  expect(result.current.pendingLanguage).toBeNull()
  expect(localStorage.getItem('language')).toBe('en')
  expect(api.put).not.toHaveBeenCalled()
  await act(() => result.current.setLanguage('es'))
  await act(async () => slow.resolve(translations.ro))
  expect(result.current.language).toBe('es')
  expect(document.documentElement.lang).toBe('es')
  expect(localStorage.getItem('language')).toBe('es')
  expect(api.put.mock.calls).toEqual([['/auth/me', { language: 'es' }]])
})

it('keeps the profile ahead of a late database read without echoing it back to the server', async () => {
  localStorage.removeItem('language')
  localStorage.setItem('auth_session', '1')
  const read = Promise.withResolvers()
  db.settings.get.mockReturnValueOnce(read.promise)
  const { result } = open()
  await act(() => result.current.loadLanguageFromUser({ language: 'es' }))
  await act(async () => read.resolve({ value: 'ro' }))
  expect(result.current.language).toBe('es')
  expect(loadLocale.mock.calls).toEqual([['es']])
  expect(localStorage.getItem('language')).toBe('es')
  expect(api.put).not.toHaveBeenCalled()
})

it('ignores a profile download that finishes after sign-out', async () => {
  localStorage.setItem('auth_session', '1')
  const slow = Promise.withResolvers()
  loadLocale.mockReturnValueOnce(slow.promise)
  const { result } = open()
  act(() => { result.current.loadLanguageFromUser({ language: 'ro' }) })
  localStorage.removeItem('auth_session')
  await act(async () => slow.resolve(translations.ro))
  expect(result.current.pendingLanguage).toBeNull()
  expect(result.current.language).toBe('en')
  expect(localStorage.getItem('language')).toBe('en')
})

it('updates locally during a slow profile write and sends successful choices in order', async () => {
  localStorage.setItem('auth_session', '1')
  const slow = Promise.withResolvers()
  api.put.mockReturnValueOnce(slow.promise)
  const { result } = open()
  await act(async () => { result.current.setLanguage('ro') })
  await act(async () => { result.current.setLanguage('en') })
  expect(document.documentElement.lang).toBe('en')
  expect(localStorage.getItem('language')).toBe('en')
  expect(api.put.mock.calls).toEqual([['/auth/me', { language: 'ro' }]])
  await act(async () => slow.resolve())
  expect(api.put.mock.calls).toEqual([['/auth/me', { language: 'ro' }], ['/auth/me', { language: 'en' }]])
})

// FIX-067: a confirmed language save hands the confirmed profile to the account.
it('announces the profile the server confirmed after a language choice', async () => {
  const { PROFILE_CONFIRMED_EVENT } = await import('../config/session')
  localStorage.setItem('auth_session', '1')
  const confirmed = { id: 7, language: 'es' }
  api.put.mockResolvedValueOnce({ data: { user: confirmed } })
  const announced = []
  const listen = event => announced.push(event.detail)
  window.addEventListener(PROFILE_CONFIRMED_EVENT, listen)
  const { result } = open()

  await act(() => result.current.setLanguage('es'))
  window.removeEventListener(PROFILE_CONFIRMED_EVENT, listen)

  expect(announced).toEqual([confirmed])
})
