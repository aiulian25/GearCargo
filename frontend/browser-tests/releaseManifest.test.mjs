// R01. Run after npm run build. Inspect the emitted worker and chunks, without
// starting a browser, fetching a resource or relying on a particular build hash.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, posix } from 'node:path'
import { env } from 'node:process'
import test from 'node:test'
import { fileURLToPath, URL } from 'node:url'
import { JSDOM } from 'jsdom'
import { parseAst } from 'vite'
import { assertPrecache } from './performanceJourneys.mjs'

const build = env.GC_BUILD || fileURLToPath(new URL('../dist/', import.meta.url))
const read = path => readFileSync(join(build, path), 'utf8')
const { document } = new JSDOM(read('index.html')).window

// Workbox injects an array of {revision, url} records into the top-level
// precacheAndRoute call. Vite can rename that function during minification.
function precachePaths() {
  const arrays = parseAst(read('sw.js')).body
    .map(node => node.expression?.arguments?.[0])
    .filter(arg => arg?.type === 'ArrayExpression' && arg.elements[0]?.properties?.some(
      prop => (prop.key?.name ?? prop.key?.value) === 'revision'))
  assert.equal(arrays.length, 1, 'Expected one injected Workbox manifest')
  const revisions = new Map()
  for (const entry of arrays[0].elements) {
    const { url, revision } = Object.fromEntries(entry.properties.map(prop =>
      [prop.key.name ?? prop.key.value, prop.value.value]))
    assert.equal(typeof url, 'string', 'Expected a literal precache URL')
    const path = posix.resolve('/', url)
    // Icons can appear in both includeAssets and the Workbox glob.
    if (revisions.has(path)) assert.equal(revisions.get(path), revision, 'Conflicting revisions for ' + path)
    revisions.set(path, revision)
  }
  return [...revisions.keys()]
}

const paths = precachePaths()

test('release precaches the offline shell and all emitted scripts and styles', () => {
  assertPrecache(paths)
  for (const path of paths) {
    assert.ok(statSync(join(build, path)).isFile(), 'Missing built file ' + path)
    assert.ok(!path.startsWith('/screenshots/'), 'Unexpected screenshot in precache ' + path)
  }
  for (const file of readdirSync(join(build, 'assets'))) {
    if (/\.(js|css)$/.test(file)) assert.ok(paths.includes('/assets/' + file), 'Missing precache asset ' + file)
  }
})

test('release keeps ordinary icons offline and Apple launch images available on demand', () => {
  const links = [...document.querySelectorAll('link[rel="apple-touch-startup-image"]')].map(link => link.getAttribute('href'))
  assert.ok(links.length, 'Missing Apple launch links')
  for (const file of readdirSync(new URL('../public/icons/', import.meta.url))) {
    if (!file.endsWith('.png')) continue
    const path = '/icons/' + file
    if (file.startsWith('splash-')) {
      assert.ok(links.includes(path), 'Missing launch link ' + path)
      assert.ok(statSync(join(build, path)).isFile(), 'Missing launch image ' + path)
    } else {
      assert.ok(paths.includes(path), 'Missing precached icon ' + path)
    }
  }
})

test('English startup, dashboard, settings and profile defer other locales and jsPDF', () => {
  const eager = new Set()
  function visit(path) {
    if (eager.has(path)) return
    eager.add(path)
    // Only static imports and re-exports have a top-level source. Dynamic
    // imports referenced by language and download actions are allowed.
    for (const node of parseAst(read(path)).body) {
      if (node.source) visit(posix.resolve(posix.dirname(path), node.source.value))
    }
  }
  const entries = document.querySelectorAll('script[type="module"][src]')
  assert.ok(entries.length, 'Missing app entry point')
  for (const entry of entries) visit(posix.resolve('/', entry.getAttribute('src')))
  for (const link of document.querySelectorAll('link[rel="modulepreload"]')) visit(posix.resolve('/', link.getAttribute('href')))
  for (const page of ['Dashboard', 'Settings', 'Profile']) {
    const chunk = paths.find(path => path.startsWith('/assets/' + page + '-') && path.endsWith('.js'))
    assert.ok(chunk, 'Missing page chunk for ' + page)
    visit(chunk)
  }
  assertPrecache(paths, [...eager])
})
