import { beforeEach, describe, expect, it } from 'vitest'
import { PACKAGE_FORMAT } from '../parts/partPackage'
import type { PartPackage } from '../parts/partPackage'
import { clearPackages, registerPackage } from '../parts/partRegistry'
import { beltGuardWalls } from '../guards/beltGuards'
import { curvedGuardWalls } from '../guards/curvedGuards'
import { sweptGuardWalls } from '../guards/sweptGuards'
import { findSnapToTarget } from '../snap/snapFeatures'
import type { SdkPart } from '../types'
import { bedOf } from './conveyorBeds'
import type { BedKind, ConveyorBed, LocalEnd } from './conveyorBeds'

// What every conveyor bed must answer, run over all of them from one battery.
//
// Why it exists. `BED_FAMILIES` is a mapped type over `BedKind`, so a new bed will not compile until all of its
// members exist - and that worked: the swept bed's `localEnds` was right the day it landed. What the compiler
// cannot force is that anyone exercise them. The swept bed shipped with no test that the snap engine reads its
// ends at all; the proof came and went with a throwaway part. So the specimens below are a
// `Record<BedKind, Specimen>`: a new bed kind fails the typecheck here until it supplies one, and then it is in
// every check in this file. Add a check here rather than in one bed's own spec whenever the thing being
// checked is true of beds in general.
//
// This is the general battery only: a bed's own arithmetic (a swept deck's screw, a spur's splay)
// stays in its own spec. Shipped parts go through snapGolden.test.ts, which this deliberately does not depend on -
// a bed with no shipped part must still be covered.

interface Specimen {
  pkg: PartPackage
  /** instance params, where the defaults are not what we want to measure */
  params?: Record<string, unknown>
  /** a part-local plan point over the deck */
  on: readonly [number, number]
  /** a part-local plan point clear of it */
  off: readonly [number, number]
}

const pkgOf = (id: string, over: Partial<PartPackage>): PartPackage =>
  ({
    format: PACKAGE_FORMAT,
    id,
    name: id,
    behavior: 'definePart({ step(){} })',
    geometry: { kind: 'drawn', bounds: { length: 2, width: 1, top: 0.3 }, conveys: true },
    ...over,
  }) as PartPackage

const FAR: readonly [number, number] = [40, 40] // clear of every specimen below

const SPECIMENS: Record<BedKind, Specimen> = {
  straight: {
    pkg: pkgOf('bedfam.straight', {
      conveyor: { bed: 'straight', surface: 'roller', speedParam: 'speed' },
      params: {
        length: { type: 'number', default: 2, handle: { kind: 'face', axis: 'x' } },
        width: { type: 'number', default: 1, handle: { kind: 'face', axis: 'z' } },
        speed: { type: 'number', default: 1 },
      } as PartPackage['params'],
    }),
    on: [0, 0],
    off: FAR,
  },
  spur: {
    pkg: pkgOf('bedfam.spur', {
      conveyor: { bed: 'spur', surface: 'roller', speedParam: 'speed' },
      params: {
        length: { type: 'number', default: 2, handle: { kind: 'face', axis: 'x', angleFrontParam: 'angleFrontDeg', angleBackParam: 'angleBackDeg' } },
        width: { type: 'number', default: 1, handle: { kind: 'face', axis: 'z' } },
        angleFrontDeg: { type: 'number', default: 15 },
        angleBackDeg: { type: 'number', default: 0 },
        speed: { type: 'number', default: 1 },
      } as PartPackage['params'],
    }),
    on: [0, 0],
    off: FAR,
  },
  path: {
    pkg: pkgOf('bedfam.path', {
      conveyor: { bed: 'path', surface: 'belt', speedParam: 'speed' },
      params: {
        segments: { type: 'numberList', arity: 2, default: [[3, 0]], handle: { kind: 'path', lengthCol: 0, tiltCol: 1 } },
        width: { type: 'number', default: 1 },
        height: { type: 'number', default: 0.17 },
        speed: { type: 'number', default: 1 },
      } as PartPackage['params'],
    }),
    on: [1.5, 0], // tail-origin: the belt runs 0..3 along +X
    off: FAR,
  },
  arc: {
    pkg: pkgOf('bedfam.arc', {
      conveyor: { bed: 'arc', surface: 'belt', speedParam: 'speed' },
      params: {
        innerRadius: { type: 'number', default: 0.5 },
        width: { type: 'number', default: 1 },
        sweepDeg: { type: 'number', default: 90, handle: { kind: 'arc', innerRadiusParam: 'innerRadius', widthParam: 'width' } },
        speed: { type: 'number', default: 1 },
      } as PartPackage['params'],
    }),
    on: [1, 0], // the centreline radius (0.5 + 1/2) at the inlet, which is on +X
    off: [0, 0], // the hole inside the curve
  },
  sweep: {
    pkg: pkgOf('bedfam.sweep', {
      conveyor: { bed: 'sweep', surface: 'belt', speedParam: 'speed' },
      params: {
        rows: { type: 'numberList', arity: 4, default: [[90, 1, 0.5, 0]], handle: { kind: 'sweep', widthParam: 'width' } },
        width: { type: 'number', default: 0.7 },
        leftGuard: { type: 'boolean', default: true },
        rightGuard: { type: 'boolean', default: true },
        speed: { type: 'number', default: 1 },
      } as PartPackage['params'],
    }),
    // a quarter turn of radius 1 about (0, -1): a quarter of the way round is one radius out at 45 degrees
    on: [Math.SQRT1_2, Math.SQRT1_2 - 1],
    off: [0, -1], // the column the turn winds around
  },
  turntable: {
    pkg: pkgOf('bedfam.turntable', {
      conveyor: { bed: 'turntable', surface: 'roller', speedParam: 'speed' },
      params: { width: { type: 'number', default: 2 }, speed: { type: 'number', default: 1 } } as PartPackage['params'],
      geometry: {
        kind: 'rig',
        links: [{ name: 'deck', shape: { kind: 'cylinder', radius: 0.75, height: 0.1, sizeParams: [{ axis: 0, param: 'width', scale: 0.75 }] }, offset: [0, 0, 0], conveys: true }],
        joints: [{ name: 'rotate', link: 'deck', type: 'revolute', axis: [0, 1, 0], min: -7, max: 7 }],
        bounds: { length: 3, width: 3, top: 0.6 },
      } as PartPackage['geometry'],
    }),
    on: [0, 0],
    off: FAR,
  },
}

/** a plain straight conveyor used as the mover, to see whether the engine reads a host bed's ends */
const MOVER = pkgOf('bedfam.mover', {
  conveyor: { bed: 'straight', surface: 'roller', speedParam: 'speed' },
  params: {
    length: { type: 'number', default: 2, handle: { kind: 'face', axis: 'x' } },
    width: { type: 'number', default: 1, handle: { kind: 'face', axis: 'z' } },
    speed: { type: 'number', default: 1 },
  } as PartPackage['params'],
})

const instance = (id: string, pkgId: string, params: Record<string, unknown> = {}): SdkPart =>
  ({ id, type: 'part', packageId: pkgId, position: [0, 0.8, 0], rotationY: 0, params }) as unknown as SdkPart

const KINDS = Object.keys(SPECIMENS) as BedKind[]

beforeEach(() => {
  clearPackages()
  for (const s of Object.values(SPECIMENS)) registerPackage(s.pkg)
  registerPackage(MOVER)
})

describe.each(KINDS)('every bed answers the general contract: %s', (kind) => {
  const spec = SPECIMENS[kind]
  const host = (): SdkPart => instance('host', spec.pkg.id, spec.params ?? {})
  // Every leg that walks the ends asserts there are some first, so a bed that stopped reporting them fails each
  // leg instead of passing the lot on an empty loop.
  const endsOf = (bed: ConveyorBed, p: SdkPart): readonly LocalEnd[] => {
    const ends = bed.localEnds(p)
    expect(ends, 'no ends to walk').toHaveLength(2)
    return ends
  }

  it('is the bed its package declares', () => {
    const bed = bedOf(host())
    expect(bed).not.toBeNull()
    expect(bed!.kind).toBe(kind)
  })

  it('has one front end and one back end, each facing out along a unit vector', () => {
    const ends = bedOf(host())!.localEnds(host())
    expect(ends.map((e) => e.end).sort()).toEqual(['back', 'front'])
    for (const e of ends) {
      expect(Number.isFinite(e.x) && Number.isFinite(e.z)).toBe(true)
      expect(Math.hypot(e.outX, e.outZ)).toBeCloseTo(1, 6)
      expect(e.faceWidth).toBeGreaterThan(0)
    }
  })

  it('keeps its ends inside the footprint it reports', () => {
    const bed = bedOf(host())!
    const fp = bed.footprint(host())
    // not inside `reach`: that bounds the conveying surface, and an end may sit a drum-wrap past it (pathBed)
    for (const e of endsOf(bed, host())) {
      expect(Math.abs(e.x - (fp.cx ?? 0))).toBeLessThanOrEqual(fp.hx + 1e-6)
      expect(Math.abs(e.z - (fp.cz ?? 0))).toBeLessThanOrEqual(fp.hz + 1e-6)
    }
  })

  it('reports a reach that really does bound its deck', () => {
    const bed = bedOf(host())!
    const p = host()
    // what reach is for: a point past it is culled before surfaceAt is asked, so a deck reaching past it is
    // invisible there. Walk right round the part rather than trusting one direction.
    const r = bed.reach() + 1e-3
    for (let i = 0; i < 16; i++) {
      const a = (i * Math.PI) / 8
      expect(bed.surfaceAt(p, r * Math.cos(a), r * Math.sin(a)), `a surface past reach at ${a.toFixed(2)} rad`).toBeNull()
    }
  })

  it('answers with a surface over its deck and nothing over a point clear of it', () => {
    const bed = bedOf(host())!
    const p = host()
    const over = bed.surfaceAt(p, spec.on[0], spec.on[1])
    expect(over, `no surface over the deck at ${spec.on.join(',')}`).not.toBeNull()
    expect(Number.isFinite(over!.y)).toBe(true)
    expect(Math.hypot(...over!.normal)).toBeCloseTo(1, 6)
    expect(over!.normal[1]).toBeGreaterThan(0) // a conveying surface faces up, however it is tilted
    expect(bed.surfaceAt(p, spec.off[0], spec.off[1]), `a surface over a point clear of the deck`).toBeNull()
  })

  it('carries cargo along its deck, no faster in plan than the speed it is given', () => {
    const bed = bedOf(host())!
    const p = host()
    const v = bed.surfaceVelocity(p, 1.5, spec.on[0], spec.on[1])
    const plan = Math.hypot(v.vx, v.vz)
    expect(plan).toBeGreaterThan(0)
    // a level deck spends the whole speed in plan; a climbing one spends the rest lifting, so never more
    expect(plan).toBeLessThanOrEqual(1.5 + 1e-6)
  })

  // `guardWalls` is a decision, so check it is the true one: the enumeration a bed names must be the one that
  // answers for it, and the ones it does not name must stay silent. The sim's builder and the merge resolver
  // both pick their enumeration from this value, so a bed naming the wrong one gets no guards at all rather
  // than wrong ones - which is how the swept deck went without any.
  it('names the guard enumeration that actually answers for it', () => {
    const p = host()
    const named = bedOf(p)!.guardWalls
    const counts: Record<string, number> = {
      belt: beltGuardWalls(p, spec.pkg).length,
      curve: curvedGuardWalls(p).length,
      sweep: sweptGuardWalls(p).length,
    }
    for (const [from, n] of Object.entries(counts)) {
      expect(named === from ? n > 0 : n === 0, `the ${from} enumeration gave ${n} walls to a '${named}' bed`).toBe(true)
    }
  })

  // The check that was missing. A bed can have perfect ends and still be invisible to the snap engine, which is
  // how the swept bed shipped: nothing joined to it, and no test said so.
  it('is a thing another conveyor can snap to, at both of its ends', () => {
    const h = host()
    const bed = bedOf(h)!
    for (const e of endsOf(bed, h)) {
      const ex = h.position[0] + e.x
      const ez = h.position[2] + e.z
      let best: { junction: { x: number; z: number }; cost: number } | null = null
      // Probe around the end rather than deriving the one butt pose: the question is whether the engine sees
      // this bed at all, and a bed's own geometry decides which pose is the tidy one. The mover is centre-origin
      // and 2 m long, so the distance that butts its own end onto this one is its half-length, 1.
      for (const along of [0.02, 0.2, 0.8, 0.9, 1, 1.1, 1.2]) {
        for (const lateral of [-0.1, 0, 0.1]) {
          for (let turn = 0; turn < 8; turn++) {
            const yaw = (turn * Math.PI) / 4
            const pose = {
              position: [ex + e.outX * along - e.outZ * lateral, h.position[1], ez + e.outZ * along + e.outX * lateral] as [number, number, number],
              rotationY: yaw,
            }
            const mover = instance('mover', MOVER.id)
            const c = findSnapToTarget({ ...mover, position: pose.position, rotationY: yaw }, pose, h)
            if (c && (!best || c.cost < best.cost)) best = { junction: c.junction, cost: c.cost }
          }
        }
      }
      expect(best, `nothing snapped to the ${e.end} end of a ${kind} bed`).not.toBeNull()
      // and it snapped THERE, not to some other feature of the host
      expect(Math.hypot(best!.junction.x - ex, best!.junction.z - ez)).toBeLessThan(0.75)
    }
  })
})

describe('the battery itself', () => {
  it('covers every bed kind the engine has, because the specimens are keyed by it', () => {
    // Object.keys of a Record<BedKind, _> is the whole set: the typecheck above is what keeps it so. If this
    // number changes, a bed was added or retired - check the new one is in SPECIMENS for the right reason.
    expect(KINDS.sort()).toEqual(['arc', 'path', 'spur', 'straight', 'sweep', 'turntable'])
  })
})
