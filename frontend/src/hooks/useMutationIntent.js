import { useRef } from 'react'
import { mutationOptions } from '../utils/mutationProtocol'

export function useMutationIntent() {
  const intent = useRef(null)
  if (!intent.current) {
    let key = crypto.randomUUID()
    let revision
    intent.current = {
      capture(record) { revision = record.revision; key = crypto.randomUUID() },
      options() { return mutationOptions(revision, key) },
    }
  }
  return intent.current
}

// FIX-169: one operation key for one request as it stands on screen. `signature` describes what is
// about to be sent; while it stays the same a retry carries the same key, so the server answers it
// from the first attempt instead of doing the work twice. Call finish() once the request has
// succeeded: the next one, even an identical one, is a new operation.
export function useOperationKey(signature) {
  const held = useRef({ signature: undefined, request: null })
  if (held.current.signature !== signature) held.current = { signature, request: mutationOptions(null) }
  return {
    request: held.current.request,
    finish() { held.current = { signature: undefined, request: null } },
  }
}
