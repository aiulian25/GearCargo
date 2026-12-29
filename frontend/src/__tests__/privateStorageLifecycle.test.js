// @vitest-environment node
import { it, expect, vi } from 'vitest'
import { createPrivateCache, isPrivatePath, publicApiRead, cacheablePrivateApi } from '../swPrivateCache'
import { privateCacheName, OFFLINE_SESSION_MS } from '../utils/privateStorage'
import { isOfflineWrite } from '../utils/offlinePolicy'

function harness() {
  let state = { revision: 'A', identity: { owner_key: 'owner-a', generation: 'session-a' }, privateUntil: OFFLINE_SESSION_MS }
  const buckets = new Map(), bindings = { tabA: 'A', tabB: 'B' }
  const key = request => typeof request === 'string' ? request : request.url
  const storage = { has: async name => buckets.has(name), delete: async name => buckets.delete(name), open: async name => {
    if (!buckets.has(name)) buckets.set(name, new Map())
    const cache = buckets.get(name)
    return { put: async (req, response) => { cache.set(key(req), response.clone()) },
      match: async req => cache.get(key(req))?.clone(), keys: async () => [...cache.keys()].map(url => new Request(url)), delete: async req => cache.delete(key(req)) }
  } }
  const fetchFn = vi.fn(async () => new Response('private A'))
  const expire = vi.fn(async () => { state = { revision: 'closed', identity: null }; buckets.clear() })
  const cache = createPrivateCache({ storage, getState: async () => state, clientRevision: async id => bindings[id], expire, fetchFn, now: () => 1000 })
  const read = (path = '/api/vehicles', clientId = 'tabA', background = false) => cache.handle({ request: new Request(`https://example.test${path}`), event: { clientId }, background })
  return { cache, read, buckets, storage, fetchFn, expire, state: () => state,
    switch: () => { state = { revision: 'B', identity: { owner_key: 'owner-b', generation: 'session-b' }, privateUntil: OFFLINE_SESSION_MS }; buckets.clear() },
    age: () => { state.privateUntil = 999 } }
}
it('the CSRF token and shared reports remain network-only and never enter private caches', () => {
  for (const path of ['/api/csrf-token', '/api/reports/shared/token', '/api/reports/shared/token/pdf']) {
    const url = new URL(path, 'https://example.test')
    expect(publicApiRead(url)).toBe(true)
    expect(cacheablePrivateApi(url)).toBe(false)
  }
  expect(publicApiRead(new URL('https://example.test/api/reports/shares'))).toBe(false)
})
it.each(['/uploads/car.jpg?signature=secret', '/media/receipt.jpg', '/api/attachments/1/download'])('classifies %s as private', path => {
  expect(isPrivatePath(new URL(path, 'https://example.test'))).toBe(true)
})
it('does not persist or replay a clean export, including when requested as an image', async () => {
  const h = harness()
  const url = new URL('https://example.test/api/attachments/7/clean-download')
  expect(cacheablePrivateApi(url)).toBe(false)
  expect(await (await h.read(url.pathname)).text()).toBe('private A')
  const request = new Request(url)
  Object.defineProperty(request, 'destination', { value: 'image' })
  await h.cache.handle({ request, event: { clientId: 'tabA' } })
  expect(h.buckets.size).toBe(0)
  h.fetchFn.mockRejectedValue(new Error('offline'))
  await expect(h.read(url.pathname)).rejects.toThrow('offline')
})
it('keeps private API/media in owner-generation-revision namespaces and supports offline reads', async () => {
  const h = harness()
  await h.read(); await h.read('/uploads/car.jpg')
  expect([...h.buckets.keys()]).toEqual([privateCacheName(h.state(), 'api'), privateCacheName(h.state(), 'media')])
  h.fetchFn.mockRejectedValue(new Error('offline'))
  expect(await (await h.read()).text()).toBe('private A')
  expect((await h.read()).headers.get('Cache-Control')).toBe('no-store')
})
it('keeps vehicle headers and edit records separate across vehicles on an offline revisit', async () => {
  const h = harness()
  const first = { id: 7, revision: 12, name: 'Family car', distance_unit: 'miles' }
  const records = [
    ['/api/vehicles/7', { ...first, vin: 'TEST', distance_unit_locked: true }],
    ['/api/vehicles/7?view=header', first],
    ['/api/vehicles/8?view=header', { id: 8, revision: 1, name: 'Van', distance_unit: null }],
  ]
  for (const [path, record] of records) {
    h.fetchFn.mockResolvedValueOnce(Response.json(record))
    expect(await (await h.read(path)).json()).toEqual(record)
  }
  const bucket = h.buckets.get(privateCacheName(h.state(), 'api'))
  expect([...bucket.keys()].sort()).toEqual(records.map(([path]) => 'https://example.test' + path).sort())

  h.fetchFn.mockRejectedValue(new Error('offline'))
  for (const [path, record] of records) {
    expect(await (await h.read(path)).json()).toEqual(record)
  }
  // A cached header alone cannot populate Edit Vehicle.
  await expect(h.read('/api/vehicles/8')).rejects.toThrow('offline')
  await expect(h.read('/api/vehicles/9?view=header')).rejects.toThrow('offline')
})
it('rejects both vehicle views after sign-out even if a header refresh arrives late', async () => {
  const h = harness()
  const full = '/api/vehicles/7'
  const header = full + '?view=header'
  await h.read(full)
  await h.read(header)

  const pending = Promise.withResolvers()
  h.fetchFn.mockReturnValueOnce(pending.promise)
  const refresh = h.read(header)
  await vi.waitFor(() => expect(h.fetchFn).toHaveBeenCalledTimes(3))
  await h.expire()
  pending.resolve(Response.json({ id: 7, name: 'Old car' }))
  expect((await refresh).status).toBe(409)
  expect(h.buckets.size).toBe(0)
  for (const path of [full, header]) expect((await h.read(path)).status).toBe(409)
  expect(h.fetchFn).toHaveBeenCalledTimes(3)
})
it('blocks stale clients and never gives B the old account cache', async () => {
  const h = harness(); await h.read(); h.switch()
  h.fetchFn.mockRejectedValue(new Error('offline'))
  expect((await h.read()).status).toBe(409)
  await expect(h.read('/api/vehicles', 'tabB')).rejects.toThrow('offline')
})
it('rejects an old response arriving after cleanup without restoring its cache', async () => {
  const h = harness(); let release
  h.fetchFn.mockImplementation(() => new Promise(resolve => { release = resolve }))
  const request = h.read()
  await vi.waitFor(() => expect(release).toBeDefined())
  h.switch(); release(new Response('private A'))
  expect((await request).status).toBe(409)
  expect(h.buckets.size).toBe(0)
})
it('also deletes a cache when the boundary changes during cache.put', async () => {
  const h = harness(), open = h.storage.open
  h.storage.open = async name => {
    const cache = await open(name), put = cache.put
    cache.put = async (...args) => { await put(...args); h.switch() }
    return cache
  }
  expect((await h.read()).status).toBe(409)
  expect(h.buckets.size).toBe(0)
})
it('expires the offline window and never falls back on an explicit session-expired response', async () => {
  const h = harness(); await h.read(); h.age()
  expect((await h.read()).status).toBe(409)
  expect(h.expire).toHaveBeenCalledOnce()
  const other = harness(); await other.read()
  other.fetchFn.mockResolvedValue(Response.json({ code: 'SESSION_EXPIRED' }, { status: 401 }))
  expect((await other.read()).status).toBe(401)
  expect(other.expire).toHaveBeenCalledOnce()
  expect(other.buckets.size).toBe(0)
})
it('a periodic refresh has the same expiry and late-response protection', async () => {
  const h = harness()
  h.fetchFn.mockResolvedValue(new Response('{}', { status: 401 }))
  expect((await h.read('/api/reminders', null, true)).status).toBe(401)
  expect(h.expire).toHaveBeenCalledOnce()
})
it('shares are single-use, scoped, and unavailable after an account change or expiry', async () => {
  const h = harness()
  const share = () => { const data = new FormData(); data.append('receipt', new Blob(['receipt A']), 'receipt.jpg'); return new Request('https://example.test/share-target', { method: 'POST', body: data }) }
  expect(await h.cache.share(share())).toBe(true)
  expect(await (await h.cache.takeShare('tabA')).blob.text()).toBe('receipt A')
  expect(await h.cache.takeShare('tabA')).toBeNull()
  await h.cache.share(share()); h.switch()
  expect(await h.cache.takeShare('tabB')).toBeNull()
  h.age()
  expect(await h.cache.share(share())).toBe(false)
})

it.each(['/api/forecast?months=12', '/api/vehicles/7/maintenance-preview'])(
  'labels a saved %s on network failure only and never serves it to another account', async url => {
    const h = harness()
    const marker = 'X-GearCargo-Cached'
    expect((await h.read(url)).headers.has(marker)).toBe(false)
    h.fetchFn.mockRejectedValueOnce(new Error('network disconnected'))
    const saved = await h.read(url)
    expect(saved.headers.get(marker)).toBe('1')
    expect(saved.headers.get('Cache-Control')).toBe('no-store')
    expect(await saved.text()).toBe('private A')
    h.fetchFn.mockResolvedValueOnce(new Response('failed', { status: 503 }))
    expect((await h.read(url)).status).toBe(503)
    expect((await h.read(url)).headers.has(marker)).toBe(false)
    h.fetchFn.mockRejectedValue(new Error('offline'))
    h.switch()
    expect((await h.read(url)).status).toBe(409)
    await expect(h.read(url, 'tabB')).rejects.toThrow('offline')
  })

it.each(['', '?before=4'])('keeps vehicle inspections%s out of the account checklist cache', async query => {
  const h = harness()
  const path = '/api/checklists/winter/inspections/7' + query
  expect(publicApiRead(new URL(path, 'https://example.test'))).toBe(false)
  expect(cacheablePrivateApi(new URL(path, 'https://example.test'))).toBe(false)
  expect(await (await h.read(path)).text()).toBe('private A')
  expect(h.buckets.size).toBe(0)
  await h.read('/api/checklists')
  h.fetchFn.mockRejectedValue(new Error('offline'))
  await expect(h.read(path)).rejects.toThrow('offline')
  expect(await (await h.read('/api/checklists')).text()).toBe('private A')
})

it('never saves a task’s visit links or receipt names for offline replay', async () => {
  const h = harness()
  const path = '/api/appointments/by-task?vehicle_id=1&todo_id=5&before=49'
  expect(await (await h.read(path)).text()).toBe('private A')
  expect(h.buckets.size).toBe(0)
  h.fetchFn.mockRejectedValue(new Error('offline'))
  await expect(h.read(path)).rejects.toThrow('offline')
})

it.each([
  '/api/vehicles/7/electric-review?page=2', '/api/vehicles/7/electric-review/4',
  '/api/vehicles/charging-defaults',
  '/api/vehicles/7/charging', '/api/vehicles/7/charging?page=2', '/api/vehicles/7/charging/4',
  '/api/vehicles/7/expense-records?year=2026&category=charging',
  '/api/vehicles/7/timeline?type=charging&page=2', '/api/vehicles/7/timeline?type=%20Charging%20',
])(
  'keeps charging reads online only at %s', async path => {
    const h = harness()
    const url = new URL(path, 'https://example.test')
    expect(isPrivatePath(url)).toBe(true)
    expect(await (await h.read(path)).text()).toBe('private A')
    const request = new Request(url)
    Object.defineProperty(request, 'destination', { value: 'image' })
    await h.cache.handle({ request, event: { clientId: 'tabA' } })
    expect(h.buckets.size).toBe(0)
    h.fetchFn.mockRejectedValue(new Error('offline'))
    await expect(h.read(path)).rejects.toThrow('offline')
    const supported = path === '/api/vehicles/7/charging' ? ['POST']
      : path === '/api/vehicles/7/charging/4' ? ['PUT', 'DELETE'] : []
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(isOfflineWrite(url, method, url.origin)).toBe(supported.includes(method))
    }
  })

const onlineHistory = () => new Response('charging details', { headers: { 'X-GearCargo-Online-Only': '1' } })

it.each([
  '/api/vehicles/7/timeline?type=all', '/api/vehicles/7/recent-activity?limit=5',
  '/api/vehicles/recent-transactions?limit=10',
])('evicts the old page when %s starts returning charging details', async path => {
  const h = harness()
  const sibling = '/api/vehicles/7/timeline?type=fuel'
  await h.read(sibling)
  await h.read(path)
  h.fetchFn.mockResolvedValueOnce(onlineHistory())
  const response = await h.read(path)
  expect(await response.text()).toBe('charging details')
  expect(response.headers.get('Cache-Control')).toBe('no-store')
  expect([...h.buckets.get(privateCacheName(h.state(), 'api')).keys()]).toEqual(['https://example.test' + sibling])
  h.fetchFn.mockRejectedValue(new Error('offline'))
  await expect(h.read(path)).rejects.toThrow('offline')
  expect(await (await h.read(sibling)).text()).toBe('private A')
})

it('keeps an online-only history response out of storage and checks the session after eviction', async () => {
  const h = harness()
  const path = '/api/vehicles/7/timeline'
  h.fetchFn.mockResolvedValueOnce(onlineHistory())
  expect(await (await h.read(path)).text()).toBe('charging details')
  expect(h.buckets.size).toBe(0)
  await h.read(path)
  const open = h.storage.open
  h.storage.open = async name => {
    const cache = await open(name)
    return { ...cache, delete: async request => { h.switch(); return cache.delete(request) } }
  }
  h.fetchFn.mockResolvedValueOnce(onlineHistory())
  expect((await h.read(path)).status).toBe(409)
  expect(h.buckets.size).toBe(0)
})

it('discards marked history cached by a previous worker during an upgrade', async () => {
  const h = harness()
  const path = '/api/vehicles/7/timeline'
  const request = new Request('https://example.test' + path)
  const cache = await h.storage.open(privateCacheName(h.state(), 'api'))
  await cache.put(request, onlineHistory())
  h.fetchFn.mockRejectedValue(new Error('offline'))
  await expect(h.read(path)).rejects.toThrow('offline')
  expect(await cache.match(request)).toBeUndefined()
})

it('cannot replay a previous page when eviction fails', async () => {
  const h = harness()
  const path = '/api/vehicles/7/recent-activity'
  await h.read(path)
  const open = h.storage.open
  h.storage.open = async name => ({ ...await open(name), delete: async () => { throw new Error('storage unavailable') } })
  h.fetchFn.mockResolvedValueOnce(onlineHistory())
  await expect(h.read(path)).rejects.toThrow('storage unavailable')
})

// FIX-026: the periodic refresh rewrites the keys the Reminders page reads offline.
import { refreshPrivatePaths } from '../swPrivateCache'
import { OFFLINE_REMINDER_PATHS, INITIAL_REMINDER_FILTER, REMINDER_STATS_PATH, reminderListPath } from '../utils/reminderUrls'

const ORIGIN = 'https://example.test'
const PAGE_LIST = '/api/reminders?page=1&status=upcoming'
const PAGE_STATS = '/api/reminders/stats'

function remindersHarness() {
  const h = harness()
  let version = 'old'
  h.fetchFn.mockImplementation(async request => new Response(`${version} ${new URL(request.url).pathname}${new URL(request.url).search}`))
  const offline = () => h.fetchFn.mockImplementation(async () => { throw new TypeError('offline') })
  const page = async path => (await h.read(path)).text()
  return { ...h, offline, page, publish: next => { version = next },
    refresh: () => refreshPrivatePaths(h.cache, ORIGIN, OFFLINE_REMINDER_PATHS) }
}

it('the worker refreshes exactly what the Reminders page requests on opening', () => {
  expect(OFFLINE_REMINDER_PATHS).toEqual([PAGE_LIST, PAGE_STATS])
  expect('/api' + reminderListPath({ status: INITIAL_REMINDER_FILTER, page: 1 })).toBe(PAGE_LIST)
  expect('/api' + REMINDER_STATS_PATH).toBe(PAGE_STATS)
  expect(reminderListPath({ vehicleId: 3, status: 'overdue', page: 2 })).toBe('/reminders?page=2&vehicle_id=3&status=overdue')
  expect(reminderListPath()).toBe('/reminders?page=1')
})

it('a periodic refresh makes the first list and the counters current for the next offline open', async () => {
  const h = remindersHarness()
  expect(await h.page(PAGE_LIST)).toBe(`old ${PAGE_LIST}`)
  expect(await h.page(PAGE_STATS)).toBe(`old ${PAGE_STATS}`)
  h.publish('new')
  expect(await h.refresh()).toBe(true)
  expect(h.fetchFn.mock.calls.slice(-2).map(([request]) => request.url)).toEqual([ORIGIN + PAGE_LIST, ORIGIN + PAGE_STATS])
  h.offline()
  expect(await h.page(PAGE_LIST)).toBe(`new ${PAGE_LIST}`)
  expect(await h.page(PAGE_STATS)).toBe(`new ${PAGE_STATS}`)
})

it('a periodic refresh after the offline session expired reads nothing and saves nothing', async () => {
  const h = remindersHarness()
  h.age()
  expect(await h.refresh()).toBe(false)
  expect(h.fetchFn).not.toHaveBeenCalled()
  expect(h.expire).toHaveBeenCalled()
  expect(h.buckets.size).toBe(0)
})

it('a periodic refresh that finds the session ended closes private storage and stops', async () => {
  const h = remindersHarness()
  await h.page(PAGE_LIST)
  h.fetchFn.mockImplementation(async () => new Response('{}', { status: 401 }))
  expect(await h.refresh()).toBe(false)
  expect(h.fetchFn).toHaveBeenCalledTimes(2)
  expect(h.expire).toHaveBeenCalled()
  expect(h.buckets.size).toBe(0)
})

it('a refresh answered after the account changed is not saved for the new account', async () => {
  const h = remindersHarness()
  h.fetchFn.mockImplementation(async () => { h.switch(); return new Response('account A') })
  expect(await h.refresh()).toBe(false)
  h.offline()
  await expect(h.read(PAGE_LIST, 'tabB')).rejects.toThrow('offline')
})

it('a failed periodic refresh keeps the saved copies', async () => {
  const h = remindersHarness()
  await h.page(PAGE_LIST)
  await h.page(PAGE_STATS)
  h.fetchFn.mockImplementation(async () => new Response('down', { status: 503 }))
  expect(await h.refresh()).toBe(false)
  h.offline()
  expect(await h.page(PAGE_LIST)).toBe(`old ${PAGE_LIST}`)
  expect(await h.page(PAGE_STATS)).toBe(`old ${PAGE_STATS}`)
})
