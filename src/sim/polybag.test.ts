/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { afterEach, expect, it } from 'vitest'
import { BAG_TRIANGLES, bagRestPositions } from '../core/parcelMesh'
import { clearPackages, registerPackage } from '../core/parts/partRegistry'
import { BAG_FRICTION, BOX_FRICTION, SCENE_VERSION } from '../core/types'
import { cargoView, viewFriction } from '../core/frame'
import { createSdkPart } from '../core/scene/scene'
import { buildPackage } from './buildPackage'
import initContacts from './contactModule'
import { LAYER_MOVING } from './layers'
import { RigidWorld } from './rigidWorld'
import { shippedBehavior } from './shippedParts.node'
import { createSoftParcel } from './softParcel'
import { SimulationEngine } from './engine'
import { SimWorld } from './world'

const J = await initContacts()
const box = buildPackage(JSON.parse(readFileSync('examples/parts/box/rig.json', 'utf8')), shippedBehavior('box'))
const polybag = buildPackage(JSON.parse(readFileSync('examples/parts/polybag/rig.json', 'utf8')), shippedBehavior('polybag'))
const eye = buildPackage({
  id: 'lab.bag-eye', name: 'Photo eye',
  geometry: { kind: 'rig', links: [
    { name: 'lens', shape: { kind: 'box', size: [.02, .02, .02] }, offset: [0, 0, 0], beam: { range: 3 } },
  ], joints: [] },
}, "definePart({ react(ctx){ ctx.writeTag('Seen', ctx.sense('lens').hit) } })")
const gantry = buildPackage(JSON.parse(readFileSync('examples/parts/gantry/rig.json', 'utf8')), shippedBehavior('gantry'))
afterEach(() => clearPackages())

it('draws and senses the mesh the solver moves', () => {
  // The same signature as the_triangles_match_the_editor in engine/contact/src/parcel/film/tests.rs.
  const hash = BAG_TRIANGLES.reduce((h, v) => Math.imul(h ^ v, 0x01000193) >>> 0, 0x811c9dc5)
  expect(hash).toBe(773624971)
  const half = [.2, .04, .15] as const
  const bodies = new RigidWorld(J)
  const bag = createSoftParcel(bodies, half, 2, [0, 1, 0], [0, 0, 0, 1], .4, LAYER_MOVING, undefined, undefined, .4)
  const rest = bagRestPositions(half)
  const solved = bodies.readMesh(bag.id, new Float32Array(rest.length), true)
  solved.forEach((v, i) => expect(v).toBeCloseTo(rest[i]!, 5))
})

it.each([60, 120])('blocks a photo-eye with its own thin rim at %i Hz', hz => {
  registerPackage(polybag)
  registerPackage(eye)
  const bag = createSdkPart(polybag, 'bag', [0, .06, 0], 0)
  Object.assign(bag.params, { length: .4, height: .1, width: .3, fill: .5, mass: 1 })
  const eyes = ([['mid', 0, .05], ['above', 0, .13], ['rim', .19, .09]] as const)
    .map(([id, x, y]) => createSdkPart(eye, id, [x, y, -1], 0))
  const world = new SimWorld(J, { version: SCENE_VERSION, packages: [polybag, eye], parts: [bag, ...eyes] }, { hz })
  try {
    for (let i = 0; i < 2 * hz; i++) world.step()
    const f = world.frame(true)
    expect(f.deformations).toHaveLength(1)
    // A rigid box of this size would also block the eye at the rim.
    expect(Object.fromEntries(Object.entries(f.beamHits!).map(([id, links]) => [id, links.lens!.hit]))).toEqual({ mid: true, above: false, rim: false })
    const y = f.deformations![0]!.positions.filter((_, i) => i % 3 === 1)
    expect(Math.min(...y)).toBeGreaterThan(-.001)
    expect(Math.max(...y)).toBeGreaterThan(.08)
    expect(Math.max(...y)).toBeLessThan(.12)
  } finally { world.dispose() }
})

it.each([60, 120])('hangs soft from a gantry and lands where it is let go at %i Hz', hz => {
  registerPackage(polybag)
  registerPackage(gantry)
  const bag = createSdkPart(polybag, 'bag', [0, .02, 0], 0)
  Object.assign(bag.params, { length: .6, height: .02, width: .4, fill: .5, mass: 1 })
  const crane = createSdkPart(gantry, 'crane', [0, 0, 0], 0)
  Object.assign(crane.params, { commandTag: 'Row', executeTag: 'Go', gripperTag: 'Vacuum', waypoints: [[0, 0, 0], [0, 0, .7], [1.2, 0, .1]] })
  const engine = new SimulationEngine(J, { version: SCENE_VERSION, packages: [polybag, gantry], parts: [bag, crane] }, { hz })
  const { world } = engine
  const run = (tags: Record<string, number | boolean>, seconds: number) => {
    engine.input({ type: 'setTags', tags })
    for (let i = 0; i < seconds * hz; i++) engine.step()
  }
  const surface = () => {
    const shape = world.frame().deformations![0]!
    const rest = bagRestPositions([.3, .01, .2])
    const p = Array.from({ length: rest.length / 3 }, (_, i) => ({ rest: rest[i * 3]!, x: shape.positions[i * 3]!, y: shape.positions[i * 3 + 1]! }))
    const mean = (rows: typeof p, key: 'x' | 'y') => rows.reduce((n, r) => n + r[key], 0) / rows.length
    return { id: shape.id, middle: mean(p.filter(r => Math.abs(r.rest) < .1), 'y'), ends: mean(p.filter(r => Math.abs(r.rest) > .25), 'y'), x: mean(p, 'x'), low: Math.min(...p.map(r => r.y)) }
  }
  try {
    run({ Row: 1, Go: true, Vacuum: false }, 2)
    const flat = surface()
    run({ Row: 2, Go: false, Vacuum: true }, .1)
    run({ Row: 2, Go: true, Vacuum: true }, 3)
    const hung = surface()
    expect(hung.id).toBe(flat.id)
    expect(hung.x).toBeCloseTo(1.2, 1)
    // The tool rises by the difference of the two waypoints. The film it holds goes with it.
    expect(hung.middle - flat.middle).toBeGreaterThan(.55)
    expect(hung.middle - hung.ends - (flat.middle - flat.ends)).toBeGreaterThan(.025) // a rigid hold gives 0
    run({ Row: 2, Go: false, Vacuum: false }, 2)
    const landed = surface()
    expect(landed.id).toBe(flat.id)
    expect(landed.x).toBeCloseTo(1.2, 1)
    expect(landed.low).toBeGreaterThan(-.001)
    expect(landed.middle).toBeLessThan(.1)
  } finally { engine.dispose() }
})

it('slides on a belt more easily than a carton, by the published ratio', () => {
  registerPackage(box)
  registerPackage(polybag)
  const of = (pkg: typeof box, params = {}) => viewFriction(cargoView({ ...createSdkPart(pkg, 'b', [0, 0, 0], 0), params })!)
  expect(of(box)).toBe(BOX_FRICTION)
  expect(of(box, { cargoModel: 'softParcel' })).toBe(BOX_FRICTION)
  expect(of(polybag)).toBe(BAG_FRICTION)
  expect(Math.sqrt(BAG_FRICTION / BOX_FRICTION)).toBeCloseTo(.387 / .427, 2)
})
