// What the server is sent to disconnect every calendar: no source, sync off.
// It cancels the changes still waiting for the removed sources.
export const DISCONNECT_ALL = { enabled: false, sources: [] }

export const REMOVE_LOCALLY = 'local'
export const DISCONNECT_SAVED = 'disconnect'

// Removing a source edits the list on screen until Save, as before. The
// exception is the last one while a calendar is stored on the server: an empty
// list cannot be saved from the source form, so that removal is its own
// confirmed step.
export function removalPlan(sources, sourceId, savedSourceIds) {
  const remaining = sources.filter(source => source.id !== sourceId)
  const emptiesTheList = remaining.length === 0 && remaining.length !== sources.length
  if (emptiesTheList && savedSourceIds.length > 0) return { kind: DISCONNECT_SAVED }
  return { kind: REMOVE_LOCALLY, sources: remaining }
}
