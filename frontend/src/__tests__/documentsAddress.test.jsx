// FIX-066: an address sent before the fix, /vehicles/:id/documents, opens the vehicle's documents.
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Outlet, useLocation } from 'react-router-dom'
import App from '../App'

vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ isAuthenticated: true, isLoading: false, user: { id: 1 } }) }))
vi.mock('../contexts/LanguageContext', () => ({ useTranslation: () => ({ t: key => key }) }))
vi.mock('../layouts/AppLayout', () => ({ default: () => <Outlet /> }))
vi.mock('../components/PWA', () => ({ InstallPrompt: () => null, UpdatePrompt: () => null, PullToRefresh: () => null }))
vi.mock('../components/PWA/UpdateModal', () => ({ default: () => null }))
vi.mock('../pages/vehicles/VehicleDocuments', () => ({ default: () => <Where /> }))
vi.mock('../pages/Dashboard', () => ({ default: () => <p>Dashboard</p> }))

function Where() {
  const location = useLocation()
  return <p>{location.pathname + location.search}</p>
}
afterEach(cleanup)

it('sends the old documents address to the documents page with the file to open', async () => {
  render(<MemoryRouter initialEntries={['/vehicles/1/documents?open=5']}><App /></MemoryRouter>)

  expect(await screen.findByText('/vehicles/1/search?open=5')).toBeTruthy()
  expect(screen.queryByText('Dashboard')).toBeNull()
})
