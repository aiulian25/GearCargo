/* global window, PerformanceObserver */
// Runs in Chromium before navigation. Keep only timings and tag names, never
// text, form data, request URLs or DOM references.
export function observeVisit() {
  const paints = [], shifts = [], events = []
  const observers = []
  function watch(type, record) {
    if (!PerformanceObserver.supportedEntryTypes.includes(type)) throw new Error('Missing ' + type)
    const observer = new PerformanceObserver(list => list.getEntries().forEach(record))
    observer.observe({ type, buffered: true, ...(type === 'event' && { durationThreshold: 16 }) })
    observers.push(() => observer.takeRecords().forEach(record))
  }
  watch('largest-contentful-paint', entry => paints.push({
    at: entry.startTime, tag: entry.element?.tagName,
  }))
  watch('layout-shift', entry => {
    if (!entry.hadRecentInput) shifts.push({
      at: entry.startTime, value: entry.value, tags: entry.sources.map(s => s.node?.nodeName),
    })
  })
  const interaction = entry => {
    if (entry.interactionId) events.push({
      id: entry.interactionId, at: entry.startTime, duration: entry.duration, type: entry.name,
    })
  }
  watch('first-input', interaction)
  watch('event', interaction)
  window.__b03Visit = () => {
    observers.forEach(drain => drain())
    return { paints, shifts, events, interactionCount: window.performance.interactionCount }
  }
}

export function summarizeVisit({ paints, shifts, events, interactionCount }) {
  // CLS is the largest session window, with gaps under 1s and span under 5s.
  let start, last, score = 0, cls = 0
  for (const { at, value } of shifts) {
    if (start === undefined || at - last >= 1000 || at - start >= 5000) {
      start = at
      score = 0
    }
    last = at
    score += value
    cls = Math.max(cls, score)
  }
  // Count one latency per interaction, even if several events were delivered.
  // Chromium can omit events below 16ms. A missing rank is an upper bound.
  const durations = new Map()
  for (const { id, duration } of events) durations.set(id, Math.max(duration, durations.get(id) || 0))
  const interactions = Math.max(interactionCount || 0, durations.size)
  const rank = Math.floor(interactions / 50)
  const latency = [...durations.values()].sort((a, b) => b - a)[rank]
  return {
    lcpMs: paints.at(-1)?.at ?? null, cls, interactions,
    inpMs: interactions ? (latency ?? 16) : null,
    inpBound: !!interactions && latency === undefined,
  }
}
