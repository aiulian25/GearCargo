import { PROFILE_CONFIRMED_EVENT } from '../config/session'
import { createContext, useContext, useState, useLayoutEffect, useRef, useCallback, useMemo } from 'react'
import { defaultLanguage, supportedLanguages } from '../i18n/languages'
import english from '../i18n/locale-en'
import { loadLocale } from '../i18n/loadLocale'
import { db } from '../services/db'
import api from '../services/api'
import { createCurrencyFormatter, currencySymbol } from '../utils/currencyFormat'

const LanguageContext = createContext(null)

// A signed-out page has no profile to ask, so it shows the language's usual currency.
const LANGUAGE_CURRENCY_CODES = { en: 'GBP', ro: 'RON', es: 'EUR' }

// Language display names (in their native language)
const languageNames = {
  en: { native: 'English', flag: '🇬🇧' },
  ro: { native: 'Română', flag: '🇷🇴' },
  es: { native: 'Español', flag: '🇪🇸' },
}

// Helper to get nested translation value
function getNestedValue(obj, path) {
  return path.split('.').reduce((current, key) => current?.[key], obj)
}

/** Everything that depends on which currency amounts default to. */
function useCurrencyValues(currencyCode, language, unknownCurrencyLabel) {
  const symbolFor = useCallback((code) => currencySymbol(code || currencyCode, language), [currencyCode, language])
  const currency = useMemo(() => ({ code: currencyCode, symbol: symbolFor(currencyCode) }), [currencyCode, symbolFor])

  const formatCurrency = useMemo(
    () => createCurrencyFormatter({ language, currency: currencyCode, unknownCurrencyLabel }),
    [language, currencyCode, unknownCurrencyLabel],
  )

  return useMemo(
    () => ({ currency, symbolFor, formatCurrency }),
    [currency, symbolFor, formatCurrency],
  )
}

async function storedLanguage() {
  try {
    const saved = await db.settings.get('language')
    if (supportedLanguages.includes(saved?.value)) return saved.value
  } catch (error) {
    console.warn('Failed to read language from DB:', error)
  }
  const browser = navigator.language?.split('-')[0]
  return supportedLanguages.includes(browser) ? browser : defaultLanguage
}

function readPreference(key) {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

async function saveChoice(lang) {
  try {
    await db.settings.put({ key: 'language', value: lang })
  } catch (error) {
    console.warn('Failed to save language to DB:', error)
  }
}

export function LanguageProvider({ children }) {
  // Never render a language code with another language's messages or currency.
  const [{ language, messages }, setLocale] = useState({ language: defaultLanguage, messages: english })
  const [isLoaded, setIsLoaded] = useState(false)
  const [pendingLanguage, setPendingLanguage] = useState(null)
  const [failedLanguage, setFailedLanguage] = useState(null)
  const latest = useRef(0)
  const profileWrites = useRef(Promise.resolve())

  useLayoutEffect(() => {
    document.documentElement.lang = language
  }, [language])

  const applyLanguage = useCallback(async (lang, source) => {
    if (!supportedLanguages.includes(lang)) return
    const request = ++latest.current
    const signedIn = readPreference('auth_session')
    const boundary = readPreference('gearcargo_identity_boundary')
    const sameSession = () => boundary === readPreference('gearcargo_identity_boundary')
      && signedIn === readPreference('auth_session')
    setFailedLanguage(null)
    setPendingLanguage(lang === defaultLanguage ? null : lang)
    const dictionary = lang === defaultLanguage ? english : await loadLocale(lang).catch(() => null)
    if (request !== latest.current) return
    setPendingLanguage(null)
    setIsLoaded(true)
    if (source !== 'startup' && !sameSession()) return
    if (!dictionary) {
      setFailedLanguage(lang)
      return
    }
    setLocale({ language: lang, messages: dictionary })
    if (source === 'startup') return

    try {
      localStorage.setItem('language', lang)
    } catch (error) {
      console.warn('Failed to save local language preference:', error)
    }
    // Applying the account's language must never write it back to the server.
    if (source !== 'choice') return
    const saved = saveChoice(lang)
    if (!signedIn) return saved
    // Serialize successful choices so a slow PUT cannot overwrite a newer one.
    profileWrites.current = profileWrites.current.then(async () => {
      await saved
      if (!sameSession()) return
      try {
        const response = await api.put('/auth/me', { language: lang })
        // The account keeps its own copy of the profile, also for offline use. Profile defaulted from
        // that copy and wrote the old language back, and an offline reload showed it (FIX-067).
        window.dispatchEvent(new CustomEvent(PROFILE_CONFIRMED_EVENT, { detail: response.data?.user }))
      } catch (error) {
        console.warn('Failed to sync language to server:', error)
      }
    })
    return profileWrites.current
  }, [])

  // Start before UserPreferencesSync's effect. A profile or manual choice
  // invalidates both a late IndexedDB result and any outstanding import.
  useLayoutEffect(() => {
    const saved = readPreference('language')
    if (supportedLanguages.includes(saved)) {
      applyLanguage(saved, 'startup')
    } else {
      const request = ++latest.current
      storedLanguage().then(lang => {
        if (request === latest.current) applyLanguage(lang, 'startup')
      })
    }
    return () => { latest.current += 1 }
  }, [applyLanguage])

  const setLanguage = useCallback(lang => applyLanguage(lang, 'choice'), [applyLanguage])
  const loadLanguageFromUser = useCallback(user => applyLanguage(user?.language, 'profile'), [applyLanguage])

  // Translation function
  const t = useCallback((key, params = {}) => {
    const inCurrentLang = getNestedValue(messages, key)
    const inDefaultLang = getNestedValue(english, key)
    const translation = inCurrentLang || inDefaultLang || key

    // I12: Warn in dev mode when a key is missing from ALL locales so missing
    // translations are surfaced immediately rather than silently falling through
    // to the hardcoded || 'English fallback' pattern in JSX.
    if (import.meta.env.DEV && !inCurrentLang && !inDefaultLang) {
      console.warn(`[i18n] Missing translation key: "${key}"`)
    }

    // Replace params like {name} with actual values
    if (typeof translation === 'string' && Object.keys(params).length > 0) {
      return Object.entries(params).reduce(
        (str, [key, value]) => str.replace(new RegExp(`{${key}}`, 'g'), value),
        translation
      )
    }
    
    return translation
  }, [messages])
  
  const languageCurrencyCode = LANGUAGE_CURRENCY_CODES[language] || LANGUAGE_CURRENCY_CODES[defaultLanguage]
  const currencyValues = useCurrencyValues(languageCurrencyCode, language, t('financial.unknownCurrency'))

  const value = {
    language,
    setLanguage,
    loadLanguageFromUser,
    t,
    isLoaded,
    pendingLanguage,
    failedLanguage,
    supportedLanguages,
    ...currencyValues,
    languageNames,
  }

  return (
    <LanguageContext.Provider value={value}>
      {children}
    </LanguageContext.Provider>
  )
}

/**
 * Below this, amounts default to the currency the person chose in their profile. Neither their
 * location nor their language overrides it. Without a choice (signed out) the language's stays.
 */
export function AccountCurrencyScope({ currencyCode, children }) {
  const inherited = useLanguage()
  const accountValues = useCurrencyValues(
    currencyCode || inherited.currency.code, inherited.language, inherited.t('financial.unknownCurrency'),
  )
  const value = useMemo(() => ({ ...inherited, ...accountValues }), [inherited, accountValues])
  return (
    <LanguageContext.Provider value={value}>
      {children}
    </LanguageContext.Provider>
  )
}

export function useLanguage() {
  const context = useContext(LanguageContext)
  if (!context) {
    throw new Error('useLanguage must be used within a LanguageProvider')
  }
  return context
}

// Hook for quick translations
export function useTranslation() {
  const { t, language } = useLanguage()
  return { t, language }
}

// Hook for currency
export function useCurrency() {
  const { currency, formatCurrency, symbolFor, language } = useLanguage()
  return { currency, formatCurrency, symbolFor, language }
}
