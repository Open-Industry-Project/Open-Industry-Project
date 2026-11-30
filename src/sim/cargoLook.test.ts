// A look that follows marks (cargo.lookParams, docs/cargo-bodies.md): a cargo part's look params key its batch over the
// shape it draws, and a mark a machine leaves on one redraws it over the same collider.

import initJolt from 'jolt-physics'
import type Jolt from 'jolt-physics'
import { afterEach, describe, expect, it } from 'vitest'
import { cargoBaseKey, cargoLook, cargoLookKey } from '../core/cargoBody'
import { cargoView } from '../core/frame'
import { clearPackages, registerPackage } from '../core/parts/partRegistry'
import type { PackageManifest, PartPackage } from '../core/parts/partPackage'
import { createSdkPart } from '../core/scene/scene'
import { SCENE_VERSION } from '../core/types'
import { buildPackage } from './buildPackage'
import { validatePartPackage } from '../core/parts/partValidate'
import { SimWorld } from './world'

const J = await initJolt()

const H = 0.2

/** A bottle-like cargo part: a body that collides, and a cap drawn while it is marked `capped`. */
function bottleManifest(lookParams: string[] | undefined): PackageManifest {
  return {
    id: 'acme.jar',
    name: 'Jar',
    geometry: {
      kind: 'rig',
      links: [
        { name: 'body', shape: { kind: 'box', size: [0.07, H, 0.07] }, offset: [0, 0, 0] },
        { name: 'cap', shape: { kind: 'box', size: [0.03, 0.01, 0.03] }, offset: [0, H / 2 - 0.005, 0], collision: 'none', showParam: 'capped' },
      ],
      joints: [],
    },
    cargo: { friction: 0.5, ...(lookParams ? { lookParams } : {}) },
  }
}
const BOTTLE_BEHAVIOR = `definePart({ params: {
  mass: { type: 'number', default: 0.05 },
  fill: { type: 'number', default: 0, attribute: true },
  capped: { type: 'boolean', default: false, attribute: true },
  sku: { type: 'string', default: 'A', attribute: true },
}, step() {} })`

/** a station whose zone at its origin marks what is in it once */
const station = buildPackage(
  {
    id: 'acme.capper',
    name: 'Capper',
    geometry: {
      kind: 'rig',
      links: [{ name: 'head', hidden: true, collision: 'none', shape: { kind: 'box', size: [0.4, 0.4, 0.4] }, offset: [0, 0.2, 0], zone: { size: [0.4, 0.4, 0.4] } }],
      joints: [],
      bounds: { length: 0.4, width: 0.4, top: 0.4 },
    },
  },
  `let done = false
   definePart({ step(ctx) { if (!done && ctx.zone('head') > 0) { done = true; ctx.mark('head', 'capped', true); ctx.mark('head', 'fill', 0.504) } } })`,
)

function load(m: PackageManifest, behavior = BOTTLE_BEHAVIOR): PartPackage {
  const pkg = buildPackage(m, behavior)
  registerPackage(pkg)
  return pkg
}

interface Live {
  partId: string | null
  shapeKey?: string
  body: Jolt.Body
}
const live = (w: SimWorld, id: string): Live => (w as unknown as { boxes: Live[] }).boxes.find((x) => x.partId === id)!
const shapeRefs = (w: SimWorld): Map<string, { packageId: string; params: Record<string, unknown> }> =>
  (w as unknown as { cargo: { shapeRefs: Map<string, { packageId: string; params: Record<string, unknown> }> } }).cargo.shapeRefs

describe('a look that follows marks (cargo.lookParams)', () => {
  let world: SimWorld | null = null
  afterEach(() => {
    world?.dispose()
    world = null
    clearPackages()
  })

  it('keys a look over the shape it draws, and keys a shape with no look as before', () => {
    const look = cargoLook(['fill', 'capped', 'missing'], { fill: 0.1234, capped: true, missing: 'text' })
    expect(look).toEqual({ fill: 0.12, capped: true })
    const key = cargoLookKey('acme.jar|b1,2,3@0,0,0/0,0,0,1', look)
    expect(key).toBe('acme.jar|b1,2,3@0,0,0/0,0,0,1#look:fill=0.12,capped=true')
    expect(cargoBaseKey(key)).toBe('acme.jar|b1,2,3@0,0,0/0,0,0,1')
    // a key with a look keys over its base, not over the old look
    expect(cargoLookKey(key, { fill: 1 })).toBe('acme.jar|b1,2,3@0,0,0/0,0,0,1#look:fill=1')
    expect(cargoLookKey('acme.jar|x', {})).toBe('acme.jar|x')
  })

  it('a jar authored full and one authored empty are two looks of one collider', () => {
    const jar = load(bottleManifest(['fill', 'capped']))
    const full = createSdkPart(jar, 'full', [0, 1, 0], 0)
    full.params.fill = 1
    const empty = createSdkPart(jar, 'empty', [0, 1, 0], 0)
    const a = cargoView(full)!.body!
    const b = cargoView(empty)!.body!
    expect(a.key).not.toBe(b.key)
    expect(cargoBaseKey(a.key)).toBe(cargoBaseKey(b.key))
    // the visual is built at the look's values
    expect(a.params.fill).toBe(1)
    expect(a.params.capped).toBe(false)
  })

  it('leaves the key of a part that declares no look as it was', () => {
    const jar = load(bottleManifest(undefined))
    const key = cargoView(createSdkPart(jar, 'j', [0, 1, 0], 0))!.body!.key
    expect(key).not.toContain('#look:')
  })

  it('validates a look param, and refuses one that is not a boolean or number attribute', () => {
    expect(validatePartPackage(load(bottleManifest(['fill', 'capped']))).filter((p) => p.field === 'cargo.lookParams')).toEqual([])
    // a string attribute, a param that is no attribute, and a name the part lacks
    const bad = { ...load(bottleManifest(['fill'])), cargo: { lookParams: ['sku', 'mass', 'nope'] } }
    expect(validatePartPackage(bad).filter((p) => p.field === 'cargo.lookParams')).toHaveLength(3)
    expect(() => buildPackage(bottleManifest(['sku']), BOTTLE_BEHAVIOR)).toThrow(/cargo\.lookParams/)
  })

  it('a station that marks fill and capped redraws the jar it marks, over the same collider', { timeout: 60000 }, () => {
    const jar = load(bottleManifest(['fill', 'capped']))
    registerPackage(station)
    const parts = [createSdkPart(jar, 'j', [0, H / 2 + 0.005, 0], 0), createSdkPart(station, 'cap', [0, 0, 0], 0)]
    world = new SimWorld(J, { version: SCENE_VERSION, parts, packages: [jar, station] }, { hz: 60 })
    const before = live(world, 'j').shapeKey!
    const shape = live(world, 'j').body.GetShape()
    for (let i = 0; i < 10; i++) world.step()
    const after = live(world, 'j').shapeKey!
    expect(after).not.toBe(before)
    expect(after).toBe(cargoLookKey(before, { fill: 0.5, capped: true }))
    // the view draws the new key at the marks
    expect(shapeRefs(world).get(after)?.params).toMatchObject({ fill: 0.5, capped: true })
    // and the body is the one it was: same shape, standing where it stood
    expect(J.getPointer(live(world, "j").body.GetShape())).toBe(J.getPointer(shape))
    expect(live(world, 'j').body.GetPosition().GetY()).toBeCloseTo(H / 2, 2)
  })
})
