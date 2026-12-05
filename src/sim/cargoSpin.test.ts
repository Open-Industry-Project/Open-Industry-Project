// ctx.spin on an assembly of carved pieces: a plate blank with two slots, and two square blanks bored by a test
// cutter. Once both sit in their slots, a test spinner turns the first at a steady rate and the second the other way
// at 24/40 of it, as meshed gears turn. The frame rows carry each piece turned about its slot (the plate's pose, the
// slot's place, the angle about +y), the answers the spinner reads back keep the ratio, and the bodies keep their
// ids, their load and their cut logs. An empty slot answers null.

import initJolt from 'jolt-physics'
import { afterEach, describe, expect, it } from 'vitest'
import { CUT_STRIDE } from '../core/carve'
import type { FrameCut } from '../core/carve'
import { clearPackages } from '../core/parts/partRegistry'
import { qMul } from '../core/rig/rigPose'
import { validateScene } from '../core/scene/scene'
import type { PartInstance } from '../core/types'
import { SCENE_VERSION } from '../core/types'
import { buildPackage } from './buildPackage'
import type { PackageManifest } from './buildPackage'
import { SimWorld } from './world'
import type { LiveBox } from './worldTypes'

const Jolt = await initJolt()
type V3 = [number, number, number]

/** a carvable blank of `size` (m) in cells of 1 mm, with `extra` manifest fields (an assembly) */
function stock(id: string, size: V3, mass: number, extra: Partial<PackageManifest> = {}): ReturnType<typeof buildPackage> {
  const [x, y, z] = size
  return buildPackage(
    {
      id,
      name: id,
      category: 'Products',
      cargo: { carve: { cell: 0.001 } },
      geometry: { kind: 'rig', links: [{ name: 'body', hidden: true, shape: { kind: 'box', size }, offset: [0, 0, 0] }], joints: [], bounds: { length: x, width: z, top: y / 2, bottom: -y / 2 } },
      ...extra,
    } as PackageManifest,
    `definePart({ params: { mass: { type: 'number', default: ${mass}, min: 0.01, max: 50 } }, react() {} })`,
  )
}

const DECK_Y = 1
const PLATE: V3 = [-0.6, DECK_Y + 0.0135, 0]
const PINION: V3 = [0, DECK_Y + 0.0055, 0.4]
const WHEEL: V3 = [0.5, DECK_Y + 0.0055, 0.4]
const CUTTER: V3 = [0, 1.5, -1]
/** a bore through each gear's centre, gear-local */
const BORES: { at: V3; radius: number }[] = [
  { at: PINION, radius: 0.0052 },
  { at: WHEEL, radius: 0.0052 },
]
/** the pinion's rate (rad/s) and the wheel's, from the tooth counts */
const W = 2
const RATIO = 24 / 40

const table = buildPackage(
  { id: 'acme.table', name: 'Table', geometry: { kind: 'rig', links: [{ name: 'top', shape: { kind: 'box', size: [3, 0.04, 1.5] }, offset: [0, -0.02, 0] }], joints: [], bounds: { length: 3, width: 1.5, top: 0.04 } } },
  'definePart({ step() {} })',
)
const tips = BORES.map((c) => [c.at[0] - CUTTER[0], c.at[1] - 0.01 - CUTTER[1], c.at[2] - CUTTER[2]])
const cutter = buildPackage(
  { id: 'test.cutter', name: 'Cutter', geometry: { kind: 'rig', links: [{ name: 'tool', shape: { kind: 'box', size: [0.01, 0.01, 0.01] }, offset: [0, 0, 0], collision: 'none' }], joints: [], bounds: { length: 0.01, width: 0.01, top: 0.005 } } },
  `let n = 0
const TIPS = ${JSON.stringify(tips)}
definePart({ step(ctx) {
  n++
  if (n > 3) return
  for (const t of TIPS) ctx.cut({ link: 'tool', tip: t, radius: 0.0052 })
} })`,
)
// turns both gears from its first tick on, and shows the answers it reads back
const spinner = buildPackage(
  { id: 'test.spinner', name: 'Spinner', geometry: { kind: 'rig', links: [{ name: 'nest', hidden: true, collision: 'none', shape: { kind: 'box', size: [0.3, 0.1, 0.2] }, offset: [0, 0, 0], zone: { size: [0.3, 0.1, 0.2] } }], joints: [], bounds: { length: 0.3, width: 0.2, top: 0.05 } } },
  `let a = 0
definePart({ step(ctx, dt) {
  a += ${W} * dt
  const p = ctx.spin('nest', 'pinion', a)
  const w = ctx.spin('nest', 'wheel', -a * ${RATIO})
  ctx.display('pinion', p === null ? 'none' : p)
  ctx.display('wheel', w === null ? 'none' : w)
} })`,
)
const plate = stock('test.plate-stock', [0.2, 0.027, 0.12], 1.75, {
  assembly: {
    product: 'gear_train',
    slots: [
      { name: 'pinion', part: 'test.pinion-stock', at: [-0.04, 0.004, 0] },
      { name: 'wheel', part: 'test.wheel-stock', at: [0.04, 0.004, 0] },
    ],
  },
} as Partial<PackageManifest>)
const packages = [table, cutter, spinner, plate, stock('test.pinion-stock', [0.07, 0.011, 0.07], 0.4), stock('test.wheel-stock', [0.11, 0.011, 0.11], 0.9)]
type Slot = { name: string; at: V3 }
const slot = (name: string): V3 => (plate.assembly!.slots as Slot[]).find((s) => s.name === name)!.at
const piece = (id: string, packageId: string, position: V3): PartInstance => ({ id, type: 'part', packageId, position, rotationY: 0, params: {} })


/** the scene, with the test spinner over the plate */
function world(): SimWorld {
  const parts = [
    piece('table', 'acme.table', [0, DECK_Y, 0]),
    piece('cutter', 'test.cutter', CUTTER),
    piece('spinner', 'test.spinner', PLATE),
    piece('plate', 'test.plate-stock', PLATE),
    piece('pinion', 'test.pinion-stock', PINION),
    piece('wheel', 'test.wheel-stock', WHEEL),
  ]
  const res = validateScene({ version: SCENE_VERSION, packages, parts })
  if (!res.ok) throw new Error(`scene invalid: ${res.errors.join('; ')}`)
  return new SimWorld(Jolt, res.scene)
}

const boxes = (w: SimWorld): LiveBox[] => (w as unknown as { boxes: LiveBox[] }).boxes
const cutLog = (w: SimWorld, id: number): FrameCut | undefined => (w as unknown as { cargo: { cuts: { logOf(id: number): FrameCut | undefined } } }).cargo.cuts.logOf(id)
const steps = (w: SimWorld, n: number): void => {
  for (let i = 0; i < n; i++) w.step()
}
const row = (w: SimWorld, part: string): LiveBox => boxes(w).find((x) => x.partId === part)!
const shown = (w: SimWorld, key: string): unknown => {
  const all = (w as unknown as { bus: { behaviors: { partId?: string; displays?: Record<string, unknown> }[] } }).bus.behaviors
  return all.find((b) => b.partId === 'spinner')?.displays?.[key]
}
const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]

function put(w: SimWorld, part: string, at: V3): void {
  const b = row(w, part)
  w.grabBody(b.id)
  w.setGrabbedPose(b.id, [at[0] + 0.001, at[1] + 0.002, at[2] + 0.001], [0, 0, 0, 1])
  steps(w, 2)
  w.releaseBody(b.id)
  steps(w, 2)
}

/** the yaw (rad) of quaternion `q` relative to `base`, both turned about y only */
function yawOf(q: number[], base: number[]): number {
  const r = qMul([-base[0]!, -base[1]!, -base[2]!, base[3]!], [q[0]!, q[1]!, q[2]!, q[3]!])
  return 2 * Math.atan2(r[1], r[3])
}
const wrap = (a: number): number => Math.atan2(Math.sin(a), Math.cos(a))

let w: SimWorld | null = null

describe('ctx.spin (cargoSpin.ts)', () => {
  afterEach(() => {
    w?.dispose()
    w = null
    clearPackages()
  })

  it('turns seated gears about their studs at the meshing ratio, in the frame, with ids and cuts kept', () => {
    w = world()
    steps(w, 10)
    // nothing seated yet: both slots answer none
    expect(shown(w, 'pinion')).toBe('none')
    expect(shown(w, 'wheel')).toBe('none')
    const ids = ['plate', 'pinion', 'wheel'].map((n) => row(w!, n).id)
    const before = ids.map((id) => [...(cutLog(w!, id)?.segs ?? [])])
    expect(before[1]!.length).toBeGreaterThanOrEqual(CUT_STRIDE)

    put(w, 'pinion', add(PLATE, slot('pinion')))
    steps(w, 3)
    // the pinion turns, the wheel's slot is still empty
    expect(typeof shown(w, 'pinion')).toBe('number')
    expect(shown(w, 'wheel')).toBe('none')
    put(w, 'wheel', add(PLATE, slot('wheel')))
    steps(w, 60)

    const p = shown(w, 'pinion') as number
    const q = shown(w, 'wheel') as number
    expect(p).toBeGreaterThan(1)
    expect(q / p).toBeCloseTo(-RATIO, 9)

    // the frame: each gear where its slot is on the plate, turned about +y by the angle it was last given
    const f = w.frame()
    const at = (id: number): { p: V3; q: number[] } => {
      for (let i = 0; i < f.count; i++) if (f.ids[i] === id) return { p: [f.positions[i * 3]!, f.positions[i * 3 + 1]!, f.positions[i * 3 + 2]!], q: [...f.quats.slice(i * 4, i * 4 + 4)] }
      throw new Error(`no frame row for ${id}`)
    }
    const base = at(ids[0]!)
    const turned: number[] = []
    for (const [k, name] of ['pinion', 'wheel'].entries()) {
      const r = at(ids[k + 1]!)
      const want = add(base.p, slot(name))
      for (let a = 0; a < 3; a++) expect(r.p[a]).toBeCloseTo(want[a]!, 4)
      turned.push(yawOf(r.q, base.q))
    }
    // the spinner has run one tick past the answers it shows, so the frame holds this tick's angles
    const pNow = p + W / 60
    expect(wrap(turned[0]! - pNow)).toBeCloseTo(0, 3)
    expect(wrap(turned[1]! + pNow * RATIO)).toBeCloseTo(0, 3)

    // the same three bodies in one load, their cuts unchanged, the product whole
    expect(boxes(w).map((b) => b.id).sort()).toEqual([...ids].sort())
    expect(row(w, 'plate').unit?.members.map((m) => m.id)).toEqual(ids)
    ids.forEach((id, k) => expect(cutLog(w!, id)?.segs ?? []).toEqual(before[k]))
    expect(row(w, 'plate').unit?.marks.assembled).toBe(true)
  })

})
