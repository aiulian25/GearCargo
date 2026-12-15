/* eslint-disable no-undef */
// Whole passkey ceremonies in real Chromium: a virtual authenticator enrols, signs in, is refused and is removed.
//
// Start backend/tests/browser_passkey_fixture.py under Gunicorn, bound to a Unix socket, with
// GC_BROWSER_QUEUE_TEST=1, GC_BROWSER_CSRF_TEST=1, CSRF_TRUSTED_ORIGINS=http://cars.gearcargo.test:51913,
// REDIS_URL naming a disposable Redis and a synthetic ENCRYPTION_KEY. Then, from the repository root, set
// GC_FRONTEND to the built frontend and GC_BACKEND_SOCKET to the socket (optionally GC_BROWSER_OUTPUT and
// PLAYWRIGHT_MODULE) and run `node frontend/browser-tests/passkeyCeremony.mjs`. The runner binds loopback port
// 51913 and resolves its one test host locally. Its secure-context flag makes Chromium offer WebAuthn and the
// service worker over local HTTP; Playwright's headless shell ignores that flag, so GC_CHROMIUM has to name a
// full Chromium.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import http from 'node:http'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'

const root = resolve(process.env.GC_FRONTEND || '.')
const output = resolve(process.env.GC_BROWSER_OUTPUT || '/tmp/gearcargo-passkeys/browser')
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright')

const PORT = 51913
const LOOPBACK = '127.0.0.1'
const RELYING_PARTY = 'cars.gearcargo.test'
const origin = `http://${RELYING_PARTY}:${PORT}`
const LOCALE = 'en-GB'
const SIGN_IN_PAGE = '/login'
const SETTINGS_PAGE = '/settings'
const API_PREFIX = '/api/'
const ACCOUNT_API = '/api/auth/me'
const SIGN_OUT_API = '/api/auth/logout'
const PASSKEY_API = '/api/auth/passkeys'
const ENROLMENT_OPTIONS_API = `${PASSKEY_API}/options`
const SIGN_IN_OPTIONS_API = `${PASSKEY_API}/login/options`
const SIGN_IN_API = `${PASSKEY_API}/login`
const POST = 'POST'
const OK = 200, CREATED = 201, UNAUTHORIZED = 401, NOT_FOUND = 404, BAD_GATEWAY = 502
const POLL_MILLISECONDS = 100
const POLL_ATTEMPTS = 300
// The fields of the sign-in page, by the attributes the page gives them, and the box Settings puts each section in.
const FIELD = { email: 'input[name="email"]', password: 'input[name="password"]', submit: 'button[type="submit"]',
  code: 'input[autocomplete="one-time-code"]' }
const SETTINGS_CARD = '.card'

// The synthetic account of backend/tests/browser_queue_fixture.py, with the second factor that
// backend/tests/browser_passkey_fixture.py gives it.
const ACCOUNT = { email: 'queue-a@example.invalid', username: 'queue_A', password: 'BrowserFixture123!',
  totpSecret: 'GEARCARGOPASSKEYFIXTURE234567ABC', backupCode: 'DEADBEEF' }

// What the pages say, in the English the browser context asks for.
const TEXT = {
  addPasskey: 'Add a passkey', password: 'Password', code: 'Authentication code', proceed: 'Continue',
  added: 'Passkey added.', neverUsed: 'Never used', lastUsed: /^Last used /,
  notAdded: 'That passkey could not be added. Please try again.',
  passkeys: 'Passkeys', remove: 'Remove', removed: 'Passkey removed.', signOut: 'Logout',
  signInWithPasskey: 'Sign in with a passkey', refused: 'That passkey was not accepted. Try your password instead.',
}

const TOTP_STEP_MILLISECONDS = 30_000
const TOTP_DIGITS = 6
const TOTP_DIGEST = 'sha1'
const TOTP_COUNTER_BYTES = 8
const TOTP_OFFSET_MASK = 0xf
const TOTP_CODE_MASK = 0x7fffffff
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const BASE32_BITS = 5
const BYTE_BITS = 8
const BINARY = 2
const DECIMAL = 10
const LEADING_ZERO = '0'

function base32Bytes(text) {
  const bitsOf = letter => BASE32_ALPHABET.indexOf(letter).toString(BINARY).padStart(BASE32_BITS, LEADING_ZERO)
  const bytes = [...text].map(bitsOf).join('').match(new RegExp(`.{${BYTE_BITS}}`, 'g'))
  return Buffer.from(bytes.map(byte => parseInt(byte, BINARY)))
}

function totpCode(step) {
  const counter = Buffer.alloc(TOTP_COUNTER_BYTES)
  counter.writeBigUInt64BE(BigInt(step))
  const digest = crypto.createHmac(TOTP_DIGEST, base32Bytes(ACCOUNT.totpSecret)).update(counter).digest()
  const offset = digest.at(-1) & TOTP_OFFSET_MASK
  const code = (digest.readUInt32BE(offset) & TOTP_CODE_MASK) % DECIMAL ** TOTP_DIGITS
  return String(code).padStart(TOTP_DIGITS, LEADING_ZERO)
}

// The server takes a code once, from the current 30-second step or the one on either side of it.
let lastStepUsed = 0
function nextCode() {
  lastStepUsed = Math.max(Math.floor(Date.now() / TOTP_STEP_MILLISECONDS), lastStepUsed + 1)
  return totpCode(lastStepUsed)
}

const CONTENT_TYPES = { '.js': 'application/javascript', '.css': 'text/css', '.html': 'text/html',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon' }
const observed = [], results = []

function proxyToFixture(request, response) {
  const seen = { method: request.method, path: request.url }
  observed.push(seen)
  const upstream = http.request({ socketPath: process.env.GC_BACKEND_SOCKET, method: request.method,
    path: request.url, headers: request.headers }, answer => {
    seen.status = answer.statusCode
    response.writeHead(answer.statusCode, answer.headers)
    answer.pipe(response)
  })
  upstream.on('error', () => { response.statusCode = BAD_GATEWAY; response.end('Fixture unavailable') })
  request.pipe(upstream)
}

async function serveFrontend(request, response) {
  const path = request.url.split('?')[0]
  // Every page of the application is index.html; only its files carry an extension.
  const file = join(root, 'dist', extname(path) ? path : 'index.html')
  try {
    const body = await readFile(file)
    response.setHeader('Content-Type', CONTENT_TYPES[extname(file)] || 'application/octet-stream')
    response.setHeader('Cache-Control', 'no-store')
    response.end(body)
  } catch { response.statusCode = NOT_FOUND; response.end('Not found') }
}

const server = http.createServer((request, response) => {
  if (request.url.startsWith(API_PREFIX)) return proxyToFixture(request, response)
  return serveFrontend(request, response)
})
await mkdir(output, { recursive: true })
await new Promise(listening => server.listen(PORT, LOOPBACK, listening))

const browser = await chromium.launch({ headless: true, executablePath: process.env.GC_CHROMIUM,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--no-proxy-server',
    `--host-resolver-rules=MAP ${RELYING_PARTY} ${LOOPBACK}`,
    `--unsafely-treat-insecure-origin-as-secure=${origin}`] })
const context = await browser.newContext({ locale: LOCALE })
const page = await context.newPage()

// One platform authenticator with a working lock, as a phone or a laptop has.
const devtools = await context.newCDPSession(page)
await devtools.send('WebAuthn.enable')
const { authenticatorId } = await devtools.send('WebAuthn.addVirtualAuthenticator', { options: {
  protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true,
  isUserVerified: true, automaticPresenceSimulation: true } })
const heldCredentials = async () => (await devtools.send('WebAuthn.getCredentials', { authenticatorId })).credentials
const passTheLock = isUserVerified => devtools.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified })

const pause = milliseconds => new Promise(elapsed => setTimeout(elapsed, milliseconds))
async function until(condition, label) {
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt++) {
    if (await condition()) return
    await pause(POLL_MILLISECONDS)
  }
  throw new Error(`Timed out: ${label}`)
}

const statusOf = (requests, method, path) =>
  requests.find(row => row.method === method && row.path === path)?.status ?? null
const onSignInPage = () => new URL(page.url()).pathname.startsWith(SIGN_IN_PAGE)
const leaveSignInPage = () => page.waitForURL(url => !url.pathname.startsWith(SIGN_IN_PAGE))
const passkeyCard = () =>
  page.locator(SETTINGS_CARD, { has: page.getByRole('heading', { name: TEXT.passkeys, exact: true }) })
const passkeyButton = () => page.getByRole('button', { name: TEXT.signInWithPasskey, exact: true })

const account = () => page.evaluate(async path => {
  const answer = await fetch(path, { credentials: 'same-origin', cache: 'no-store' })
  const body = await answer.json().catch(() => null)
  return { status: answer.status, username: body?.username ?? null, twoFactor: body?.two_factor_enabled ?? null }
}, ACCOUNT_API)
const storedPasskeys = () => page.evaluate(async path => {
  const answer = await fetch(path, { credentials: 'same-origin', cache: 'no-store' })
  return (await answer.json()).passkeys
}, PASSKEY_API)
const signedInAccount = { status: OK, username: ACCOUNT.username, twoFactor: true }

async function signInWithPasswordAndCode() {
  await page.goto(origin + SIGN_IN_PAGE)
  await page.locator(FIELD.email).fill(ACCOUNT.email)
  await page.locator(FIELD.password).fill(ACCOUNT.password)
  await page.locator(FIELD.submit).click()
  // The code step sends itself once six digits are in.
  await page.locator(FIELD.code).fill(nextCode())
  await leaveSignInPage()
}

async function signOut() {
  await page.goto(origin + SETTINGS_PAGE)
  const mark = observed.length
  page.once('dialog', question => question.accept())
  await page.getByRole('button', { name: TEXT.signOut, exact: true }).click()
  await page.waitForURL(url => url.pathname.startsWith(SIGN_IN_PAGE))
  // Settings shows the sign-in page without waiting for the server to end the session.
  await until(() => statusOf(observed.slice(mark), POST, SIGN_OUT_API), 'sign-out')
  assert.equal((await account()).status, UNAUTHORIZED)
}

// Returns where this attempt's requests begin, once the server has given the browser its challenge.
async function askThePasskeyToSignIn() {
  await page.goto(origin + SIGN_IN_PAGE)
  const mark = observed.length
  await passkeyButton().click()
  await until(() => statusOf(observed.slice(mark), POST, SIGN_IN_OPTIONS_API), 'sign-in challenge')
  return mark
}

async function askSettingsForAPasskey(code) {
  await page.goto(origin + SETTINGS_PAGE)
  const mark = observed.length
  await passkeyCard().getByRole('button', { name: TEXT.addPasskey, exact: true }).click()
  await passkeyCard().getByLabel(TEXT.password, { exact: true }).fill(ACCOUNT.password)
  await passkeyCard().getByLabel(TEXT.code, { exact: true }).fill(code)
  await passkeyCard().getByRole('button', { name: TEXT.proceed, exact: true }).click()
  return mark
}

async function scenario(name, work) {
  await work()
  results.push({ scenario: name, passed: true })
}

try {
  await page.goto(origin + SIGN_IN_PAGE)
  assert(await page.evaluate(() => window.isSecureContext), 'This Chromium does not treat the test origin as ' +
    'secure, so it offers no WebAuthn: set GC_CHROMIUM to a full Chromium')

  await scenario('A password and a code sign in; the account and the device hold no passkey', async () => {
    await signInWithPasswordAndCode()
    assert.deepEqual(await account(), signedInAccount)
    assert.deepEqual(await storedPasskeys(), [])
    assert.deepEqual(await heldCredentials(), [])
  })

  await scenario('Settings takes the password and a code, the device makes a passkey and the server stores it', async () => {
    const mark = await askSettingsForAPasskey(nextCode())
    await passkeyCard().getByText(TEXT.added, { exact: true }).waitFor()
    assert.equal(statusOf(observed.slice(mark), POST, ENROLMENT_OPTIONS_API), OK)
    assert.equal(statusOf(observed.slice(mark), POST, PASSKEY_API), CREATED)
    const held = await heldCredentials(), stored = await storedPasskeys()
    assert.equal(held.length, 1)
    assert.equal(held[0].rpId, RELYING_PARTY)
    assert.equal(held[0].isResidentCredential, true)
    assert.equal(stored.length, 1)
    assert.equal(stored[0].last_used_at, null)
    assert.equal(stored[0].other_relying_party, null)
    await passkeyCard().getByText(TEXT.neverUsed).waitFor()
  })

  await scenario('The passkey alone signs in, with no password and no code, and its use is recorded', async () => {
    const [beforeUse] = await heldCredentials()
    await signOut()
    const mark = await askThePasskeyToSignIn()
    await leaveSignInPage()
    assert.equal(statusOf(observed.slice(mark), POST, SIGN_IN_API), OK)
    assert.deepEqual(await account(), signedInAccount)
    const [afterUse] = await heldCredentials()
    assert(afterUse.signCount > beforeUse.signCount, 'The device counted the use')
    assert.notEqual((await storedPasskeys())[0].last_used_at, null)
    await page.goto(origin + SETTINGS_PAGE)
    await passkeyCard().getByText(TEXT.lastUsed).waitFor()
  })

  await scenario('The device that already holds the passkey is not enrolled twice: the browser itself refuses', async () => {
    const mark = await askSettingsForAPasskey(ACCOUNT.backupCode)
    await passkeyCard().getByRole('alert').filter({ hasText: TEXT.notAdded }).waitFor()
    assert.equal(statusOf(observed.slice(mark), POST, ENROLMENT_OPTIONS_API), OK)
    assert.equal(statusOf(observed.slice(mark), POST, PASSKEY_API), null)
    assert.equal((await heldCredentials()).length, 1)
    assert.equal((await storedPasskeys()).length, 1)
  })

  await scenario('A device whose lock is not passed gives no answer, and nobody is signed in', async () => {
    await signOut()
    await passTheLock(false)
    const mark = await askThePasskeyToSignIn()
    await passkeyButton().waitFor()
    assert.equal(statusOf(observed.slice(mark), POST, SIGN_IN_API), null)
    assert(onSignInPage())
    assert.equal((await account()).status, UNAUTHORIZED)
    await passTheLock(true)
  })

  await scenario('Removing the passkey in Settings takes it off the account', async () => {
    await askThePasskeyToSignIn()
    await leaveSignInPage()
    await page.goto(origin + SETTINGS_PAGE)
    await passkeyCard().getByRole('button', { name: TEXT.remove, exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: TEXT.remove, exact: true }).click()
    await passkeyCard().getByText(TEXT.removed, { exact: true }).waitFor()
    assert.deepEqual(await storedPasskeys(), [])
  })

  await scenario('A removed passkey no longer signs in, though the device still holds it', async () => {
    await signOut()
    const mark = await askThePasskeyToSignIn()
    await page.getByText(TEXT.refused, { exact: true }).waitFor()
    assert.equal(statusOf(observed.slice(mark), POST, SIGN_IN_API), UNAUTHORIZED)
    assert(onSignInPage())
    assert.equal((await account()).status, UNAUTHORIZED)
    assert.equal((await heldCredentials()).length, 1)
  })

  const passkeyRequests = observed.filter(row => row.path.startsWith(PASSKEY_API))
  console.log(JSON.stringify({ results, observed: passkeyRequests }, null, 2))
  await writeFile(join(output, 'results.json'), JSON.stringify({ results, observed: passkeyRequests }, null, 2))
} catch (failure) {
  await page.screenshot({ path: join(output, 'failure.png'), fullPage: true }).catch(() => {})
  throw failure
} finally {
  await writeFile(join(output, 'observed.json'), JSON.stringify({ results, observed }, null, 2))
  await browser.close()
  await new Promise(closed => server.close(closed))
}
