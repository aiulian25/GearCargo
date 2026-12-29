// Same-origin release assets and the disposable Flask fixture. Measure encoded
// bodies here so real worker fetches count once and cache hits cost zero.
import assert from 'node:assert/strict'
import http from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, resolve, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import { Buffer } from 'node:buffer'
import { setTimeout as sleep } from 'node:timers/promises'
import { gzipSync } from 'node:zlib'
import { URL } from 'node:url'

const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html',
  '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.json': 'application/json',
  '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2' }
const prices = '/api/external/fuel-prices'
const json = (data, status = 200) => ({ status, headers: { 'content-type': 'application/json',
  'cache-control': 'no-store' }, body: Buffer.from(JSON.stringify(data)) })

async function read(stream) {
  const parts = []
  for await (const chunk of stream) parts.push(chunk)
  return Buffer.concat(parts)
}

function flask(socketPath, req, payload) {
  return new Promise((resolve, reject) => {
    const upstream = http.request({ socketPath, path: req.url, headers: req.headers, method: req.method },
      response => read(response).then(body => resolve({ status: response.statusCode, headers: response.headers, body }), reject))
    upstream.on('error', reject)
    upstream.end(payload)
  })
}

// A shared, per-direction bandwidth budget. Applies even to requests originating
// in the worker, which page-only CDP network emulation would miss.
function link(bytesPerSecond) {
  let free = 0
  return async size => {
    if (!bytesPerSecond || !size) return
    const now = performance.now()
    free = Math.max(free, now) + size * 1000 / bytesPerSecond
    await sleep(free - now)
  }
}

export async function serve(build, socketPath, device) {
  const upload = link(device.up)
  const download = link(device.down)
  const traffic = { rows: [], fault: false }
  const server = http.createServer(async (req, res) => {
    // A restarted worker can run before Playwright attaches its offline settings.
    if (traffic.offline) return req.socket.destroy()
    const path = new URL(req.url, 'http://127.0.0.1').pathname
    const setup = path.startsWith('/__b03/') || path === '/api/auth/login'
    const row = { path, method: req.method, start: performance.now(), dest: req.headers['sec-fetch-dest'] }
    if (!setup) traffic.rows.push(row)
    try {
      const payload = await read(req)
      row.up = payload.length
      if (!setup) {
        await upload(row.up)
        if (device.latency) await sleep(device.latency)
      }
      let reply
      if (path === prices) {
        reply = traffic.fault ? json({ error: 'Synthetic price outage' }, 503)
          : json({ country: 'UK', currency_code: 'GBP', location: 'Test station', source: 'B03 prices',
            prices: { petrol: 1.52, diesel: 1.63, lpg: 0.84 } })
      } else if (path === prices + '/history') {
        reply = json({ points: traffic.priceHistory ?? [] })
      } else if (/^\/(api|uploads|media|__b03)\//.test(path)) {
        reply = await flask(socketPath, req, payload)
      } else {
        const file = resolve(build, '.' + (extname(path) ? path : '/index.html'))
        assert.ok(file.startsWith(build + sep))
        const body = await readFile(file)
        const compress = /\.(js|css|html|json|svg|webmanifest)$/.test(file) && /gzip/.test(req.headers['accept-encoding'])
        reply = { status: 200, headers: { 'content-type': types[extname(file)] || 'application/octet-stream',
          'cache-control': path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-store',
          ...(compress && { 'content-encoding': 'gzip' }) }, body: compress ? gzipSync(body) : body }
        // Workbox precache fetches are destination-less. Page assets have a
        // script, style, image, document, font or manifest destination.
        row.install = path === '/sw.js' || row.dest === 'empty'
      }
      const { status, headers, body } = reply
      delete headers['transfer-encoding']
      delete headers.connection
      // Receipt timing tests can hold back a committed response, including
      // worker traffic that Playwright's page interception would miss.
      if (traffic.beforeReply) await traffic.beforeReply(row, status)
      if (!setup) await download(body.length)
      res.writeHead(status, { ...headers, 'content-length': body.length })
      res.end(body)
      Object.assign(row, { status, down: body.length })
    } catch (error) {
      row.status = error.code === 'ENOENT' ? 404 : 502
      res.writeHead(row.status).end()
    } finally {
      row.end = performance.now()
    }
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  return { traffic, origin: 'http://127.0.0.1:' + server.address().port,
    close: () => server.listening && new Promise(resolve => { server.close(resolve); server.closeAllConnections() }) }
}
