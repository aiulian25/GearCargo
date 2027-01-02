// Shared between the worker, which stores a shared file, and the page it sends the browser to.
export const SHARE_TARGET_PATH = '/share-target'
export const SHARE_HANDLE_PARAMETER = 'share'
export const SHARE_REFUSED_PARAMETER = 'refused'
export const SIGN_IN_REQUIRED_SHARE = 'sign-in-required'
export const SHARED_FILE_LIMIT_BYTES = 10 * 1024 * 1024
// Why a shared file was not kept. The value is also the locale key under shareTarget.refused.
export const SHARE_REFUSED = { SIGNED_OUT: 'signedOut', TOO_LARGE: 'tooLarge', EMPTY: 'empty', NOT_KEPT: 'notKept' }
export const SHARE_REFUSALS_SHOWN_ON_PAGE = [SHARE_REFUSED.TOO_LARGE, SHARE_REFUSED.EMPTY, SHARE_REFUSED.NOT_KEPT]
