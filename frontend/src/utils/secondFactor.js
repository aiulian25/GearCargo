const AUTHENTICATOR_CODE_PATTERN = /^\d{6}$/

// Six digits are an authenticator code; anything else is tried as a backup code.
export function secondFactorFields(code) {
  const value = code.trim()
  if (!value) return {}
  return AUTHENTICATOR_CODE_PATTERN.test(value) ? { totp_code: value } : { backup_code: value }
}
