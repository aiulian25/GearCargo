/* global document, window, ServiceWorker, performance, URL */
// B03. Drive the built application, without replacing its requests or worker.
import assert from 'node:assert/strict'
import { defaultLanguage, supportedLanguages } from '../src/i18n/languages.js'

const car = 'main a[href="/vehicles/1"]'
const addFuel = 'main a[href="/vehicles/1/fuel/add"]'

// Inspect the activated worker's actual cache. An image fetched separately
// by a matching device is allowed outside the Workbox precache.
export function assertPrecache(paths, pageRequests = []) {
  assert.deepEqual(paths.filter(path => path.startsWith('/icons/splash-')), [], 'Unexpected launch images in precache')
  for (const path of ['/index.html', '/loader.css', '/offline.html', '/offline.css', '/favicon.ico', '/manifest.webmanifest',
    '/icons/logo-72.png', '/icons/logo-180.png', '/icons/logo-192.png', '/icons/logo-512.png', '/icons/logo-maskable-192.png',
    '/icons/logo-maskable-512.png', '/icons/badge-72.png']) {
    assert.ok(paths.includes(path), 'Missing precache asset ' + path)
  }
  // B03's garage uses English. Other languages should be available offline
  // without being requested as scripts by the dashboard.
  for (const lang of supportedLanguages) {
    if (lang === defaultLanguage) continue
    const matches = path => path.startsWith('/assets/locale-' + lang + '-') && path.endsWith('.js')
    assert.equal(paths.filter(matches).length, 1, 'Expected one precached locale for ' + lang)
    assert.ok(!pageRequests.some(matches), 'Unexpected dashboard locale request for ' + lang)
  }
  const isPdf = path => path.startsWith('/assets/jspdf.') && path.endsWith('.js')
  assert.equal(paths.filter(isPdf).length, 1, 'Expected one precached jsPDF asset')
  assert.ok(!pageRequests.some(isPdf), 'Unexpected dashboard jsPDF request')
}

// Poll on animation frames. Locator auto-wait backoff can add hundreds of
// milliseconds to the reported time for controls that just appeared.
function usable(page, selector) {
  return page.waitForFunction(css => {
    const element = document.querySelector(css)
    return !!element?.getClientRects().length && !element.disabled
  }, selector)
}

// Check both traces. A worker can satisfy page reads without a proxy request
// or issue extra reads of its own. Sorting keeps duplicates visible.
function assertCoreReads(name, expected, pageRequests, requests, offline = false) {
  const core = path => path.startsWith('/api/') && !path.startsWith('/api/auth/')
    && !['/api/app-version', '/api/csrf-token'].includes(path)
    && !(name === 'Dashboard' && ['/api/external/fuel-prices', '/api/external/fuel-prices/history'].includes(path))
  const reads = pageRequests.filter(core).sort()
  assert.deepEqual(reads, expected, name + ' page reads')
  const network = requests.filter(r => core(r.path)).map(r => r.method + ' ' + r.path).sort()
  assert.deepEqual(network, offline ? [] : expected.map(path => 'GET ' + path), name + ' network reads')
  return reads.length
}

export function assertDashboardReads(pageRequests, requests, offline) {
  const expected = ['/api/due', '/api/insurance/badges', '/api/vehicles', '/api/vehicles/recent-transactions']
  return assertCoreReads('Dashboard', expected, pageRequests, requests, offline)
}

export function assertChecklistReads(pageRequests, requests) {
  return assertCoreReads('Checklists', ['/api/checklists', '/api/checklists/recommendations'], pageRequests, requests)
}

// The fixed garage has a service today for each car and insurance due in
// 1–60 days for the first eight. Distinct links alone miss a whole signal.
export function checklistsReady(profile) {
  const count = profile === 'large' ? 10 : 1
  const policies = Math.min(count, 8)
  const links = [...document.querySelectorAll('main a[href^="/vehicles/"]')]
  if (links.length !== count + policies || document.querySelectorAll('main button:has(h3)').length !== 4) return false
  return links.every((link, i) => {
    const id = (i % count) + 1
    const text = link.textContent
    return link.pathname === '/vehicles/' + id && text.includes('Car ' + String(id).padStart(2, '0'))
      && (i < count
        ? text.includes(profile === 'large' ? 'Expense 998' : 'Expense 98') && text.includes('Today')
        : text.includes('Insurance Expiry'))
  })
}

// Runs in the page. Only offscreen lazy images can be pending at the timed
// milestone. After settling, an image requested by the browser must be done.
export async function dashboardReady({ count, offline, requested }) {
  const cards = [...document.querySelectorAll('main [data-vehicle-id] a:has(h3)')]
  if (cards.length !== count || !document.querySelector('#due-soon-list li a')
      || document.querySelectorAll('main ul:not(#due-soon-list) a[href*="/timeline?type="][href*="&focus="]').length !== 5) return false
  const loaded = []
  let deferredPhotos = 0, unavailablePhotos = 0
  for (const [i, card] of cards.entries()) {
    const name = `Car ${String(i + 1).padStart(2, '0')}`
    if (card.querySelector('h3')?.textContent !== name
        || !card.querySelector('[title^="Insurance expiring:"], [title="Insurance is active"]')) return false
    const image = card.querySelector('img')
    if (!image || (image.complete && !image.naturalWidth)) {
      if (!offline) return false
      unavailablePhotos++
      continue
    }
    if (image.alt !== name) return false
    if (image.complete) {
      loaded.push(image)
      continue
    }
    const { top, bottom } = image.getBoundingClientRect()
    if (i === 0 || image.loading !== 'lazy' || (bottom > 0 && top < window.innerHeight)
        || requested?.includes(new URL(image.currentSrc || image.src).pathname)) return false
    deferredPhotos++
  }
  // decode() on an unrequested lazy image would itself initiate a fetch.
  await Promise.all(loaded.map(image => image.decode()))
  return { photos: loaded.length, deferredPhotos, unavailablePhotos }
}

export function dashboard(page, profile, offline = false) {
  const options = { count: profile === 'large' ? 10 : 1, offline }
  return {
    start: () => page.goto('/', { waitUntil: 'commit' }),
    usable: () => usable(page, `${car}:has(h3)`),
    final: () => page.waitForFunction(dashboardReady, options),
    settled: async requested => (await page.waitForFunction(dashboardReady, { ...options, requested })).jsonValue(),
  }
}

const vehicleReady = page => page.waitForFunction(() => {
  const cost = document.querySelector('main a[href="/vehicles/1/expenses?tab=fuel"]')
  const photo = document.querySelector('main img[alt="Car 01"]')
  return document.querySelector('main h1')?.textContent === 'Car 01'
    && /[1-9]/.test(cost?.textContent) && photo?.naturalWidth > 0
    && document.querySelectorAll('main table tbody tr').length === 10
})

async function fixtureState(page) {
  const response = await page.request.get('/__b03/state', {
    headers: { 'X-B03-Fixture': 'disposable-browser-only' },
  })
  assert.equal(response.status(), 200)
  return response.json()
}

// Time the actual worker reply and form removal independently. Vehicle data
// may still be loading when the form goes away.
export function observeReceipt() {
  const Channel = window.MessageChannel
  const send = ServiceWorker.prototype.postMessage
  const replies = new WeakMap()
  window.__b03ReceiptAck = null
  window.__b03FormClosed = null
  const form = document.querySelector('main #notes').closest('form')
  const observer = new window.MutationObserver(() => {
    if (!form.isConnected) {
      window.__b03FormClosed = performance.now()
      observer.disconnect()
    }
  })
  observer.observe(document.body, { childList: true, subtree: true })
  window.MessageChannel = class extends Channel {
    constructor() {
      super()
      replies.set(this.port2, this.port1)
    }
  }
  ServiceWorker.prototype.postMessage = function (message, transfer) {
    if (message?.type === 'SAVE_RECEIPT_EXPENSE') {
      const reply = replies.get(transfer[0])
      reply.addEventListener('message', event => {
        if (event.data?.success) window.__b03ReceiptAck = performance.now()
      }, { capture: true, once: true })
    }
    return send.apply(this, arguments)
  }
  window.__b03Restore = () => {
    observer.disconnect()
    window.MessageChannel = Channel
    ServiceWorker.prototype.postMessage = send
    delete window.__b03Restore
  }
}

export async function journeys(page, { measure, receipt, profile, mobile }) {
  // Read the expected IDs and initial revision's content outside the timer.
  const before = await fixtureState(page)
  assert.equal(before.profile, profile)
  assert.equal(before.vehicleId, 1)
  const { fuelId, receiptCount } = before
  const edit = `main a[href="/vehicles/1/fuel/add?edit=${fuelId}"]`
  const activate = target => mobile ? target.tap() : target.click()
  const save = page.getByRole('button', { name: 'Save', exact: true })
  const notes = page.locator('main #notes')
  const details = {
    usable: () => usable(page, addFuel),
    final: () => vehicleReady(page),
  }
  await measure('vehicle', { start: () => activate(page.locator(`${car} h3`)), ...details })

  await measure('timeline', {
    start: () => activate(page.locator('main a[href="/vehicles/1/timeline"]')),
    usable: () => usable(page, edit),
    final: () => page.waitForFunction(() => document.querySelectorAll('main a[href*="/add?edit="]').length >= 50),
  })
  await measure('fuel', {
    start: () => activate(page.locator(edit)),
    usable: () => usable(page, 'main input#liters'),
    final: () => page.waitForFunction(initial => {
      const field = id => document.getElementById(id)?.value
      return field('station_name') === 'Station' && field('notes') === initial
        && field('liters') > 0 && field('total_cost') > 0 && field('mileage') > 0
    }, before.notes ?? ''),
  })

  const note = `B03 fuel edit ${receiptCount}`
  assert.notEqual(before.notes, note)
  await notes.fill(note)
  await measure('fuel_save', { start: () => activate(save), ...details })
  const edited = await fixtureState(page)
  assert.equal(edited.notes, note)
  assert.equal(edited.receiptCount, receiptCount)

  await measure('checklists', {
    start: () => activate(page.locator('nav a[href="/checklists"]')),
    usable: () => usable(page, 'main button:has(h3), main a[href="/vehicles/1"]'),
    final: () => page.waitForFunction(checklistsReady, profile),
  })

  // Open the same form again, outside the receipt timers. The scan banner
  // begins uploading as soon as the user selects a file, before Save.
  await activate(page.locator(car).first())
  await vehicleReady(page)
  await activate(page.locator('main a[href="/vehicles/1/timeline"]'))
  await activate(page.locator(edit))
  assert.equal(await notes.inputValue(), note)
  const receiptNote = `B03 receipt ${receiptCount}`
  await notes.fill(receiptNote)
  const uploaded = page.waitForResponse(r =>
    r.url().endsWith('/api/attachments') && r.request().method() === 'POST')
  let attachmentId
  await measure('receipt_select', {
    start: () => page.locator('main input[type=file]:not([capture])').setInputFiles(receipt),
    usable: () => page.getByText('1.0 MB', { exact: true }).waitFor(),
    final: async () => {
      const response = await uploaded
      assert.equal(response.ok(), true, `Receipt upload returned ${response.status()}`)
      attachmentId = (await response.json()).attachment?.id
      assert.ok(attachmentId)
    },
  })
  await page.evaluate(observeReceipt)
  try {
    await measure('receipt', {
      start: () => activate(save), ...details, linkPath: `/api/attachments/${attachmentId}`,
    })
  } finally {
    await page.evaluate(() => window.__b03Restore())
  }
  const linked = await fixtureState(page)
  assert.equal(linked.notes, receiptNote)
  assert.equal(linked.receiptCount, receiptCount + 1)
  assert.equal(linked.latestReceiptBytes, 1024 * 1024)
}
