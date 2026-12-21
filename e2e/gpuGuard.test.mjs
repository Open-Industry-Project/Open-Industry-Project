import { describe, expect, it } from 'vitest'
import { GpuWatch } from './_gpuWatch.mjs'

describe('the browser GPU guard', () => {
  it('counts a failure already present when the Rust device first reports, including on reload', async () => {
    const watch = new GpuWatch()
    const snap = { document: 1, count: 1, messages: ['invalid submission'] }
    const page = { evaluate: async () => snap }
    await watch.sample(page)
    expect(watch.report().count).toBe(1)
    await watch.sample(page)
    snap.document++
    await watch.sample(page)
    expect(watch.report()).toEqual({ watched: 2, count: 2, distinct: ['invalid submission'] })
  })

  it('counts repeats once even when a late sample arrives after a newer one', async () => {
    const watch = new GpuWatch()
    const counts = [0, 3, 2, 4]
    const page = { evaluate: async () => ({ document: 1, count: counts.shift(), messages: ['validation error'] }) }
    for (let i = 0; i < 4; i++) await watch.sample(page)
    expect(watch.report().count).toBe(4)
  })
})
