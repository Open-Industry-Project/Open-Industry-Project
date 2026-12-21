import initContacts from './contactModule'
import { afterEach, describe, expect, it } from 'vitest'
import { allPartDiagnostics, clearPartDiagnostics } from '../core/parts/partDiagnostics'
import type { PackageManifest, RigGripTakes } from '../core/parts/partPackage'
import { registerPackage, unregisterPackage } from '../core/parts/partRegistry'
import { createSdkPart } from '../core/scene/scene'
import { DEFAULT_SIM_HZ, SCENE_VERSION } from '../core/types'
import type { PartInstance, SdkPart, SceneJSON } from '../core/types'
import { buildPackage } from './buildPackage'
import { shippedBehavior } from './shippedParts.node'
import { validatePart } from './validatePart'
import { SimWorld } from './world'

// A gripper made for one part (RigLink.grip.takes) at the host seam (RigDriver.handleGrips): it takes one body of
// that part and no other cargo, holds it at its own place and turn, and with limits leaves a body that lies too far
// off. The hand does not move, so what it holds is read off where the body is: a held body is at the held place, a
// body it left has fallen.

const Contacts = await initContacts()

const HAND = 'test.grip-takes'
const PIECE = 'test.grip-piece'
const OTHER = 'test.grip-other'

const HAND_Y = 0.5
/** where the hand holds its part, in its own frame */
const AT: [number, number, number] = [0, -0.1, 0]

const cargo = (id: string): void =>
  void registerPackage(
    buildPackage(
      { id, name: id, geometry: { kind: 'cargo', cargoKind: 'box', size: { length: 0.1, width: 0.06, height: 0.04 } } },
      "definePart({ params: { mass: { type: 'number', default: 0.2 } }, step() {} })",
    ),
  )

function setup(takes: Partial<RigGripTakes>, pieces: { id: string; pkg?: string; at: [number, number, number]; turn?: number }[]): SimWorld {
  cargo(PIECE)
  cargo(OTHER)
  registerPackage(
    buildPackage(
      {
        id: HAND,
        name: 'Hand',
        geometry: {
          kind: 'rig',
          links: [
            { name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] },
            { name: 'post', parent: 'base', shape: { kind: 'box', size: [0.1, HAND_Y, 0.1] }, offset: [0.45, HAND_Y / 2, 0] },
            { name: 'hand', parent: 'base', shape: { kind: 'frame' }, offset: [0, HAND_Y, 0], grip: { zone: { size: [0.6, 0.4, 0.6] }, takes: { part: PIECE, at: AT, ...takes } } },
          ],
          joints: [],
        },
      },
      "definePart({ grippers: ['hand'], step(ctx) { ctx.grips.hand = true } })",
    ),
  )
  const parts = [
    { id: 'g', type: 'part', packageId: HAND, position: [0, 0, 0], rotationY: 0, params: {} },
    ...pieces.map((p) => ({ id: p.id, type: 'part', packageId: p.pkg ?? PIECE, position: p.at, rotationY: p.turn ?? 0, params: {} })),
  ] as SdkPart[]
  return new SimWorld(Contacts, { version: SCENE_VERSION, parts } as SceneJSON)
}

/** each cargo body's centre and turn, in the order the scene lists them */
function bodies(w: SimWorld): { p: [number, number, number]; q: [number, number, number, number] }[] {
  const f = w.frame()
  return Array.from({ length: f.count }, (_, i) => ({
    p: [f.positions[i * 3]!, f.positions[i * 3 + 1]!, f.positions[i * 3 + 2]!],
    q: [f.quats[i * 4]!, f.quats[i * 4 + 1]!, f.quats[i * 4 + 2]!, f.quats[i * 4 + 3]!],
  }))
}

function run(w: SimWorld, ticks: number): void {
  for (let i = 0; i < ticks; i++) w.step()
}

const HELD_Y = HAND_Y + AT[1]
const held = (b: { p: [number, number, number] }): boolean => Math.abs(b.p[0]) < 1e-4 && Math.abs(b.p[1] - HELD_Y) < 1e-4 && Math.abs(b.p[2]) < 1e-4

describe('a gripper made for one part', () => {
  let world: SimWorld | null = null
  afterEach(() => {
    world?.dispose()
    world = null
    for (const id of [HAND, PIECE, OTHER]) unregisterPackage(id)
  })

  it('takes a falling piece after the closed hand has settled', () => {
    const w = (world = setup({}, [{ id: 'a', at: [0, HAND_Y + 0.6, 0] }]))
    // The grip zone extends 0.2 m above the hand. The centre must fall 0.4 m before pickup.
    const entryTick = Math.ceil(Math.sqrt(2 * 0.4 / 9.81) * DEFAULT_SIM_HZ)
    run(w, entryTick - 1)
    const rig = w['rigDriver'].rigs[0]!
    expect(rig.settleSteps).toBe(2)
    expect(rig.bodies[0]!.body.active).toBe(false)
    expect(bodies(w)[0]!.p[1]).toBeGreaterThan(HAND_Y + 0.2)
    w.step()
    expect(bodies(w)[0]!.p[1]).toBeCloseTo(HAND_Y + 0.6 - 0.5 * 9.81 * (entryTick / DEFAULT_SIM_HZ) ** 2, 2)
    // The hand samples the new position on the next tick, then applies the snapped pose.
    run(w, 2)
    expect(held(bodies(w)[0]!)).toBe(true)
    run(w, 60)
    expect(held(bodies(w)[0]!)).toBe(true)
  })

  it('moves the part to its place and turn as it takes it, and leaves other cargo in its area', () => {
    const w = (world = setup({}, [
      { id: 'a', at: [0.08, HAND_Y, 0.05], turn: 0.3 },
      { id: 'b', pkg: OTHER, at: [-0.15, HAND_Y, 0] },
    ]))
    run(w, 30)
    const [a, b] = bodies(w)
    expect(held(a!)).toBe(true)
    // straightened: the turn it lay at is gone
    expect(Math.abs(a!.q[3])).toBeCloseTo(1, 5)
    // the other part was in the area and is not this gripper's: it fell
    expect(b!.p[1]).toBeLessThan(HAND_Y - 0.2)
  })

  it('holds it at the turn the gripper sets', () => {
    const w = (world = setup({ rotation: [0, Math.PI / 2, 0] }, [{ id: 'a', at: [0.05, HAND_Y, 0] }]))
    run(w, 30)
    const [a] = bodies(w)
    expect(held(a!)).toBe(true)
    // Either quaternion sign is valid. The two nonzero components must have the same sign.
    expect(Math.abs(a!.q[3])).toBeCloseTo(Math.SQRT1_2, 5)
    expect(a!.q[1]).toBeCloseTo(a!.q[3], 5)
  })

  it('takes one part, the nearest to its place, when two lie in its area', () => {
    const w = (world = setup({}, [
      { id: 'far', at: [0.2, HAND_Y - 0.1, 0] },
      { id: 'near', at: [0.05, HAND_Y - 0.1, 0] },
    ]))
    run(w, 30)
    const [far, near] = bodies(w)
    expect(held(near!)).toBe(true)
    expect(far!.p[1]).toBeLessThan(HAND_Y - 0.2)
  })

  it('with a distance limit, leaves a part that lies further off and takes one that lies within it', () => {
    const off = (world = setup({ reach: 0.02 }, [{ id: 'a', at: [0.05, HELD_Y, 0] }]))
    run(off, 30)
    expect(bodies(off)[0]!.p[1]).toBeLessThan(HAND_Y - 0.2)
    off.dispose()
    for (const id of [HAND, PIECE, OTHER]) unregisterPackage(id)
    const within = (world = setup({ reach: 0.02 }, [{ id: 'a', at: [0.01, HELD_Y, 0] }]))
    run(within, 30)
    expect(held(bodies(within)[0]!)).toBe(true)
  })

  it('with a turn limit, leaves a part that is turned further and takes one that is turned less', () => {
    const off = (world = setup({ maxTurn: 10 }, [{ id: 'a', at: [0, HELD_Y, 0], turn: 0.3 }]))
    run(off, 30)
    expect(bodies(off)[0]!.p[1]).toBeLessThan(HAND_Y - 0.2)
    off.dispose()
    for (const id of [HAND, PIECE, OTHER]) unregisterPackage(id)
    const within = (world = setup({ maxTurn: 10 }, [{ id: 'a', at: [0, HELD_Y, 0], turn: 0.1 }]))
    run(within, 30)
    const [a] = bodies(within)
    expect(held(a!)).toBe(true)
    expect(Math.abs(a!.q[3])).toBeCloseTo(1, 5)
  })
})

describe('a gripper made for one part: per-axis turn limits and no correction', () => {
  let world: SimWorld | null = null
  afterEach(() => {
    world?.dispose()
    world = null
    for (const id of [HAND, PIECE, OTHER]) unregisterPackage(id)
  })
  const fell = (w: SimWorld): boolean => bodies(w)[0]!.p[1] < HAND_Y - 0.2

  it('with a limit per axis, takes a part turned any amount about a free axis and leaves one turned about a held axis', () => {
    // free about Y, held to 5 degrees about X and Z: a part turned 2 rad about Y is taken
    const free = (world = setup({ maxTurn: [5, 180, 5] }, [{ id: 'a', at: [0, HELD_Y, 0], turn: 2 }]))
    run(free, 30)
    expect(held(bodies(free)[0]!)).toBe(true)
    free.dispose()
    for (const id of [HAND, PIECE, OTHER]) unregisterPackage(id)
    // held to 5 degrees about Y: the same part is left
    const tight = (world = setup({ maxTurn: [180, 5, 180] }, [{ id: 'a', at: [0, HELD_Y, 0], turn: 0.3 }]))
    run(tight, 30)
    expect(fell(tight)).toBe(true)
  })

  it('with snap off, holds the part as it lies, and still takes only its own part', () => {
    const w = (world = setup({ snap: false }, [
      { id: 'a', at: [0.08, HAND_Y, 0.05], turn: 0.3 },
      { id: 'b', pkg: OTHER, at: [-0.15, HAND_Y, 0] },
    ]))
    run(w, 30)
    const [a, b] = bodies(w)
    expect(a!.p[0]).toBeCloseTo(0.08, 3)
    expect(a!.p[2]).toBeCloseTo(0.05, 3)
    expect(Math.abs(a!.p[1] - HAND_Y)).toBeLessThan(0.01)
    expect(a!.q[1] * Math.sign(a!.q[3])).toBeCloseTo(Math.sin(0.15), 3)
    expect(b!.p[1]).toBeLessThan(HAND_Y - 0.2)
  })
})

describe('grip.takes in a manifest', () => {
  const problems = (takes: unknown, forks = false): string[] =>
    validatePart(
      {
        id: HAND,
        name: 'Hand',
        geometry: {
          kind: 'rig',
          links: [{ name: 'hand', shape: { kind: 'frame' }, offset: [0, 0, 0], grip: { zone: { size: [0.1, 0.1, 0.1] }, takes, ...(forks ? { forks: { spread: 0.5, bladeWidth: 0.1, bladeThickness: 0.04 } } : {}) } }],
          joints: [],
        },
      } as never,
      'definePart({ step() {} })',
    ).diagnostics.map((d) => d.message)

  it('loads with a part alone, and with a place, a turn and both limits', () => {
    expect(problems({ part: PIECE })).toEqual([])
    expect(problems({ part: PIECE, at: [0, -0.1, 0], rotation: [0, 1.57, 0], reach: 0.01, maxTurn: 15 })).toEqual([])
    expect(problems({ part: PIECE, maxTurn: [5, 180, 5], snap: false })).toEqual([])
  })

  it('is refused without a part, with a place or a limit that is not what it must be, and on forks', () => {
    expect(problems({})).toHaveLength(1)
    expect(problems({ part: PIECE, at: [0, 0] })).toHaveLength(1)
    expect(problems({ part: PIECE, rotation: 'up' })).toHaveLength(1)
    expect(problems({ part: PIECE, reach: 0 })).toHaveLength(1)
    expect(problems({ part: PIECE, maxTurn: 181 })).toHaveLength(1)
    expect(problems({ part: PIECE, maxTurn: [5, 0, 5] })).toHaveLength(1)
    expect(problems({ part: PIECE, snap: 'no' })).toHaveLength(1)
    expect(problems({ part: PIECE }, true)).toHaveLength(1)
  })
})

// grip.forks at the host seam (rigDriver.checkForkFit): a gripper that declares itself a pair of forks is checked,
// on taking a pallet, against the face its blades went in through, and a misfit is reported on the part. The rig
// here is just the declaration: a gripper whose blades run along +X, closing on whatever pallet stands in its zone.
describe('grip.forks: a pallet taken through a face the blades do not fit is reported', () => {
  const FORKS = 'test.forks'
  const RIGS = import.meta.glob('../../examples/parts/pallet/rig.json', { eager: true, import: 'default' }) as Record<string, PackageManifest>
  const PALLET = buildPackage(Object.values(RIGS)[0]!, shippedBehavior('pallet'))

  function forkWorld(spread: number, palletYaw: number, size = '1219x1016'): SimWorld {
    registerPackage(PALLET)
    const forks = buildPackage(
      {
        id: FORKS,
        name: 'Forks',
        geometry: {
          kind: 'rig',
          links: [
            { name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] },
            {
              name: 'hand',
              parent: 'base',
              shape: { kind: 'frame' },
              offset: [0, 0.07, 0],
              grip: { zone: { size: [1.6, 0.3, 1.6] }, forks: { spreadParam: 'spread', bladeWidth: 0.11, bladeThickness: 0.051 } },
            },
          ],
          joints: [],
        },
      },
      `let ticks = 0
      definePart({
        grippers: ['hand'],
        params: { spread: { type: 'number', default: 0.73, min: 0.2, max: 1, step: 0.01, label: 'Spread' } },
        step(ctx) { ticks += 1; ctx.grips.hand = ticks > 10 },
      })`,
    )
    registerPackage(forks)
    const rig: SdkPart = { id: 'f', type: 'part', packageId: FORKS, position: [0, 0, 0], rotationY: 0, params: { spread } }
    const pallet = createSdkPart(PALLET, 'p', [0, 0.0675, 0], palletYaw)
    pallet.params.size = size
    const parts: PartInstance[] = [rig, pallet]
    return new SimWorld(Contacts, { version: SCENE_VERSION, parts, packages: [forks, PALLET] } as SceneJSON)
  }

  const fitReports = (): string[] => allPartDiagnostics().filter((d) => d.source === 'fit').map((d) => d.message)

  let w: SimWorld | null = null
  afterEach(() => {
    w?.dispose()
    w = null
    unregisterPackage(FORKS)
    unregisterPackage(PALLET.id)
    clearPartDiagnostics()
  })

  it('reports the short face of a 48 x 40 in pallet at the AGV\'s default 730 mm, with the spreads that fit', () => {
    w = forkWorld(0.73, 0) // pallet length along +X, the blades' direction: in through its end, the short face
    for (let i = 0; i < 40; i++) w.step()
    const reports = fitReports()
    expect(reports).toHaveLength(1)
    expect(reports[0]).toContain('do not fit the short face of a 1220 x 1020 mm pallet')
    expect(reports[0]).toMatch(/a spread of \d+-\d+ mm fits it/)
  })

  it('says nothing for the long face, or for a spread the short face fits', () => {
    w = forkWorld(0.73, Math.PI / 2) // turned: in through the long face
    for (let i = 0; i < 40; i++) w.step()
    expect(fitReports()).toEqual([])
    w.dispose()
    w = forkWorld(0.45, 0) // the short face again, at a spread that enters it
    for (let i = 0; i < 40; i++) w.step()
    expect(fitReports()).toEqual([])
  })
})
