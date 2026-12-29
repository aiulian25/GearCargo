/**
 * Passkey management.
 *
 * A passkey signs in with the device's own lock instead of a password and a
 * code. The server decides whether this deployment can offer them at all (a
 * site reached by a bare address cannot), so the panel asks rather than
 * guesses, and explains itself when the answer is no.
 *
 * Adding one asks for the password, and for a code while two-factor sign-in is
 * on: a passkey signs in on its own, so the server gives a challenge only to
 * someone who proves the factors the account already has.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { startRegistration, browserSupportsWebAuthn } from '@simplewebauthn/browser'
import api from '../../services/api'
import { useAuth } from '../../contexts/AuthContext'
import { useTranslation } from '../../contexts/LanguageContext'
import { useDateFormat } from '../../hooks/useDateFormat'
import { secondFactorFields } from '../../utils/secondFactor'
import { useConfirm } from '../ui/ConfirmDialog'

const TOO_MANY_REQUESTS_STATUS = 429
const PASSWORD_INVALID_MESSAGE_KEY = 'passkeys.errorPasswordInvalid'
const CODE_INVALID_MESSAGE_KEY = 'passkeys.errorCodeInvalid'
const FACTOR_REFUSAL_MESSAGE_KEYS = [PASSWORD_INVALID_MESSAGE_KEY, CODE_INVALID_MESSAGE_KEY]
const DISMISSED_PROMPT_ERROR_NAMES = ['NotAllowedError', 'AbortError']

function IdentityConfirmation({ password, code, requiresCode, busy, onPasswordChange, onCodeChange, onSubmit, onCancel }) {
  const { t } = useTranslation()
  const passwordId = useId()
  const codeId = useId()
  const descriptionId = useId()
  const incomplete = !password || (requiresCode && !code.trim())

  return (
    <form onSubmit={onSubmit} className="mt-4 space-y-3">
      <p id={descriptionId} className="text-sm text-(--color-text-secondary)">{t('passkeys.confirmIdentity')}</p>

      <div>
        <label htmlFor={passwordId} className="block text-xs text-(--color-text-muted) mb-1">
          {t('common.password')}
        </label>
        <input
          id={passwordId}
          type="password"
          value={password}
          onChange={(event) => onPasswordChange(event.target.value)}
          autoComplete="current-password"
          placeholder={t('twoFactor.enterPassword')}
          className="input w-full"
          aria-describedby={descriptionId}
          autoFocus
          required
        />
      </div>

      {requiresCode && (
        <div>
          <label htmlFor={codeId} className="block text-xs text-(--color-text-muted) mb-1">
            {t('twoFactor.disableCodeLabel')}
          </label>
          <input
            id={codeId}
            type="text"
            value={code}
            onChange={(event) => onCodeChange(event.target.value)}
            autoComplete="one-time-code"
            autoCapitalize="characters"
            autoCorrect="off"
            spellCheck={false}
            placeholder={t('twoFactor.codeOrBackupPlaceholder')}
            className="input w-full font-mono tracking-wider"
            required
          />
          <p className="text-2xs text-(--color-text-muted) mt-1">{t('twoFactor.disableCodeHint')}</p>
        </div>
      )}

      <div className="flex gap-3">
        <button type="button" onClick={onCancel} disabled={busy} className="btn btn-secondary flex-1">
          {t('common.cancel')}
        </button>
        <button type="submit" disabled={busy || incomplete} className="btn btn-primary flex-1">
          {busy ? t('passkeys.adding') : t('common.continue')}
        </button>
      </div>
    </form>
  )
}

export default function PasskeySettings() {
  const { t } = useTranslation()
  const { user, refreshUser } = useAuth()
  const { formatDate } = useDateFormat()
  const confirm = useConfirm()
  const openerRef = useRef(null)

  // null until the server has answered: a request that fails says nothing about this address.
  const [serverAllows, setServerAllows] = useState(null)
  const [listUnconfirmed, setListUnconfirmed] = useState(false)
  const [passkeys, setPasskeys] = useState([])
  const [loading, setLoading] = useState(true)
  const [confirmingIdentity, setConfirmingIdentity] = useState(false)
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  const [adding, setAdding] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const browserAllows = browserSupportsWebAuthn()
  const requiresCode = Boolean(user?.two_factor_enabled)

  const load = useCallback(async () => {
    try {
      const { data } = await api.get('/auth/passkeys')
      setServerAllows(Boolean(data?.available))
      setPasskeys(Array.isArray(data?.passkeys) ? data.passkeys : [])
      setListUnconfirmed(false)
    } catch {
      // The last list that was confirmed stays on screen, marked as not current.
      setListUnconfirmed(true)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const messageFrom = (requestError, fallbackKey) => {
    const body = requestError?.response?.data
    return (body?.message_key && t(body.message_key)) || body?.error || t(fallbackKey)
  }

  const enrolmentMessage = (requestError) => {
    if (requestError?.response?.status === TOO_MANY_REQUESTS_STATUS) return t('passkeys.errorTooManyAttempts')
    return messageFrom(requestError, 'passkeys.errorNotAdded')
  }

  const openIdentityForm = () => {
    setError('')
    setNotice('')
    setConfirmingIdentity(true)
  }

  const closeIdentityForm = () => {
    setConfirmingIdentity(false)
    setPassword('')
    setCode('')
  }

  const cancelIdentityForm = () => {
    // Render the Add button again before handing focus back to it.
    flushSync(closeIdentityForm)
    openerRef.current?.focus()
  }

  const handleEnrolmentFailure = async (requestError) => {
    // A person who dismisses the browser prompt has not hit an error.
    if (DISMISSED_PROMPT_ERROR_NAMES.includes(requestError?.name)) {
      closeIdentityForm()
      return
    }
    setError(enrolmentMessage(requestError))
    const refusedKey = requestError?.response?.data?.message_key
    // Past the factors, the password and the code were used up: the person starts again.
    if (!FACTOR_REFUSAL_MESSAGE_KEYS.includes(refusedKey)) {
      closeIdentityForm()
      return
    }
    // Two-factor sign-in was turned on elsewhere; reload it so the code field appears.
    const codeFieldMissing = !requiresCode && refusedKey === CODE_INVALID_MESSAGE_KEY
    if (codeFieldMissing) await refreshUser()
  }

  const addPasskey = async (event) => {
    event.preventDefault()
    setError('')
    setNotice('')
    setAdding(true)
    try {
      const { data: options } = await api.post('/auth/passkeys/options', { password, ...secondFactorFields(code) })
      const credential = await startRegistration({ optionsJSON: options })
      const { data } = await api.post('/auth/passkeys', { credential })
      setPasskeys((current) => [...current, data.passkey])
      setNotice(t('passkeys.added'))
      closeIdentityForm()
    } catch (requestError) {
      await handleEnrolmentFailure(requestError)
    } finally {
      setAdding(false)
    }
  }

  const removePasskey = async (passkey) => {
    setError('')
    setNotice('')
    const confirmed = await confirm({
      title: t('passkeys.removeTitle'),
      message: t('passkeys.removeConfirm', { name: passkey.name }),
      confirmLabel: t('passkeys.remove'),
      destructive: true,
    })
    if (!confirmed) return
    try {
      await api.delete(`/auth/passkeys/${passkey.id}`)
      setPasskeys((current) => current.filter((row) => row.id !== passkey.id))
      setNotice(t('passkeys.removed'))
    } catch (requestError) {
      // Without an answer nobody knows whether it was removed: say so and read the list again.
      const answered = Boolean(requestError?.response)
      setError(answered ? messageFrom(requestError, 'passkeys.errorNotRemoved') : t('passkeys.removalUnknown'))
      await load()
    }
  }

  if (loading) return null

  const hostUnsupported = serverAllows === false
  const usable = serverAllows === true && browserAllows && !listUnconfirmed

  return (
    <div className="card">
      <h3 className="text-lg font-semibold text-(--color-text-primary)">
        {t('passkeys.title')}
      </h3>
      <p className="mt-1 text-sm text-(--color-text-muted)">{t('passkeys.description')}</p>

      {hostUnsupported && (
        <p className="mt-3 text-sm text-(--color-text-muted)" role="status">{t('passkeys.unavailableHere')}</p>
      )}
      {serverAllows === true && !browserAllows && (
        <p className="mt-3 text-sm text-(--color-text-muted)" role="status">{t('passkeys.unavailableBrowser')}</p>
      )}
      {listUnconfirmed && (
        <div className="mt-3 flex flex-wrap items-center gap-3" role="alert">
          <p className="text-sm text-red-500">
            {t(passkeys.length > 0 ? 'passkeys.listMayBeOutdated' : 'passkeys.listNotLoaded')}
          </p>
          <button type="button" className="btn btn-secondary btn-sm min-h-11" onClick={load}>{t('common.retry')}</button>
        </div>
      )}

      {error && (
        <p className="mt-3 text-sm text-red-500" role="alert">{error}</p>
      )}
      {notice && (
        <p className="mt-3 text-sm text-green-500" role="status">{notice}</p>
      )}

      {passkeys.length > 0 && (
        <ul className="mt-4 divide-y divide-(--color-border)">
          {passkeys.map((passkey) => (
            <li key={passkey.id} className="flex items-center justify-between gap-3 py-3">
              <span className="min-w-0">
                <span className="block truncate text-(--color-text-primary)">{passkey.name}</span>
                <small className="block text-xs text-(--color-text-muted)">
                  {passkey.last_used_at
                    ? t('passkeys.lastUsed', { date: formatDate(passkey.last_used_at) })
                    : t('passkeys.neverUsed')}
                  {passkey.other_relying_party
                    ? ` · ${t('passkeys.madeForOtherAddress', { host: passkey.other_relying_party })}`
                    : ''}
                </small>
              </span>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => removePasskey(passkey)}
              >
                {t('passkeys.remove')}
              </button>
            </li>
          ))}
        </ul>
      )}

      {passkeys.length === 0 && usable && (
        <p className="mt-4 text-sm text-(--color-text-muted)">{t('passkeys.empty')}</p>
      )}

      {!confirmingIdentity && (
        <button
          ref={openerRef}
          type="button"
          className="btn btn-primary mt-4"
          onClick={openIdentityForm}
          disabled={!usable}
        >
          {t('passkeys.add')}
        </button>
      )}

      {confirmingIdentity && (
        <IdentityConfirmation
          password={password}
          code={code}
          requiresCode={requiresCode}
          busy={adding}
          onPasswordChange={setPassword}
          onCodeChange={setCode}
          onSubmit={addPasskey}
          onCancel={cancelIdentityForm}
        />
      )}

    </div>
  )
}
