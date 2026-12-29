/* global console, document, requestAnimationFrame, window */
// R01_CLS_ONLY=1 scripts/benchmark-browser.sh
// Hold responses at the local proxy so transitions occur in separate paints.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { env } from 'node:process'
import { translations } from '../src/i18n/translations.js'
import { serve } from './performanceServer.mjs'
import { observeVisit, summarizeVisit } from './performanceVitals.mjs'

const { chromium } = await import(env.PLAYWRIGHT_MODULE || 'playwright')
assert.equal(env.GC_GARAGE_PROFILE, 'small')
const browser = await chromium.launch({
  executablePath: env.GC_CHROMIUM || chromium.executablePath(),
  args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disable-dev-shm-usage'],
})

async function check(width, lang, pricesFirst) {
  const id = [width, lang, pricesFirst ? 'prices-first' : 'vehicles-first'].join('-')
  const { serviceError, dashboard } = translations[lang]
  const server = await serve(env.GC_BUILD, env.GC_BACKEND_SOCKET, {})
  const cars = Promise.withResolvers()
  const prices = Promise.withResolvers()
  const history = Promise.withResolvers()
  const { traffic } = server
  traffic.fault = !pricesFirst
  traffic.priceHistory = [
    { diesel: 1.59, petrol: 1.55, lpg: 0.84 },
    { diesel: 1.63, petrol: 1.52, lpg: 0.84 },
  ]
  traffic.beforeReply = row => {
    if (row.path === '/api/vehicles') return cars.promise
    if (row.path === '/api/external/fuel-prices') return prices.promise
    if (row.path === '/api/external/fuel-prices/history') return history.promise
  }
  let context
  try {
    context = await browser.newContext({
      baseURL: server.origin, viewport: { width, height: 844 }, isMobile: width < 768,
      hasTouch: width < 768, locale: lang, timezoneId: 'UTC',
    })
    const api = context.request
    const reset = await api.post('/__b03/reset', { headers: { 'X-B03-Fixture': 'disposable-browser-only' } })
    assert.equal(reset.status(), 200)
    const login = await api.post('/api/auth/login', { data: {
      email: 'garage@example.invalid', password: 'BrowserFixture123!',
    } })
    assert.equal(login.status(), 200)
    const csrf = await api.get('/api/auth/csrf-token')
    const update = await api.put('/api/auth/me', {
      headers: { 'X-CSRF-Token': (await csrf.json()).csrf_token }, data: { language: lang },
    })
    assert.equal(update.status(), 200)
    const page = await context.newPage()
    page.setDefaultTimeout(10000)
    await page.addInitScript(observeVisit)
    const errors = []
    page.on('pageerror', e => errors.push(e.name))
    await page.goto('/', { waitUntil: 'domcontentloaded' })
    const garage = page.locator('[data-dashboard-widget="garage"]')
    const fuel = page.locator('[data-dashboard-widget="fuel_prices"]')
    const car = garage.locator('[data-vehicle-id="1"] a[href="/vehicles/1"]')
    await garage.getByRole('heading', { name: dashboard.yourGarage, exact: true }).waitFor()
    const positions = {}
    const capture = async state => {
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      positions[state] = await page.evaluate(() => {
        const top = selector => document.querySelector(selector).getBoundingClientRect().top
        const widget = document.querySelector('[data-dashboard-widget="fuel_prices"]')
        return [widget.getBoundingClientRect().height, top('[data-dashboard-widget="garage"] h2'),
          top('[data-dashboard-widget="garage"] .grid')]
      })
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1))
      await page.screenshot({ path: join(env.GC_BROWSER_OUTPUT, id + '-' + state + '.png') })
    }
    await capture('loading')
    if (pricesFirst) {
      prices.resolve()
      await fuel.getByText('Test station', { exact: true }).waitFor()
      await capture('prices')
      assert.equal(await car.count(), 0)
    }
    cars.resolve()
    await car.waitFor()
    assert.ok(await car.evaluate(el => el.getBoundingClientRect().top < window.innerHeight))
    if (!pricesFirst) {
      await capture('garage')
      prices.resolve()
      await fuel.getByText(serviceError.fuelTitle).waitFor()
      await capture('outage')
      traffic.fault = false
      await fuel.getByRole('button', { name: serviceError.retry, exact: true }).press('Enter')
      await fuel.getByText('Test station', { exact: true }).waitFor()
    }
    await capture('beforeHistory')
    history.resolve()
    await fuel.getByText(translations[lang].fuelPrices.trendVsMonth).nth(2).waitFor()
    await capture('ready')
    const { cls } = summarizeVisit(await page.evaluate(() => window.__b03Visit()))
    console.log(id, JSON.stringify(positions), 'CLS', cls)
    assert.deepEqual(errors, [])
    assert.equal(traffic.rows.filter(row => row.path === '/api/vehicles').length, 1)
    for (const [state, values] of Object.entries(positions)) {
      assert.deepEqual(values, positions.ready, id + ' ' + state + ' moved the garage')
    }
    assert.ok(cls <= 0.10, id + ' missed the CLS budget')
  } finally {
    cars.resolve()
    prices.resolve()
    history.resolve()
    try { await context?.close() } finally { await server.close() }
  }
}

try {
  for (const [width, language] of [[390, 'en'], [360, 'ro'], [320, 'es'], [768, 'en'], [1440, 'en']]) {
    for (const first of [false, true]) await check(width, language, first)
  }
} finally {
  await browser.close()
}
