import assert from 'node:assert/strict'
import test from 'node:test'
import { frameTiming } from './native-timing.mjs'

test('counts source gaps only within one stream and includes autonomous presents', () => {
  const frames = [1, 1, 4, 3, 18, 19].map((id, i) => ({
    id, stream: i < 4 ? 1 : 18, at: i * 10, period: 20, autonomous: i > 0,
    delay: i === 1 ? 5 : 0, display: i < 3 ? [9, 12, 51, 100] : [11, 15, 54, 150],
  }))
  const timing = frameTiming({ frames, periods: [0, 20, 17, 31] })
  assert.equal(timing.hz, 100)
  assert.equal(timing.interval.n, 5)
  assert.equal(timing.autonomous, 5)
  assert.equal(timing.skipped, 2)
  assert.equal(timing.repeated, 1)
  assert.equal(timing.stale, 1)
  assert.equal(timing.streams, 2)
  assert.equal(timing.interpolated, 1)
  assert.equal(timing.visualDelay.p95, 5)
  assert.equal(timing.allPublications.p99, 31)
  assert.deepEqual(timing.dxgi, { observations: 2, presents: 2, refreshes: 3, refreshHz: 60 })
})

test('an idle trace has no measured rate and a truncated trace is rejected', () => {
  const idle = frameTiming({ frames: [] })
  assert.equal(idle.hz, null)
  assert.equal(idle.dxgi, null)
  assert.equal(idle.interval, null)
  assert.equal(idle.visualRegressions, null)
  assert.throws(() => frameTiming({ frames: [], discarded: 1 }), /overflow/)
})

test('checks visual time on repeated IDs and across live stream changes', () => {
  const frames = [1, 0.995, 1.01, 1.009, null, 0].map((visual, i) => ({
    at: 16 * i, id: i < 2 ? 1 : i, stream: i < 3 ? 1 : 3, visual,
  }))
  const timing = frameTiming({ frames })
  assert.equal(timing.stale, 0)
  assert.equal(timing.visualRegressions, 2)
  assert.equal(timing.visualStep.n, 3)
  assert.equal(timing.visualStep.p50, -1)
  assert.equal(frameTiming({ frames: frames.slice(1, 3) }).visualRegressions, 0)
})
