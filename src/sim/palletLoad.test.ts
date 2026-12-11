import type { PackageManifest } from '../core/parts/partPackage'
// A loaded pallet must stay on the deck it rides.
//
// A pallet stands on nine 0.1 m blocks under a load many times its own mass. With the true masses that does not hold
// on a running conveyor: the blocks sink into the deck until the pallet's top board rests on it, where the rollers can
// no longer drive it, or the pallet goes through the deck.
// The engine's contact listener has the lower body of a stack take the contact as a heavier one
// (conveyorContacts.ts STACK_MASS_FACTOR). These pin that a load holds across the step-rate range, and that the
// failure is still visible without the factor, so a green run means the factor is doing the work.

import initJolt from 'jolt-physics'
import { describe, expect, it } from 'vitest'
import { CARGO_KIND_PALLET } from '../core/frame'
import type { PartMaterial, PartPackage, PartPackageGeometry } from '../core/parts/partPackage'
import { registerPackage } from '../core/parts/partRegistry'
import { createSdkPart } from '../core/scene/scene'
import { MAX_SIM_HZ, MIN_SIM_HZ, SCENE_VERSION } from '../core/types'
import type { PartInstance, SimRate } from '../core/types'
import { buildPackage } from './buildPackage'
import { SimWorld } from './world'

const Jolt = await initJolt()
const SLOW = { timeout: 60000 }

const RIGS = import.meta.glob('../../examples/parts/*/rig.json', { eager: true, import: 'default' }) as Record<
  string,
  { id: string; name: string; geometry: PartPackageGeometry; materials?: PartMaterial[] }
>
const BEHAVIORS = import.meta.glob('../../examples/parts/*/behavior.ts', { eager: true, query: '?raw', import: 'default' }) as Record<string, string>
function loadPkg(dir: string): PartPackage {
  const manifest = RIGS[`../../examples/parts/${dir}/rig.json`]
  const behavior = BEHAVIORS[`../../examples/parts/${dir}/behavior.ts`]
  if (!manifest || behavior === undefined) throw new Error(`no committed part at examples/parts/${dir}`)
  const pkg = buildPackage(
    { id: manifest.id, name: manifest.name, geometry: manifest.geometry, ...(manifest.materials ? { materials: manifest.materials } : {}), ...((manifest as { conveyor?: PackageManifest['conveyor'] }).conveyor ? { conveyor: (manifest as { conveyor?: PackageManifest['conveyor'] }).conveyor } : {}) },
    behavior.replace(/\r\n/g, '\n'),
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
 * Returns how far below its resting height the pallet ever got, cm. `trueMasses` turns the stack mass factor off
 * after build: the control that shows what it is holding back.
 */
function loadedPallet(hz: SimRate, load: number, o: { trueMasses?: boolean; shift?: number; oneCase?: boolean } = {}): number {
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
  const world = new SimWorld(Jolt, { version: SCENE_VERSION, parts, packages: [ROLLER_PKG, BOX_PKG, PALLET_PKG] }, { hz })
  if (o.trueMasses) {
    type Inner = { facets: { nativeConveyor: { SetStackMassFactor(factor: number): void } } }
    ;(world as unknown as Inner).facets.nativeConveyor.SetStackMassFactor(0)
  }
  let lowest = Infinity
  for (let i = 0; i < hz * 4; i++) {
    world.step()
    const f = world.frame()
    if (f.simTime < 0.25) continue // placement settling is not sinking
    for (let b = 0; b < f.count; b++) if (f.kinds[b] === CARGO_KIND_PALLET) lowest = Math.min(lowest, f.positions[b * 3 + 1]!)
  }
  world.dispose()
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
      if (cm >= 0.5) sunk.push(`${(k * 4.2).toFixed(1)} mm: ${cm.toFixed(1)} cm`)
    }
    expect(sunk).toEqual([])
  })

  it('holds 3000 kg of cases, and 2000 kg in one case, the heaviest a box may be', SLOW, () => {
    for (let k = 0; k < 6; k++) {
      expect(loadedPallet(MIN_SIM_HZ, 3000, { shift: k * 0.017 })).toBeLessThan(0.5)
      expect(loadedPallet(MIN_SIM_HZ, 2000, { shift: k * 0.017, oneCase: true })).toBeLessThan(0.5)
    }
  })

  it('sinks into the deck with the true masses, so the tests above are watching the real failure', SLOW, () => {
    // measured: 10.0 cm and 7.1 cm, the pallet's blocks down between the rollers
    expect(loadedPallet(MIN_SIM_HZ, 1500, { trueMasses: true })).toBeGreaterThan(3)
    expect(loadedPallet(MIN_SIM_HZ, 2000, { trueMasses: true, oneCase: true })).toBeGreaterThan(3)
  })
})
