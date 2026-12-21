import { shippedBehavior } from './shippedParts.node'
import type { PackageManifest } from '../core/parts/partPackage'
// Test the real load on the nine pallet supports. A deck carrying the
// top board after the feet pass through it can still look level.
import initContacts from './contactModule'
import { describe, expect, it } from 'vitest'
import { CARGO_KIND_PALLET } from '../core/frame'
import type { PartMaterial, PartPackage, PartPackageGeometry } from '../core/parts/partPackage'
import { registerPackage } from '../core/parts/partRegistry'
import { createSdkPart } from '../core/scene/scene'
import { MAX_SIM_HZ, MIN_SIM_HZ, SCENE_VERSION } from '../core/types'
import type { PartInstance, SimRate } from '../core/types'
import { buildPackage } from './buildPackage'
import { SimWorld } from './world'

const Contacts = await initContacts()
const SLOW = { timeout: 60000 }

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
const ROLLER_PKG = loadPkg('roller-conveyor')
const BOX_PKG = loadPkg('box')
const PALLET_PKG = loadPkg('pallet')

/** the demo cell's load: three courses of five 0.6 x 0.4 x 0.4 m cases, interlocked */
const CASE_H = 0.4
const LAYER = [
  { dx: -0.3, dz: 0.3, turned: false }, { dx: 0.3, dz: 0.3, turned: false },
  { dx: -0.4, dz: -0.2, turned: true }, { dx: 0, dz: -0.2, turned: true }, { dx: 0.4, dz: -0.2, turned: true },
]
const DECK_Y = 1.0
const PALLET_REST_Y = DECK_Y + 0.0675 // deck top + half the 0.135 m pallet
const START_Z = 2.5

/**
 * A pallet carrying `load` kg, riding a running 8 m roller deck for 4 s at `hz`, set down `shift` m further along the
 * deck than START_Z. The load is fifteen cases in three courses, or `oneCase`: a single 0.8 m case of the whole mass.
 * Returns how far below its resting height the pallet ever got, cm.
 */
function loadedPallet(hz: SimRate, load: number, o: { removeDeck?: boolean; shift?: number; oneCase?: boolean } = {}): number {
  const shift = o.shift ?? 0
  const deck = createSdkPart(ROLLER_PKG, 'deck', [0, DECK_Y, 0], Math.PI / 2)
  Object.assign(deck.params, { length: 8, width: 1.35, standHeight: DECK_Y, speed: 0.4, leftGuard: false, rightGuard: false })
  const pallet = createSdkPart(PALLET_PKG, 'pallet', [0, PALLET_REST_Y, START_Z + shift], 0)
  const parts: PartInstance[] = [deck, pallet]
  if (o.oneCase) {
    const box = createSdkPart(BOX_PKG, 'c1', [0, PALLET_REST_Y + 0.0675 + 0.4, START_Z + shift], 0)
    Object.assign(box.params, { mass: load, length: 0.8, width: 0.8, height: 0.8 })
    parts.push(box)
  }
  for (let course = 0; course < (o.oneCase ? 0 : 3); course++) {
    const flip = course % 2 === 1 ? -1 : 1
    for (const c of LAYER) {
      const box = createSdkPart(BOX_PKG, `c${parts.length}`, [flip * c.dx, PALLET_REST_Y + 0.2675 + course * CASE_H, START_Z + shift + flip * c.dz], ((c.turned ? -1 : 0) + (flip < 0 ? 2 : 0)) * (Math.PI / 2))
      box.params.mass = load / 15
      parts.push(box)
    }
  }
  const world = new SimWorld(Contacts, { version: SCENE_VERSION, parts, packages: [ROLLER_PKG, BOX_PKG, PALLET_PKG] }, { hz })
  const cases = world['boxes'].filter(b => b.partId !== pallet.id)
  expect(cases.length).toBe(o.oneCase ? 1 : 15)
  expect(cases.reduce((mass, b) => mass + b.body.mass, 0)).toBeCloseTo(load, 2)
  let lowest = Infinity
  let travel = 0
  for (let i = 0; i < hz * 4; i++) {
    if (o.removeDeck && i === hz) {
      world.updateScene({ version: SCENE_VERSION, parts: parts.slice(1), packages: [ROLLER_PKG, BOX_PKG, PALLET_PKG] })
    }
    world.step()
    const f = world.frame()
    if (f.simTime < 0.25) continue // placement settling is not sinking
    for (let b = 0; b < f.count; b++) if (f.kinds[b] === CARGO_KIND_PALLET) {
      lowest = Math.min(lowest, f.positions[b * 3 + 1]!)
      travel = Math.max(travel, START_Z + shift - f.positions[b * 3 + 2]!)
    }
  }
  world.dispose()
  expect(Number.isFinite(lowest)).toBe(true)
  if (!o.removeDeck) expect(travel).toBeGreaterThan(1)
  return (PALLET_REST_Y - lowest) * 100
}

describe('a loaded pallet on a running roller deck', () => {
  // measured: 0.00-0.02 cm at every rate and load here; a sunk pallet reads 13 cm, and one gone through the deck 100
  it.each([MIN_SIM_HZ, 75, 144, MAX_SIM_HZ])('holds 1500 kg of cases at %i Hz without sinking into the deck', (hz) => {
    expect(loadedPallet(hz, 1500)).toBeLessThan(0.5)
  }, 60000)

  it('holds 1500 kg at 60 Hz from wherever it is set down', SLOW, () => {
    // Whether a load sinks depends on where the pallet's blocks meet the rollers when the contacts first load, so
    // one start position can pass by luck. The claim is checked over 10 cm of placements.
    const sunk: string[] = []
    for (let k = 0; k < 24; k++) {
      const cm = loadedPallet(MIN_SIM_HZ, 1500, { shift: k * 0.0042 })
      if (!(cm < 0.5)) sunk.push(`${(k * 4.2).toFixed(1)} mm: ${cm.toFixed(1)} cm`)
    }
    expect(sunk).toEqual([])
  })

  it('holds 3000 kg of cases, and 2000 kg in one case, the heaviest a box may be', SLOW, () => {
    for (let k = 0; k < 6; k++) {
      expect(loadedPallet(MIN_SIM_HZ, 3000, { shift: k * 0.017 })).toBeLessThan(0.5)
      expect(loadedPallet(MIN_SIM_HZ, 2000, { shift: k * 0.017, oneCase: true })).toBeLessThan(0.5)
    }
  })

  it('detects the loss of support under both load distributions', SLOW, () => {
    expect(loadedPallet(MIN_SIM_HZ, 1500, { removeDeck: true })).toBeGreaterThan(3)
    expect(loadedPallet(MIN_SIM_HZ, 2000, { removeDeck: true, oneCase: true })).toBeGreaterThan(3)
  })
})
