import { shippedBehavior } from './shippedParts.node'
import type { PackageManifest } from '../core/parts/partPackage'
// A stack of empty pallets must stand.
//
// If a pallet's collider is a deck slab on nine blocks that stop at the deck's underside, each pallet in a stack
// stands on nine small feet pressing into the 29.5 mm deck below. That holds while a stack sleeps, but every wake
// settles it a little further into the penetration slop (the demo wakes all cargo whenever a deck starts). It
// leans, and once the feet on the low side get past the deck's midplane the contact normal flips and the stack
// falls through itself: the demo's second stock stack did this every run. So each block is a column up through
// the deck (bodyFactory.ts buildPalletShape), and a foot rests on 135 mm of solid.
//
// The poses below are that stack as the demo left it (relative to its bottom pallet), captured the moment before
// it fell: ~4 mm into each deck, leaning ~0.6 degrees at the top. Kept awake on the block-only collider it fell
// through itself within 2 s. They were captured on that collider; the current one (deck slab on block columns and three
// runners, core/pallet.ts) starts from them overlapping a little differently, settles ~5 mm per level deeper within
// 2 s, then holds. The second test is the stack as it actually stands, placed and let settle.

import initContacts from './contactModule'
import { describe, expect, it } from 'vitest'
import { CARGO_KIND_PALLET, type FrameBeamHit } from '../core/frame'
import type { PartMaterial, PartPackage, PartPackageGeometry } from '../core/parts/partPackage'
import { registerPackage } from '../core/parts/partRegistry'
import { createSdkPart } from '../core/scene/scene'
import { PALLET_SIZE, SCENE_VERSION } from '../core/types'
import { palletCollider, PALLET_STANDARDS, palletStandardSize } from '../core/pallet'
import { apply, column, dot, fromTRS } from '../core/geometry/affine'
import type { Vec3 } from '../core/rig/rigPose'
import type { PartInstance } from '../core/types'
import { buildPackage } from './buildPackage'
import type { CargoRegistry } from './cargoRegistry'
import { SimWorld } from './world'

const Contacts = await initContacts()

const RIGS = import.meta.glob('../../examples/parts/*/rig.json', { eager: true, import: 'default' }) as Record<
  string,
  { id: string; name: string; geometry: PartPackageGeometry; materials?: PartMaterial[] }
>
function loadPkg(dir: string): PartPackage {
  const manifest = RIGS[`../../examples/parts/${dir}/rig.json`]
  const behavior = shippedBehavior(dir)
  if (!manifest) throw new Error(`no committed part at examples/parts/${dir}`)
  const pkg = buildPackage(
    { id: manifest.id, name: manifest.name, geometry: manifest.geometry, ...(manifest.materials ? { materials: manifest.materials } : {}), ...((manifest as { conveyor?: PackageManifest['conveyor'] }).conveyor ? { conveyor: (manifest as { conveyor?: PackageManifest['conveyor'] }).conveyor } : {}) },
    behavior,
  )
  registerPackage(pkg)
  return pkg
}
const PALLET_PKG = loadPkg('pallet')

/** [dx, y, dz, qx, qy, qz] per pallet, bottom first (qw from normalisation) */
const SETTLED_LEANING_STACK: readonly (readonly [number, number, number, number, number, number])[] = [
  [0.0, 0.0654, 0.0, 0.0001, 0, -0.0001],
  [0.0004, 0.1968, 0.0003, 0.0006, 0, -0.0002],
  [0.0013, 0.3286, 0.0009, -0.0007, 0, 0.0002],
  [0.0009, 0.4601, 0.0003, -0.0014, 0, 0.0007],
  [0.0001, 0.5911, -0.0008, -0.002, 0, 0.001],
  [-0.0008, 0.7228, -0.0014, -0.0021, 0, 0.0025],
  [-0.0024, 0.8565, -0.0025, -0.0034, 0, 0.0044],
  [-0.0045, 0.9909, -0.0039, -0.0041, 0, 0.0051],
]

/** Stands the captured stack up, keeps it awake for `seconds`, and returns how far the top pallet dropped (mm). */
function topDrop(seconds: number): number {
  const parts: PartInstance[] = SETTLED_LEANING_STACK.map((_, i) => createSdkPart(PALLET_PKG, `p${i}`, [0, PALLET_SIZE[1] * (i + 0.5), 0], 0))
  const world = new SimWorld(Contacts, { version: SCENE_VERSION, parts, packages: [PALLET_PKG] }, { hz: 60 })
  const boxes = world['boxes']
  const system = world['system']
  boxes.forEach((b, i) => {
    const [dx, dy, dz, qx, qy, qz] = SETTLED_LEANING_STACK[i]!
    system.place(b.body.id, [dx, dy, dz], [qx, qy, qz, Math.sqrt(1 - qx * qx - qy * qy - qz * qz)])
  })
  const top = boxes[SETTLED_LEANING_STACK.length - 1]!.body
  const start = top.position[1]
  let lowest = start
  for (let i = 0; i < 60 * seconds; i++) {
    for (const box of boxes) system.wake(box.body.id)
    world.step()
    lowest = Math.min(lowest, top.position[1])
  }
  world.dispose()
  return (start - lowest) * 1000
}

function stackGaps(size: string, hz: number, seconds: number) {
  const [length, height, width] = palletStandardSize(size)
  // The outer runners reach all four corners. A tilted runner can sink below the deck even when the centres are far enough apart.
  const corners = [-1, 1].flatMap(sx => [-1, 1].map(sz => [sx * length / 2, -height / 2, sz * width / 2]))
  const parts = Array.from({ length: 8 }, (_, i) => {
    const p = createSdkPart(PALLET_PKG, `p${i}`, [0, height * (i + 0.5) + 0.002 * i, 0], 0)
    p.params.size = size
    return p
  })
  const world = new SimWorld(Contacts, { version: SCENE_VERSION, parts, packages: [PALLET_PKG] }, { hz })
  try {
    // Keep the original order so two pallets cannot swap levels unnoticed.
    const levels = parts.map(p => world['boxes'].find(b => b.partId === p.id)!.body)
    let intrusion = 0
    let settledError = 0
    let maxDrift = 0
    for (let step = 1; step <= hz * seconds; step++) {
      world.step()
      let normal: Vec3 = [0, 1, 0]
      let support = 0
      for (const level of levels) {
        const position = level.position
        const pose = fromTRS(position, level.rotation)
        for (const corner of corners) {
          const gap = dot(normal, apply(pose, corner)) - support
          intrusion = Math.max(intrusion, -gap)
          if (step >= hz) settledError = Math.max(settledError, Math.abs(gap))
        }
        maxDrift = Math.max(maxDrift, Math.hypot(position[0], position[2]))
        normal = column(pose, 1)
        support = dot(normal, position) + height / 2
      }
    }
    return { intrusion, settledError, maxDrift }
  } finally {
    world.dispose()
  }
}

describe('a stack of empty pallets', () => {
  it('stands when it has settled into the decks and leans, instead of falling through itself', { timeout: 60000 }, () => {
    // measured: 31.5 mm at worst (2 s in), holding at 17 mm from 10 s on. With blocks that stop at the deck's
    // underside it drops 619 mm and the top pallet ends up most of the way to the floor. The bound separates
    // settling from falling through.
    expect(topDrop(20)).toBeLessThan(45)
  })

  for (const std of PALLET_STANDARDS) {
    it(`${std.label}: rests at its own height per level when stacked and left to settle`, { timeout: 60000 }, () => {
      // A missing contact during the first few steps can disappear by the time the stack settles.
      for (const hz of [60, 120, 240]) {
        const stack = stackGaps(std.value, hz, hz === 60 ? 10 : 1)
        expect(stack.intrusion, `${hz} Hz peak overlap`).toBeLessThan(0.0005)
        expect(stack.settledError, `${hz} Hz settled gap`).toBeLessThan(0.0015)
        expect(stack.maxDrift, `${hz} Hz lateral drift`).toBeLessThan(0.01)
      }
    })
  }
})

// A running sensor casts its beam against a pallet's own pieces, so a photo-eye at block height reads the blocks and
// sees through the fork channels, and one at the deck reads the deck.
describe('a beam across a pallet', () => {
  type Vec = [number, number, number]
  interface Inside {
    cargo: CargoRegistry
    sensors: { castBeam(origin: Vec, dir: Vec, range: number): FrameBeamHit }
  }

  it('reads the blocks and the deck, and sees through a fork channel', () => {
    const w = new SimWorld(Contacts, { version: SCENE_VERSION, parts: [] })
    try {
      const inside = w as unknown as Inside
      const [L, H, W] = PALLET_SIZE
      const c = palletCollider(L, W, H)
      // standing on the floor, its underside at y 0
      inside.cargo.createDynamicBox(0, H / 2, 0, L / 2, H / 2, W / 2, 0, 20, 0.5, CARGO_KIND_PALLET, null)
      w.step()
      const y = w.frame().positions[1]! - H / 2 // the underside where it settled
      const pocket = y + (H - c.deckThickness + Math.max(...c.runners.map((r) => r.thickness))) / 2
      const outer = Math.max(...c.blocks.map((b) => b.x))
      const centre = c.blocks.find((b) => b.x === 0 && b.z === 0)!
      const channelX = (centre.hx + outer - c.blocks.find((b) => b.x === outer)!.hx) / 2
      const s = inside.sensors
      expect(s.castBeam([channelX, pocket, -2], [0, 0, 1], 4).hit).toBe(false)
      const block = s.castBeam([0, pocket, -2], [0, 0, 1], 4)
      expect(block.hit).toBe(true)
      expect(block.distance).toBeGreaterThan(2 - W / 2)
      const deck = s.castBeam([channelX, y + H - c.deckThickness / 2, -2], [0, 0, 1], 4)
      expect(deck.hit).toBe(true)
      expect(deck.distance).toBeCloseTo(2 - W / 2, 2)
    } finally { w.dispose() }
  })
})
