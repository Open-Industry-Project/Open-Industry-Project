// Cartons leave a spiral conveyor onto the belt butted to its outlet, whatever angle the outlet leaves at: the
// outlet of a spiral of 2.6 turns points off the quarter-turn grid, and the belt snapped to it is turned to match.
import initJolt from 'jolt-physics'
import { describe, expect, it } from 'vitest'
import { SCENE_VERSION } from '../core/types'
import type { SceneJSON, SdkPart } from '../core/types'
import type { PackageManifest, PartMaterial, PartPackage, PartPackageGeometry } from '../core/parts/partPackage'
import { createSdkPart } from '../core/scene/scene'
import { registerPackage } from '../core/parts/partRegistry'
import { conveyorEndsOf } from '../core/parts/partGeometry'
import { buildPackage } from './buildPackage'
import { SimWorld } from './world'

const Jolt = await initJolt()
const RIGS = import.meta.glob('../../examples/parts/{spiral-conveyor,belt-conveyor}/rig.json', { eager: true, import: 'default' }) as Record<string, { id: string; name: string; geometry: PartPackageGeometry; materials?: PartMaterial[]; conveyor?: PackageManifest['conveyor'] }>
const BEHAVIORS = import.meta.glob('../../examples/parts/{spiral-conveyor,belt-conveyor}/behavior.ts', { eager: true, query: '?raw', import: 'default' }) as Record<string, string>
function load(dir: string): PartPackage {
  const m = RIGS[`../../examples/parts/${dir}/rig.json`]!
  const pkg = buildPackage({ id: m.id, name: m.name, geometry: m.geometry, ...(m.conveyor ? { conveyor: m.conveyor } : {}) }, BEHAVIORS[`../../examples/parts/${dir}/behavior.ts`]!)
  registerPackage(pkg)
  return pkg
}
const SPIRAL = load('spiral-conveyor')
const BELT = load('belt-conveyor')
const PY = 0.8

/** a spiral of `turns` and a 3 m belt butted to its outlet, flowing on along the outlet's heading */
function line(turns: number): SdkPart[] {
  const s = createSdkPart(SPIRAL, 's', [0, PY, 0], 0)
  Object.assign(s.params, { turns, rise: 3, speed: 0.5, fpmUnits: false, accelTime: 0, decelTime: 0 })
  const e = conveyorEndsOf(s).find((x) => x.end === 'front')!
  const b = createSdkPart(BELT, 'out', [0, 0, 0], Math.atan2(-e.outZ, e.outX))
  Object.assign(b.params, { segments: [[3, 0]], width: 0.6, speed: 0.5, fpmUnits: false })
  const tail = conveyorEndsOf(b).find((x) => x.end === 'back')!
  b.position = [e.x - tail.x, e.y - tail.y, e.z - tail.z]
  return [s, b]
}

describe('a carton from a spiral onto the belt at its outlet', () => {
  for (const turns of [2.6, 1.3, 2.85, 3]) {
    it(`leaves a ${turns}-turn spiral and rides the belt on`, { timeout: 120000 }, () => {
      const parts = line(turns)
      const exit = conveyorEndsOf(parts[0]!).find((x) => x.end === 'front')!
      const world = new SimWorld(Jolt, { version: SCENE_VERSION, parts } as SceneJSON)
      try {
        // on the ramp a quarter turn before the outlet's lead, square to the flow
        const T = turns * 2 * Math.PI - Math.PI / 2
        const rc = 0.8
        world.spawnBoxAt(rc * Math.cos(T), PY + 3 + 0.25, -rc * Math.sin(T), 0.3, 0.2, 0.2, T + Math.PI / 2)
        let along = -Infinity
        for (let i = 0; i < 60 * 12; i++) {
          world.step()
          const f = world.frame()
          along = (f.positions[0]! - exit.x) * exit.outX + (f.positions[2]! - exit.z) * exit.outZ
        }
        // 12 s at 0.5 m/s: well past the joint and along the belt
        expect(along, `${turns} turns`).toBeGreaterThan(1.5)
      } finally {
        world.dispose()
      }
    })
  }
})
