/* eslint-disable no-undef */
// FIX-150 in Chromium with the built app and no worker: a page chunk that keeps failing leaves the
// shell in place with a retry, after one automatic reload. Run from frontend/ after `npm run build`:
// PLAYWRIGHT_MODULE=<playwright>/index.mjs GC_CHROMIUM=<chrome> node browser-tests/routeLoadRecovery.mjs
import assert from 'node:assert/strict'
import http from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'

const dist = resolve(process.env.GC_BUILD || 'dist')
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright')
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' }
const NOT_SIGNED_IN = 401
const server = http.createServer(async (request, response) => {
  const path = new URL(request.url, 'http://local').pathname
  if (path.startsWith('/api/')) { response.writeHead(NOT_SIGNED_IN, { 'Content-Type': 'application/json' }); response.end('{}'); return }
  const file = extname(path) ? join(dist, path) : join(dist, 'index.html')
  try {
    const body = await readFile(file)
    response.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream' })
    response.end(body)
  } catch {
    response.writeHead(404); response.end()
  }
}).listen(0, '127.0.0.1')
await new Promise(done => server.once('listening', done))
const origin = `http://127.0.0.1:${server.address().port}`
const browser = await chromium.launch({ headless: true, executablePath: process.env.GC_CHROMIUM || undefined })
const results = []

async function scenario(name, answer) {
  const context = await browser.newContext({ serviceWorkers: 'block' })
  const page = await context.newPage()
  let loads = 0, chunkRequests = 0
  page.on('load', () => { loads++ })
  await page.route(/\/assets\/Login-[^/]+\.js$/, route => { chunkRequests++; return answer(route) })
  await page.goto(`${origin}/login`)
  await page.getByRole('alert').waitFor({ timeout: 20000 })
  const alert = await page.getByRole('alert').innerText()
  const unexpected = await page.getByText('Unexpected Application Error').count()
  assert.equal(unexpected, 0, 'The router replaced the app with its own error page')
  assert.match(alert, /could not be loaded/)
  assert.equal(loads, 2, 'Expected the first load and one automatic reload')
  assert.equal(chunkRequests, 2)
  // The person's retry reloads, and with the chunk served again the page appears.
  await page.unroute(/\/assets\/Login-[^/]+\.js$/)
  await page.getByRole('button', { name: 'Retry' }).click()
  await page.waitForLoadState('load')
  await page.locator('input[type="password"]').waitFor({ timeout: 20000 })
  results.push({ scenario: name, loads, passed: true })
  await context.close()
}

try {
  await scenario('the page chunk answered with the app page twice', route => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html></html>' }))
  await scenario('the page chunk missing twice', route => route.fulfill({ status: 404, body: '' }))
  await scenario('the connection failing for the page chunk twice', route => route.abort('internetdisconnected'))
  console.log(JSON.stringify(results, null, 2))
} finally {
  await browser.close()
  server.close()
}
