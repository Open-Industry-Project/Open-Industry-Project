// ctx.gauge on carved cargo: a test cutter cuts a 200 x 120 x 27 mm carvable blank, and a test gauge over it reads
// the material height at plan points in the blank's own frame. The reading is the cut log replayed onto the stock, as
// the view draws it: through a hole it reads 0, in a pocket the pocket's floor, beside them the blank's full height,
// and off the blank null. A later cut shows in the next reading (the field is kept and stamped with the new segments
// only), and the kept field matches a full replay of the log.

import initJolt from 'jolt-physics'
import { afterEach, describe, expect, it } from 'vitest'
import { CUT_STRIDE, CarveField, carveStockOf, emptyCarveRect } from '../core/carve'
import type { FrameCut } from '../core/carve'
import { clearPackages } from '../core/parts/partRegistry'
import { validateScene } from '../core/scene/scene'
import type { PartInstance } from '../core/types'
import { SCENE_VERSION } from '../core/types'
import { buildPackage } from './buildPackage'
import type { PackageManifest } from './buildPackage'
import { heightsAt } from './cargoGauge'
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
const PLATE: V3 = [0, DECK_Y + 0.0135, 0]
const CUTTER: V3 = [0, 1.5, -1]
/** the blank is 27 mm tall about its centre, so a tip at local y -1.5 mm leaves 12 mm */
const BOTTOM = -0.0135
const TOP = 0.027
/** each cut, plate-local: a 6 mm hole through a corner and a 20 mm pocket 15 mm deep, then later a second hole */
const FIRST: { local: V3; radius: number }[] = [
  { local: [0.08, -0.02, 0.045], radius: 0.003 },
  { local: [-0.05, BOTTOM + 0.012, 0], radius: 0.01 },
]
const LATER: { local: V3; radius: number } = { local: [0.03, -0.02, -0.03], radius: 0.004 }
const LATER_STEP = 40
/** where the gauge measures, plate-local [x, z]: hole, pocket, untouched, later hole, off the plate */
const POINTS: [number, number][] = [[0.08, 0.045], [-0.05, 0], [0, 0.04], [0.03, -0.03], [0.2, 0]]

const table = buildPackage(
  { id: 'acme.table', name: 'Table', geometry: { kind: 'rig', links: [{ name: 'top', shape: { kind: 'box', size: [3, 0.04, 1.5] }, offset: [0, -0.02, 0] }], joints: [], bounds: { length: 3, width: 1.5, top: 0.04 } } },
  'definePart({ step() {} })',
)
const tip = (local: V3): number[] => [PLATE[0] + local[0] - CUTTER[0], PLATE[1] + local[1] - CUTTER[1], PLATE[2] + local[2] - CUTTER[2]]
const cutter = buildPackage(
  { id: 'test.cutter', name: 'Cutter', geometry: { kind: 'rig', links: [{ name: 'tool', shape: { kind: 'box', size: [0.01, 0.01, 0.01] }, offset: [0, 0, 0], collision: 'none' }], joints: [], bounds: { length: 0.01, width: 0.01, top: 0.005 } } },
  `let n = 0
const FIRST = ${JSON.stringify(FIRST.map((c) => ({ tip: tip(c.local), radius: c.radius })))}
const LATER = ${JSON.stringify({ tip: tip(LATER.local), radius: LATER.radius })}
definePart({ step(ctx) {
  n++
  if (n <= 3) for (const c of FIRST) ctx.cut({ link: 'tool', tip: c.tip, radius: c.radius })
  if (n === ${LATER_STEP}) ctx.cut({ link: 'tool', tip: LATER.tip, radius: LATER.radius })
} })`,
)
// a gauge whose zone covers the plate, showing its last answer as text
const gauge = buildPackage(
  { id: 'test.gauge', name: 'Gauge', geometry: { kind: 'rig', links: [{ name: 'nest', hidden: true, collision: 'none', shape: { kind: 'box', size: [0.3, 0.1, 0.2] }, offset: [0, 0, 0], zone: { size: [0.3, 0.1, 0.2] } }], joints: [], bounds: { length: 0.3, width: 0.2, top: 0.05 } } },
  `const POINTS = ${JSON.stringify(POINTS)}
definePart({ step(ctx) {
  ctx.display('read', JSON.stringify(ctx.gauge('nest', POINTS)))
  ctx.display('other', JSON.stringify(ctx.gauge('nest', POINTS, 'acme.nothing')))
} })`,
)
const plateStock = stock('test.plate-stock', [0.2, 0.027, 0.12], 1.75)
const packages = [table, cutter, gauge, plateStock]
const piece = (id: string, packageId: string, position: V3): PartInstance => ({ id, type: 'part', packageId, position, rotationY: 0, params: {} })

function world(): SimWorld {
  const parts = [
    piece('table', 'acme.table', [0, DECK_Y, 0]),
    piece('cutter', 'test.cutter', CUTTER),
    piece('gauge', 'test.gauge', PLATE),
    piece('plate', 'test.plate-stock', PLATE),
  ]
  const res = validateScene({ version: SCENE_VERSION, packages, parts })
  if (!res.ok) throw new Error(`scene invalid: ${res.errors.join('; ')}`)
  return new SimWorld(Jolt, res.scene)
}

const steps = (w: SimWorld, n: number): void => {
  for (let i = 0; i < n; i++) w.step()
}
const shown = (w: SimWorld, key: string): unknown => {
  const all = (w as unknown as { bus: { behaviors: { partId?: string; displays?: Record<string, unknown> }[] } }).bus.behaviors
  const v = all.find((b) => b.partId === 'gauge')?.displays?.[key]
  return typeof v === 'string' ? JSON.parse(v) : undefined
}
const plateRow = (w: SimWorld): LiveBox => (w as unknown as { boxes: LiveBox[] }).boxes.find((b) => b.partId === 'plate')!
const logOf = (w: SimWorld, id: number): FrameCut | undefined => (w as unknown as { cargo: { cuts: { logOf(id: number): FrameCut | undefined } } }).cargo.cuts.logOf(id)
const MM = 0.0005

let w: SimWorld | null = null

describe('ctx.gauge (cargoGauge.ts)', () => {
  afterEach(() => {
    w?.dispose()
    w = null
    clearPackages()
  })

  it('reads cut and uncut heights in the body frame, and later cuts incrementally', () => {
    w = world()
    w.step()
    // nothing answered yet on the first tick
    expect(shown(w, 'read')).toBeNull()
    steps(w, 10)
    const first = shown(w, 'read') as (number | null)[]
    expect(first).toHaveLength(POINTS.length)
    expect(Math.abs(first[0]! - 0)).toBeLessThan(MM)
    expect(Math.abs(first[1]! - 0.012)).toBeLessThan(MM)
    expect(Math.abs(first[2]! - TOP)).toBeLessThan(MM)
    expect(Math.abs(first[3]! - TOP)).toBeLessThan(MM)
    expect(first[4]).toBeNull()
    // a filter naming another product finds no body
    expect(shown(w, 'other')).toBeNull()

    steps(w, LATER_STEP)
    const later = shown(w, 'read') as (number | null)[]
    expect(Math.abs(later[3]! - 0)).toBeLessThan(MM)
    for (const k of [0, 1, 2]) expect(later[k]).toBe(first[k])

    // the kept field gives what a full replay of the log gives, at every cell centre on a grid over the plate
    const id = plateRow(w).id
    const log = logOf(w, id)!
    const ref = (w as unknown as { cargo: { shapeRefs: Map<string, Parameters<typeof carveStockOf>[0]> } }).cargo.shapeRefs.get(plateRow(w).shapeKey!)!
    const full = new CarveField(carveStockOf(ref)!)
    full.stampLog(log.segs, 0, log.segs.length / CUT_STRIDE, emptyCarveRect())
    const grid: [number, number][] = []
    for (let x = -0.095; x <= 0.095; x += 0.005) for (let z = -0.055; z <= 0.055; z += 0.005) grid.push([x, z])
    const gauges = (w as unknown as { flow: { gauges: { fieldOf(s: unknown, l: FrameCut): CarveField } } }).flow.gauges
    expect(heightsAt(gauges.fieldOf(carveStockOf(ref)!, log), grid)).toEqual(heightsAt(full, grid))
  })

})
