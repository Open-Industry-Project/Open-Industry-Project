import initContacts from './contactModule'
import { afterEach, describe, expect, it } from 'vitest'
import { isCargoPackage, type PartPackage } from '../core/parts/partPackage'
import { clearPackages, registerPackage } from '../core/parts/partRegistry'
import { resolvePartParams } from '../core/parts/partScript'
import { qApply, type RigParams } from '../core/rig/rigPose'
import { rigSolids } from '../core/rig/rigSolids'
import { createSdkPart } from '../core/scene/scene'
import { SCENE_VERSION } from '../core/types'
import { buildRigBodies, type RigBodySink } from './rigBuild'
import { shippedParts } from './shippedParts.node'
import { SimWorld } from './world'

// check-part measures a part's solids from core's rigSolids, without a physics engine. This builds every shipped
// rig part alone at the origin and compares that list with the bodies the sim made, box by box, so the checker
// cannot describe a part the run does not have.

const Contacts = await initContacts()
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
      const world = new SimWorld(Contacts, { version: SCENE_VERSION, parts: [part], packages: [...all] })
      let sim: Box[]
      try {
        const group = world['bodies'].groups.get('p')
        sim = (group?.bodies ?? []).map(body => Array.from(body.bounds) as Box)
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

describe('buildRigBodies', () => {
  type RigGeo = Extract<PartPackage['geometry'], { kind: 'rig' }>

  /** a sink that records which constructor each body came from */
  function recordingSink(): { sink: RigBodySink<{ slot: number }, number>; made: string[] } {
    const made: string[] = []
    const body = (kind: string) => ({ slot: made.push(kind) - 1 })
    return {
      made,
      sink: {
        bodyId: b => b.slot,
        kinematicBoxQuat: () => body('box'),
        kinematicCylinderQuat: (r, hh) => body(`cylinder ${r} ${hh}`),
        staticBox: () => body('staticBox'),
        staticBoxQuat: () => body('staticBox'),
        registerConveyor: () => {},
      },
    }
  }

  it('binds repeated guides to a moving ancestor while leaving fixed copies out of the pose packet', () => {
    const geo: RigGeo = {
      kind: 'rig',
      links: [
        { name: 'table', offset: [0, 0, 0], shape: { kind: 'frame' } },
        { name: 'fence', offset: [0, 0, 0], parent: 'table', shape: { kind: 'box', size: [1, 0.1, 0.1] },
          array: { copies: 2, step: [0, 0, 0.5] } },
        { name: 'legs', offset: [0, 0, 0], shape: { kind: 'box', size: [0.1, 1, 0.1] },
          array: { copies: 2, step: [0.5, 0, 0] } },
      ],
      joints: [{ name: 'turn', link: 'table', type: 'revolute', axis: [0, 1, 0], min: 0, max: 3.14 }],
    }
    const { sink, made } = recordingSink()
    const bodies = buildRigBodies(sink, geo, [0, 0, 0], 0)
    expect(bodies.map(b => b.offset)).toEqual([[0, 0, 0], [0, 0, 0.5]])
    expect(made).toEqual(['box', 'box', 'staticBox', 'staticBox'])
  })

  // A turntable's deck is a disc. Built as a box it reached its corners out to radius·√2 as it turned, through the
  // frames of the conveyors butted to its rim.
  it('builds a cylinder link as a cylinder body, not its bounding box', () => {
    const geo = {
      kind: 'rig',
      links: [
        { name: 'disc', shape: { kind: 'cylinder', radius: 1.2, height: 0.1 }, offset: [0, 0, 0] },
        { name: 'plate', shape: { kind: 'box', size: [1, 0.1, 1] }, offset: [0, 0.2, 0] },
      ],
      joints: [{ name: 'turn', link: 'disc', type: 'revolute', axis: [0, 1, 0] }],
    } as unknown as RigGeo
    const { sink, made } = recordingSink()
    const bodies = buildRigBodies(sink, geo, [0, 0, 0], 0)
    expect(bodies.map(b => b.id)).toEqual([0, 1])
    expect(made).toContain('cylinder 1.2 0.05')
    expect(made.filter((k) => k === 'box')).toHaveLength(1)
  })
})
