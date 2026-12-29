import assert from 'node:assert/strict'
import test from 'node:test'
import { summarizeVisit } from './performanceVitals.mjs'

test('paint uses the last candidate and shift windows expire after a gap or five seconds', () => {
  const shifts = [600, 1600, 2400, 3200, 4000, 4800, 5600, 6400, 6600].map(at => ({ at, value: 0.01 }))
  const visit = summarizeVisit({ paints: [{ at: 200 }, { at: 700 }], shifts, events: [] })
  assert.equal(visit.lcpMs, 700)
  assert.equal(visit.cls, 0.07)
  assert.equal(visit.inpMs, null)
})

test('interaction latency groups events and drops one outlier per 50 interactions', () => {
  const trace = { paints: [], shifts: [], events: [
    { id: 1, duration: 320 }, { id: 1, duration: 240 }, { id: 2, duration: 80 },
  ] }
  assert.equal(summarizeVisit(trace).inpMs, 320)
  assert.equal(summarizeVisit({ ...trace, interactionCount: 50 }).inpMs, 80)
  const fast = summarizeVisit({ ...trace, interactionCount: 100 })
  assert.equal(fast.inpMs, 16)
  assert.equal(fast.inpBound, true)
})
