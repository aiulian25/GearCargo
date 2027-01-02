// FIX-151: the last theme chosen is the one the server keeps and the account hears of.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { ThemeProvider, useTheme } from '../contexts/ThemeContext'
import { PROFILE_CONFIRMED_EVENT } from '../config/session'
import api from '../services/api'

vi.mock('../services/api', () => ({ default: { put: vi.fn() } }))
vi.mock('../services/db', () => ({ db: { settings: { put: vi.fn(async () => {}) } } }))

let announced
const listen = event => announced.push(event.detail?.theme)
beforeEach(() => {
  announced = []
  localStorage.setItem('auth_session', '1')
  localStorage.setItem('theme', 'dark')
  window.addEventListener(PROFILE_CONFIRMED_EVENT, listen)
})
afterEach(() => {
  window.removeEventListener(PROFILE_CONFIRMED_EVENT, listen)
  localStorage.clear()
  vi.resetAllMocks()
})

const open = () => renderHook(() => useTheme(), { wrapper: ThemeProvider })

it('sends only the last of choices made together', async () => {
  api.put.mockImplementation(async (url, body) => ({ data: { user: { id: 7, theme: body.theme } } }))
  const { result } = open()

  await act(async () => { await Promise.all([result.current.setTheme('light'), result.current.setTheme('dark')]) })

  expect(api.put.mock.calls).toEqual([['/auth/me', { theme: 'dark' }]])
  expect(announced).toEqual(['dark'])
})

it('sends a newer choice after the held one finishes, and does not announce the replaced one', async () => {
  const held = Promise.withResolvers()
  api.put.mockImplementationOnce(() => held.promise)
    .mockImplementation(async (url, body) => ({ data: { user: { id: 7, theme: body.theme } } }))
  const { result } = open()

  let first, second
  await act(async () => { first = result.current.setTheme('light') })
  expect(api.put).toHaveBeenCalledTimes(1)
  await act(async () => { second = result.current.setTheme('dark') })
  expect(api.put).toHaveBeenCalledTimes(1)
  await act(async () => { held.resolve({ data: { user: { id: 7, theme: 'light' } } }); await Promise.all([first, second]) })

  expect(api.put.mock.calls.map(([, body]) => body.theme)).toEqual(['light', 'dark'])
  expect(announced).toEqual(['dark'])
  expect(result.current.theme).toBe('dark')
})

it('announces a single confirmed choice and nothing for a failed save', async () => {
  api.put.mockResolvedValueOnce({ data: { user: { id: 7, theme: 'light' } } }).mockRejectedValueOnce(new Error('503'))
  const { result } = open()

  await act(async () => { await result.current.setTheme('light') })
  await act(async () => { await result.current.setTheme('dark') })

  expect(announced).toEqual(['light'])
  expect(result.current.theme).toBe('dark')
})

it('does not write a signed-out choice to the server', async () => {
  localStorage.removeItem('auth_session')
  const { result } = open()

  await act(async () => { await result.current.setTheme('light') })

  expect(api.put).not.toHaveBeenCalled()
  expect(localStorage.getItem('theme')).toBe('light')
})
