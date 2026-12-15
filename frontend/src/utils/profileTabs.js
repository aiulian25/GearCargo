// A link opens a tab of the Profile page by name: /settings/profile#password.
// The server's sign-in alert e-mails carry these names (backend/app/services/email_service.py).
export const PROFILE_PAGE_PATH = '/settings/profile'
export const PROFILE_DETAILS_TAB = 'profile'
export const PASSWORD_TAB = 'password'
export const SECURITY_TAB = 'security'
export const PROFILE_PAGE_TABS = Object.freeze([PROFILE_DETAILS_TAB, PASSWORD_TAB, SECURITY_TAB])

export function profileTabNamed(name) {
  return PROFILE_PAGE_TABS.includes(name) ? name : null
}

// Any other hash is an anchor inside the first tab, such as the location card's.
export function profileTabForHash(hash) {
  return profileTabNamed(hash.slice(1)) || PROFILE_DETAILS_TAB
}

export function profileTabPath(name) {
  return profileTabNamed(name) ? `${PROFILE_PAGE_PATH}#${name}` : null
}
