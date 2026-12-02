// The magazine's own rules, stepped against a host that only keeps which positions have an item (magazines.ts).
// magazineNode.test.ts runs the same class in a world with real cargo.
import { describe, expect, it } from 'vitest'
import type { RigMagazine } from '../core/parts/partPackage'
import type { PosableArraySpec } from '../core/rig/rigPose'
import { Magazine, type MagazineIo } from './magazines'

const DT = 1 / 60
const P = 0.1

/** A host with an item in each copy of `stock`. A closed copy with an item holds it, and an opened one loses it. */
function host(stock: number[], loose = 0) {
  const items = new Set(stock)
  const closed = new Set<number>()
  const at = new Map<number, [number, number, number]>()
  const io: MagazineIo = {
    held: (i) => closed.has(i) && items.has(i),
    pose: (i, position) => void at.set(i, [position[0], position[1], position[2]]),
    grip: (i, on) => {
      if (on) closed.add(i)
      else {
        closed.delete(i)
        items.delete(i)
      }
    },
    zone: () => 0,
    loose: () => loose,
    joints: () => ({}),
    make: (_product, _params, position) => {
      items.add(Math.round(position[1] / P))
      return true
    },
  }
  return { io, items, at }
}

function magazine(more: Partial<RigMagazine> = {}): Magazine {
  const spec = { name: 'mag', array: { copies: 3, step: [0, P, 0], posable: true }, offset: [0, 0, 0], magazine: { part: 'oip.box', out: 'xPlus', travel: 0.2, speed: 0.5, ...more } }
  return new Magazine(spec as unknown as PosableArraySpec & { magazine: RigMagazine }, {})
}

function run(m: Magazine, io: MagazineIo, seconds: number, each?: () => void): void {
  for (let t = 0; t < seconds; t += DT) {
    m.step(io, DT, t)
    each?.()
  }
}

describe('a magazine', () => {
  it('that starts full says the amount it starts with from the first tick', () => {
    const m = magazine({ startsFull: true })
    const h = host([])
    expect(m.state().count).toBe(3)
    m.step(h.io, DT, 0)
    expect(m.state()).toMatchObject({ count: 3, empty: false, full: true })
    run(m, h.io, 1)
    expect(m.state().count).toBe(3)
  })

  it('asked twice lets each item out from the front position, the second once it has moved up to it', () => {
    const m = magazine()
    const h = host([0, 1, 2])
    run(m, h.io, 1)
    m.request()
    m.request()
    let offLine = 0
    run(m, h.io, 4, () => {
      // a position that has left the stack sideways is level with the front position
      for (const p of h.at.values()) if (p[0] > 1e-6 && p[1] > -1 && Math.abs(p[1]) > 1e-6) offLine++
    })
    expect(offLine).toBe(0)
    expect(m.state()).toMatchObject({ count: 1, dispensed: 2 })
  })

  it('whose front item is lifted away on its way out lets the next one out for the same request', () => {
    const m = magazine()
    const h = host([0, 1, 2])
    run(m, h.io, 1)
    m.request()
    run(m, h.io, 0.1)
    expect(m.state().going).toBeGreaterThan(0)
    h.items.delete(0)
    run(m, h.io, 3)
    expect(m.state()).toMatchObject({ count: 1, dispensed: 1, busy: false })
  })

  it('leaves an item its intake cannot grip, and comes to rest', () => {
    const m = magazine({ intake: 'mouth' })
    const h = host([0], 1) // one loose item stands in the zone, where no position holds it
    run(m, h.io, 3)
    let unsettled = 0
    run(m, h.io, 2, () => {
      if (!m.settled) unsettled++
    })
    expect(unsettled).toBe(0)
    expect(m.state().count).toBe(1)
  })
})
