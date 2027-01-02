import { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react'
import api from '../services/api'
import { db } from '../services/db'
import { PROFILE_CONFIRMED_EVENT } from '../config/session'

const ThemeContext = createContext(null)

export function ThemeProvider({ children }) {
  const [theme, setThemeState] = useState(() => {
    // Check localStorage first, then system preference
    const saved = localStorage.getItem('theme')
    if (saved) return saved
    
    if (window.matchMedia('(prefers-color-scheme: light)').matches) {
      return 'light'
    }
    return 'dark' // Default to dark
  })
  
  useEffect(() => {
    const root = document.documentElement
    
    if (theme === 'light') {
      root.classList.add('light')
      root.classList.remove('dark')
    } else {
      root.classList.add('dark')
      root.classList.remove('light')
    }
    
    // Update theme-color meta tag
    const themeColor = theme === 'light' ? '#f8fafc' : '#1e293b'
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', themeColor)
    
    localStorage.setItem('theme', theme)
  }, [theme])
  
  // Server writes run one after another, and a choice already replaced by a newer one is not sent:
  // a slow earlier save used to land last and bring the old theme back on reload (FIX-151).
  const serverWrites = useRef(Promise.resolve())
  const latestChoice = useRef(null)

  // Set theme and sync to backend
  const setTheme = useCallback(async (newTheme) => {
    latestChoice.current = newTheme
    setThemeState(newTheme)
    localStorage.setItem('theme', newTheme)
    
    // Save to IndexedDB for offline support
    try {
      await db.settings.put({ key: 'theme', value: newTheme })
    } catch (error) {
      console.warn('Failed to save theme to IndexedDB:', error)
    }
    
    // Sync to backend if authenticated (S05 — check non-secret flag, not token)
    if (!localStorage.getItem('auth_session')) return
    serverWrites.current = serverWrites.current.then(async () => {
      if (latestChoice.current !== newTheme) return
      try {
        const response = await api.put('/auth/me', { theme: newTheme })
        // The account keeps the confirmed profile for offline use, which reapplied the old theme (FIX-151).
        if (latestChoice.current === newTheme) {
          window.dispatchEvent(new CustomEvent(PROFILE_CONFIRMED_EVENT, { detail: response.data?.user }))
        }
      } catch (error) {
        console.warn('Failed to sync theme to server:', error)
      }
    })
    return serverWrites.current
  }, [])
  
  // Load theme from user data (called by AuthContext on login)
  const loadThemeFromUser = useCallback((userData) => {
    if (userData?.theme) {
      setThemeState(userData.theme)
      localStorage.setItem('theme', userData.theme)
    }
  }, [])
  
  const toggleTheme = useCallback(() => {
    const newTheme = theme === 'dark' ? 'light' : 'dark'
    setTheme(newTheme)
  }, [theme, setTheme])
  
  const value = {
    theme,
    setTheme,
    toggleTheme,
    loadThemeFromUser,
    isDark: theme === 'dark',
    isLight: theme === 'light',
  }
  
  return (
    <ThemeContext.Provider value={value}>
      {children}
    </ThemeContext.Provider>
  )
}

export function useTheme() {
  const context = useContext(ThemeContext)
  if (!context) {
    throw new Error('useTheme must be used within a ThemeProvider')
  }
  return context
}
