// FIX-134: a profile the server confirmed is shown even when the offline copy cannot be written.
// FIX-067: a profile confirmed outside the account's own save replaces its copy, for its own user only.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { PROFILE_CONFIRMED_EVENT } from '../config/session'

const { api, identity, storage } = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn() },
  identity: {
    beginIdentityTransition: vi.fn(), establishOfflineIdentity: vi.fn(), restoreOfflineIdentity: vi.fn(),
    forgetBoundIdentity: vi.fn(), getBoundIdentity: vi.fn(),
  },
  storage: { saved: [], forgotten: 0, failSave: false },
}))
vi.mock('../services/api', () => ({ default: api }))
vi.mock('../utils/offlineIdentity', () => identity)
vi.mock('../db/mutationQueue', () => ({ getQueueState: async () => ({ revision: 'signed-in' }), settleSignOut: async () => {} }))
vi.mock('../utils/privateStorage', () => ({
  migratePrivateStorage: async () => {}, readPrivateProfile: async () => null, privateSessionValid: () => true,
  clearPrivatePageStorage: () => {},
  savePrivateProfile: async profile => {
    if (storage.failSave) throw Object.assign(new Error('full'), { name: 'QuotaExceededError' })
    storage.saved.push(profile)
  },
  forgetPrivateProfile: async () => { storage.forgotten += 1 },
}))

const { AuthProvider, useAuth } = await import('../contexts/AuthContext')
const OWNER = { owner_id: 7, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) }

// How the last save ended, as Profile would learn it.
let saveOutcome

function Account() {
  const { user, updateUser } = useAuth()
  const save = () => updateUser({ currency: 'USD' }).then(() => { saveOutcome = 'saved' }, () => { saveOutcome = 'failed' })
  return (
    <>
      <p>{user ? `${user.id}:${user.currency}` : 'none'}</p>
      <button type="button" onClick={save}>save</button>
    </>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  Object.assign(storage, { saved: [], forgotten: 0, failSave: false })
  saveOutcome = undefined
  identity.getBoundIdentity.mockReturnValue(OWNER)
  api.get.mockResolvedValue({ data: { id: 7, currency: 'EUR' } })
  api.put.mockResolvedValue({ data: { user: { id: 7, currency: 'USD' } } })
})
afterEach(cleanup)

async function signedIn() {
  render(<AuthProvider><Account /></AuthProvider>)
  await screen.findByText('7:EUR')
}

it('shows a confirmed save and drops the offline copy when it cannot be written, without reporting a failure', async () => {
  await signedIn()
  storage.failSave = true

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'save' })) })

  expect(screen.getByText('7:USD')).toBeTruthy()
  expect(saveOutcome).toBe('saved')
  expect(storage.forgotten).toBe(1)
  expect(api.put).toHaveBeenCalledTimes(1)
})

it('keeps a confirmed save offline when it can', async () => {
  await signedIn()

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'save' })) })

  expect(screen.getByText('7:USD')).toBeTruthy()
  expect(storage.saved.at(-1)).toEqual({ id: 7, currency: 'USD' })
})

it('does not show a confirmed profile after the account changed', async () => {
  await signedIn()
  api.put.mockImplementation(async () => {
    identity.getBoundIdentity.mockReturnValue({ ...OWNER, owner_id: 8 })
    return { data: { user: { id: 7, currency: 'USD' } } }
  })

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'save' })) })

  expect(screen.getByText('7:EUR')).toBeTruthy()
  expect(saveOutcome).toBe('failed')
})

it('takes a profile confirmed elsewhere for its own user only', async () => {
  await signedIn()

  await act(async () => { window.dispatchEvent(new CustomEvent(PROFILE_CONFIRMED_EVENT, { detail: { id: 8, currency: 'RON' } })) })
  expect(screen.getByText('7:EUR')).toBeTruthy()

  await act(async () => { window.dispatchEvent(new CustomEvent(PROFILE_CONFIRMED_EVENT, { detail: { id: 7, currency: 'GBP' } })) })
  expect(screen.getByText('7:GBP')).toBeTruthy()
  expect(storage.saved.at(-1)).toEqual({ id: 7, currency: 'GBP' })
})

// FIX-099: an activation the server confirmed shows as on even when the account read after it failed.
it('shows two-factor as on after a confirmed activation whose account read failed, until a read replaces it', async () => {
  function TwoFactorBadge() {
    const { user, confirmTwoFactorEnabled, refreshUser } = useAuth()
    return (
      <>
        <p>{user ? `two-factor:${Boolean(user.two_factor_enabled)}` : 'none'}</p>
        <button type="button" onClick={confirmTwoFactorEnabled}>confirmed</button>
        <button type="button" onClick={refreshUser}>refresh</button>
      </>
    )
  }
  api.get.mockResolvedValueOnce({ data: { id: 7, two_factor_enabled: false } })
  render(<AuthProvider><TwoFactorBadge /></AuthProvider>)
  await screen.findByText('two-factor:false')

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'confirmed' })) })
  expect(screen.getByText('two-factor:true')).toBeTruthy()

  api.get.mockResolvedValueOnce({ data: { id: 7, two_factor_enabled: false } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'refresh' })) })
  expect(screen.getByText('two-factor:false')).toBeTruthy()
})
