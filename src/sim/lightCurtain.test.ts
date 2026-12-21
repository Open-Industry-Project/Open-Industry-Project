import { shippedBehavior } from './shippedParts.node'
import type { PackageManifest, PartMaterial, PartPackage, PartPackageGeometry } from '../core/parts/partPackage'
/// <reference types="vite/client" />
import initContacts from './contactModule'
import { afterEach, describe, expect, it } from 'vitest'
import { clearPartDiagnostics, partDiagnosticsFor } from '../core/parts/partDiagnostics'
import { clearPackages, registerPackage } from '../core/parts/partRegistry'
import { resolvedBeamRange } from '../core/rig/rigPose'
import { validateScene } from '../core/scene/scene'
import { SCENE_VERSION } from '../core/types'
import type { SdkPart, SceneJSON } from '../core/types'
import { buildPackage } from './buildPackage'
import { rigBeams } from './cargoSensing'
import { SimWorld } from './world'

// The committed light curtain (examples/parts/light-curtain) through the real world: real beams cast against real
// cargo and the real pilot capsule. It is the plain device a safety program reads: its OSSD drops for anything in a
// beam, a load or a person. Muting a load through is the program's job (demoScenes.ts MutingSeq, and the muting
// sensors are photo-eye parts of their own), so nothing here mutes; the program only lights the muting lamp.

const Contacts = await initContacts()

const RIGS = import.meta.glob('../../examples/parts/*/rig.json', { eager: true, import: 'default' }) as Record<
  string,
  { id: string; name: string; geometry: PartPackageGeometry; materials?: PartMaterial[] }
>

function registerCurtain(): string {
  const m = RIGS['../../examples/parts/light-curtain/rig.json']!
  registerPackage(buildPackage(
    { id: m.id, name: m.name, geometry: m.geometry, ...(m.materials ? { materials: m.materials } : {}), ...((m as { conveyor?: PackageManifest['conveyor'] }).conveyor ? { conveyor: (m as { conveyor?: PackageManifest['conveyor'] }).conveyor } : {}) },
    shippedBehavior('light-curtain'),
  ))
  return m.id
}

// a 1.4 m opening, beams at 0.3 .. 1.2 m, spanning local X; travel through it is along Z
const FIELD = { width: 1.4, fieldBottom: 0.3, fieldHeight: 0.9, tag: 'ossd', mutingLampTag: 'lamp' }

describe('light curtain', () => {
  let world: SimWorld | null = null
  afterEach(() => {
    world?.dispose()
    world = null
    clearPackages()
  })

  const make = (params: Record<string, unknown> = {}): SimWorld => {
    const packageId = registerCurtain()
    const curtain = { id: 'lc', type: 'part', packageId, position: [0, 0, 0], rotationY: 0, params: { ...FIELD, ...params } } as unknown as SdkPart
    const scene: SceneJSON = { version: SCENE_VERSION, parts: [curtain] }
    return new SimWorld(Contacts, scene)
  }
  const ossd = (w: SimWorld): unknown => {
    w.step()
    return w.frame().tags?.lc?.ossd
  }

  it('holds its output on while the field is clear', () => {
    world = make()
    expect(ossd(world)).toBe(true)
  })

  it('drops its output for a load in the beams: it does not mute, the program does', () => {
    world = make()
    world.spawnBoxAt(0, 0.5, 0, 0.3, 0.2, 0.2) // a case standing in the field, the rays at 0.4 to 0.6 m through it
    expect(ossd(world)).toBe(false)
  })

  it('drops its output for a person in the opening', () => {
    world = make()
    world.setPilotBody([0, 0, 0])
    expect(ossd(world)).toBe(false)
  })

  it('ignores what is beyond the receiver: a beam only guards the gap between the columns', () => {
    world = make()
    world.setPilotBody([1.4, 0, 0]) // centre past the receiver column (+0.7), capsule reaching back to +1.1
    expect(ossd(world)).toBe(true)
  })

  it('lights its muting lamp from the program\'s tag, and stays dark with no lamp tag named', () => {
    world = make()
    world.setBehaviorInputTags({ lamp: true })
    world.step()
    world.step()
    expect(world.frame().lamps?.lc?.muting).toBe(true)
    world.setBehaviorInputTags({ lamp: false })
    world.step()
    world.step()
    expect(world.frame().lamps?.lc?.muting).toBe(false)
    world.dispose()
    clearPackages()
    world = make({ mutingLampTag: '' })
    world.setBehaviorInputTags({ lamp: true })
    world.step()
    world.step()
    expect(world.frame().lamps?.lc?.muting).toBe(false)
  })

  it('counts the lamps its geometry() draws as real lamps: no unknown-name diagnostic for ossd / stop / muting', () => {
    clearPartDiagnostics()
    world = make()
    ossd(world)
    expect(partDiagnosticsFor('lc').filter((d) => d.source === 'unknown-name')).toEqual([])
  })
})

// `beam.rangeParam`: a param sets a beam's sensing reach, not just its drawn line. Without it, a custom
// sensor's detection distance is the manifest's static `range`, and only the renderer follows a param
// (one literally named `maxRange`), so an Inspector "range" slider would move the line and not what the sensor sees.
describe('beam.rangeParam', () => {
  afterEach(() => clearPackages())

  function eye(beam: { range: number; rangeParam?: string }) {
    return buildPackage(
      {
        id: 'acme.eye',
        name: 'Eye',
        geometry: {
          kind: 'rig',
          links: [{ name: 'lens', shape: { kind: 'box', size: [0.05, 0.05, 0.05] }, offset: [0, 0.3, 0], beam }],
          joints: [],
          bounds: { length: 0.1, width: 0.1, top: 0.4 },
        },
      },
      "definePart({ params: { reach: { type: 'number', default: 0.5, min: 0.1, max: 5 } }, step(ctx){ ctx.writeTag('blocked', ctx.sense('lens').hit) } })",
    )
  }

  function world(beam: { range: number; rangeParam?: string }, params: Record<string, number>): SimWorld {
    clearPackages()
    const res = validateScene({
      version: SCENE_VERSION,
      packages: [eye(beam)],
      parts: [{ id: 'cp_1', type: 'part', packageId: 'acme.eye', position: [0, 0, 0], rotationY: 0, params }],
    })
    if (!res.ok) throw new Error('Invalid eye scene')
    return new SimWorld(Contacts, res.scene)
  }

  it('uses the configured reach from the first step and reports a miss at full range', () => {
    for (const [beam, blocked, distance] of [
      [{ range: 2, rangeParam: 'reach' }, false, 0.5],
      [{ range: 2 }, true, 0.75],
    ] as const) {
      const w = world(beam, {})
      try {
        w.spawnBoxAt(0, 0.3, 1, 0.125, 0.125, 0.25)
        w.step()
        const frame = w.frame()
        expect(frame.tags?.cp_1?.blocked).toBe(blocked)
        expect(frame.beamHits?.cp_1?.lens).toMatchObject({ hit: blocked, distance })
      } finally { w.dispose() }
    }
  })

  it('updates the tag and beam on the same step at the range limit and the sides of a box', () => {
    const w = world({ range: 2, rangeParam: 'reach' }, { reach: 0.75 })
    try {
      const id = w.spawnBoxAt(0, 0.3, 1, 0.125, 0.125, 0.25)
      w.grabBody(id)
      const sample = (x: number, z: number, blocked: boolean, distance: number, yaw = 0) => {
        w.setGrabbedPose(id, [x, 0.3, z], [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)])
        w.step()
        const frame = w.frame()
        const at = `x=${x}, z=${z}, yaw=${yaw}`
        expect(frame.tags?.cp_1?.blocked, at).toBe(blocked)
        expect(frame.beamHits?.cp_1?.lens?.hit, at).toBe(blocked)
        expect(frame.beamHits?.cp_1?.lens?.distance, at).toBeCloseTo(distance, 5)
      }
      // The lens is at z=0 and the front face is 250 mm short of the centre.
      sample(0, 1.001, false, 0.75)
      sample(0, 1, true, 0.75)
      sample(0, 0.999, true, 0.749)
      sample(-0.126, 0.75, false, 0.75)
      sample(-0.125, 0.75, true, 0.5)
      sample(0.125, 0.75, true, 0.5)
      sample(0.126, 0.75, false, 0.75)
      // At 45 degrees the ray hits a side at 125 mm / sin(45°) from the centre.
      sample(0, 0.9, true, 0.9 - 0.125 * Math.SQRT2, Math.PI / 4)
      sample(0, 0.9, false, 0.75, Math.PI / 2)
      sample(0, -0.251, false, 0.75)
    } finally { w.dispose() }
  })

  it('falls back to the static range when the param is missing or not > 0', () => {
    expect(resolvedBeamRange({ range: 2, rangeParam: 'reach' }, { reach: 0 })).toBe(2)
    expect(resolvedBeamRange({ range: 2, rangeParam: 'reach' }, {})).toBe(2)
    expect(resolvedBeamRange({ range: 2, rangeParam: 'reach' }, { reach: 'far' })).toBe(2)
    expect(resolvedBeamRange({ range: 2, rangeParam: 'reach' }, { reach: 0.75 })).toBe(0.75)
  })
})

// A beam link with an `array` is a row of beams, one ray a copy (a light curtain): cargoSensing.ts rigBeams gives
// the run a ray for each, named `link#index`, all riding the one link.
describe('a row of beams', () => {
  type Rig = Extract<PartPackage['geometry'], { kind: 'rig' }>
  const geo: Rig = {
    kind: 'rig',
    links: [
      { name: 'eye', shape: { kind: 'frame' }, offset: [0, 0.2, 0], beam: { range: 1 } },
      { name: 'curtain', shape: { kind: 'frame' }, offset: [-0.7, 0.5, 0], array: { pitch: { axis: 1, spanParam: 'height', pitch: 0.1 } }, beam: { range: 1.4, axis: [1, 0, 0] } },
    ],
    joints: [],
  }
  const part = (rotationY: number, height: number): SdkPart => ({ id: 'c', type: 'part', packageId: 'acme.curtain', position: [10, 0, 5], rotationY, params: { height } }) as SdkPart

  it('casts one ray a copy, as many as the span param fits, beside a plain beam', () => {
    const beams = rigBeams(part(0, 1), geo, 1, { height: 1 })
    expect(beams.map((b) => b.name)).toEqual(['eye', ...Array.from({ length: 10 }, (_, i) => `curtain#${i}`)])
    expect(beams[0]!.link).toBeUndefined()
    const rays = beams.slice(1)
    expect(rays.every((b) => b.link === 'curtain' && b.range === 1.4 && b.dir[0] === 1)).toBe(true)
    expect(rays.map((b) => Math.round(b.origin[1] * 100))).toEqual([5, 15, 25, 35, 45, 55, 65, 75, 85, 95])
    expect(rays.every((b) => Math.abs(b.origin[0] - 9.3) < 1e-9 && b.origin[2] === 5)).toBe(true)
    expect(rigBeams(part(0, 0.4), geo, 1, { height: 0.4 })).toHaveLength(5)
  })

  it('turns with the part', () => {
    const [, first] = rigBeams(part(Math.PI / 2, 1), geo, 1, { height: 1 })
    // a quarter turn about +Y takes the link's -X offset to +Z and its +X beam to -Z
    expect(first!.origin[0]).toBeCloseTo(10, 9)
    expect(first!.origin[2]).toBeCloseTo(5.7, 9)
    expect(first!.dir[2]).toBeCloseTo(-1, 9)
  })
})

// In a run: the row read as one beam is its nearest hit, and each ray is read by its index.
describe('a row of beams in a run', () => {
  afterEach(() => clearPackages())

  const curtain = () =>
    buildPackage(
      {
        id: 'acme.curtain',
        name: 'Curtain',
        geometry: {
          kind: 'rig',
          links: [{ name: 'rays', shape: { kind: 'frame' }, offset: [0, 0.05, 0], array: { pitch: { axis: 1, spanParam: 'height', pitch: 0.1 } }, beam: { range: 2 } }],
          joints: [],
          bounds: { length: 0.1, width: 0.1, top: 1 },
        },
      },
      `definePart({ params: { height: { type: 'number', default: 1, min: 0.1, max: 3 } }, step(ctx){
        let n = 0
        for (let i = 0; i < 10; i++) if (ctx.sense('rays', i).hit) n++
        ctx.writeTag('broken', n)
        ctx.writeTag('any', ctx.sense('rays').hit)
        ctx.writeTag('past', ctx.sense('rays', 40).hit)
      } })`,
    )
  const run = (box: boolean) => {
    clearPackages()
    const res = validateScene({ version: SCENE_VERSION, packages: [curtain()], parts: [{ id: 'c', type: 'part', packageId: 'acme.curtain', position: [0, 0, 0], rotationY: 0, params: {} }] })
    if (!res.ok) throw new Error('scene')
    const w = new SimWorld(Contacts, res.scene)
    // a 0.4 m tall box 1 m along the rays, its centre at 0.3: it stands in the rays at 0.15 to 0.45
    if (box) w.spawnBoxAt(0, 0.3, 1, 0.2, 0.2, 0.2, 0, 10, [1, 0, 0])
    for (let i = 0; i < 3; i++) w.step()
    const tags = w.frame().tags?.c
    w.dispose()
    return tags
  }

  it('counts the rays a box breaks, and reads the row as broken', () => {
    const t = run(true)
    expect(t?.broken).toBe(4)
    expect(t?.any).toBe(true)
    expect(t?.past).toBe(false)
  })

  it('reads clear with nothing in it', () => {
    const t = run(false)
    expect(t?.broken).toBe(0)
    expect(t?.any).toBe(false)
  })
})
