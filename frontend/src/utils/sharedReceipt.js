import {
  SHARE_HANDLE_PARAMETER, SHARE_REFUSED, SHARE_REFUSED_PARAMETER, SHARE_REFUSALS_SHOWN_ON_PAGE,
  SHARE_TARGET_PATH, SIGN_IN_REQUIRED_SHARE,
} from '../config/sharedReceipt'

const SHARE_HANDLE = /^[0-9a-f-]{36}$/

/** Where the worker sends the browser after a share: to the stored file, to its refusal, or to sign in. */
export function sharedReceiptDestination({ handle, refused }) {
  if (handle) return `${SHARE_TARGET_PATH}?${SHARE_HANDLE_PARAMETER}=${handle}`
  if (refused === SHARE_REFUSED.SIGNED_OUT) return `/login?${SHARE_HANDLE_PARAMETER}=${SIGN_IN_REQUIRED_SHARE}`
  return `${SHARE_TARGET_PATH}?${SHARE_REFUSED_PARAMETER}=${refused}`
}

/** What the share page's address says: the file to read, or why none was kept. Anything else is ignored. */
export function sharedReceiptRequest(parameters) {
  const handle = parameters.get(SHARE_HANDLE_PARAMETER) || ''
  const refused = parameters.get(SHARE_REFUSED_PARAMETER)
  return {
    handle: SHARE_HANDLE.test(handle) ? handle : undefined,
    refused: SHARE_REFUSALS_SHOWN_ON_PAGE.includes(refused) ? refused : null,
  }
}

/** A person who was sent to sign in because of a share, and is signed in, goes to the share page to be told. */
export function shareReturnPath(search) {
  const wasSentToSignIn = new URLSearchParams(search).get(SHARE_HANDLE_PARAMETER) === SIGN_IN_REQUIRED_SHARE
  return wasSentToSignIn ? `${SHARE_TARGET_PATH}?${SHARE_REFUSED_PARAMETER}=${SHARE_REFUSED.NOT_KEPT}` : null
}
