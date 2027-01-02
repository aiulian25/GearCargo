// Stale app-shell recovery.
// Every route is code-split via React.lazy(), so after a new deploy an open tab running the previous
// shell can ask for a hashed chunk that no longer exists on the server. Vite reports that as
// `vite:preloadError`; one reload picks up the fresh shell. A short cooldown keeps a chunk that is
// genuinely unrecoverable from reloading in a loop.
export const RELOAD_KEY = 'gc_chunk_reload_at'
export const RELOAD_COOLDOWN_MILLISECONDS = 10000

/**
 * Handles one `vite:preloadError`. Only the event that triggers a reload is marked handled. Marking a
 * second failure handled as well let Vite hand React an undefined module, and the router replaced
 * the whole signed-in shell with its own error page (FIX-150); now the failure reaches the page's
 * error boundary, which keeps the shell and offers to try again.
 */
export function recoverFromStaleChunk(event, { storage = sessionStorage, now = Date.now, reload = () => window.location.reload() } = {}) {
  const last = Number(storage.getItem(RELOAD_KEY) || 0)
  if (now() - last < RELOAD_COOLDOWN_MILLISECONDS) return false
  event.preventDefault()
  storage.setItem(RELOAD_KEY, String(now()))
  reload()
  return true
}
