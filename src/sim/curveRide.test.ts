// A carton into, round and out of a curve stays level.
//
// A curve's deck is a fan of flat facets and a stub at each end, all one body. The engine drops the contact a
// carton's edge makes with an edge inside one body where the two faces share that edge's corners, so the facets are
// wedges between radial lines (sdkCurvedDeckSubs). As boxes laid along the chords they overlapped and shared none:
// measured over two carton sizes, three yaws and four start places, a hop of up to 1.0 mm and a dip of up to 1.7 mm
// through a quarter turn between two straights, and 1.0 mm over the facets of a lone half turn.
import { shippedBehavior } from './shippedParts.node'
import type { PackageManifest } from '../core/parts/partPackage'
import initContacts from './contactModule'
import { describe, expect, it } from 'vitest'
import { SCENE_VERSION } from '../core/types'
import type { PartInstance, SceneJSON, SdkPart } from '../core/types'
import type { PartMaterial, PartPackage, PartPackageGeometry } from '../core/parts/partPackage'
import { createSdkPart } from '../core/scene/scene'
import { registerPackage } from '../core/parts/partRegistry'
import { conveyorEndsOf } from '../core/parts/partGeometry'
import { buildPackage } from './buildPackage'
import { SimWorld } from './world'

const Contacts = await initContacts()
const RIGS = import.meta.glob('../../examples/parts/*/rig.json', { eager: true, import: 'default' }) as Record<string, { id: string; name: string; geometry: PartPackageGeometry; materials?: PartMaterial[] }>
function loadPkg(dir: string): PartPackage {
  const m = RIGS[`../../examples/parts/${dir}/rig.json`]
  const behavior = shippedBehavior(dir)
  if (!m || behavior === undefined) throw new Error(`no committed part at examples/parts/${dir}`)
  const conveyor = (m as { conveyor?: PackageManifest['conveyor'] }).conveyor
  const pkg = buildPackage({ id: m.id, name: m.name, geometry: m.geometry, ...(m.materials ? { materials: m.materials } : {}), ...(conveyor ? { conveyor } : {}) }, behavior)
  registerPackage(pkg)
  return pkg
}
const ROLLER = loadPkg('roller-conveyor')
const BELT = loadPkg('belt-conveyor')
const CURVE = loadPkg('curved-conveyor')
const CURVED_ROLLER = loadPkg('curved-roller')
loadPkg('box')

const PY = 0.75
const DT = 1 / 60
type Straight = (id: string, speed: number) => SdkPart
const roller: Straight = (id, speed) => {
  const p = createSdkPart(ROLLER, id, [0, PY, 0], 0)
  Object.assign(p.params, { length: 3, width: 0.6, speed, fpmUnits: false, leftGuard: false, rightGuard: false, skew: 0 })
  return p
}
const belt: Straight = (id, speed) => {
  const p = createSdkPart(BELT, id, [0, PY, 0], 0)
  Object.assign(p.params, { segments: [[3, 0]], width: 0.6, height: 0.5, speed, fpmUnits: false, leftGuard: false, rightGuard: false, legs: false })
  return p
}
/** a curve turned so a carton flowing +X enters it and leaves flowing -Z */
function curve(id: string, speed: number, pkg: PartPackage, sweepDeg = 90): SdkPart {
  const p = createSdkPart(pkg, id, [0, PY, 0], -Math.PI / 2)
  Object.assign(p.params, { innerRadius: 1, width: 0.6, sweepDeg, speed, fpmUnits: false, innerGuard: false, outerGuard: false })
  return p
}
/** move `p` so its end facing (ox, oz) sits at (x, z), at deck height */
function seat<T extends SdkPart>(p: T, ox: number, x: number, oz = 0, z = 0): T {
  const e = conveyorEndsOf(p).reduce((a, b) => (b.outX * ox + b.outZ * oz > a.outX * ox + a.outZ * oz ? b : a))
  p.position = [p.position[0] + x - e.x, p.position[1] + PY - e.y, p.position[2] + z - e.z]
  return p
}
/** a straight into the curve at the origin, and a straight carrying on from the curve's far end along -Z */
function roundTheBend(speed: number, pkg: PartPackage, straight: Straight): SdkPart[] {
  const a = seat(straight('a', speed), 1, 0)
  const b = seat(curve('b', speed, pkg), -1, 0)
  const exit = conveyorEndsOf(b).find((e) => e.outZ < -0.9)!
  const c = straight('c', speed)
  c.rotationY = Math.PI / 2 // forward is -Z
  seat(c, 0, exit.x, 1, exit.z)
  return [a, b, c]
}
const scene = (parts: PartInstance[]): SceneJSON => ({ version: SCENE_VERSION, parts }) as SceneJSON
const BOXES = [{ hx: 0.15, hy: 0.2, hz: 0.15 }, { hx: 0.25, hy: 0.15, hz: 0.15 }]

describe('a carton round a curve between two straights', () => {
  for (const [cname, pkg] of [['curved belt', CURVE], ['curved roller', CURVED_ROLLER]] as const) {
    for (const [sname, straight] of [['roller', roller], ['belt', belt]] as const) {
      it(`${sname} -> ${cname} -> ${sname}: no hop and no dip on the way in, round the facets, or on the way out`, { timeout: 240000 }, () => {
        for (const speed of [1, 2]) {
          for (const box of BOXES) {
            for (const yaw of [0, 20, 45]) {
              for (let k = 0; k < 4; k++) {
                const at = `${speed} m/s, ${box.hx * 2} m long, yaw ${yaw}, start ${k}`
                const world = new SimWorld(Contacts, scene(roundTheBend(speed, pkg, straight)))
                world.spawnBoxAt(-2 + (k * speed * DT) / 4, PY + box.hy + 0.005, 0, box.hx, box.hy, box.hz, (yaw * Math.PI) / 180)
                let rideY = 0
                let rideN = 0
                let hop = 0
                let dip = 0
                let z = 0
                for (let i = 0; i < Math.round(330 / speed); i++) {
                  world.step()
                  const f = world.frame()
                  const x = f.positions[0]!
                  const y = f.positions[1]!
                  z = f.positions[2]!
                  if (x > -0.9 && x < -0.5 && z > -0.5) {
                    rideY += y
                    rideN++
                  } else if (x > -0.5 && rideN > 0 && z > -2.2) {
                    hop = Math.max(hop, y - rideY / rideN)
                    dip = Math.max(dip, rideY / rideN - y)
                  }
                }
                world.dispose()
                expect(z, at).toBeLessThan(-2) // round the bend and well along the far straight
                expect(hop, at).toBeLessThan(0.0005) // measured 0.3 mm or less
                expect(dip, at).toBeLessThan(0.0005) // measured 0.3 mm or less
              }
            }
          }
        }
      })
    }
  }
})

describe('a carton round a lone curve', () => {
  for (const [cname, pkg] of [['curved belt', CURVE], ['curved roller', CURVED_ROLLER]] as const) {
    it(`${cname}: it keeps its height over the facets of a half turn`, { timeout: 120000 }, () => {
      for (const speed of [1, 2]) {
        for (const yaw of [0, 20, 45]) {
          const world = new SimWorld(Contacts, scene([seat(curve('b', speed, pkg, 180), -1, 0)]))
          world.spawnBoxAt(0.15, PY + 0.2 + 0.005, 0, 0.15, 0.2, 0.15, (yaw * Math.PI) / 180)
          const settled = Math.round(20 / speed)
          let rest = NaN
          let change = 0
          let z = 0
          for (let i = 0; i < Math.round(150 / speed); i++) {
            world.step()
            const f = world.frame()
            z = f.positions[2]!
            if (i === settled) rest = f.positions[1]!
            // until it nears the open end of the half turn, 2.6 m across from where it came in
            if (i > settled && z > -2.3) change = Math.max(change, Math.abs(f.positions[1]! - rest))
          }
          world.dispose()
          expect(z, `${speed} m/s, yaw ${yaw}`).toBeLessThan(-1.2) // carried a third of the way round or more
          expect(change, `${speed} m/s, yaw ${yaw}`).toBeLessThan(0.0003) // measured 0.1 mm or less
        }
      }
    })
  }
})
