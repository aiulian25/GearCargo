// FIX-148 and FIX-149: the update button, its dialog and "Later" are about one hint, and a worker
// installation that stops leaves the action usable.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { translations } from '../i18n/translations'

const CLIENT = { version: '1.15.1', gitSha: 'aaaaaaa', buildDate: '2026-12-01T00:00:00Z' }
const DEPLOYMENT = { version: '1.15.2', git_sha: 'bbbbbbb', build_date: '2026-12-10T00:00:00Z' }
const RELEASE = { version: '1.15.3', url: 'https://example.invalid/releases/v1.15.3' }
const POLL_MILLISECONDS = 30 * 60 * 1000
const INSTALL_WAIT_MILLISECONDS = 60 * 1000
const texts = translations.en.update

vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ isAuthenticated: true }) }))
vi.mock('../contexts/LanguageContext', () => ({
  useTranslation: () => ({ language: 'en', t: key => key.split('.').reduce((value, part) => value?.[part], translations.en) }),
}))
vi.mock('../config/build', () => ({ BUILD: CLIENT, IS_PUBLISHED_BUILD: true, IS_DEV_BUILD: false }))

const { UpdateProvider } = await import('../contexts/UpdateContext')
const { default: UpdateModal } = await import('../components/PWA/UpdateModal')
const { default: UpdatePill } = await import('../components/PWA/UpdatePill')

let server, reload
const sameBuild = { version: CLIENT.version, git_sha: CLIENT.gitSha, build_date: CLIENT.buildDate }

beforeEach(() => {
  vi.useFakeTimers()
  server = { ...DEPLOYMENT, latest_release: RELEASE }
  vi.stubGlobal('fetch', vi.fn(async address => String(address).startsWith('/api/app-version')
    ? { ok: true, json: async () => server } : { ok: false }))
  reload = vi.fn()
  vi.stubGlobal('location', { ...window.location, reload })
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); delete navigator.serviceWorker })

async function open() {
  await act(async () => { render(<UpdateProvider><UpdatePill /><UpdateModal /></UpdateProvider>) })
  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
}
const pill = () => screen.queryByRole('button', { name: texts.pillAria })
const press = name => act(async () => { fireEvent.click(screen.getByRole('button', { name })) })
const openDialog = () => act(async () => { fireEvent.click(pill()) })
const offersDeployment = () => !!screen.queryByRole('button', { name: texts.updateNow })
const offersRelease = () => !!screen.queryByRole('link', { name: texts.viewRelease })

describe('the hint the update button is about', () => {
  it('offers the deployment first, and after Later only the release', async () => {
    await open()
    await openDialog()
    expect(offersDeployment()).toBe(true)
    expect(offersRelease()).toBe(false)

    await press(texts.later)
    await openDialog()
    expect(offersDeployment()).toBe(false)
    expect(offersRelease()).toBe(true)
    expect(screen.getByRole('link', { name: texts.viewRelease }).getAttribute('href')).toBe(RELEASE.url)

    await press(texts.later)
    expect(pill()).toBeNull()
  })

  it('keeps a put-off deployment put off at the next check, and offers a new server build', async () => {
    await open()
    await openDialog()
    await press(texts.later)

    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MILLISECONDS) })
    await openDialog()
    expect(offersDeployment()).toBe(false)
    expect(offersRelease()).toBe(true)
    await act(async () => { fireEvent.keyDown(document, { key: 'Escape' }) })

    server = { ...server, git_sha: 'ccccccc' }
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MILLISECONDS) })
    await openDialog()
    expect(offersDeployment()).toBe(true)
  })

  it('shows a deployment alone and a release alone as themselves', async () => {
    server = { ...DEPLOYMENT }
    await open()
    await openDialog()
    expect(offersDeployment()).toBe(true)
    await press(texts.later)
    expect(pill()).toBeNull()
    cleanup()

    server = { ...sameBuild, latest_release: RELEASE }
    await open()
    await openDialog()
    expect(offersRelease()).toBe(true)
    expect(offersDeployment()).toBe(false)
  })

  it('goes back to the release when the connection drops and to the deployment when it returns', async () => {
    await open()
    await act(async () => { window.dispatchEvent(new Event('offline')) })
    await openDialog()
    expect(offersRelease()).toBe(true)
    await act(async () => { fireEvent.keyDown(document, { key: 'Escape' }) })

    await act(async () => { window.dispatchEvent(new Event('online')); await vi.advanceTimersByTimeAsync(0) })
    await openDialog()
    expect(offersDeployment()).toBe(true)
  })
})

describe('applying an update whose worker is still installing', () => {
  function installingWorker() {
    const worker = Object.assign(new EventTarget(), { state: 'installing', postMessage: vi.fn() })
    worker.becomes = state => { worker.state = state; worker.dispatchEvent(new Event('statechange')) }
    return worker
  }
  function registerWorker(worker) {
    const registration = { waiting: null, installing: worker, update: vi.fn(async () => {}) }
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: Object.assign(new EventTarget(), {
      getRegistration: async () => registration,
    }) })
    return registration
  }
  const skipWaitingMessages = worker => worker.postMessage.mock.calls.filter(([message]) => message.type === 'SKIP_WAITING').length
  const applyButton = () => screen.getByRole('button', { name: new RegExp(`${texts.updateNow}|${texts.updating}`) })

  it.each([
    ['becomes redundant', async worker => { await act(async () => worker.becomes('redundant')) }],
    ['never finishes', async () => { await act(async () => { await vi.advanceTimersByTimeAsync(INSTALL_WAIT_MILLISECONDS) }) }],
  ])('frees the action and says so when the worker %s, then succeeds on a retry', async (_name, stop) => {
    const failing = installingWorker()
    const registration = registerWorker(failing)
    await open()
    await openDialog()

    await press(texts.updateNow)
    expect(applyButton().disabled).toBe(true)
    await stop(failing)

    expect(applyButton().disabled).toBe(false)
    expect(screen.getByRole('alert').textContent).toBe(texts.installFailed)
    expect(skipWaitingMessages(failing)).toBe(0)
    expect(reload).not.toHaveBeenCalled()

    // A late event from the abandoned worker changes nothing.
    await act(async () => failing.becomes('installed'))
    expect(skipWaitingMessages(failing)).toBe(0)

    const next = installingWorker()
    registration.installing = next
    await press(texts.updateNow)
    await act(async () => next.becomes('installed'))
    expect(skipWaitingMessages(next)).toBe(1)
    await act(async () => { navigator.serviceWorker.dispatchEvent(new Event('controllerchange')); await vi.advanceTimersByTimeAsync(5000) })
    expect(reload).toHaveBeenCalledOnce()
  })

  it('reloads once when the new worker takes control late', async () => {
    const worker = installingWorker()
    registerWorker(worker)
    await open()
    await openDialog()
    await press(texts.updateNow)
    await act(async () => worker.becomes('installed'))

    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    await act(async () => { navigator.serviceWorker.dispatchEvent(new Event('controllerchange')) })

    expect(reload).toHaveBeenCalledOnce()
  })

  it('reloads when there is no worker to install', async () => {
    await open()
    await openDialog()
    await press(texts.updateNow)

    expect(reload).toHaveBeenCalledOnce()
  })
})

// FIX-153: the update dialog owns the keyboard while it is open and gives focus back when it closes.
describe('keyboard in the update dialog', () => {
  it('moves focus in, keeps Tab inside both ways, and returns focus to the button that opened it', async () => {
    await open()
    pill().focus()
    await openDialog()
    const dialog = screen.getByRole('dialog')
    const inside = [...dialog.querySelectorAll('a[href], button:not([disabled])')]
    expect(dialog.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).toBe(inside[0])

    inside.at(-1).focus()
    fireEvent.keyDown(document, { key: 'Tab' })
    expect(document.activeElement).toBe(inside[0])
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(inside.at(-1))

    await act(async () => { fireEvent.keyDown(document, { key: 'Escape' }) })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(pill())
  })
})

// FIX-154: release notes appear only for the version on offer, from the newest read.
describe('release notes of the offered version', () => {
  const notesFor = (version, title) => ({ ok: true, json: async () => ({ version, notes: { en: [{ type: 'new', title, desc: '' }] } }) })

  function serve(answers) {
    vi.stubGlobal('fetch', vi.fn(async address => {
      const url = String(address)
      if (url.startsWith('/api/app-version')) return { ok: true, json: async () => server }
      return answers.shift()?.() ?? { ok: false }
    }))
  }

  it('drops the previous version\'s notes when the new version\'s notes cannot be read', async () => {
    server = { ...DEPLOYMENT, git_sha: 'bbbbbbb', version: '1.15.2' }
    serve([() => notesFor('1.15.2', 'Note B'), () => { throw new Error('offline') }])
    await open()
    await openDialog()
    expect(screen.getByText('Note B')).toBeTruthy()
    await press(texts.later)

    server = { ...DEPLOYMENT, git_sha: 'ccccccc', version: '1.15.3' }
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MILLISECONDS) })
    await openDialog()
    expect(screen.queryByText('Note B')).toBeNull()
  })

  it('keeps the newest notes when an older read answers last', async () => {
    const heldOld = Promise.withResolvers()
    server = { ...DEPLOYMENT, git_sha: 'bbbbbbb', version: '1.15.2' }
    serve([() => heldOld.promise, () => notesFor('1.15.2', 'Note C')])
    await open()
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MILLISECONDS) })
    await act(async () => { heldOld.resolve(notesFor('1.15.2', 'Note B')) })
    await openDialog()
    expect(screen.getByText('Note C')).toBeTruthy()
    expect(screen.queryByText('Note B')).toBeNull()
  })

  it('ignores notes that belong to another version', async () => {
    server = { ...DEPLOYMENT, git_sha: 'bbbbbbb', version: '1.15.2' }
    serve([() => notesFor('1.15.1', 'Older note')])
    await open()
    await openDialog()
    expect(screen.queryByText('Older note')).toBeNull()
  })
})
