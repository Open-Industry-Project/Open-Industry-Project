/// <reference types="vite/client" />
import { shippedBehavior } from './shippedParts.node'
import { afterEach, describe, expect, it } from 'vitest'
import { create, destroy, stepDirect } from './embeddedBehavior'
import type { BehaviorOutput } from './embeddedBehavior'

// The committed diverter behavior (examples/parts/diverter), driven directly through the embeddable runtime
// (no Contacts/world). Pins the panel indicators: the housing models two lens materials (LampRed + LampGreen),
// which read as painted plastic unless the behavior drives them. They follow the home end-of-stroke, the way
// a real pusher's reed switches do: green while the blade is home, red from the moment it leaves until it is
// fully back, through the whole travel, both directions.
const SOURCE = shippedBehavior('diverter')

const DT = 1 / 60
const DIVERT_SECONDS = 0.25 // the `divertTime` param's DEFAULT full-stroke travel

describe('diverter behavior - the two panel lamps', () => {
  let h = 0
  afterEach(() => {
    if (h > 0) destroy(h)
    h = 0
  })

  const tick = (used = false): BehaviorOutput =>
    stepDirect(h, { simTime: 0, position: [0, 0, 0], forward: [1, 0, 0], tags: {}, used }, DT)!

  it('sits green at rest - the blade is home and the lane is clear', () => {
    h = create(SOURCE, '{}')
    const out = tick()
    expect(out.lamps['green']).toBe(true)
    expect(out.lamps['red']).toBe(false)
    expect(out.joints['ext3']).toBe(0)
  })

  it('an authored `diverted: true` seeds red - the stopped-scene idle preview matches the extended arms', () => {
    h = create(SOURCE, JSON.stringify({ diverted: true }))
    const out = tick()
    expect(out.lamps['red']).toBe(true)
    expect(out.lamps['green']).toBe(false)
    expect(out.joints['ext3']).toBeGreaterThan(0)
  })

  it('swaps to red on the first tick of travel, not on arrival - the lane is blocked the whole stroke', () => {
    h = create(SOURCE, '{}')
    tick() // settled home, green
    const first = tick(true) // Use → the blade starts moving out
    expect(first.joints['ext3']).toBeGreaterThan(0)
    expect(first.joints['ext3']).toBeLessThan(0.75) // still mid-travel, nowhere near the 0.75 m default stroke
    expect(first.lamps['red']).toBe(true)
    expect(first.lamps['green']).toBe(false)
  })

  it('stays red all the way back and returns to green only once the blade is fully home', () => {
    h = create(SOURCE, JSON.stringify({ diverted: true }))
    tick() // settled extended, red
    let out = tick(true) // Use → retract
    let ticks = 0
    while (out.joints['ext3']! > 0 && ticks < 120) {
      expect(out.lamps['red']).toBe(true) // mid-retraction the blade is still in the lane
      expect(out.lamps['green']).toBe(false)
      out = tick()
      ticks++
    }
    expect(out.joints['ext3']).toBe(0) // home
    expect(out.lamps['green']).toBe(true)
    expect(out.lamps['red']).toBe(false)
    expect(ticks).toBeLessThanOrEqual(Math.ceil(DIVERT_SECONDS / DT) + 2) // one stroke, not a stall
  })
})

// The committed colour sensor behavior (examples/parts/color-sensor), driven directly through the embeddable runtime
// with a beam hit of a given tint. The code is the position of the matched colour in the `colors` param.
describe('colour sensor behavior - the colour code', () => {
  const COLOR_SOURCE = shippedBehavior('color-sensor')
  let h = 0
  afterEach(() => {
    if (h > 0) destroy(h)
    h = 0
  })

  const read = (params: Record<string, unknown>, color: [number, number, number] | null, distance = 0.5): unknown => {
    if (h > 0) destroy(h)
    h = create(COLOR_SOURCE, JSON.stringify({ colorTag: 'Code', ...params }))
    const beams = { lens: color ? { hit: true, distance, color } : { hit: false, distance: 10, color: [1, 1, 1] as [number, number, number] } }
    return stepDirect(h, { simTime: 0, position: [0, 0, 0], forward: [1, 0, 0], tags: {}, beams }, DT)!.tags['Code']
  }

  it('tells red, green and blue apart by default, and calls white, grey, yellow and the pilot none', () => {
    expect(read({}, [1, 0, 0])).toBe(1)
    expect(read({}, [0, 1, 0])).toBe(2)
    expect(read({}, [0, 0, 1])).toBe(3)
    expect(read({}, [0.88, 0.13, 0.13])).toBe(1) // an off-pure authored red
    for (const c of [[1, 1, 1], [0.5, 0.5, 0.5], [1, 1, 0], [0.35, 0.35, 0.35]] as [number, number, number][]) expect(read({}, c)).toBe(0)
  })

  it('reads 0 with nothing in range, or with the hit past maxRange', () => {
    expect(read({}, null)).toBe(0)
    expect(read({ maxRange: 1 }, [1, 0, 0], 1.5)).toBe(0)
  })

  it('codes any list of colours by position, so yellow can be a code of its own', () => {
    const colors = '#ffff00,#ff8000,#ffffff,#000080'
    expect(read({ colors }, [1, 1, 0])).toBe(1)
    expect(read({ colors }, [1, 0.5, 0])).toBe(2)
    expect(read({ colors }, [1, 1, 1])).toBe(3)
    expect(read({ colors }, [0, 0, 0.5])).toBe(4)
    expect(read({ colors }, [0, 1, 0])).toBe(0) // green is not listed
  })

  it('matches the nearer of two listed colours, and only the exact one at tolerance 0', () => {
    expect(read({ colors: '#ff0000,#ff8000' }, [1, 0.4, 0])).toBe(2) // 102: 26 steps from orange, 102 from red
    expect(read({ colors: '#ff0000', tolerance: 0 }, [1, 0, 0])).toBe(1)
    expect(read({ colors: '#ff0000', tolerance: 0 }, [0.99, 0, 0])).toBe(0)
  })

  it('reads 0 for every tint when the list is empty', () => {
    expect(read({ colors: '' }, [1, 0, 0])).toBe(0)
  })
})
