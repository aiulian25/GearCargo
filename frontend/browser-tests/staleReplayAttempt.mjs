/* eslint-disable no-undef */
// FIX-267 on real Chromium IndexedDB: a retry from an attempt that another worker overtook is refused.
// Needs no backend. Run from frontend/: PLAYWRIGHT_MODULE=<playwright>/index.mjs GC_CHROMIUM=<chrome> node browser-tests/staleReplayAttempt.mjs
import assert from 'node:assert/strict'
import http from 'node:http'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'

const root = resolve(process.env.GC_FRONTEND || '.')
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright')
const { build } = createRequire(join(root, 'package.json'))('esbuild')
const bundle = await build({ bundle: true, write: false, format: 'esm',
  stdin: { resolveDir: root, contents: "import * as store from './src/db/mutationQueue.js'\nwindow.queueStore = store\n" } })
const server = http.createServer((request, response) => {
  const isScript = request.url === '/store.js'
  response.writeHead(200, { 'Content-Type': isScript ? 'text/javascript' : 'text/html' })
  response.end(isScript ? bundle.outputFiles[0].text : '<!doctype html><script type="module" src="/store.js"></script>')
}).listen(0, '127.0.0.1')
await new Promise(done => server.once('listening', done))
const browser = await chromium.launch({ headless: true, executablePath: process.env.GC_CHROMIUM || undefined })
try {
  const page = await browser.newPage()
  await page.goto(`http://127.0.0.1:${server.address().port}/`)
  await page.waitForFunction(() => !!window.queueStore)
  const outcome = await page.evaluate(async () => {
    const { mutationDb, durableQueue, quarantineEntry, discardEntries } = window.queueStore
    const identity = { owner_id: 1, owner_key: 'a'.repeat(64), generation: '1'.repeat(64) }
    await mutationDb.state.put({ key: 'active', revision: 'bound', identity })
    const queue = durableQueue(location.origin)
    let serial = 0
    const draft = async () => {
      const id = `draft-${++serial}`
      const entry = { timestamp: Date.now(), metadata: { id, operationId: `operation-${serial}`, identity, revision: 'bound' },
        request: new Request(location.origin + '/api/todos', { method: 'POST', body: '{"title":"A task"}' }) }
      await queue.pushRequest(entry)
      return entry
    }
    const network = { retryAt: 30000, error: { code: 'NETWORK' } }
    const left = async () => ({ pending: await mutationDb.pending.count(), paused: await mutationDb.quarantine.count() })
    const result = {}

    const completed = await draft()
    const overtaken = await queue.claim(completed)
    await queue.claim(completed)
    await queue.complete(completed, { data: {} })
    result.afterCompletion = { written: await queue.retryLater(completed, overtaken, network), ...(await left()) }

    const discarded = await draft()
    const beforeDiscard = await queue.claim(discarded)
    await queue.claim(discarded)
    await quarantineEntry(discarded, 'validation')
    await discardEntries([discarded.metadata.id])
    result.afterDiscard = { written: await queue.retryLater(discarded, beforeDiscard, network), ...(await left()) }

    const delayed = await draft()
    const earlier = await queue.claim(delayed)
    const successor = await queue.claim(delayed)
    const successorWrote = await queue.retryLater(delayed, successor, { retryAt: 5, attempts: 1 })
    const earlierWrote = await queue.retryLater(delayed, earlier, network)
    const row = await mutationDb.pending.get(delayed.metadata.id)
    result.successorDelay = { successorWrote, earlierWrote, retryAt: row.metadata.retryAt, error: row.metadata.error || null }

    const unmarked = await draft()
    const before = await mutationDb.pending.get(unmarked.metadata.id)
    const withoutClaim = await queue.retryLater(unmarked, undefined, network)
    const firstClaim = await queue.claim(unmarked)
    result.rowWithoutMarker = { hadMarker: 'attempt' in before.metadata, withoutClaim,
      afterClaim: await queue.retryLater(unmarked, firstClaim, network) }
    return result
  })
  assert.deepEqual(outcome.afterCompletion, { written: false, pending: 0, paused: 0 })
  assert.deepEqual(outcome.afterDiscard, { written: false, pending: 0, paused: 0 })
  assert.deepEqual(outcome.successorDelay, { successorWrote: true, earlierWrote: false, retryAt: 5, error: null })
  assert.deepEqual(outcome.rowWithoutMarker, { hadMarker: false, withoutClaim: false, afterClaim: true })
  console.log(JSON.stringify(outcome))
} finally {
  await browser.close()
  server.close()
}
