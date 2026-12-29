// Validate the complete B03 data set before publishing any aggregate.
import assert from 'node:assert/strict'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { argv, env } from 'node:process'
import { pathToFileURL } from 'node:url'
import { summarizeVisit } from './performanceVitals.mjs'

const garages = ['small', 'large']
const devices = ['desktop', 'mobile']
const online = ['clean', 'returning']
const actions = {
  dashboard: 'Dashboard', vehicle: 'Vehicle', timeline: 'Timeline', fuel: 'Edit fuel',
  fuel_save: 'Save fuel', checklists: 'Checklists', receipt_select: 'Select receipt', receipt: 'Save receipt',
}

function checkSample(row, key, { lazyPhotos, receiptTimings }) {
  const { usableMs, finalMs, scriptMs, requests, phase, name } = row
  assert.ok([usableMs, finalMs, scriptMs].every(x => Number.isFinite(x) && x >= 0)
    && usableMs <= finalMs, key + ' invalid timing')
  assert.ok(Array.isArray(row.pageRequests) && Array.isArray(requests), key + ' missing trace')
  const fault = r => r.path === '/api/external/fuel-prices' && r.status === 503
  if (phase === 'outage') assert.ok(requests.some(fault), key + ' missing optional failure')
  if (phase === 'offline') assert.equal(requests.length, 0, key + ' offline network traffic')
  const totals = { transfer: { requests: 0, up: 0, down: 0 }, worker: { requests: 0, up: 0, down: 0 } }
  for (const req of requests) {
    assert.ok((Number.isInteger(req.status) && req.status >= 200 && req.status < 400)
      || (phase === 'outage' && fault(req)), key + ' HTTP error')
    const group = req.install ? totals.worker : totals.transfer
    group.requests++
    for (const direction of ['up', 'down']) {
      assert.ok(Number.isSafeInteger(req[direction]) && req[direction] >= 0, key + ' invalid bytes')
      group[direction] += req[direction]
    }
  }
  for (const group of ['transfer', 'worker']) assert.deepEqual(row[group], totals[group], key + ' ' + group)
  if (name === 'dashboard') {
    const cars = row.profile === 'large' ? 10 : 1
    // Old B03 traces waited for all online images and have only the photos field.
    const deferred = lazyPhotos ? row.deferredPhotos : 0
    const missing = lazyPhotos ? row.unavailablePhotos : cars - row.photos
    assert.ok([row.photos, deferred, missing].every(n => Number.isInteger(n) && n >= 0)
      && row.photos + deferred + missing === cars && deferred < cars
      && (phase === 'offline' || missing === 0), key + ' invalid photo count')
    assert.ok(Number.isInteger(row.precached) && row.precached > 0, key + ' empty precache')
    if (phase === 'clean' || phase === 'outage') {
      assert.ok(Number.isFinite(row.installMs) && row.installMs > 0 && Number.isFinite(row.activatedMs)
        && row.activatedMs >= row.installMs && requests.some(r => r.install && r.path === '/sw.js'),
        key + ' invalid worker installation')
    }
  }
  if (name === 'receipt_select') assert.ok(row.transfer.up >= 1024 * 1024, key + ' missing receipt upload')
  if (name === 'receipt') {
    assert.ok(Number.isFinite(row.ackMs) && row.ackMs > 0 && row.ackMs <= finalMs, key + ' invalid acknowledgement')
    if (receiptTimings) {
      assert.ok(Number.isFinite(row.closedMs) && row.ackMs <= row.closedMs && row.closedMs <= finalMs,
        key + ' invalid form close')
      const links = requests.filter(r => r.method === 'PUT' && /^\/api\/attachments\/\d+$/.test(r.path))
      assert.ok(Number.isFinite(row.linkMs) && row.linkMs > 0 && links.length === 1 && links[0].status === 200,
        key + ' invalid receipt link')
    }
  }
}

const format = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 })
function distribution(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
  const low = sorted[0], high = sorted.at(-1)
  return low === high ? format.format(low) : `${format.format(median)} (${format.format(low)}–${format.format(high)})`
}

function table(head, rows) {
  const line = cells => '| ' + cells.join(' | ') + ' |'
  return [line(head), line(head.map(() => '---')), ...rows.map(line)].join('\n')
}

async function visitTable(root, browser, repeats) {
  const rows = []
  const p75 = values => values.sort((a, b) => a - b)[Math.ceil(values.length * 0.75) - 1]
  for (const profile of garages) {
    const file = await readFile(join(root, profile, 'visits.jsonl'), 'utf8')
    const visits = new Map()
    for (const line of file.trim().split('\n')) {
      const row = JSON.parse(line)
      const key = [row.device, row.phase, row.trial].join('/')
      assert.ok(row.profile === profile && row.browser === browser && !visits.has(key), 'Invalid visit ' + key)
      const { lcpMs, cls, inpMs } = summarizeVisit(row.trace)
      assert.ok(lcpMs > 0 && cls >= 0 && row.cls === cls && row.lcpMs === lcpMs && row.inpMs === inpMs
        && (online.includes(row.phase) ? inpMs > 0 : inpMs === null), 'Invalid vitals ' + key)
      visits.set(key, row)
    }
    assert.equal(visits.size, devices.length * 4 * repeats, 'Unexpected visit count')
    for (const device of devices) for (const phase of [...online, 'offline', 'outage']) {
      const samples = Array.from({ length: repeats }, (_, i) => visits.get([device, phase, i + 1].join('/')))
      assert.ok(samples.every(Boolean), 'Incomplete visits')
      const metric = key => p75(samples.map(row => row[key]))
      rows.push([profile, device, phase, metric('lcpMs'), metric('cls').toFixed(4), metric('inpMs') ?? '—'])
    }
  }
  return table(['Garage', 'Device', 'Session', 'LCP ms', 'CLS', 'INP ms'], rows)
}

export async function summarize(root) {
  const groups = new Map()
  let config, browser
  for (const profile of garages) {
    const dir = join(root, profile)
    const { profile: source, ...settings } = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'))
    assert.equal(source, profile)
    const { repeats } = settings
    assert.ok(Number.isSafeInteger(repeats) && repeats >= 2, 'At least two repetitions are required')
    assert.deepEqual(Object.keys(settings.devices).sort(), devices)
    config ??= settings
    assert.deepEqual(settings, config, 'Mismatched runs')
    const lines = (await readFile(join(dir, 'samples.jsonl'), 'utf8')).trim().split('\n')
    for (const line of lines) {
      const row = JSON.parse(line)
      const { device, phase, trial, name, screenshot } = row
      const group = [profile, device, phase, name].join('/')
      const key = group + '/' + trial
      assert.ok(row.profile === profile && devices.includes(device) && Number.isInteger(trial)
        && trial >= 1 && trial <= repeats && (online.includes(phase) ? Object.hasOwn(actions, name)
          : ['offline', 'outage'].includes(phase) && name === 'dashboard'), 'Unexpected sample ' + key)
      if (!groups.has(group)) groups.set(group, new Map())
      const samples = groups.get(group)
      assert.ok(!samples.has(trial), 'Duplicate sample ' + key)
      browser ??= row.browser
      assert.ok(browser && browser === row.browser, key + ' mismatched browser')
      checkSample(row, key, settings)
      assert.equal(screenshot, `screenshots/${device}-${trial}-${phase}-${name}.png`)
      const image = await stat(join(dir, screenshot))
      assert.ok(image.isFile() && image.size > 0, key + ' missing screenshot')
      samples.set(trial, row)
    }
  }
  const { repeats } = config
  const summary = [
    '## Browser measurements',
    `${groups.size * repeats} samples in ${browser}, with ${repeats} observations per case. Cells show the median (minimum–maximum) or a single value when all observations agree. Times are in milliseconds. JavaScript covers main-thread script execution through final content. Requests and encoded body bytes count network traffic at the local proxy. Worker traffic is reported separately.`,
  ]
  const app = ['Usable ms', 'Final ms', 'JS ms', 'Requests', 'Down bytes', 'Up bytes']
  const workers = [], receipts = [], exceptions = [], photos = []
  for (const profile of garages) for (const device of devices) {
    const label = `${profile} / ${device}`
    const rows = []
    for (const phase of [...online, 'outage', 'offline']) {
      const names = online.includes(phase) ? Object.keys(actions) : ['dashboard']
      const steps = new Map(names.map(name => {
        const group = [profile, device, phase, name].join('/')
        const samples = groups.get(group)
        assert.equal(samples?.size, repeats, 'Incomplete case ' + group)
        return [name, samples]
      }))
      for (const [name, samples] of steps) {
        const values = [...samples.values()]
        const metric = getter => distribution(values.map(getter))
        const times = [metric(r => r.usableMs), metric(r => r.finalMs), metric(r => r.scriptMs)]
        const fields = ['requests', 'down', 'up']
        const transfer = fields.map(k => metric(r => r.transfer[k]))
        if (online.includes(phase)) rows.push([phase, actions[name], ...times, ...transfer])
        else exceptions.push([label, phase, ...times, ...transfer, metric(r => r.photos)])
        if (name === 'dashboard' && config.lazyPhotos) {
          const bytes = r => r.requests.reduce((total, req) =>
            total + (/^\/uploads\/(vehicles|vehicle-thumbnails)\//.test(req.path) ? req.down : 0), 0)
          photos.push([label, phase, metric(r => r.photos), metric(r => r.deferredPhotos),
            metric(r => r.unavailablePhotos), metric(bytes)])
        }
        if (name === 'receipt') receipts.push([label, phase, metric(r => r.ackMs),
          ...(config.receiptTimings ? [metric(r => r.closedMs), metric(r => r.linkMs)] : [])])
        if (name === 'dashboard' && phase !== 'offline') {
          const cold = phase !== 'returning'
          // A returning worker can check for updates partway through a later step.
          const worker = fields.map(k => metric(r => names.reduce((total, action) =>
            total + steps.get(action).get(r.trial).worker[k], 0)))
          workers.push([label, phase, cold ? metric(r => r.installMs) : '—', cold ? metric(r => r.activatedMs) : '—',
            metric(r => r.precached), ...worker])
        }
      }
    }
    summary.push(`### ${profile === 'small' ? 'Small' : 'Large'} garage on ${device}`,
      table(['Session', 'Action', ...app], rows))
  }
  const scenario = ['Garage / device', 'Session']
  if (config.lazyPhotos) summary.push('### Dashboard vehicle photos before scrolling',
    'The timer waits for the first and visible photos online. Counts and transferred photo bytes include requests that settle afterwards. Deferred photos are offscreen and have no request. Unavailable photos are allowed only offline.',
    table([...scenario, 'Decoded', 'Deferred', 'Unavailable', 'Photo bytes'], photos))
  summary.push('### Durable local receipt acknowledgement',
    table([...scenario, 'Save to acknowledgement ms',
      ...(config.receiptTimings ? ['Save to form close ms', 'Save to link response ms'] : [])], receipts),
    '### Service worker installation and update checks',
    'Install measures the time from installing to activated. Activation measures from dashboard navigation to activation. Worker traffic includes all measured steps in each session because the browser may check for updates after startup.',
    table([...scenario, 'Install ms', 'Activation ms', 'Precached files', ...app.slice(3)], workers),
    '### Dashboard with unavailable prices or an offline restart',
    'Outage runs return HTTP 503 for fuel prices. Offline runs reopen the saved browser profile with the server stopped. Photos count successfully loaded vehicle images out of one or ten.',
    table([...scenario, ...app, 'Photos'], exceptions))
  if (config.vitals) summary.push('### Lab Web Vitals',
    'Nearest-rank p75 per cell. Only clean and returning visits include interactions. Events below the reporting threshold can contribute a 16 ms upper bound. These are synthetic visits.',
    await visitTable(root, browser, repeats))
  return summary.join('\n\n') + '\n'
}

export async function writeSummary(root) {
  assert.ok(root, 'Usage: node performanceSummary.mjs <output directory>')
  await writeFile(join(root, 'summary.md'), await summarize(root))
}

if (argv[1] && import.meta.url === pathToFileURL(argv[1]).href) await writeSummary(argv[2] || env.GC_BROWSER_OUTPUT)
