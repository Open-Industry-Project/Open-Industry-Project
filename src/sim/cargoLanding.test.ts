// A box dropped square onto a belt lands on its surface instead of sinking into it, on a level belt from up to 2 m and on a steep one.
//
// Two things see to that. The ghost gates measure a contact's lift from the running surface its facet declares
// (ConveyorContactListener in the forked engine), so on a deck tilted past the speculative gate's 11.5 degrees a box
// landing square on it keeps the speculative contacts that catch it. And cargo falling further in a step than those
// contacts reach is cast along its path (CARGO_CAST_ON_FALL, world.ts), so a fast fall cannot carry it past them.
import initJolt from 'jolt-physics'
import { describe, expect, it } from 'vitest'
import type { PackageManifest, PartMaterial, PartPackage, PartPackageGeometry } from '../core/parts/partPackage'
import type { PartInstance, SceneJSON } from '../core/types'
import { SCENE_VERSION } from '../core/types'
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
const BELT = loadPkg('belt-conveyor')
const BOX = loadPkg('box')

const DT = 1 / 60
type Half = [number, number, number]

function rotate(q: ArrayLike<number>, v: Half): Half {
  const x = q[0]!, y = q[1]!, z = q[2]!, w = q[3]!
  const tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0])
  return [v[0] + w * tx + (y * tz - z * ty), v[1] + w * ty + (z * tx - x * tz), v[2] + w * tz + (x * ty - y * tx)]
}

/**
 * Drop a box onto the middle of a stopped belt tilted `tilt` degrees. The box is set square to the surface, its
 * lowest face `drop` m above it, and turned `yawDeg` about the vertical (only on a level belt, where that keeps it
 * square). Returns how far its lowest corner went below where it came to rest, in mm, over the time it stayed on the
 * belt's middle.
 */
function landing(tilt: number, drop: number, yawDeg: number, he: Half): number {
  const belt = createSdkPart(BELT, 'b', [0, 1, 0], 0)
  Object.assign(belt.params, { segments: [[4, tilt]], width: 0.8, height: 0.2, speed: 0, fpmUnits: false, leftGuard: false, rightGuard: false, legs: false })
  const ends = conveyorEndsOf(belt)
  const a = ends[0], b = ends[1]
  if (!a || !b) throw new Error('the belt has no two ends')
  const mid = [(a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2] as const
  const len = Math.hypot(b.x - a.x, b.y - a.y)
  const along = [(b.x - a.x) / len, (b.y - a.y) / len] as const
  const n = along[0] >= 0 ? [-along[1], along[0]] : [along[1], -along[0]] // the surface's upward normal, in x-y
  const lift = he[1] + drop
  const box = createSdkPart(BOX, 'drop', [mid[0] + n[0]! * lift, mid[1] + n[1]! * lift, mid[2]], (yawDeg * Math.PI) / 180)
  Object.assign(box.params, { length: he[0] * 2, height: he[1] * 2, width: he[2] * 2 })
  box.rotationZ = Math.atan2(-n[0]!, n[1]!)
  const world = new SimWorld(Jolt, { version: SCENE_VERSION, parts: [belt, box] as PartInstance[] } as SceneJSON)
  let row = -1
  let deepest = Infinity
  let last = 0
  for (let i = 0; i < Math.round(2 / DT); i++) {
    world.step()
    const f = world.frame()
    if (row < 0) row = (f.partIds ?? []).indexOf('drop')
    if (row < 0) throw new Error('the box has no body')
    const px = f.positions[row * 3]! - mid[0], py = f.positions[row * 3 + 1]! - mid[1], pz = f.positions[row * 3 + 2]! - mid[2]
    if (Math.abs(px * along[0] + py * along[1]) > 1.5 || Math.abs(pz) > 0.3) break // off the belt's middle
    const q = Array.from(f.quats.subarray(row * 4, row * 4 + 4))
    let low = Infinity
    for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
      const c = rotate(q, [sx * he[0], sy * he[1], sz * he[2]])
      low = Math.min(low, (px + c[0]) * n[0]! + (py + c[1]) * n[1]!)
    }
    deepest = Math.min(deepest, low)
    last = low
  }
  world.dispose()
  return (last - deepest) * 1000
}

const CUBE: Half = [0.15, 0.15, 0.15]
const CARTON: Half = [0.3, 0.2, 0.2]
const FLAT: Half = [0.3, 0.05, 0.2]

describe('a box dropped onto a belt', () => {
  // With only Jolt's own threshold (0.75 of the inner radius) the 0.3 m cube and the flat box sank 25 mm from 1 m and
  // 14 mm from 2 m
  it('lands on a level belt without sinking into it, from up to 2 m', () => {
    for (const he of [CUBE, CARTON, FLAT]) {
      for (const drop of [0.5, 1, 2]) {
        expect(landing(0, drop, 0, he), `${he.join('x')} from ${drop} m`).toBeLessThan(2)
      }
    }
  })

  // measured: 0 mm for each. With the gates measured from world +Y: 7.8 and 15.9 mm at 30 degrees from 0.3 m, up to
  // 14.4 at 40 degrees, and 8 to 28 mm at 50 degrees. A box that tumbles after a hard landing can still sink, since
  // neither the contacts that catch a box nor its cast follow its turning: 15 mm for the cube from 1 m onto 40 degrees
  // and 71 mm from 2 m onto 30, with or without the cast on a fall.
  it('lands square on a steep belt without sinking into it', { timeout: 120000 }, () => {
    for (const tilt of [30, 40, 50]) {
      for (const he of [CUBE, CARTON, FLAT]) {
        for (const drop of [0.05, 0.3]) {
          expect(landing(tilt, drop, 0, he), `${tilt} degrees, ${he.join('x')}, from ${drop} m`).toBeLessThan(2)
        }
      }
    }
  })
})
