// A carton over the seam between two beds butted end to end that are separate bodies: two roller beds, and a
// roller bed and a belt. It rides as it does on one bed.
//
// Two things see to that. The engine removes the edge between two linked bodies as it does inside one
// (conveyorSeams.ts), where the two decks share the corners of the edge they meet at. Where they do not, the contact
// listener's seam-edge gate (SEAM_EDGE_NORMAL_COS, conveyorContacts.ts) drops the contact by its depth and its lean.
// With neither, the carton's leading corner catches the next bed's top edge. Measured over four carton sizes, three
// yaws and four start places: a hop of 2.9 mm, 18% slower and 7.8 mm behind at 1 m/s, and 10.9 mm, 15% and 26.6 mm
// at 2 m/s.
import type { PackageManifest } from '../core/parts/partPackage'
import initJolt from 'jolt-physics'
import { describe, expect, it } from 'vitest'
import { SCENE_VERSION } from '../core/types'
import type { PartInstance, SceneJSON, SdkPart } from '../core/types'
import type { PartMaterial, PartPackage, PartPackageGeometry } from '../core/parts/partPackage'
import { createSdkPart } from '../core/scene/scene'
import { registerPackage } from '../core/parts/partRegistry'
import { conveyorEndsOf } from '../core/parts/partGeometry'
import { buildPackage } from './buildPackage'
import { SimWorld } from './world'

const Jolt = await initJolt()
const RIGS = import.meta.glob('../../examples/parts/*/rig.json', { eager: true, import: 'default' }) as Record<string, { id: string; name: string; geometry: PartPackageGeometry; materials?: PartMaterial[] }>
const BEHAVIORS = import.meta.glob('../../examples/parts/*/behavior.ts', { eager: true, query: '?raw', import: 'default' }) as Record<string, string>
function loadPkg(dir: string): PartPackage {
  const m = RIGS[`../../examples/parts/${dir}/rig.json`]
  const behavior = BEHAVIORS[`../../examples/parts/${dir}/behavior.ts`]
  if (!m || behavior === undefined) throw new Error(`no committed part at examples/parts/${dir}`)
  const conveyor = (m as { conveyor?: PackageManifest['conveyor'] }).conveyor
  const pkg = buildPackage({ id: m.id, name: m.name, geometry: m.geometry, ...(m.materials ? { materials: m.materials } : {}), ...(conveyor ? { conveyor } : {}) }, behavior)
  registerPackage(pkg)
  return pkg
}
const ROLLER = loadPkg('roller-conveyor')
const BELT = loadPkg('belt-conveyor')
loadPkg('box')
const PALLET = loadPkg('pallet')

const PY = 0.75
const DT = 1 / 60

function roller(id: string, speed: number, length = 3): SdkPart {
  const p = createSdkPart(ROLLER, id, [0, PY, 0], 0)
  Object.assign(p.params, { length, width: 0.6, speed, fpmUnits: false, leftGuard: false, rightGuard: false, skew: 0 })
  return p
}
function belt(id: string, speed: number, length = 3): SdkPart {
  const p = createSdkPart(BELT, id, [0, PY, 0], 0)
  Object.assign(p.params, { segments: [[length, 0]], width: 0.6, height: 0.5, speed, fpmUnits: false, leftGuard: false, rightGuard: false, legs: false })
  return p
}
function seat<T extends SdkPart>(p: T, ox: number, x: number): T {
  const e = conveyorEndsOf(p).reduce((a, b) => (b.outX * ox > a.outX * ox ? b : a))
  p.position = [p.position[0] + x - e.x, p.position[1] + PY - e.y, p.position[2] - e.z]
  return p
}
const butted = (up: SdkPart, down: SdkPart): SdkPart[] => [seat(up, 1, 0), seat(down, -1, 0)]
const scene = (parts: PartInstance[]): SceneJSON => ({ version: SCENE_VERSION, parts }) as SceneJSON

interface Ride { hop: number; slowest: number; x: number; turned: number }
type Size = { hx: number; hy: number; hz: number }

function ride(parts: SdkPart[], speed: number, yawDeg: number, shift: number, box: Size, off: boolean): Ride {
  const g = globalThis as { __oipNoPressureCenter?: boolean; __oipNoSeamGate?: boolean; __oipNoSeams?: boolean }
  g.__oipNoPressureCenter = off
  g.__oipNoSeamGate = off
  g.__oipNoSeams = off
  const world = new SimWorld(Jolt, scene(parts))
  g.__oipNoPressureCenter = false
  g.__oipNoSeamGate = false
  g.__oipNoSeams = false
  const yaw0 = (yawDeg * Math.PI) / 180
  world.spawnBoxAt(-2 + shift, PY + box.hy + 0.005, 0, box.hx, box.hy, box.hz, yaw0)
  const steps = Math.round(3.2 / speed / DT)
  let hop = 0
  let slowest = Infinity
  let px = NaN
  let rideY = 0
  let rideN = 0
  for (let i = 0; i < steps; i++) {
    world.step()
    const f = world.frame()
    const x = f.positions[0]!
    const y = f.positions[1]!
    if (x > -0.9 && x < -0.5) {
      rideY += y
      rideN++
    }
    if (x > -0.45 && x < 0.45 && rideN > 0) {
      hop = Math.max(hop, y - rideY / rideN)
      slowest = Math.min(slowest, (x - px) / DT / speed)
    }
    px = x
  }
  const f = world.frame()
  const [qx, qy, qz, qw] = [f.quats[0]!, f.quats[1]!, f.quats[2]!, f.quats[3]!]
  const yaw = Math.atan2(-2 * (qx * qz - qw * qy), 1 - 2 * (qy * qy + qz * qz))
  const out = { hop, slowest, x: f.positions[0]!, turned: ((yaw - yaw0) * 180) / Math.PI }
  world.dispose()
  return out
}

const SIZES: Size[] = [{ hx: 0.15, hy: 0.2, hz: 0.15 }, { hx: 0.3, hy: 0.15, hz: 0.2 }, { hx: 0.1, hy: 0.05, hz: 0.1 }, { hx: 0.25, hy: 0.02, hz: 0.15 }]

/** every size, yaw and start place: fn gets the ride over the seam and says where it started */
function eachRide(speed: number, off: boolean, seamOf: (v: number) => SdkPart[], fn: (seam: Ride, at: string, again: (parts: SdkPart[]) => Ride) => void): void {
  for (const box of SIZES) {
    for (const yaw of [0, 20, 45]) {
      for (let k = 0; k < 4; k++) {
        const shift = (k * speed * DT) / 4 // start places across one step of travel
        const at = `${box.hx * 2} x ${box.hy * 2} x ${box.hz * 2} m, yaw ${yaw}, start +${(shift * 1000).toFixed(1)} mm`
        fn(ride(seamOf(speed), speed, yaw, shift, box, off), at, (parts) => ride(parts, speed, yaw, shift, box, off))
      }
    }
  }
}

describe('a carton over a seam between separate beds', () => {
  for (const speed of [1, 2]) {
    it(`roller -> roller at ${speed} m/s: no hop, no slowing, and it ends where one 6 m bed puts it`, { timeout: 240000 }, () => {
      eachRide(speed, false, (v) => butted(roller('a', v), roller('b', v)), (seam, at, again) => {
        expect(seam.hop, at).toBeLessThan(0.0005) // measured 0.0 mm
        expect(seam.slowest, at).toBeGreaterThan(0.97) // measured 0.986 or more of line speed
        expect(Math.abs(seam.x - again([seat(roller('a', speed, 6), 1, 3)]).x), at).toBeLessThan(0.001) // measured 0.2 mm
        expect(Math.abs(seam.turned), at).toBeLessThan(1)
      })
    })

    it(`roller -> belt at ${speed} m/s: no hop and no slowing`, { timeout: 240000 }, () => {
      eachRide(speed, false, (v) => butted(roller('a', v), belt('b', v)), (seam, at) => {
        expect(seam.hop, at).toBeLessThan(0.0006) // measured 0.3 mm
        expect(seam.slowest, at).toBeGreaterThan(0.96) // measured 0.979
      })
    })
  }

  it('hops at the seam without the gate, so the tests above are watching it', { timeout: 240000 }, () => {
    let hop = 0
    eachRide(2, true, (v) => butted(roller('a', v), roller('b', v)), (seam) => { hop = Math.max(hop, seam.hop) })
    expect(hop).toBeGreaterThan(0.004) // measured 10.9 mm
  })
})

// A carton coming off an inclined bed onto a level one, or off a level bed onto a declining one: a crest between
// two separate bodies. The carton is not flat on the bed it arrives at, and without the gate's second rule its
// leading edge clips that bed's end.
describe('a carton over a crest between separate beds', () => {
  const TILT = 10
  const RISE = Math.tan((TILT * Math.PI) / 180)
  /** the slowest the carton travels along x over the kink, as a share of what the slope alone gives it */
  function crest(upTilt: number, downTilt: number, speed: number, yawDeg: number, box: Size, off: boolean): number {
    const g = globalThis as { __oipNoSeamGate?: boolean; __oipNoSeams?: boolean }
    g.__oipNoSeamGate = off
    g.__oipNoSeams = off
    const world = new SimWorld(Jolt, scene(butted(Object.assign(roller('a', speed), { params: { ...roller('a', speed).params, tiltDeg: upTilt } }), Object.assign(roller('b', speed), { params: { ...roller('b', speed).params, tiltDeg: downTilt } }))))
    g.__oipNoSeamGate = false
    g.__oipNoSeams = false
    // set down 2 m before the kink, on the first bed's slope
    world.spawnBoxAt(-2, PY - 2 * RISE * Math.sign(upTilt) + box.hy + 0.03, 0, box.hx, box.hy, box.hz, (yawDeg * Math.PI) / 180)
    let slowest = Infinity
    let px = NaN
    for (let i = 0; i < Math.round(3.2 / speed / DT); i++) {
      world.step()
      const x = world.frame().positions[0]!
      if (x > -0.6 && x < 0.6) slowest = Math.min(slowest, (x - px) / DT / speed)
      px = x
    }
    world.dispose()
    return slowest / Math.cos((TILT * Math.PI) / 180)
  }
  const KINKS: [string, number, number][] = [['up 10 degrees -> level', TILT, 0], ['level -> down 10 degrees', 0, -TILT]]

  for (const [name, up, down] of KINKS) {
    it(`${name}: no slowing at the kink`, { timeout: 240000 }, () => {
      for (const speed of [1, 2]) {
        for (const box of SIZES.slice(0, 3)) {
          for (const yaw of [0, 20, 45]) {
            const at = `${speed} m/s, ${box.hx * 2} x ${box.hy * 2} x ${box.hz * 2} m, yaw ${yaw}`
            expect(crest(up, down, speed, yaw, box, false), at).toBeGreaterThan(0.95)
          }
        }
      }
    })
  }

  it('slows at the crest without the gate, so the tests above are watching it', { timeout: 240000 }, () => {
    let slowest = Infinity
    for (const yaw of [0, 20, 45]) slowest = Math.min(slowest, crest(TILT, 0, 1, yaw, SIZES[1]!, true))
    expect(slowest).toBeLessThan(0.9)
  })
})

// Two belts butted end to end are two bodies, as two roller beds are.
describe('a carton over a seam between two belts', () => {
  for (const speed of [1, 2]) {
    it(`belt -> belt at ${speed} m/s: no hop, no slowing, and it ends where one belt puts it`, { timeout: 240000 }, () => {
      eachRide(speed, false, (v) => butted(belt('a', v), belt('b', v)), (seam, at, again) => {
        expect(seam.hop, at).toBeLessThan(0.0006)
        expect(seam.slowest, at).toBeGreaterThan(0.97)
        // one belt as long as the pair, its far end where the pair's is
        const far = Math.max(...butted(belt('a', speed), belt('b', speed)).flatMap((p) => conveyorEndsOf(p).map((e) => e.x)))
        const one = belt('a', speed, 6.5)
        expect(Math.abs(seam.x - again([seat(one, 1, far)]).x), at).toBeLessThan(0.002)
        expect(Math.abs(seam.turned), at).toBeLessThan(1)
      })
    })
  }

  it('entering a dip between two belts costs a carton no more than the corner itself does', { timeout: 240000 }, () => {
    const tilted = (id: string, v: number, tilt: number): SdkPart => Object.assign(belt(id, v), { params: { ...belt(id, v).params, segments: [[3, tilt]] } })
    for (const [up, down] of [[-10, 0], [0, 10]]) {
      for (const speed of [1, 2]) {
        // the two cartons that lie low. One taller than it is long rocks at the corner (0.73 to 0.83), and a thin sheet
        // digs into it (0.23 to 0.6), on two roller beds as much as on two belts
        for (const box of [SIZES[1]!, SIZES[2]!]) {
          let slowest = Infinity
          for (const yaw of [0, 20, 45]) {
            for (let k = 0; k < 8; k++) {
              const world = new SimWorld(Jolt, scene(butted(tilted('a', speed, up!), tilted('b', speed, down!))))
              world.spawnBoxAt(-2 + (k * speed * DT) / 8, PY - 2 * Math.tan((up! * Math.PI) / 180) + box.hy + 0.05, 0, box.hx, box.hy, box.hz, (yaw * Math.PI) / 180)
              let px = NaN
              for (let i = 0; i < Math.round(3.2 / speed / DT); i++) {
                world.step()
                const x = world.frame().positions[0]!
                if (x > -0.6 && x < 0.6) slowest = Math.min(slowest, (x - px) / DT / speed)
                px = x
              }
              world.dispose()
            }
          }
          // measured 0.90 to 0.95. With the seam-edge gate only 2 mm deep (SEAM_EDGE_DEPTH) the first landing on the next
          // belt took it to 0.85 to 0.89.
          expect(slowest, `${up} -> ${down} degrees, ${speed} m/s, ${box.hx * 2} m long`).toBeGreaterThan(0.89)
        }
      }
    }
  })
})

// A box lying across two beds is gripped by each in proportion to the weight it bears there, so the bed under most
// of it decides which way it goes.
describe('handing a box between a running bed and a stopped one', () => {
  const BOXES: Size[] = [{ hx: 0.1, hy: 0.1, hz: 0.1 }, { hx: 0.15, hy: 0.2, hz: 0.15 }, { hx: 0.3, hy: 0.15, hz: 0.2 }]
  /** x of a box set down with its centre at x0, the seam at x = 0, after `seconds` */
  function xAfter(parts: SdkPart[], size: Size, x0: number, seconds: number): number {
    const world = new SimWorld(Jolt, scene(parts))
    world.spawnBoxAt(x0, PY + size.hy + 0.002, 0, size.hx, size.hy, size.hz)
    for (let i = 0; i < seconds * 60; i++) world.step()
    const x = world.frame().positions[0]!
    world.dispose()
    return x
  }
  for (const [name, make] of [['roller', roller], ['belt', belt]] as const) {
    it(`${name}: a running bed pushes a box onto a stopped one until most of it is there`, () => {
      for (const size of BOXES) {
        const x = xAfter(butted(make('a', 0.3), make('b', 0)), size, -size.hx + 0.02, 6)
        expect(x, `half length ${size.hx}`).toBeGreaterThan(0) // measured 29 to 71 mm past the seam
        expect(x, `half length ${size.hx}`).toBeLessThan(0.1)
      }
    })

    it(`${name}: a running bed takes a box off a stopped one once its centre is over it`, () => {
      for (const size of BOXES) {
        const parts = (): SdkPart[] => butted(make('a', 0), make('b', 0.3))
        expect(Math.abs(xAfter(parts(), size, -0.03, 3) + 0.03), `half length ${size.hx}, centre short of the seam`).toBeLessThan(0.005)
        expect(xAfter(parts(), size, 0.03, 3), `half length ${size.hx}, centre past the seam`).toBeGreaterThan(0.7)
      }
    })

    it(`${name}: a box arriving at 1 m/s on a stopped bed stops past the seam, on it`, () => {
      for (const size of BOXES) {
        const x = xAfter(butted(make('a', 1), make('b', 0)), size, -1.5, 4)
        expect(x, `half length ${size.hx}`).toBeGreaterThan(0.05) // measured 127 to 249 mm
        expect(x, `half length ${size.hx}`).toBeLessThan(0.35)
      }
    })
  }
})

// A pallet's runners are thin, so the engine casts it along its path each step (LinearCast). A cast body stops at a
// contact the gates have only made massless, so the gates also make it a sensor, which a cast passes through.
describe('a pallet over a seam between two roller beds', () => {
  const wide = (id: string, speed: number, length = 3): SdkPart => Object.assign(roller(id, speed, length), { params: { ...roller(id, speed, length).params, width: 1.4 } })
  /** where the pallet is after the ride, and the slowest it went over the seam as a share of line speed */
  function carry(parts: SdkPart[], speed: number, yaw: number, shift: number): { x: number; slowest: number } {
    const pallet = createSdkPart(PALLET, 'pallet', [-2 + shift, PY + 0.1, 0], yaw)
    const world = new SimWorld(Jolt, scene([...parts, pallet]))
    let px = NaN
    let slowest = Infinity
    for (let i = 0; i < Math.round(3.2 / speed / DT); i++) {
      world.step()
      const x = world.frame().positions[0]!
      if (x > -0.5 && x < 0.6) slowest = Math.min(slowest, (x - px) / DT / speed)
      px = x
    }
    const x = world.frame().positions[0]!
    world.dispose()
    return { x, slowest }
  }
  for (const speed of [1, 2]) {
    it(`at ${speed} m/s it keeps its speed and ends where one bed puts it`, { timeout: 240000 }, () => {
      for (const yaw of [0, Math.PI / 6]) {
        for (let k = 0; k < 8; k++) {
          const shift = (k * speed * DT) / 8
          const at = `yaw ${Math.round((yaw * 180) / Math.PI)}, start +${(shift * 1000).toFixed(1)} mm`
          const seam = carry(butted(wide('a', speed), wide('b', speed)), speed, yaw, shift)
          const one = carry([seat(wide('a', speed, 6), 1, 3)], speed, yaw, shift)
          expect(seam.slowest, at).toBeGreaterThan(0.97) // measured 0.999; 0.44 at 2 m/s while a cast stopped at the seam
          expect(Math.abs(seam.x - one.x), at).toBeLessThan(0.004) // was 50 mm behind
        }
      }
    })
  }
})

// One belt with a bend in it: the bend is a few flat prisms between the two runs, all one body. A run's tilt is the
// turn from the run before it, so [[3, 10], [3, -10]] climbs and then levels.
describe('a carton through the bend of one belt', () => {
  const BENDS: [string, number[][]][] = [
    ['level, then up 10 degrees', [[3, 0], [3, 10]]],
    ['up 10 degrees, then level', [[3, 10], [3, -10]]],
    ['level, then down 10 degrees', [[3, 0], [3, -10]]],
    ['down 10 degrees, then level', [[3, -10], [3, 10]]],
  ]
  /** the slowest the carton travels along its path through the bend, as a share of line speed */
  function through(segments: number[][], speed: number, box: Size, yawDeg: number, shift: number): number {
    const b = belt('a', speed)
    Object.assign(b.params, { segments, width: 1 })
    seat(b, -1, -3) // its upstream end at x = -3, at deck height
    const world = new SimWorld(Jolt, scene([b]))
    const rise = (segments[0]![1]! * Math.PI) / 180
    const along = 0.9 + shift // set down this far up the first run
    world.spawnBoxAt(-3 + along * Math.cos(rise), PY + along * Math.sin(rise) + box.hy / Math.cos(rise) + 0.03, 0, box.hx, box.hy, box.hz, (yawDeg * Math.PI) / 180)
    let px = NaN
    let py = NaN
    let slowest = Infinity
    for (let i = 0; i < Math.round(4.6 / speed / DT); i++) {
      world.step()
      const f = world.frame()
      const x = f.positions[0]!
      const y = f.positions[1]!
      if (x > -1.6 && x < 1.6) slowest = Math.min(slowest, Math.hypot(x - px, y - py) / DT / speed)
      px = x
      py = y
    }
    world.dispose()
    return slowest
  }
  for (const [name, segments] of BENDS) {
    // over a crest the belt falls away under the carton, and the engine drops the edges inside the bend. Where the
    // belt turns up the carton's leading edge lands on each rising prism in turn, and it gives up more.
    const crest = segments[1]![1]! < 0
    it(`${name}: it keeps its speed`, { timeout: 240000 }, () => {
      for (const speed of [1, 2]) {
        for (const box of [SIZES[1]!, SIZES[2]!]) {
          for (const yaw of [0, 20]) {
            for (let k = 0; k < 8; k++) {
              const at = `${speed} m/s, ${box.hx * 2} m long, yaw ${yaw}, start ${k}`
              // measured 0.98 to 1.00 over a crest and 0.81 to 0.92 where the belt turns up. They were 0.68 to 1.00 and
              // 0.62 to 0.79 while the prisms shared no corners and declared world up as their normal.
              expect(through(segments, speed, box, yaw, (k * speed * DT) / 8), at).toBeGreaterThan(crest ? 0.95 : 0.78)
            }
          }
        }
      }
    })
  }
})

// An incline built of sections in line. On a slope cargo rests as deep as the solver lets it (PENETRATION_SLOP,
// 5 mm), which is past what the seam-edge gate drops, so the gate alone lets the seam's edge through there. The
// engine's own removal does not go by depth.
describe('a carton over a seam between two sections in line on a slope', () => {
  type Section = (id: string, speed: number) => SdkPart
  const sloped = (make: (id: string, speed: number) => SdkPart, tilt: number): Section =>
    make === belt
      ? (id, speed) => Object.assign(belt(id, speed), { params: { ...belt(id, speed).params, segments: [[3, tilt]], width: 1 } })
      : (id, speed) => Object.assign(roller(id, speed), { params: { ...roller(id, speed).params, tiltDeg: tilt, width: 1 } })
  const endOf = (p: SdkPart, ox: number): { x: number; y: number; z: number } => conveyorEndsOf(p).reduce((a, b) => (b.outX * ox > a.outX * ox ? b : a))
  /** the slowest the carton travels along the slope over the seam, as a share of line speed, and how far it lifts off the slope (m) */
  function over(section: Section, tilt: number, speed: number, box: Size, yawDeg: number, shift: number, seams: boolean): { slowest: number; hop: number } {
    const a = seat(section('a', speed), -1, -3) // its upstream end at x = -3, at deck height
    const head = endOf(a, 1)
    const b = section('b', speed)
    const tail = endOf(b, -1)
    b.position = [b.position[0] + head.x - tail.x, b.position[1] + head.y - tail.y, b.position[2] + head.z - tail.z]
    const g = globalThis as { __oipNoSeams?: boolean }
    g.__oipNoSeams = !seams
    const world = new SimWorld(Jolt, scene([a, b]))
    g.__oipNoSeams = false
    const rise = (tilt * Math.PI) / 180
    const along = 0.9 + shift
    world.spawnBoxAt(-3 + along * Math.cos(rise), PY + along * Math.sin(rise) + box.hy / Math.cos(rise) + 0.03, 0, box.hx, box.hy, box.hz, (yawDeg * Math.PI) / 180)
    let px = NaN
    let py = NaN
    let slowest = Infinity
    let hop = 0
    let base = NaN
    for (let i = 0; i < Math.round(4.4 / speed / DT); i++) {
      world.step()
      const f = world.frame()
      const x = f.positions[0]!
      const y = f.positions[1]!
      const off = (y - PY) * Math.cos(rise) - (x + 3) * Math.sin(rise) // its height off the slope
      if (x > head.x - 0.9 && x < head.x - 0.6) base = off
      if (x > head.x - 0.5 && x < head.x + 0.6 && !Number.isNaN(base)) {
        slowest = Math.min(slowest, Math.hypot(x - px, y - py) / DT / speed)
        hop = Math.max(hop, off - base)
      }
      px = x
      py = y
    }
    world.dispose()
    return { slowest, hop }
  }
  for (const [name, make] of [['roller', roller], ['belt', belt]] as const) {
    for (const tilt of [10, 15]) {
      it(`${name} sections at ${tilt} degrees: no hop and no slowing`, { timeout: 240000 }, () => {
        for (const speed of [1, 2]) {
          for (const yaw of [0, 20]) {
            for (let k = 0; k < 4; k++) {
              const r = over(sloped(make, tilt), tilt, speed, SIZES[1]!, yaw, (k * speed * DT) / 4, true)
              const at = `${speed} m/s, yaw ${yaw}, start ${k}`
              expect(r.hop, at).toBeLessThan(0.0005) // measured 0.0 mm
              expect(r.slowest, at).toBeGreaterThan(0.97) // measured 0.989 or more
            }
          }
        }
      })
    }
  }

  it('hops on the slope with the gate alone, so the tests above are watching the engine', { timeout: 240000 }, () => {
    let hop = 0
    let slowest = Infinity
    for (let k = 0; k < 4; k++) {
      const r = over(sloped(roller, 15), 15, 2, SIZES[1]!, 0, (k * 2 * DT) / 4, false)
      hop = Math.max(hop, r.hop)
      slowest = Math.min(slowest, r.slowest)
    }
    expect(hop).toBeGreaterThan(0.004) // measured 12.8 mm
    expect(slowest).toBeLessThan(0.9) // measured 0.752
  })
})

// Two beds of different widths do not share the corners of the edge they meet at, so the engine has nothing to go by
// and the seam-edge gate is what keeps the carton from hopping.
describe('a carton over a seam between beds of different widths', () => {
  for (const speed of [1, 2]) {
    it(`0.6 m bed -> 0.9 m bed at ${speed} m/s: no hop and no slowing`, { timeout: 240000 }, () => {
      const wider = (id: string, v: number): SdkPart => Object.assign(roller(id, v), { params: { ...roller(id, v).params, width: 0.9 } })
      eachRide(speed, false, (v) => butted(roller('a', v), wider('b', v)), (seam, at) => {
        expect(seam.hop, at).toBeLessThan(0.0006)
        expect(seam.slowest, at).toBeGreaterThan(0.96)
      })
    })
  }
})
