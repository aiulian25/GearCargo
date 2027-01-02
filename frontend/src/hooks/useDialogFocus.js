import { useEffect } from 'react'

// Any dialog that takes the keyboard from the page while it is open.
export const OPEN_MODAL_SELECTOR = '[role="dialog"][aria-modal="true"], [role="alertdialog"]'

const SEARCH_KEY = 'k'
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

// While a dialog is shown it owns the keyboard: focus moves into it, Tab and Shift+Tab stay inside, and
// focus returns to where it was when the dialog goes (FIX-153).
export function useDialogFocus(shown, dialogRef) {
  useEffect(() => {
    const dialog = dialogRef.current
    if (!shown || !dialog) return undefined
    const opener = document.activeElement
    const focusables = () => [...dialog.querySelectorAll(FOCUSABLE)]
    ;(focusables()[0] ?? dialog).focus()

    const keepTabInside = event => {
      if (event.key !== 'Tab') return
      const items = focusables()
      const first = items[0]
      const last = items[items.length - 1]
      const leavingBackwards = event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))
      const leavingForwards = !event.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))
      if (!items.length) {
        event.preventDefault()
        return
      }
      if (leavingBackwards) {
        event.preventDefault()
        last.focus()
        return
      }
      if (leavingForwards) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', keepTabInside)
    return () => {
      document.removeEventListener('keydown', keepTabInside)
      if (opener?.isConnected) opener.focus()
    }
  }, [shown, dialogRef])
}

// Ctrl+K or Cmd+K opens search, unless a dialog is open: that dialog owns the keyboard, and search
// opened behind it took focus and Escape from it (FIX-153).
export function useSearchShortcut(setSearchOpen) {
  useEffect(() => {
    const openSearch = event => {
      if (!(event.ctrlKey || event.metaKey) || event.key !== SEARCH_KEY) return
      event.preventDefault()
      if (document.querySelector(OPEN_MODAL_SELECTOR)) return
      setSearchOpen(true)
    }
    window.addEventListener('keydown', openSearch)
    return () => window.removeEventListener('keydown', openSearch)
  }, [setSearchOpen])
}
