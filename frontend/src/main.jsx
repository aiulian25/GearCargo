import React from 'react'
import ReactDOM from 'react-dom/client'
import { createBrowserRouter, RouterProvider } from 'react-router-dom'
import { AccountApp } from './App.jsx'
import './index.css'
import { AuthProvider } from './contexts/AuthContext'
import { ThemeProvider } from './contexts/ThemeContext'
import { LanguageProvider } from './contexts/LanguageContext'
import { ConfirmProvider } from './components/ui/ConfirmDialog'
import { UpdateProvider } from './contexts/UpdateContext'
import UserPreferencesSync from './components/UserPreferencesSync'
import { recoverFromStaleChunk } from './utils/staleChunkRecovery'

// Remove initial loader
document.body.classList.add('app-loaded')

window.addEventListener('vite:preloadError', event => recoverFromStaleChunk(event))

// A single data-router root retains the existing lazy Routes tree and URLs,
// while enabling the router's supported blocker for links and browser history.
const router = createBrowserRouter([{ path: '*', element: (
  <ThemeProvider>
    <LanguageProvider>
      <ConfirmProvider>
        <AuthProvider>
          <UpdateProvider>
            <UserPreferencesSync>
              <AccountApp />
            </UserPreferencesSync>
          </UpdateProvider>
        </AuthProvider>
      </ConfirmProvider>
    </LanguageProvider>
  </ThemeProvider>
) }])

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode><RouterProvider router={router} /></React.StrictMode>,
)
