import initJolt from 'jolt-physics'
import { afterEach, describe, expect, it } from 'vitest'
import { isCargoPackage, type PartPackage } from '../core/parts/partPackage'
import { clearPackages, registerPackage } from '../core/parts/partRegistry'
import { resolvePartParams } from '../core/parts/partScript'
import { qApply, type RigParams } from '../core/rig/rigPose'
import { rigSolids } from '../core/rig/rigSolids'
import { createSdkPart } from '../core/scene/scene'
import { SCENE_VERSION } from '../core/types'
import { shippedParts } from './shippedParts.node'
import { SimWorld } from './world'

// check-part measures a part's solids from core's rigSolids, without a physics engine. This builds every shipped
// rig part alone at the origin and compares that list with the bodies the sim made, box by box, so the checker
// cannot describe a part the run does not have.

const Jolt = await initJolt()
type Box = number[]
const TOL = 0.002

/** the world box of a turned box */
function boxOf(s: { he: readonly number[]; pos: readonly number[]; quat: Parameters<typeof qApply>[0] }): Box {
  const lo = [Infinity, Infinity, Infinity]
  const hi = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < 8; i++) {
    const c = qApply(s.quat, [i & 1 ? s.he[0]! : -s.he[0]!, i & 2 ? s.he[1]! : -s.he[1]!, i & 4 ? s.he[2]! : -s.he[2]!])
    for (let k = 0; k < 3; k++) {
      lo[k] = Math.min(lo[k]!, c[k]! + s.pos[k]!)
      hi[k] = Math.max(hi[k]!, c[k]! + s.pos[k]!)
    }
  }
  return [...lo, ...hi]
}

const fmt = (b: Box): string => b.map((v) => v.toFixed(3)).join(' ')

describe('core rigSolids lists the link bodies the sim builds', () => {
  const all = shippedParts()
  afterEach(() => clearPackages())

  // cargo is one dynamic body of its own, not link bodies
  const rigs = all.filter((p): p is PartPackage & { geometry: { kind: 'rig' } } => p.geometry.kind === 'rig' && !isCargoPackage(p))
  it('covers the shipped rig parts', () => {
    expect(rigs.length).toBeGreaterThan(20)
    expect(rigs.some((p) => rigSolids(p.geometry, {}, resolvePartParams(p.params, {})).length > 8)).toBe(true)
  })

  for (const pkg of rigs) {
    it(`${pkg.id}: the same boxes, in the same places`, () => {
      for (const p of all) registerPackage(p, true)
      const part = createSdkPart(pkg, 'p', [0, 0, 0])
      const params = part.params as RigParams
      const core = rigSolids(pkg.geometry, params, resolvePartParams(pkg.params, part.params)).map(boxOf)
      const world = new SimWorld(Jolt, { version: SCENE_VERSION, parts: [part], packages: [...all] })
      let sim: Box[]
      try {
        // @ts-expect-error the part's bodies are private to the world
        const group = world.bodies.groups.get('p') as { bodies: { GetWorldSpaceBounds(): { mMin: { GetX(): number; GetY(): number; GetZ(): number }; mMax: { GetX(): number; GetY(): number; GetZ(): number } } }[] } | undefined
        sim = (group?.bodies ?? []).map((body) => {
          const b = body.GetWorldSpaceBounds()
          return [b.mMin.GetX(), b.mMin.GetY(), b.mMin.GetZ(), b.mMax.GetX(), b.mMax.GetY(), b.mMax.GetZ()]
        })
      } finally {
        world.dispose()
      }
      const missing: Box[] = []
      for (const c of core) {
        const i = sim.findIndex((s) => s.every((v, k) => Math.abs(v - c[k]!) < TOL))
        if (i < 0) missing.push(c)
        else sim.splice(i, 1)
      }
      expect(missing.map(fmt), 'solids core lists that the sim did not build').toEqual([])
      // what is left are the conveying decks, which are conveyor bodies and not link solids
      const decks = pkg.geometry.links.filter((l) => l.conveys).length
      expect(sim.length, `bodies the sim built that core does not list: ${sim.map(fmt).join(' | ')}`).toBe(decks)
    })
  }
})
