// Cargo with its own body (docs/cargo-bodies.md, core/cargoBody.ts): a rig declaring `cargo` is one dynamic body whose
// collider is its links, and a cylinder link stays round. These pin what that is for: a drum on its side rolls where a
// box of the same size slides to a stop, a drum stands on its end, and a spawner makes drums as their own shape.

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import initContacts from './contactModule'
import type { Body } from './rigidWorld'
import { afterEach, describe, expect, it } from 'vitest'
import { CARGO_CAP_FORK_POCKETS, CARGO_CAP_HEAVY, CARGO_CAP_LOAD_BASE, CARGO_CAP_SEPARATE_CONTACTS, CARGO_KIND_BOX, CARGO_KIND_PALLET, CARGO_KIND_PART, CARGO_KIND_TOTE, capsOfKind, cargoSeatOn, cargoView } from '../core/frame'
import { clearPackages, registerPackage } from '../core/parts/partRegistry'
import type { PackageManifest, PartPackage } from '../core/parts/partPackage'
import { createSdkPart } from '../core/scene/scene'
import { SCENE_VERSION } from '../core/types'
import type { PartInstance } from '../core/types'
import { buildPackage } from './buildPackage'
import { libraryPart } from './shippedParts.node'
import { validatePart } from './validatePart'
import { SimWorld } from './world'

const J = await initContacts()
const HERE = dirname(fileURLToPath(import.meta.url))

const R = 0.29 // a 200 l drum: 0.58 m across, 0.88 m tall
const H = 0.88

/** A drum: one cylinder link. `onSide` lays it along X, so it rolls along Z. */
function drumManifest(onSide: boolean): PackageManifest {
  return {
    id: onSide ? 'acme.drum-side' : 'acme.drum',
    name: 'Drum',
    geometry: { kind: 'rig', links: [{ name: 'shell', shape: { kind: 'cylinder', radius: R, height: H }, offset: [0, 0, 0], ...(onSide ? { rotation: [0, 0, Math.PI / 2] } : {}) }], joints: [] },
    cargo: { friction: 0.5 },
  }
}
const DRUM_BEHAVIOR = "definePart({ params: { mass: { type: 'number', default: 20 }, color: { type: 'color', default: '#2a5d8f' } }, step() {} })"

function load(m: PackageManifest, behavior = DRUM_BEHAVIOR): PartPackage {
  const pkg = buildPackage(m, behavior)
  registerPackage(pkg)
  return pkg
}

/** A plain box cargo part the drum's size (a rig declaring cargo, so the two differ only in shape). */
const crateManifest: PackageManifest = {
  id: 'acme.crate',
  name: 'Crate',
  geometry: { kind: 'rig', links: [{ name: 'body', shape: { kind: 'box', size: [H, 2 * R, 2 * R] }, offset: [0, 0, 0] }], joints: [] },
  cargo: { friction: 0.5 },
}

interface LiveBody {
  partId: string | null
  kind: number
  shapeKey?: string
  body: Body
}
const live = (w: SimWorld, id: string): LiveBody => (w as unknown as { boxes: LiveBody[] }).boxes.find((x) => x.partId === id)!
const pos = (w: SimWorld, id: string): [number, number, number] => {
  const p = live(w, id).body.position
  return [p[0], p[1], p[2]]
}
function shove(w: SimWorld, id: string, vz: number): void {
  const body = live(w, id).body
  body.system.velocity(body.id, [0, 0, vz], body.angular)
  body.system.wake(body.id)
}

describe('cargo with its own body', () => {
  let world: SimWorld | null = null
  afterEach(() => {
    world?.dispose()
    world = null
    clearPackages()
  })

  it('is a part-bodied cargo view: its pieces, bounds and declared mass, colour and friction', () => {
    load(drumManifest(true))
    const v = cargoView(createSdkPart(load(drumManifest(true)), 'd', [0, 1, 0], 0))!
    expect(v.kind).toBe(CARGO_KIND_PART)
    // lying along X: H long, 2R tall and deep
    expect(v.halfExtents[0]).toBeCloseTo(H / 2, 4)
    expect(v.halfExtents[1]).toBeCloseTo(R, 4)
    expect(v.halfExtents[2]).toBeCloseTo(R, 4)
    expect(v.mass).toBe(20)
    expect(v.color).toBe('#2a5d8f')
    expect(v.body?.friction).toBe(0.5)
    expect(v.body?.pieces).toHaveLength(1)
    expect(v.body?.pieces[0]!.shape).toBe('cylinder')
  })

  it('rolls on its side where a box of its size slides to a stop', { timeout: 60000 }, () => {
    const drum = load(drumManifest(true))
    const crate = load(crateManifest)
    const parts: PartInstance[] = [createSdkPart(drum, 'drum', [0, R + 0.01, 0], 0), createSdkPart(crate, 'crate', [3, R + 0.01, 0], 0)]
    world = new SimWorld(J, { version: SCENE_VERSION, parts, packages: [drum, crate] }, { hz: 60 })
    for (let i = 0; i < 30; i++) world.step() // settle
    // it rests on its curve: its centre one radius up
    expect(pos(world, 'drum')[1]).toBeCloseTo(R, 2)
    expect(live(world, 'drum').kind).toBe(CARGO_KIND_PART)
    const speed = 2
    shove(world, 'drum', speed)
    shove(world, 'crate', speed)
    for (let i = 0; i < 60 * 2; i++) world.step()
    const rolled = pos(world, 'drum')[2]
    const slid = pos(world, 'crate')[2]
    // A sliding crate stops after v²/(2μg). Allow one step of travel for discrete braking.
    const friction = Math.sqrt(0.5 * 0.6) // crate and floor
    const stop = speed ** 2 / (2 * friction * 9.81)
    expect(Math.abs(slid - stop)).toBeLessThan(speed / 60)
    expect(Math.hypot(...live(world, 'crate').body.linear)).toBeLessThan(0.01)
    expect(rolled).toBeGreaterThan(2)
    // For rolling along +Z the point on the floor has speed vz - ωx R.
    const body = live(world, 'drum').body
    expect(body.linear[2]).toBeGreaterThan(1)
    expect(Math.abs(body.linear[2] - body.angular[0] * R)).toBeLessThan(0.02)
  })

  it('stands on its end when it is upright, and stays there', { timeout: 60000 }, () => {
    const drum = load(drumManifest(false))
    world = new SimWorld(J, { version: SCENE_VERSION, parts: [createSdkPart(drum, 'drum', [0, H / 2 + 0.01, 0], 0)], packages: [drum] }, { hz: 60 })
    for (let i = 0; i < 60; i++) world.step()
    expect(pos(world, 'drum')[1]).toBeCloseTo(H / 2, 2)
  })

  it('shares one collider between bodies of the same shape', { timeout: 60000 }, () => {
    const drum = load(drumManifest(true))
    const parts = [0, 1, 2].map((i) => createSdkPart(drum, `d${i}`, [i * 1.2, R + 0.01, 0], 0))
    world = new SimWorld(J, { version: SCENE_VERSION, parts, packages: [drum] }, { hz: 60 })
    const keys = new Set(['d0', 'd1', 'd2'].map((id) => live(world!, id).shapeKey))
    expect(keys.size).toBe(1)
    expect([...keys][0]).toMatch(/^acme\.drum-side\|/)
  })

  it('keeps the shared collider when the last body of its shape is removed', { timeout: 60000 }, () => {
    const drum = load(drumManifest(true))
    const parts = [0, 1].map((i) => createSdkPart(drum, `d${i}`, [i * 1.2, R + 0.01, 0], 0))
    world = new SimWorld(J, { version: SCENE_VERSION, parts, packages: [drum] }, { hz: 60 })
    const shape = live(world, 'd0').body.shape
    expect(live(world, 'd1').body.shape).toBe(shape)
    const cargo = world['cargo']
    const key = live(world, 'd0').shapeKey!
    expect(cargo['partShapes'].get(key)).toBe(shape)
    cargo.removeBox(1)
    cargo.removeBox(0)
    expect(cargo['partShapes'].get(key)).toBe(shape)
    world.updateScene({version: SCENE_VERSION, parts: [], packages: [drum]})
    world.updateScene({version: SCENE_VERSION, parts, packages: [drum]})
    expect(live(world, 'd0').body.shape).toBe(shape)
    world.step()
    expect(live(world, 'd0').body.position[1]).toBeCloseTo(R + 0.01, 2)
  })

  it('IBC tote: a pallet base, forks can take it, it bears a load', { timeout: 60000 }, () => {
    const ibc = libraryPart('containers', 'ibc-tote')
    registerPackage(ibc)
    const v = cargoView(createSdkPart(ibc, 'i', [0, 1, 0], 0))!
    expect(v.caps).toBe(CARGO_CAP_FORK_POCKETS | CARGO_CAP_HEAVY | CARGO_CAP_LOAD_BASE)
    const toteH = v.halfExtents[1] * 2
    // a second tote on top of the first: the base's blocks stand on the lower tank's top
    const parts: PartInstance[] = [createSdkPart(ibc, 'low', [0, toteH / 2 + 0.005, 0], 0), createSdkPart(ibc, 'high', [0, toteH * 1.5 + 0.02, 0], 0)]
    world = new SimWorld(J, { version: SCENE_VERSION, parts, packages: [ibc] }, { hz: 60 })
    for (let i = 0; i < 60 * 3; i++) world.step()
    expect(pos(world, 'low')[1]).toBeCloseTo(toteH / 2, 2)
    // measured: both rest 0.1 mm below their nominal height, the upper on the lower's tank top, not sinking into it
    expect(Math.abs(pos(world, 'high')[1] - toteH * 1.5)).toBeLessThan(0.01)
  })

  it('a nesting rig bin: one seated on another by the nesting rule stays seated, foot in the rim', { timeout: 60000 }, () => {
    const at = join(HERE, 'fixtures', 'nesting-bin')
    const manifest = JSON.parse(readFileSync(join(at, 'manifest.json'), 'utf8')) as PackageManifest
    const bin = buildPackage(manifest, readFileSync(join(at, 'behavior.oips'), 'utf8'))
    registerPackage(bin)
    const v = cargoView(createSdkPart(bin, 'b', [0, 1, 0], 0))!
    expect(v.caps).toBe(CARGO_CAP_SEPARATE_CONTACTS)
    expect(v.nestDepth).toBeGreaterThan(0)
    const binH = v.halfExtents[1] * 2
    const low = createSdkPart(bin, 'low', [0, binH / 2, 0], 0)
    const seat = cargoSeatOn(createSdkPart(bin, 'high', [0, 1, 0], 0), low)!
    expect(seat[1]).toBeCloseTo(binH * 1.5 - v.nestDepth!, 5)
    world = new SimWorld(J, { version: SCENE_VERSION, parts: [low, createSdkPart(bin, 'high', seat, 0)], packages: [bin] }, { hz: 60 })
    for (let i = 0; i < 60 * 3; i++) world.step()
    // measured: seated to within 0.05 mm, centred
    const high = pos(world, 'high')
    expect(Math.abs(high[1] - seat[1])).toBeLessThan(0.005)
    expect(Math.hypot(high[0], high[2])).toBeLessThan(0.005)
  })
})

describe("validating a part's own cargo body", () => {
  it('accepts a centred drum', () => {
    expect(validatePart(drumManifest(true), DRUM_BEHAVIOR).diagnostics).toEqual([])
  })

  it('refuses a rig with joints, one with nothing to collide, and one off its origin', () => {
    const jointed = { ...drumManifest(false), geometry: { kind: 'rig' as const, links: [{ name: 'a', shape: { kind: 'box' as const, size: [1, 1, 1] as [number, number, number] }, offset: [0, 0, 0] as [number, number, number] }], joints: [{ name: 'j', link: 'a', type: 'revolute' as const, axis: [0, 1, 0] as [number, number, number], min: -1, max: 1 }] } }
    expect(validatePart(jointed, DRUM_BEHAVIOR).diagnostics.map((d) => d.message).join(' ')).toMatch(/no joints/)
    const ghost = { ...drumManifest(false), geometry: { kind: 'rig' as const, links: [{ name: 'a', shape: { kind: 'box' as const, size: [1, 1, 1] as [number, number, number] }, offset: [0, 0, 0] as [number, number, number], collision: 'none' as const }], joints: [] } }
    expect(validatePart(ghost, DRUM_BEHAVIOR).diagnostics.map((d) => d.message).join(' ')).toMatch(/no colliding link/)
    const offCentre = { ...drumManifest(false), geometry: { kind: 'rig' as const, links: [{ name: 'a', shape: { kind: 'box' as const, size: [1, 1, 1] as [number, number, number] }, offset: [0, 0.5, 0] as [number, number, number] }], joints: [] } }
    expect(validatePart(offCentre, DRUM_BEHAVIOR).diagnostics.map((d) => d.message).join(' ')).toMatch(/centred/)
  })

  it('refuses a cargo declaration on a geometry that is not a rig, and params of the wrong type', () => {
    const notRig = { ...drumManifest(false), geometry: { kind: 'cargo' as const, cargoKind: 'box' as const, size: { length: 1, width: 1, height: 1 } } }
    expect(validatePart(notRig, DRUM_BEHAVIOR).diagnostics.map((d) => d.message).join(' ')).toMatch(/rig geometry/)
    const badMass = { ...drumManifest(false), cargo: { massParam: 'color' } }
    expect(validatePart(badMass, DRUM_BEHAVIOR).diagnostics.map((d) => d.message).join(' ')).toMatch(/massParam must name a `number` param/)
  })
})

describe('what cargo is to the machines around it (capabilities, core/frame.ts cargoCapsOf)', () => {
  afterEach(() => clearPackages())

  const plasticPallet: PackageManifest = {
    id: 'acme.plastic-pallet',
    name: 'Plastic pallet',
    geometry: { kind: 'rig', links: [{ name: 'deck', shape: { kind: 'box', size: [1.2, 0.15, 0.8] }, offset: [0, 0, 0] }], joints: [] },
    cargo: { forkPockets: true, heavy: true, loadBase: true },
  }
  const crate: PackageManifest = {
    id: 'acme.crate-nest',
    name: 'Nesting crate',
    geometry: { kind: 'rig', links: [{ name: 'body', shape: { kind: 'box', size: [0.6, 0.3, 0.4] }, offset: [0, 0, 0] }], joints: [] },
    cargo: { nestDepth: 0.02 },
  }
  const PLAIN = "definePart({ params: { mass: { type: 'number', default: 20 } }, step() {} })"

  it('a part declares them; a stored box, pallet or tote that declares none keeps its kind\'s', () => {
    const pallet = cargoView(createSdkPart(load(plasticPallet, PLAIN), 'p', [0, 1, 0], 0))!
    expect(pallet.caps).toBe(CARGO_CAP_FORK_POCKETS | CARGO_CAP_HEAVY | CARGO_CAP_LOAD_BASE)
    expect(cargoView(createSdkPart(load(crate, PLAIN), 'c', [0, 1, 0], 0))!.nestDepth).toBe(0.02)
    // a drum declares nothing: no capabilities
    expect(cargoView(createSdkPart(load(drumManifest(true)), 'd', [0, 1, 0], 0))!.caps).toBe(0)
    expect(capsOfKind(CARGO_KIND_PALLET)).toBe(CARGO_CAP_FORK_POCKETS | CARGO_CAP_HEAVY | CARGO_CAP_LOAD_BASE)
    expect(capsOfKind(CARGO_KIND_TOTE)).toBe(CARGO_CAP_SEPARATE_CONTACTS)
    expect(capsOfKind(CARGO_KIND_BOX)).toBe(0)
  })

  it('a body carries its part\'s capabilities into the sim', { timeout: 60000 }, () => {
    const pkg = load(plasticPallet, PLAIN)
    const w = new SimWorld(J, { version: SCENE_VERSION, parts: [createSdkPart(pkg, 'p', [0, 0.1, 0], 0)], packages: [pkg] }, { hz: 60 })
    try {
      const b = (w as unknown as { boxes: { partId: string | null; caps: number }[] }).boxes.find((x) => x.partId === 'p')!
      expect(b.caps).toBe(CARGO_CAP_FORK_POCKETS | CARGO_CAP_HEAVY | CARGO_CAP_LOAD_BASE)
      expect(w.frame().caps?.[0]).toBe(CARGO_CAP_FORK_POCKETS | CARGO_CAP_HEAVY | CARGO_CAP_LOAD_BASE)
    } finally {
      w.dispose()
    }
  })

  it('a nesting part sets down on another of its shape its nest depth lower, as a tote does', () => {
    const pkg = load(crate, PLAIN)
    const host = createSdkPart(pkg, 'h', [1, 0.15, 2], 0.4)
    const seat = cargoSeatOn(createSdkPart(pkg, 'm', [1.01, 0.6, 2], 0.4 + Math.PI), host)
    expect(seat).toEqual([1, 0.15 + 0.15 + 0.15 - 0.02, 2])
    // not onto another shape
    const other = load({ ...crate, id: 'acme.other' }, PLAIN)
    expect(cargoSeatOn(createSdkPart(other, 'o', [1, 0.6, 2], 0.4), host)).toBeNull()
  })
})
