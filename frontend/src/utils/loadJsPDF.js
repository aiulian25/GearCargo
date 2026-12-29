// Vite emits the standalone distribution as a hashed, precached asset. Only
// its URL is part of Settings. A normal Vite chunk failure would reload the
// page and lose the one-time codes, so let the download handle errors locally.
import pdfUrl from 'jspdf/dist/jspdf.umd.min.js?url'

let retries = 0

export async function loadJsPDF() {
  // Failed module imports are cached per URL. A fragment retries the import
  // while still hitting the same asset in the installed worker's cache.
  const source = retries ? pdfUrl + '#retry-' + retries : pdfUrl
  try {
    await import(/* @vite-ignore */ source)
    const PDF = globalThis.jspdf?.jsPDF
    if (typeof PDF !== 'function') throw new Error('jsPDF did not initialize')
    return PDF
  } catch (error) {
    retries++
    throw error
  }
}
