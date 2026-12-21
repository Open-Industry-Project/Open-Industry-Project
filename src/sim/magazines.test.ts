// The Rust magazine with host feedback. magazineNode.test.ts runs it with real cargo.
import { describe, expect, it } from 'vitest'
import type { RigLink, RigMagazine } from '../core/parts/partPackage'
import { posableArraysJson } from '../core/rig/rigPose'
import type { PosableArraySpec, RigParams, SubPose } from '../core/rig/rigPose'
import { Magazine, type MagazineIo } from './magazines'

const DT = 1 / 60
const P = 0.1

/** A host with an item in each copy of `stock`. A closed copy with an item holds it, and an opened one loses it. */
function host(stock: number[], loose = 0, subPoses: Record<string, SubPose> = {}) {
  const items = new Set(stock)
  const closed = new Set<number>()
  const at = new Map<number, [number, number, number]>()
  const made: { position: number[]; yaw: number }[] = []
  const outlet = { n: 0 }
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
    zone: () => outlet.n,
    loose: () => loose,
    joints: () => ({}),
    subPoses: () => subPoses,
    make: (_product, _params, position, yaw) => {
      items.add(Math.round(position[1] / P))
      made.push({ position: [position[0], position[1], position[2]], yaw })
      return true
    },
  }
  return { io, items, at, made, outlet }
}

function magazine(more: Partial<RigMagazine> = {}, above: Partial<PosableArraySpec> = {}, params: RigParams = {}): Magazine {
  const spec = { name: 'mag', array: { copies: 3, step: [0, P, 0], posable: true }, offset: [0, 0, 0], magazine: { part: 'oip.box', out: 'xPlus', travel: 0.2, speed: 0.5, ...more }, ...above }
  return new Magazine(spec as unknown as PosableArraySpec & { magazine: RigMagazine }, params)
}

/** The link the magazine stands under: `arm`, 1 m along the part's +X. */
const UNDER_ARM = { links: [{ name: 'arm', offset: [1, 0, 0], shape: { kind: 'box', size: [0.1, 0.1, 0.1] } }], joints: [] } as unknown as NonNullable<PosableArraySpec['chain']>

function run(m: Magazine, io: MagazineIo, seconds: number, each?: () => void): void {
  for (let t = 0; t < seconds; t += DT) {
    m.step(io, DT, t)
    each?.()
  }
}

describe('a magazine', () => {
  it('resumes mid-travel with a queued item and preserves the last reported status', () => {
    const first = magazine()
    const a = host([0, 1, 2])
    run(first, a.io, 1)
    first.request()
    first.request()
    run(first, a.io, 0.1)
    expect(first.state().going).toBeGreaterThan(0)
    first.takeChange()
    const restore = first.capture()
    const copy = magazine()
    const b = host([0, 1, 2])
    for (const i of b.items) b.io.grip(i, true)
    restore(copy)
    expect(copy.state()).toEqual(first.state())
    expect(copy.takeChange()).toBe(false)
    for (let i = 0; i < 140; i++) {
      first.step(a.io, DT)
      copy.step(b.io, DT)
      expect(copy.takeChange()).toBe(first.takeChange())
      expect(copy.state()).toEqual(first.state())
      expect(b.at).toEqual(a.at)
    }
    expect(copy.state().dispensed).toBe(2)
  })

  it('retries only the missing stock when the host can make one item per tick', () => {
    const m = magazine({ startsFull: true })
    const h = host([1])
    let budget = 1
    const io = { ...h.io, make: (...args: Parameters<MagazineIo['make']>) => budget-- > 0 && h.io.make(...args) }
    m.step(io, 0.125)
    m.step(io, 0.125)
    expect(h.made.map(({ position }) => position[1])).toEqual([0])
    budget = 1
    m.step(io, 0.125)
    expect(h.made.map(({ position }) => position[1])).toEqual([0, 2 * P])
    expect(m.settled).toBe(false)
    m.step(io, 0.25)
    expect(m.settled).toBe(true)
    expect(m.state()).toMatchObject({ count: 3, full: true, front: [0, 0, 0] })
  })

  it('isolates feedback, published state and request queues between magazines', () => {
    const a = magazine(), b = magazine()
    const first = host([0]), second = host([0, 1])
    run(a, first.io, 1)
    run(b, second.io, 1)
    expect(a.takeChange()).toBe(true)
    expect(b.takeChange()).toBe(true)
    a.request()
    expect(a.takeChange()).toBe(true)
    expect(b.takeChange()).toBe(false)
    const front = b.state().front!
    front[0] = 100
    run(a, first.io, 2)
    expect(a.state()).toMatchObject({ empty: true, dispensed: 1 })
    expect(b.state()).toMatchObject({ count: 2, dispensed: 0, busy: false, front: [0, 0, 0] })
  })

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

  it('with a move time moves the items left one position in that time, not at the dispense speed', () => {
    const steps = (moveTime?: number): number => {
      const m = magazine(moveTime === undefined ? {} : { moveTime })
      const h = host([0, 1, 2])
      run(m, h.io, 1)
      m.request()
      let moving = 0
      run(m, h.io, 4, () => {
        // the second item is on its way while it stands between the second position and the first
        const p = h.at.get(1)!
        if (p[1] > 1e-6 && p[1] < P - 1e-6) moving++
      })
      expect(m.state().count).toBe(2)
      return moving
    }
    // one pitch of 0.1 m at 0.5 m/s is 0.2 s; with a move time of 1 s it takes that
    expect(steps() * DT).toBeLessThan(0.3)
    expect(steps(1) * DT).toBeGreaterThan(0.9)
    expect(steps(1) * DT).toBeLessThan(1.1)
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

  it('that starts full under a link the script has posed makes its items where that pose puts its positions, turned as it is turned', () => {
    // the script stands the arm 2 m up and turns it a quarter turn about the vertical
    const r = Math.SQRT1_2
    const h = host([], 0, { arm: { position: [0, 2, 0], quat: [0, r, 0, r] } })
    run(magazine({ startsFull: true }, { chain: UNDER_ARM }), h.io, 1)
    expect(h.made).toHaveLength(3)
    h.made.forEach((m, i) => {
      expect(m.position[0]).toBeCloseTo(0, 6)
      expect(m.position[1]).toBeCloseTo(2 + i * P, 6)
      expect(m.position[2]).toBeCloseTo(0, 6)
      expect(m.yaw).toBeCloseTo(Math.PI / 2, 6)
    })
  })

  it('that starts full in a rig that inclines makes its items on the tilted bed', () => {
    const h = host([])
    run(magazine({ startsFull: true }, { chain: { ...UNDER_ARM, inclineParam: 'tilt' } }, { tilt: 30 }), h.io, 1)
    const rad = Math.PI / 6
    // the arm's origin swings up about the rig root, and the row stands square to the bed
    expect(h.made[0]!.position[0]).toBeCloseTo(Math.cos(rad), 6)
    expect(h.made[0]!.position[1]).toBeCloseTo(Math.sin(rad), 6)
    expect(h.made[1]!.position[0]).toBeCloseTo(Math.cos(rad) - P * Math.sin(rad), 6)
    expect(h.made[1]!.position[1]).toBeCloseTo(Math.sin(rad) + P * Math.cos(rad), 6)
    expect(h.made[0]!.yaw).toBeCloseTo(0, 6)
  })

  it('turned about the vertical makes its items with that turn, and one that is not turned with none', () => {
    const r = Math.SQRT1_2
    const turned = host([])
    run(magazine({ startsFull: true }, { quat: [0, r, 0, r] }), turned.io, 1)
    expect(turned.made.map((m) => m.yaw)).toEqual([Math.PI / 2, Math.PI / 2, Math.PI / 2].map((y) => expect.closeTo(y, 6)))
    const straight = host([])
    run(magazine({ startsFull: true }), straight.io, 1)
    expect(straight.made.map((m) => m.yaw)).toEqual([0, 0, 0])
  })

  it('whose grip zone is off the node makes its starting items at the zone centre, where Fill and the preview put them', () => {
    const h = host([])
    run(magazine({ startsFull: true }, { gripOffset: [0.3, 0, 0] }), h.io, 1)
    expect(h.made.map((m) => m.position.map((v) => Math.round(v * 1000) / 1000))).toEqual([[0.3, 0, 0], [0.3, P, 0], [0.3, 2 * P, 0]])
    // the offset is in the node's frame: a node turned a quarter turn about the vertical carries it round
    const r = Math.SQRT1_2
    const turned = host([])
    run(magazine({ startsFull: true }, { gripOffset: [0.3, 0, 0], quat: [0, r, 0, r] }), turned.io, 1)
    expect(turned.made[0]!.position[0]).toBeCloseTo(0, 6)
    expect(turned.made[0]!.position[2]).toBeCloseTo(-0.3, 6)
    // and the rig hands it to the magazine
    const link = { name: 'mag', shape: { kind: 'frame' }, offset: [0, 0, 0], grip: { zone: { size: [0.1, 0.1, 0.1], offset: [0.3, 0, 0] } }, array: { copies: 3, step: [0, P, 0], posable: true }, magazine: { part: 'oip.box', travel: 0.2 } }
    const specs = JSON.parse(posableArraysJson({ kind: 'rig', links: [link] as unknown as RigLink[] })!) as PosableArraySpec[]
    expect(specs[0]!.gripOffset).toEqual([0.3, 0, 0])
  })

  it('with no positions is at rest from the start, so a part called only on a change can wait', () => {
    const m = magazine({}, { showParam: 'on' }, { on: false })
    const h = host([])
    expect(m.settled).toBe(true)
    run(m, h.io, 0.5)
    expect(m.settled).toBe(true)
    expect(m.state()).toMatchObject({ count: 0, capacity: 0, empty: false })
  })

  it('built again while the first was still starting makes what is missing, and built again later makes nothing', () => {
    // the first one made an item in position 0 before a param edit replaced it, 0.3 s into the run
    const early = host([0])
    const again = magazine({ startsFull: true })
    for (let t = 0.3; t < 1.5; t += DT) again.step(early.io, DT, t)
    expect(early.made).toHaveLength(2)
    expect(again.state().count).toBe(3)
    // a second into the run the stock may already have been let out: what stands there is all there is
    const late = host([0])
    const after = magazine({ startsFull: true })
    for (let t = 1; t < 2.5; t += DT) after.step(late.io, DT, t)
    expect(late.made).toHaveLength(0)
    expect(after.state().count).toBe(1)
  })

  it('holds the next item back while one stands in its outlet, keeps the request, and lets it out once the outlet is clear', () => {
    const m = magazine({ outlet: 'out' })
    const h = host([0, 1, 2])
    run(m, h.io, 1)
    h.outlet.n = 1
    m.request()
    run(m, h.io, 2)
    expect(m.state()).toMatchObject({ count: 3, blocked: true, busy: true, dispensed: 0 })
    h.outlet.n = 0
    run(m, h.io, 2)
    expect(m.state()).toMatchObject({ count: 2, blocked: false, busy: false, dispensed: 1 })
  })
})
