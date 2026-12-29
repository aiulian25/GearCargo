import React, { useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter, Navigate, Routes, Route } from 'react-router-dom'
import { Toaster } from 'react-hot-toast'
import { AuthProvider, useAuth } from '../src/contexts/AuthContext'
import { LanguageProvider } from '../src/contexts/LanguageContext'
import EditCharge from '../src/pages/vehicles/EditCharge'
import AddVehicleFuel from '../src/pages/vehicles/AddVehicleFuel'
import SyncIndicator from '../src/components/PWA/SyncIndicator'
import ReceiptProgress from '../src/components/PWA/ReceiptProgress'
import api, { attachmentApi } from '../src/services/api'
import { receiptUploadKey } from '../src/utils/receiptProtocol'
import { getBoundIdentity } from '../src/utils/offlineIdentity'
import { mutationOptions } from '../src/utils/mutationProtocol'
import { saveExpenseWithReceipt } from '../src/utils/receiptExpense'
export default function Harness() {
  // SyncIndicator already installs the production foreground retry listener.
  const auth = useAuth()
  useEffect(() => { window.gc007 = { auth, api, mutationOptions }; window.gc010 = { save: saveExpenseWithReceipt, attachmentApi, receiptUploadKey, getBoundIdentity } }, [auth])
  return <>
    <Toaster />
    <SyncIndicator variant="card" />
    {auth.isAuthenticated && <>
      <ReceiptProgress />
      <Routes>
        <Route path="/login" element={<Navigate to="/vehicles" replace />} />
        <Route path="/vehicles/:id/fuel/add" element={<AddVehicleFuel />} />
        <Route path="/vehicles/:id/charging/:entryId/edit" element={<EditCharge />} />
        <Route path="*" element={<p>{auth.user.username}</p>} />
      </Routes>
    </>}
  </>
}
const fuel = new URL(location.href).searchParams.get('fuel')
history.replaceState(null, '', fuel ? `/vehicles/${fuel}/fuel/add` : '/login')
createRoot(document.getElementById('root')).render(<BrowserRouter><LanguageProvider><AuthProvider><Harness /></AuthProvider></LanguageProvider></BrowserRouter>)
