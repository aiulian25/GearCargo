// Keep each dictionary self-contained. Vite emits ?url assets verbatim, with a
// content hash. Native import avoids the full-page reload for stale route chunks.
import ro from './locale-ro.js?url'
import es from './locale-es.js?url'

function loader(url) {
  let download
  let retries = 0
  return async () => {
    // Standalone esbuild browser fixtures inline the module instead of its URL.
    if (typeof url !== 'string') return url
    if (download) return download
    // Browsers cache failed module imports. A fragment gives a retry a fresh
    // module identity while keeping the original URL on the wire and in Workbox.
    const source = retries ? url + '#retry-' + retries : url
    download = import(/* @vite-ignore */ source)
      .then(module => module.default)
      .catch(error => {
        download = null
        retries++
        throw error
      })
    return download
  }
}

const loaders = { ro: loader(ro), es: loader(es) }
export const loadLocale = language => loaders[language]()
