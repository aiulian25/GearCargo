// GC-020: actual pages and edit form, independently bundled for browser checks.
import React, { useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter, Routes, Route } from 'react-router-dom'
import { AuthProvider, useAuth } from '../src/contexts/AuthContext'
import { AccountCurrencyScope, LanguageProvider, useLanguage } from '../src/contexts/LanguageContext'
import { ConfirmProvider } from '../src/components/ui/ConfirmDialog'
import { mutationOptions } from '../src/utils/mutationProtocol'
import Settings from '../src/pages/settings/Settings'
import { ThemeProvider } from '../src/contexts/ThemeContext'
import AddFuel from '../src/pages/fuel/AddFuel'
import EditCharge from '../src/pages/vehicles/EditCharge'
import ElectricReview from '../src/pages/vehicles/ElectricReview'
import VehicleTimeline from '../src/pages/vehicles/VehicleTimeline'
import VehicleExpenses from '../src/pages/vehicles/VehicleExpenses'
import VehicleCharts from '../src/pages/vehicles/VehicleCharts'
import AddVehicleFuel from '../src/pages/vehicles/AddVehicleFuel'
import api, { backupApi } from '../src/services/api'

export default function Harness() {
  const auth = useAuth()
  const { setLanguage } = useLanguage()
  useEffect(() => { window.gc020 = { auth, api, backupApi, mutationOptions, language: setLanguage } }, [auth, setLanguage])
  return auth.isAuthenticated && <AccountCurrencyScope currencyCode={auth.user?.currency}><Routes>
    <Route path="/vehicles/:id/timeline" element={<VehicleTimeline />} />
    <Route path="/vehicles/:id/expenses" element={<VehicleExpenses />} />
    <Route path="/vehicles/:id/charts" element={<VehicleCharts />} />
    <Route path="/vehicles/:id/fuel/review" element={<ElectricReview />} />
    <Route path="/vehicles/:id/fuel/add" element={<AddVehicleFuel />} />
    <Route path="/vehicles/:id/charging/:entryId/edit" element={<EditCharge />} />
    <Route path="/fuel/add" element={<AddFuel />} />
    <Route path="/settings" element={<ThemeProvider><Settings /></ThemeProvider>} />
    <Route path="*" element={<p>Expense fixture</p>} />
  </Routes></AccountCurrencyScope>
}

createRoot(document.getElementById('root')).render(
  <BrowserRouter><LanguageProvider><ConfirmProvider>
    <AuthProvider><Harness /></AuthProvider>
  </ConfirmProvider></LanguageProvider></BrowserRouter>
)
