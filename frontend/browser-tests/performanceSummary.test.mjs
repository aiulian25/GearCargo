import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { assertChecklistReads, assertDashboardReads, assertPrecache, checklistsReady, dashboardReady } from './performanceJourneys.mjs'
import { summarize, writeSummary } from './performanceSummary.mjs'

const steps = ['dashboard', 'vehicle', 'timeline', 'fuel', 'fuel_save', 'checklists', 'receipt_select', 'receipt']

test('offline shell, icons, languages and jsPDF are precached without device-specific launch images', () => {
  const pdf = '/assets/jspdf.umd.min-abc.js'
  const paths = ['/index.html', '/loader.css', '/offline.html', '/offline.css', '/favicon.ico', '/manifest.webmanifest',
    '/icons/logo-72.png', '/icons/logo-180.png', '/icons/logo-192.png', '/icons/logo-512.png', '/icons/logo-maskable-192.png',
    '/icons/logo-maskable-512.png', '/icons/badge-72.png', '/assets/app.js', '/assets/locale-ro-abc.js', '/assets/locale-es-xyz.js', pdf]
  assertPrecache(paths, ['/assets/app.js'])
  assert.throws(() => assertPrecache(paths.filter(p => p !== pdf)), /Expected one precached jsPDF/)
  assert.throws(() => assertPrecache(paths, [pdf]), /Unexpected dashboard jsPDF request/)
  assert.throws(() => assertPrecache([...paths, '/icons/splash-1170x2532.png']), /Unexpected launch images/)
  for (const path of ['/offline.html', '/icons/logo-192.png', '/icons/logo-maskable-512.png']) {
    assert.throws(() => assertPrecache(paths.filter(p => p !== path)), /Missing precache asset/)
  }
  for (const path of ['/assets/locale-ro-abc.js', '/assets/locale-es-xyz.js']) {
    assert.throws(() => assertPrecache(paths.filter(p => p !== path)), /Expected one precached locale/)
    assert.throws(() => assertPrecache(paths, [path]), /Unexpected dashboard locale request/)
  }
})

test('dashboard checks four core reads separately in page and network traces', () => {
  const page = ['/', '/api/auth/me', '/api/app-version', '/api/vehicles', '/api/vehicles/recent-transactions',
    '/api/external/fuel-prices', '/api/due', '/api/insurance/badges']
  const network = page.map(path => ({ path, method: 'GET' }))
  assert.equal(assertDashboardReads(page, network, false), 4)
  assert.equal(assertDashboardReads(page, [], true), 4)
  for (const path of ['/api/insurance/active', '/api/insurance/expiring', '/api/insurance/badges']) {
    assert.throws(() => assertDashboardReads([...page, path], network, false), /Dashboard page reads/)
    assert.throws(() => assertDashboardReads(page, [...network, { path, method: 'GET' }], false), /Dashboard network reads/)
  }
  assert.throws(() => assertDashboardReads(page.slice(0, -1), [], true), /Dashboard page reads/)
})

test('checklists require exactly the two grouped GETs in both browser and proxy traces', () => {
  const page = ['/assets/checklists.js', '/api/auth/me', '/api/app-version', '/api/csrf-token',
    '/api/checklists/recommendations', '/api/checklists']
  const network = page.map(path => ({ path, method: 'GET' })).reverse()
  assert.equal(assertChecklistReads(page, network), 2)
  for (const path of ['/api/checklists', '/api/checklists/recommendations', '/api/vehicles',
    '/api/vehicles/1/stats', '/api/vehicles/10/stats', '/api/due']) {
    assert.throws(() => assertChecklistReads([...page, path], network), /Checklists page reads/)
    assert.throws(() => assertChecklistReads(page, [...network, { path, method: 'GET' }]), /Checklists network reads/)
  }
  assert.throws(() => assertChecklistReads(page.slice(0, -1), network), /Checklists page reads/)
  assert.throws(() => assertChecklistReads(page, network.slice(1)), /Checklists network reads/)
  network[0].method = 'POST'
  assert.throws(() => assertChecklistReads(page, network), /Checklists network reads/)
})

test('checklists wait for all four seasons, services today and eligible policies in order', t => {
  const dom = new JSDOM('<main></main>', { url: 'http://localhost/' })
  globalThis.document = dom.window.document
  t.after(() => {
    delete globalThis.document
    dom.window.close()
  })
  const main = dom.window.document.querySelector('main')
  const cards = (count, label) => Array.from({ length: count }, (_, i) =>
    `<a href="/vehicles/${i + 1}">${label} Car ${String(i + 1).padStart(2, '0')}</a>`).join('')
  for (const [profile, cars, policies, title] of [['small', 1, 1, 'Expense 98'], ['large', 10, 8, 'Expense 998']]) {
    main.innerHTML = '<button><h3></h3></button>'.repeat(4) + cards(cars, title + ' Today')
    assert.equal(checklistsReady(profile), false)
    main.insertAdjacentHTML('beforeend', cards(policies, 'Insurance Expiry'))
    assert.equal(checklistsReady(profile), true)
    const first = main.querySelector('a')
    main.append(first)
    assert.equal(checklistsReady(profile), false)
    main.prepend(first)
    main.querySelector('button').remove()
    assert.equal(checklistsReady(profile), false)
  }
})

test('dashboard waits for visible photos and separates lazy, in-flight and offline photos', async t => {
  const dom = new JSDOM(`<main>
    <ul id="due-soon-list"><li><a></a></li></ul>
    <ul>${'<li><a href="/timeline?type=fuel&focus=1"></a></li>'.repeat(5)}</ul>
    ${[1, 2].map(id => `<div data-vehicle-id="${id}"><a><h3>Car 0${id}</h3>
      <span title="Insurance is active"></span><img src="/uploads/${id}" alt="Car 0${id}"></a></div>`).join('')}
    </main>`, { url: 'http://localhost/' })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  t.after(() => {
    delete globalThis.window
    delete globalThis.document
    dom.window.close()
  })
  const [first, next] = dom.window.document.images
  const check = (options = {}) => dashboardReady({ count: 2, offline: false, ...options })
  let decodes = 0
  Object.defineProperties(first, { complete: { value: true }, naturalWidth: { value: 128 } })
  first.decode = async () => { decodes++ }
  next.loading = 'lazy'
  next.getBoundingClientRect = () => ({ top: 100, bottom: 300 })
  assert.equal(await check(), false)
  next.getBoundingClientRect = () => ({ top: 2000, bottom: 2200 })
  assert.deepEqual(await check(), { photos: 1, deferredPhotos: 1, unavailablePhotos: 0 })
  assert.equal(decodes, 1)
  assert.equal(await check({ requested: ['/uploads/2'] }), false)
  next.loading = 'eager'
  assert.equal(await check(), false)
  next.remove()
  assert.equal(await check(), false)
  assert.deepEqual(await check({ offline: true }), { photos: 1, deferredPhotos: 0, unavailablePhotos: 1 })
  first.decode = async () => { throw new Error('corrupt image') }
  await assert.rejects(check({ offline: true }), /corrupt image/)
})

async function fixture(t, repeats, lazyPhotos = false, receiptTimings = false) {
  const root = await mkdtemp(join(tmpdir(), 'b03-summary-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const profile of ['small', 'large']) {
    const dir = join(root, profile)
    await mkdir(join(dir, 'screenshots'), { recursive: true })
    const settings = { profile, devices: { desktop: {}, mobile: {} }, repeats }
    if (lazyPhotos) settings.lazyPhotos = true
    if (receiptTimings) settings.receiptTimings = true
    await writeFile(join(dir, 'settings.json'), JSON.stringify(settings))
    const rows = []
    for (const device of ['mobile', 'desktop']) {
      for (let trial = repeats; trial > 0; trial--) {
        for (const phase of ['clean', 'returning', 'offline', 'outage']) {
          const offline = phase === 'offline', outage = phase === 'outage'
          for (const name of offline || outage ? ['dashboard'] : steps) {
            const screenshot = `screenshots/${device}-${trial}-${phase}-${name}.png`
            await writeFile(join(dir, screenshot), 'synthetic')
            const row = { profile, device, phase, name, trial, screenshot, browser: 'Test',
              usableMs: trial, finalMs: trial * 10, scriptMs: 1, pageRequests: ['/'],
              transfer: { requests: 0, up: 0, down: 0 }, worker: { requests: 0, up: 0, down: 0 }, requests: [] }
            if (!offline) {
              const up = name === 'receipt_select' ? 1048576 : 0
              row.requests.push({ path: outage ? '/api/external/fuel-prices' : '/', status: outage ? 503 : 200, up, down: 12 })
              row.transfer = { requests: 1, up, down: 12 }
            }
            if (name === 'dashboard') {
              row.photos = offline ? 0 : (profile === 'large' ? 10 : 1)
              if (lazyPhotos) {
                row.deferredPhotos = profile === 'large' ? 3 : 0
                row.unavailablePhotos = offline ? (profile === 'large' ? 7 : 1) : 0
                if (!offline) {
                  row.photos -= row.deferredPhotos
                  row.requests.push({ path: '/uploads/vehicle-thumbnails/test-640.webp', up: 0, down: 789, status: 200 })
                  row.transfer.requests++
                  row.transfer.down += 789
                }
              }
              row.precached = 117
              if (outage || phase === 'clean') {
                row.installMs = trial + 1
                row.activatedMs = trial + 2
                row.requests.push({ path: '/sw.js', install: true, status: 200, up: 0, down: 42 })
                row.worker = { requests: 1, up: 0, down: 42 }
              }
            }
            if (name === 'receipt') row.ackMs = trial + 4
            if (name === 'receipt' && receiptTimings) {
              row.closedMs = trial + 6
              row.linkMs = trial + 5000
              Object.assign(row.requests[0], { method: 'PUT', path: '/api/attachments/5' })
            }
            if (phase === 'returning' && name === 'timeline') {
              row.requests.push({ path: '/sw.js', install: true, status: 200, up: 0, down: 50 })
              row.worker = { requests: 1, up: 0, down: 50 }
            }
            rows.push(row)
          }
        }
      }
    }
    const save = data => writeFile(join(dir, 'samples.jsonl'), data.map(row => JSON.stringify(row)).join('\n') + '\n')
    await save(rows)
    if (profile === 'large') return { root, rows, save }
  }
}

test('summaries separate sessions, install traffic, offline photos and local acknowledgement', async t => {
  const { root } = await fixture(t, 2)
  await writeSummary(root)
  const md = await readFile(join(root, 'summary.md'), 'utf8')
  assert.match(md, /144 samples/)
  assert.ok(md.includes('| returning | Vehicle | 1.5 (1–2) | 15 (10–20) | 1 | 1 | 12 | 0 |'))
  assert.ok(md.includes('| large / mobile | clean | 2.5 (2–3) | 3.5 (3–4) | 117 | 1 | 42 | 0 |'))
  assert.ok(md.includes('| large / mobile | returning | — | — | 117 | 1 | 50 | 0 |'))
  assert.ok(md.includes('| small / desktop | returning | 5.5 (5–6) |'))
  assert.ok(md.includes('| large / mobile | offline | 1.5 (1–2) | 15 (10–20) | 1 | 0 | 0 | 0 | 0 |'))
})

test('deferred photos never count as decoded or mask a failure online', async t => {
  const { root, rows, save } = await fixture(t, 2, true)
  const report = await summarize(root)
  assert.ok(report.includes('| large / mobile | clean | 7 | 3 | 0 | 789 |'))
  assert.ok(report.includes('| large / mobile | offline | 0 | 3 | 7 | 0 |'))
  for (const changes of [{ photos: 6 }, { photos: 0, deferredPhotos: 10 },
    { photos: 6, unavailablePhotos: 1 }, { deferredPhotos: undefined }]) {
    await save([{ ...rows[0], ...changes }, ...rows.slice(1)])
    await assert.rejects(summarize(root), /invalid photo count/)
  }
})

test('receipt replay may finish after navigation but needs a link and a local save before form close', async t => {
  const { root, rows, save } = await fixture(t, 2, true, true)
  const md = await summarize(root)
  assert.ok(md.includes('| small / desktop | returning | 5.5 (5–6) | 7.5 (7–8) | 5,001.5 (5,001–5,002) |'))
  for (const [changes, error] of [
    [{ closedMs: undefined }, /invalid form close/],
    [{ closedMs: 1 }, /invalid form close/],
    [{ closedMs: 21 }, /invalid form close/],
    [{ linkMs: null }, /invalid receipt link/],
    [{ requests: [{ path: '/api/attachments/5', method: 'GET', status: 200, up: 0, down: 12 }] }, /invalid receipt link/],
  ]) {
    await save(rows.map(r => r.name === 'receipt' ? { ...r, ...changes } : r))
    await assert.rejects(summarize(root), error)
  }
})

test('missing, duplicate and incorrect observations cannot silently change a result', async t => {
  const { root, rows, save } = await fixture(t, 3)
  assert.ok((await summarize(root)).includes('2 (1–3)'))
  await save(rows.slice(1))
  await assert.rejects(summarize(root), /Incomplete case/)
  await save([rows[1], ...rows.slice(1)])
  await assert.rejects(summarize(root), /Duplicate sample/)
  for (const [name, changes, error] of [
    ['dashboard', { finalMs: 0 }, /invalid timing/],
    ['dashboard', { transfer: { requests: 1, up: 0, down: 54 } }, /transfer/],
    ['dashboard', { installMs: null }, /invalid worker/],
    ['receipt', { ackMs: null }, /invalid acknowledgement/],
  ]) {
    await save(rows.map(r => r.name === name ? { ...r, ...changes } : r))
    await assert.rejects(summarize(root), error)
  }
  await save(rows)
  await rm(join(root, 'large', rows[0].screenshot))
  await assert.rejects(summarize(root), { code: 'ENOENT' })
})

test('a single run cannot qualify as a distribution', async t => {
  const { root } = await fixture(t, 1)
  await assert.rejects(summarize(root), /two repetitions/)
})

test('lab p75 uses matching visits and excludes non-interactive sessions from INP', async t => {
  const { root, rows } = await fixture(t, 4)
  for (const profile of ['small', 'large']) {
    const dir = join(root, profile)
    const settings = join(dir, 'settings.json')
    await writeFile(settings, JSON.stringify({ ...JSON.parse(await readFile(settings)), vitals: true }))
    const visits = rows.filter(r => r.name === 'dashboard').map(({ device, trial, phase }) => {
      const lcpMs = trial * 100
      const inpMs = ['clean', 'returning'].includes(phase) ? trial * 16 : null
      const trace = { paints: [{ at: lcpMs }], shifts: [], events: inpMs ? [{ id: 1, duration: inpMs }] : [] }
      return JSON.stringify({ profile, device, trial, phase, browser: 'Test', lcpMs, cls: 0, inpMs, trace })
    })
    await writeFile(join(dir, 'visits.jsonl'), visits.join('\n'))
  }
  const md = await summarize(root)
  assert.ok(md.includes('| small | mobile | clean | 300 | 0.0000 | 48 |'))
  assert.ok(md.includes('| large | desktop | offline | 300 | 0.0000 | — |'))
  await writeFile(join(root, 'large', 'visits.jsonl'), '')
  await assert.rejects(summarize(root))
})
