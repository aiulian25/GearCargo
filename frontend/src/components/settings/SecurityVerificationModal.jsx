import { useState, useEffect } from 'react'
import { useTranslation } from '../../contexts/LanguageContext'

/** Asks for the password, and the 2FA code when two-factor sign-in is on, before a sensitive change. */
export default function SecurityVerificationModal({ isOpen, onClose, onVerify, requires2FA, isVerifying }) {
  const { t } = useTranslation()
  const [password, setPassword] = useState('')
  const [totpCode, setTotpCode] = useState('')
  const [error, setError] = useState('')
  
  const handleSubmit = (e) => {
    e.preventDefault()
    setError('')
    
    if (!password) {
      setError(t('profile.passwordRequired') || 'Password is required')
      return
    }
    
    if (requires2FA && !totpCode) {
      setError(t('profile.totpRequired') || '2FA code is required')
      return
    }
    
    onVerify(password, totpCode)
  }
  
  // Reset state when modal opens/closes
  useEffect(() => {
    if (!isOpen) {
      setPassword('')
      setTotpCode('')
      setError('')
    }
  }, [isOpen])
  
  if (!isOpen) return null
  
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50">
      <div className="bg-(--color-bg-card) rounded-2xl p-6 w-full max-w-sm border border-(--color-border)">
        <div className="flex items-center gap-3 mb-4">
          <div className="w-10 h-10 rounded-full bg-amber-500/20 flex items-center justify-center">
            <span className="material-icons-outlined text-amber-500">lock</span>
          </div>
          <div>
            <h3 className="text-base font-semibold">{t('profile.verifyIdentity') || 'Verify Your Identity'}</h3>
            <p className="text-xs text-(--color-text-secondary)">
              {t('profile.verifyIdentityDesc') || 'Enter your password to confirm changes'}
            </p>
          </div>
        </div>
        
        <form onSubmit={handleSubmit} className="space-y-4">
          {error && (
            <div className="bg-red-500/10 border border-red-500/20 text-red-500 px-3 py-2 rounded-lg text-sm">
              {error}
            </div>
          )}
          
          <div>
            <label htmlFor="security-verification-password" className="block text-xs text-(--color-text-muted) mb-1">
              {t('profile.currentPassword') || 'Current Password'}
            </label>
            <input
              id="security-verification-password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="input"
              placeholder="••••••••"
              autoFocus
            />
          </div>
          
          {requires2FA && (
            <div>
              <label htmlFor="security-verification-totp" className="block text-xs text-(--color-text-muted) mb-1">
                {t('profile.twoFactorCode') || '2FA Code'}
              </label>
              <input
                id="security-verification-totp"
                type="text"
                value={totpCode}
                onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                className="input text-center tracking-widest"
                placeholder="000000"
                maxLength={6}
              />
            </div>
          )}
          
          <div className="flex gap-3 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="flex-1 py-3 rounded-xl bg-(--color-bg-tertiary) font-medium text-sm"
            >
              {t('common.cancel') || 'Cancel'}
            </button>
            <button
              type="submit"
              disabled={isVerifying}
              className="flex-1 py-3 rounded-xl bg-(--color-accent) text-white font-medium text-sm disabled:opacity-50"
            >
              {isVerifying ? (t('common.verifying') || 'Verifying...') : (t('common.confirm') || 'Confirm')}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
