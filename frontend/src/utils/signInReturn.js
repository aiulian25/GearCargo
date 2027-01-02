import {
  REMINDER_PARAMETER, reminderAuthPath, reminderIdFromPath, reminderPath, reminderReturnPath,
} from './reminderRoutes'
import { PROFILE_PAGE_PATH, profileTabNamed, profileTabPath } from './profileTabs'
import { shareReturnPath } from './sharedReceipt'

// Sign-in returns the person only to a destination named here: a reminder, a tab of the Profile page, or the
// share page when a shared file was not kept.
// The sign-in pages carry the destination's name, never a path, so a crafted address cannot send anyone elsewhere.
const PROFILE_TAB_PARAMETER = 'profileTab'

function requestedProfileTab(pathname, hash, parameters) {
  const tabInAddress = pathname === PROFILE_PAGE_PATH ? profileTabNamed(hash.slice(1)) : null
  return tabInAddress || profileTabNamed(parameters.get(PROFILE_TAB_PARAMETER))
}

/** `page` with the destination this address asks for, such as /login?profileTab=password, or `page` alone. */
export function signInPath(page, { pathname = '', search = '', hash = '' }) {
  const parameters = new URLSearchParams(search)
  const reminderId = reminderIdFromPath(pathname) || parameters.get(REMINDER_PARAMETER)
  if (reminderPath(reminderId)) return reminderAuthPath(page, reminderId)
  const profileTab = requestedProfileTab(pathname, hash, parameters)
  return profileTab ? `${page}?${PROFILE_TAB_PARAMETER}=${profileTab}` : page
}

/** Where a sign-in page sends the person once they are signed in. */
export function signInReturnPath(search) {
  const profileTab = new URLSearchParams(search).get(PROFILE_TAB_PARAMETER)
  return profileTabPath(profileTab) || shareReturnPath(search) || reminderReturnPath(search)
}
