// A carton on the shipped shoe sorter, in real physics, in both control modes.
// - 'outputs' (the PLC tracks): with no divert bit on the carton rides the deck to the discharge end; with an exit's
//   bit of the divert words held on, the switched shoes' diagonal wall pushes it off that exit's side at that exit.
//   With exits on both sides the preset tag picks the edge the shoes wait at, and a divert only pushes the carton when
//   the shoes were preset to the edge opposite that exit.
// - 'controller' (the sorter tracks): the induction eye latches the destination tag, and the sorter presets the
//   carton's shoes, fires its exit and reports the sort, or runs it to the end and reports a no sort.
// And a 12-exit sorter, to prove exit numbers past the old limit of 8.
import initJolt from 'jolt-physics'
import { describe, expect, it } from 'vitest'
import { SCENE_VERSION } from '../core/types'
import type { SceneJSON, SdkPart } from '../core/types'
import type { PackageManifest, PartMaterial, PartPackage, PartPackageGeometry } from '../core/parts/partPackage'
import { createSdkPart } from '../core/scene/scene'
import { registerPackage } from '../core/parts/partRegistry'
import { buildPackage } from './buildPackage'
import { SimWorld } from './world'

const Jolt = await initJolt()
const RIGS = import.meta.glob('../../examples/parts/shoe-sorter/rig.json', { eager: true, import: 'default' }) as Record<string, { id: string; name: string; geometry: PartPackageGeometry; materials?: PartMaterial[]; conveyor?: PackageManifest['conveyor']; assets?: PackageManifest['assets'] }>
const BEHAVIORS = import.meta.glob('../../examples/parts/shoe-sorter/behavior.ts', { eager: true, query: '?raw', import: 'default' }) as Record<string, string>
function loadSorter(): PartPackage {
  const m = Object.values(RIGS)[0]!
  const pkg = buildPackage({ id: m.id, name: m.name, geometry: m.geometry, ...(m.materials ? { materials: m.materials } : {}), ...(m.conveyor ? { conveyor: m.conveyor } : {}), ...(m.assets ? { assets: m.assets } : {}) }, Object.values(BEHAVIORS)[0]!)
  registerPackage(pkg)
  return pkg
}
const SORTER = loadSorter()
const PY = 0.8 // deck top
const W = 1
const HZ = 60
/** the exits table: rows [x from the infeed to the middle of the shoes' diagonal, side +1 right / −1 left] */
type Exits = number[][]
const RIGHT3: Exits = [[2, 1], [4, 1], [6, 1]] // the default: exits 1-3 on the right, 2 m apart
const MIXED3: Exits = [[2, 1], [4, -1], [6, 1]] // exit 2 on the left
/** exit n's middle (of the shoes' diagonal) in part x, on a sorter `length` long; the rows are in travel order */
const exitX = (length: number, exits: Exits, n: number) => -length / 2 + exits[n - 1]![0]!

/** the input tags held for the run, by name; the part's tag param is the name + 'Tag' */
type Tags = Partial<Record<'presetLeft' | 'divertWord1' | 'divertWord2' | 'destTag', number | boolean>>
interface Opts {
  control: 'outputs' | 'controller'
  exits: Exits
  tags: Tags
  /** seconds to follow the carton */
  seconds: number
  length?: number
  /** seconds the sorter runs with the tags held before the carton goes on, so the shoes under its spot have come
   *  round the tail past the preset switch */
  warmup?: number
  /** the carton's centre, this far in from the infeed end */
  from?: number
}

function sorter(o: Opts): SdkPart {
  const p = createSdkPart(SORTER, 'sorter', [0, PY, 0], 0)
  Object.assign(p.params, {
    length: o.length ?? 8, width: W, exits: o.exits, control: o.control, divertAngle: 20,
    speed: 2, fpmUnits: false, accelTime: 0, decelTime: 0,
  })
  for (const k of Object.keys(o.tags)) p.params[k === 'destTag' ? 'destTag' : k + 'Tag'] = k
  if (o.control === 'controller') Object.assign(p.params, { inductTag: 'induct', sortedExitTag: 'sortedExit', sortPulseTag: 'sortPulse', noSortTag: 'noSort' })
  return p
}

interface Path {
  /** where and when the carton's centre first passed the deck edge (null: it never did) */
  left: { x: number; z: number; t: number } | null
  /** the furthest along travel it got while still on the deck */
  maxX: number
  /** the most its centre strayed across the deck while still on it */
  maxAbsZ: number
  /** its position at the end */
  end: [number, number, number]
  /** controller outputs: the induction eye was seen blocked, the last sorted exit, the sort and no-sort pulses */
  induct: boolean
  sortedExit: number
  sortPulses: number
  noSorts: number
}

/** Runs the sorter `warmup` seconds with the tags held, then drops a 0.4 x 0.3 x 0.3 m carton on, its long side
 *  along travel, and follows it for `seconds`. */
function run(o: Opts): Path {
  const L = o.length ?? 8
  const world = new SimWorld(Jolt, { version: SCENE_VERSION, parts: [sorter(o)] } as SceneJSON, { hz: HZ })
  try {
    if (Object.keys(o.tags).length) world.setBehaviorInputTags(o.tags as Record<string, number | boolean>)
    for (let i = 0; i < HZ * (o.warmup ?? 0); i++) world.step()
    world.spawnBoxAt(-L / 2 + (o.from ?? 0.6), PY + 0.15 + 0.005, 0, 0.2, 0.15, 0.15, 0)
    const path: Path = { left: null, maxX: -Infinity, maxAbsZ: 0, end: [0, 0, 0], induct: false, sortedExit: 0, sortPulses: 0, noSorts: 0 }
    for (let i = 0; i < HZ * o.seconds; i++) {
      world.step()
      const f = world.frame()
      const x = f.positions[0]!, y = f.positions[1]!, z = f.positions[2]!
      path.end = [x, y, z]
      if (!path.left && Math.abs(z) > W / 2) path.left = { x, z, t: (i + 1) / HZ }
      if (!path.left && y > PY) {
        path.maxX = Math.max(path.maxX, x)
        path.maxAbsZ = Math.max(path.maxAbsZ, Math.abs(z))
      }
      const out = world.behaviorTagWrites()
      if (out.induct === true) path.induct = true
      if (typeof out.sortedExit === 'number') path.sortedExit = out.sortedExit
      if (out.sortPulse === true) path.sortPulses++
      if (out.noSort === true) path.noSorts++
    }
    return path
  } finally {
    world.dispose()
  }
}

/** a carton that left on `side` (+1 right, −1 left) near part x `at`, and fell off the side, not onward along the deck */
function expectLeftAt(p: Path, side: number, at: number, L = 8) {
  expect(p.left).not.toBeNull()
  expect(Math.sign(p.left!.z)).toBe(side)
  expect(Math.abs(p.left!.x - at)).toBeLessThan(0.8)
  expect(p.maxX).toBeLessThan(L / 2 - 0.5)
  expect(side * p.end[2]).toBeGreaterThan(W / 2)
}

/** a carton that rode the deck to the discharge end, straight */
function expectRodeOn(p: Path, L = 8) {
  expect(p.left).toBeNull()
  expect(p.maxX).toBeGreaterThan(L / 2 - 0.5)
  expect(p.maxAbsZ).toBeLessThan(0.05)
}

const log = (name: string, p: Path) => console.log(name, JSON.stringify({ ...p, left: p.left && { x: +p.left.x.toFixed(3), z: +p.left.z.toFixed(3), t: p.left.t } }))

describe('a carton on the shoe sorter, the PLC tracking it (control: outputs)', () => {
  it('rides to the discharge end with no divert bit on', { timeout: 120000 }, () => {
    const p = run({ control: 'outputs', exits: RIGHT3, tags: {}, seconds: 4 })
    log('outputs no divert', p)
    expectRodeOn(p)
  })

  it('leaves on the right at exit 2 while bit 1 of divert word 1 is on', { timeout: 120000 }, () => {
    const p = run({ control: 'outputs', exits: RIGHT3, tags: { divertWord1: 0b10 }, seconds: 4 })
    log('outputs right exit 2', p)
    expectLeftAt(p, 1, exitX(8, RIGHT3, 2))
  })

  // With exits on both sides the sorter runs 1 s first, so every shoe under the carton's spot has come round the
  // tail past the preset switch with the preset tag held.
  it('mixed exits, preset left-ready, exit 2 (left) fired: leaves on the left at exit 2', { timeout: 120000 }, () => {
    const p = run({ control: 'outputs', exits: MIXED3, tags: { presetLeft: true, divertWord1: 0b10 }, seconds: 4, warmup: 1 })
    log('outputs mixed preset L exit 2', p)
    expectLeftAt(p, -1, exitX(8, MIXED3, 2))
  })

  it('mixed exits, preset right-ready, exit 2 (left) fired: the shoes already wait on the left, so it rides on', { timeout: 120000 }, () => {
    const p = run({ control: 'outputs', exits: MIXED3, tags: { presetLeft: false, divertWord1: 0b10 }, seconds: 4, warmup: 1 })
    log('outputs mixed preset R exit 2', p)
    expectRodeOn(p)
  })
})

describe('a carton on the shoe sorter, the sorter tracking it (control: controller)', () => {
  // The PLC presents the destination before the carton reaches the infeed end (held through a 1 s warmup), and the
  // carton goes on straddling the induction eye 0.3 m after the infeed end.
  const ctl = (dest: number, extra: Partial<Opts> = {}): Opts => ({ control: 'controller', exits: MIXED3, tags: { destTag: dest }, seconds: 5, warmup: 1, from: 0.12, ...extra })

  it('destination 1 (a right exit): leaves on the right at exit 1 and reports sorted exit 1', { timeout: 120000 }, () => {
    const p = run(ctl(1))
    log('controller dest 1', p)
    expect(p.induct).toBe(true)
    expectLeftAt(p, 1, exitX(8, MIXED3, 1))
    expect(p.sortedExit).toBe(1)
    expect(p.sortPulses).toBe(1)
    expect(p.noSorts).toBe(0)
  })

  it('destination 2 (a left exit, same sorter): leaves on the left at exit 2 and reports sorted exit 2', { timeout: 120000 }, () => {
    const p = run(ctl(2))
    log('controller dest 2', p)
    expect(p.induct).toBe(true)
    expectLeftAt(p, -1, exitX(8, MIXED3, 2))
    expect(p.sortedExit).toBe(2)
    expect(p.sortPulses).toBe(1)
    expect(p.noSorts).toBe(0)
  })

  it('destination 0: runs to the discharge end and reports one no sort', { timeout: 120000 }, () => {
    const p = run(ctl(0))
    log('controller dest 0', p)
    expect(p.induct).toBe(true)
    expectRodeOn(p)
    expect(p.sortedExit).toBe(0)
    expect(p.sortPulses).toBe(0)
    expect(p.noSorts).toBe(1)
  })

  it('destination 2 presented late (no warmup, the shoes under its front still wait on the left): no sort', { timeout: 120000 }, () => {
    const p = run(ctl(2, { warmup: 0 }))
    log('controller dest 2 late', p)
    expectRodeOn(p)
    expect(p.sortPulses).toBe(0)
    expect(p.noSorts).toBe(1)
  })
})

describe('a 12-exit sorter (28 m, exits every 2 m on the right)', () => {
  const L = 28
  const EX12: Exits = Array.from({ length: 12 }, (_, k) => [2 + 2 * k, 1])

  it('controller, destination 11: leaves on the right at exit 11 and reports sorted exit 11', { timeout: 300000 }, () => {
    const p = run({ control: 'controller', exits: EX12, tags: { destTag: 11 }, seconds: 13, length: L, warmup: 1, from: 0.12 })
    log('12 exits controller dest 11', p)
    expectLeftAt(p, 1, exitX(L, EX12, 11), L)
    expect(p.sortedExit).toBe(11)
    expect(p.sortPulses).toBe(1)
  })

  it('outputs, bit 9 of divert word 1 (exit 10): leaves on the right at exit 10', { timeout: 300000 }, () => {
    const p = run({ control: 'outputs', exits: EX12, tags: { divertWord1: 1 << 9 }, seconds: 12, length: L })
    log('12 exits outputs exit 10', p)
    expectLeftAt(p, 1, exitX(L, EX12, 10), L)
  })
})
