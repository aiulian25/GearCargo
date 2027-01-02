// The server's password check answers strength_score (0-100) and strength (weak, medium or strong).
const STRONG_SCORE = 70
const MEDIUM_SCORE = 50
const FULL_SCORE = 100

export const STRENGTH_STYLES = {
  strong: { bar: 'bg-green-500', text: 'text-green-500', labelKey: 'profile.passwordStrong' },
  medium: { bar: 'bg-amber-500', text: 'text-amber-500', labelKey: 'profile.passwordMedium' },
  weak: { bar: 'bg-red-500', text: 'text-red-500', labelKey: 'profile.passwordWeak' },
}

export function serverStrength(data) {
  const score = Math.min(FULL_SCORE, Math.max(0, Number(data?.strength_score) || 0))
  const strong = data?.strength === 'strong' || score >= STRONG_SCORE
  const medium = data?.strength === 'medium' || score >= MEDIUM_SCORE
  if (strong) return { score, level: 'strong' }
  if (medium) return { score, level: 'medium' }
  return { score, level: 'weak' }
}
