// A carton up and down the shipped spiral conveyor (conveyor.bed 'helix'): it rides the wound ramp at belt speed,
// never slides back, keeps its seat on the ramp across every facet joint, and leaves at the far end's height.
import initJolt from 'jolt-physics'
import { describe, expect, it } from 'vitest'
import { SCENE_VERSION } from '../core/types'
import type { SceneJSON, SdkPart } from '../core/types'
import type { PackageManifest, PartMaterial, PartPackage, PartPackageGeometry } from '../core/parts/partPackage'
import { createSdkPart, validateScene } from '../core/scene/scene'
import { registerPackage } from '../core/parts/partRegistry'
import { bedView, conveyorEndsOf, partFootprint } from '../core/parts/partGeometry'
import { conveyingSurfaceAt, conveyorSurfaceVelocity } from '../core/conveyor/conveyorSurface'
import { helixCentreRadius, helixEnds, helixHeightAt, helixPoint, helixSweep } from '../core/conveyor/helixPath'
import { buildPackage } from './buildPackage'
import { SimWorld } from './world'

const Jolt = await initJolt()
const RIGS = import.meta.glob('../../examples/parts/spiral-conveyor/rig.json', { eager: true, import: 'default' }) as Record<string, { id: string; name: string; geometry: PartPackageGeometry; materials?: PartMaterial[]; conveyor?: PackageManifest['conveyor'] }>
const BEHAVIORS = import.meta.glob('../../examples/parts/spiral-conveyor/behavior.ts', { eager: true, query: '?raw', import: 'default' }) as Record<string, string>
function loadSpiral(): PartPackage {
  const m = Object.values(RIGS)[0]!
  const pkg = buildPackage({ id: m.id, name: m.name, geometry: m.geometry, ...(m.conveyor ? { conveyor: m.conveyor } : {}) }, Object.values(BEHAVIORS)[0]!)
  registerPackage(pkg)
  return pkg
}
const SPIRAL = loadSpiral()
const PY = 0.8
const HY = 0.1 // the carton's half height

function spiral(speed: number, clockwise = false): SdkPart {
  const p = createSdkPart(SPIRAL, 's', [0, PY, 0], 0)
  Object.assign(p.params, { innerRadius: 0.5, width: 0.6, turns: 3, rise: 3, inletLead: 0.4, outletLead: 0.4, clockwise, speed, fpmUnits: false, accelTime: 0, decelTime: 0 })
  return p
}

interface Ride {
  /** seconds from the first step until the carton's centre reached the far end's lead */
  arrive: number
  /** its height when it got there, above the inlet surface, less its half height */
  exitRise: number
  /** the most it went back along the ramp from the furthest it had been (rad) */
  slipBack: number
  /** the spread of its seat height above the ramp under it, over the whole ramp (m) */
  seatSpread: number
  /** the slowest it went round between the leads (rad/s) */
  minRate: number
  /** the most its seat left the average of its last half second: a hop or a dip at a facet joint (m) */
  jolt: number
  /** the time a carton moving at exactly belt speed along the centreline would take (s) */
  ideal: number
}

/** run a carton from one end of the spiral to the other; `up` starts it on the inlet lead, else on the outlet's */
function ride(up: boolean, clockwise = false, forceJsListener = false): Ride {
  const part = spiral(up ? 0.5 : -0.5, clockwise)
  const v = bedView(part, 'helix')!
  const hand = clockwise ? -1 : 1
  const T = helixSweep(v)
  const rc = helixCentreRadius(v)
  const world = new SimWorld(Jolt, { version: SCENE_VERSION, parts: [part] } as SceneJSON, { forceJsListener })
  try {
    // on the lead, 0.2 m short of the ramp, square to the flow
    const start = up ? 0 : T
    const flow = [-Math.sin(start), -hand * Math.cos(start)] as const // plan tangent along +t
    const back = up ? -0.2 : 0.2
    const sx = rc * Math.cos(start) + flow[0] * back
    const sz = -hand * rc * Math.sin(start) + flow[1] * back
    world.spawnBoxAt(sx, PY + (up ? 0 : v.height) + HY + 0.005, sz, 0.15, HY, 0.15, Math.atan2(-flow[1], flow[0]))
    // the carton's angle round the axis, unwrapped, from where it was spawned
    let lastRaw = Math.atan2(-hand * sz, sx)
    let turned = start + lastRaw - Math.atan2(-hand * (-hand * rc * Math.sin(start)), rc * Math.cos(start))
    let best = turned
    let slipBack = 0
    let seatLo = Infinity
    let seatHi = -Infinity
    let minRate = Infinity
    let arrive = NaN
    let exitRise = NaN
    const window: number[] = []
    const seats: number[] = []
    let jolt = 0
    for (let i = 0; i < 60 * 60; i++) {
      world.step()
      const f = world.frame()
      const x = f.positions[0]!
      const y = f.positions[1]!
      const z = f.positions[2]!
      let raw = Math.atan2(-hand * z, x)
      while (raw - lastRaw > Math.PI) raw -= 2 * Math.PI
      while (raw - lastRaw < -Math.PI) raw += 2 * Math.PI
      turned += raw - lastRaw
      lastRaw = raw
      const dir = up ? 1 : -1
      if ((turned - best) * dir > 0) best = turned
      slipBack = Math.max(slipBack, (best - turned) * dir)
      if (turned > 0.3 && turned < T - 0.3) {
        // its seat over the ramp: the carton tilts with the slope, so its centre stands a constant height above it
        const seat = y - PY - helixHeightAt(v, turned)
        seatLo = Math.min(seatLo, seat)
        seatHi = Math.max(seatHi, seat)
        if (seats.length >= 30) {
          jolt = Math.max(jolt, Math.abs(seat - seats.reduce((a, b) => a + b, 0) / seats.length))
          seats.shift()
        }
        seats.push(seat)
        window.push(turned)
        if (window.length > 30) {
          minRate = Math.min(minRate, (Math.abs(turned - window.shift()!) * 60) / 30)
        }
      }
      const done = up ? turned >= T + 0.05 : turned <= -0.05
      if (done && Number.isNaN(arrive)) {
        arrive = (i + 1) / 60
        exitRise = y - PY - HY
        break
      }
    }
    let length = 0.2 + 0.05 * rc
    for (let i = 0; i < 2000; i++) {
      const a = helixPoint(v, (T * i) / 2000, rc)
      const b = helixPoint(v, (T * (i + 1)) / 2000, rc)
      length += Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z)
    }
    return { arrive, exitRise, slipBack, seatSpread: seatHi - seatLo, minRate, jolt, ideal: length / 0.5 }
  } finally {
    world.dispose()
  }
}

// Measured (3 turns, 3 m rise, 0.5 m/s, a 0.3 x 0.2 x 0.3 m carton): up 32.6 s against 31.25 s at exact belt speed,
// leaving at 2.996 m; down 32.4 s, leaving at -0.001 m; no slip back; its seat over the ramp within 11.8 mm over the
// whole ride (the eased ends tilt it) and never more than 8.1 mm off its last half second (no snag at a joint).
// The forked native contact listener drives an arc facet's turn but not its climb (the linear slots beside a turn
// are not read), so there the carton climbs by the turn's pull along the ramp, cos^2 of the slope short of belt
// speed: 3.7% slow at this 11.7 degree centreline. The JS listener adds the climb and runs at belt speed (31.27 s).
function expectRide(r: Ride, exitRise: number, slowest = 1.06): void {
  expect(r.arrive).toBeGreaterThan(r.ideal * 0.99)
  expect(r.arrive).toBeLessThan(r.ideal * slowest)
  expect(r.exitRise).toBeCloseTo(exitRise, 2)
  expect(r.slipBack).toBe(0)
  expect(r.seatSpread).toBeLessThan(0.014)
  expect(r.jolt).toBeLessThan(0.01)
  expect(r.minRate).toBeGreaterThan(0.5)
}

describe('a carton on the spiral conveyor', () => {
  it('rides up a 3-turn spiral at belt speed and leaves at the top', { timeout: 240000 }, () => {
    expectRide(ride(true), 3)
  })
  it('rides down the same spiral and leaves at the bottom', { timeout: 240000 }, () => {
    expectRide(ride(false), 0)
  })
  it('rides up a clockwise spiral the same way', { timeout: 240000 }, () => {
    expectRide(ride(true, true), 3)
  })
  it('climbs at belt speed on the JS contact listener, which adds the climb', { timeout: 240000 }, () => {
    expectRide(ride(true, false, true), 3, 1.02)
  })
})

describe('the spiral conveyor as a bed', () => {
  it('reports its ends at the lead tips, the outlet at the rise, wherever it stands and however it is turned', () => {
    for (const [turns, rise, innerRadius] of [[3, 3, 0.5], [1.5, 1.2, 0.9], [5, 6, 0.4]] as const) {
      const p = createSdkPart(SPIRAL, 's', [2, PY, -1], 0.7)
      Object.assign(p.params, { innerRadius, width: 0.6, turns, rise, inletLead: 0.4, outletLead: 0.4 })
      const ends = conveyorEndsOf(p)
      const front = ends.find((e) => e.end === 'front')!
      const back = ends.find((e) => e.end === 'back')!
      const v = bedView(p, 'helix')!
      const local = helixEnds(v)
      expect(back.y).toBeCloseTo(PY, 9)
      expect(front.y).toBeCloseTo(PY + rise, 9)
      for (const [e, l] of [[front, local.front], [back, local.back]] as const) {
        // the local end turned by the part's yaw and moved to its place
        const c = Math.cos(0.7)
        const s = Math.sin(0.7)
        expect(e.x).toBeCloseTo(2 + l.x * c + l.z * s, 9)
        expect(e.z).toBeCloseTo(-1 - l.x * s + l.z * c, 9)
        expect(e.faceWidth).toBe(0.6)
      }
      // the footprint covers both lead tips
      const fp = partFootprint(p)
      for (const l of [local.front, local.back]) expect(Math.hypot(l.x, l.z)).toBeLessThanOrEqual(Math.min(fp.hx, fp.hz) * Math.SQRT2)
      expect(fp.y1).toBeGreaterThan(rise)
    }
  })

  it('gives each end its own lead, and both the single lead a scene saved before they had their own', () => {
    const p = createSdkPart(SPIRAL, 's', [0, PY, 0], 0)
    Object.assign(p.params, { inletLead: 0.25, outletLead: 1.1 })
    const v = bedView(p, 'helix')!
    expect([v.leadIn, v.leadOut]).toEqual([0.25, 1.1])
    // a scene saved when both were one `lead`: loading gives its value to each (ParamSpec.formerly)
    const res = validateScene({ version: SCENE_VERSION, packages: [SPIRAL], parts: [{ id: 'o', type: 'part', packageId: SPIRAL.id, position: [0, PY, 0], rotationY: 0, params: { lead: 0.7 } }] } as unknown as SceneJSON)
    if (!res.ok) throw new Error(res.errors.join('; '))
    const old = res.scene.parts[0]! as SdkPart
    expect([old.params.inletLead, old.params.outletLead]).toEqual([0.7, 0.7])
    expect('lead' in old.params).toBe(false)
    const w = bedView(old, 'helix')!
    expect([w.leadIn, w.leadOut]).toEqual([0.7, 0.7])
  })

  it('carries the pilot along the ramp, climbing, at belt speed on the centreline', () => {
    const p = createSdkPart(SPIRAL, 's', [0, PY, 0], 0)
    Object.assign(p.params, { speed: 0.5, fpmUnits: false })
    const v = bedView(p, 'helix')!
    const t = 4 * Math.PI + 1
    const at = helixPoint(v, t, helixCentreRadius(v))
    const sv = conveyorSurfaceVelocity(p, at.x, at.z)!
    expect(Math.hypot(sv.vx, sv.vy ?? 0, sv.vz)).toBeCloseTo(0.5, 9)
    expect(sv.vy).toBeGreaterThan(0)
    // and the surface under it is the top turn's
    expect(conveyingSurfaceAt(p, at.x, at.z)!.y).toBeCloseTo(PY + at.y, 9)
  })
})
