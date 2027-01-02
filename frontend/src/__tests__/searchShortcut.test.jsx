// FIX-153: the search shortcut opens search, except while a dialog owns the keyboard.
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, renderHook } from '@testing-library/react'
import { useSearchShortcut } from '../hooks/useDialogFocus'

afterEach(cleanup)

it.each([['Ctrl', { ctrlKey: true }], ['Cmd', { metaKey: true }]])('%s+K opens search on the page', (_name, modifier) => {
  const setSearchOpen = vi.fn()
  renderHook(() => useSearchShortcut(setSearchOpen))
  fireEvent.keyDown(window, { key: 'k', ...modifier })
  expect(setSearchOpen).toHaveBeenCalledWith(true)
})

it.each([
  ['a leave prompt', <div role="dialog" aria-modal="true">Unsaved changes</div>],
  ['a warning', <div role="alertdialog">Codes not saved</div>],
])('does not open search behind %s', (_name, dialog) => {
  const setSearchOpen = vi.fn()
  render(dialog)
  renderHook(() => useSearchShortcut(setSearchOpen))
  const shortcut = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true })
  window.dispatchEvent(shortcut)
  expect(setSearchOpen).not.toHaveBeenCalled()
  expect(shortcut.defaultPrevented).toBe(true)
})
