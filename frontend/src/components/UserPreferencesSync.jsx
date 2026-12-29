/**
 * UserPreferencesSync - Synchronizes user preferences between backend and context providers
 * 
 * This component runs inside the AuthProvider and syncs user preferences (theme, language, currency)
 * from the backend to the local context providers when user data is loaded.
 */
import { useEffect, useRef } from 'react'
import { DateFormatProvider } from '../contexts/DateFormatContext'
import { useAuth } from '../contexts/AuthContext'
import { useTheme } from '../contexts/ThemeContext'
import { AccountCurrencyScope, useLanguage } from '../contexts/LanguageContext'

export default function UserPreferencesSync({ children }) {
  const { user, isAuthenticated } = useAuth()
  const { loadThemeFromUser } = useTheme()
  const { language, loadLanguageFromUser } = useLanguage()
  const preferences = isAuthenticated ? user : null
  const lastThemeUser = useRef(null)

  // A newly arrived profile supersedes even a pending local read. Waiting for
  // that read could replay the old profile after the user picks a language.
  const profileLanguage = preferences?.language
  useEffect(() => {
    if (profileLanguage) loadLanguageFromUser({ language: profileLanguage })
  }, [preferences?.id, profileLanguage, loadLanguageFromUser])

  useEffect(() => {
    if (preferences?.theme && lastThemeUser.current !== preferences.id) {
      loadThemeFromUser(preferences)
    }
    lastThemeUser.current = preferences?.id
  }, [preferences, loadThemeFromUser])

  return <AccountCurrencyScope currencyCode={preferences?.currency}>
    <DateFormatProvider language={language} dateFormat={preferences?.date_format} timezone={preferences?.timezone}>
      {children}
    </DateFormatProvider>
  </AccountCurrencyScope>
}
