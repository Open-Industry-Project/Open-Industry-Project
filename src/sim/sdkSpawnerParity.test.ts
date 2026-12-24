/// <reference types="node" />
import { containerPart, shippedBehavior } from './shippedParts.node'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import initContacts from './contactModule'
import { afterEach, describe, expect, it } from 'vitest'
import { CARGO_KIND_PALLET, CARGO_KIND_TOTE, unitPieces } from '../core/frame'
import { clearPartDiagnostics, partDiagnosticsFor } from '../core/parts/partDiagnostics'
import { conveyorEndsOf } from '../core/parts/partGeometry'
import type { PartPackage } from '../core/parts/partPackage'
import { clearPackages, registerPackage } from '../core/parts/partRegistry'
import { createSdkPart, validateScene } from '../core/scene/scene'
import { SCENE_VERSION, DEFAULT_SIM_HZ } from '../core/types'
import type { SceneJSON } from '../core/types'
import { buildPackage } from './buildPackage'
import type { PackageManifest } from './buildPackage'
import { SimWorld } from './world'

// The SDK Box/Pallet Spawners (examples/parts/{box-spawner,palletSpawner}) at built-in
// parity. Unlike the render-layer rig-parity tests (which pin the artifact shape), this drives the real shipped
// behaviors headlessly in a SimWorld and asserts the runtime behaviors parity requires:
//   • the first cargo drops on the first sim tick, not after a full period;
//   • boxColors cycles one colour per box (randomColors → a random draw from the list);
//   • randomSize varies each box within the min/max random-size range;
//   • fixedRate off still holds the mean rate (±50% per-interval jitter averages out);
//   • the pallet spawner emits real pallet cargo and a pilot "Use" toggles the line off/on.
// The behaviors are read from the committed example files so a drift between the shipped part and this test is a
// test failure, not a silent divergence.

const Contacts = await initContacts()

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..') // src/sim → repo root

/** Build a package from a committed example part. */
function loadExample(dir: string): { manifest: PackageManifest; behavior: string } {
  const rig = JSON.parse(readFileSync(join(repo, 'examples', 'parts', dir, 'rig.json'), 'utf8')) as {
    id: string
    name: string
    category?: string
    geometry: PackageManifest['geometry']
  }
  const behavior = shippedBehavior(dir)
  return { manifest: { id: rig.id, name: rig.name, category: rig.category, geometry: rig.geometry }, behavior }
}

/** A SimWorld with a single spawner instance placed high (cargo falls clear, nothing culls in a short run). */
function spawnerWorld(dir: string, params: Record<string, unknown>, y = 5): SimWorld {
  return new SimWorld(Contacts, spawnerScene(dir, params, y))
}

/** The scene of {@link spawnerWorld}, with the spawner at `x`. */
function spawnerScene(dir: string, params: Record<string, unknown>, y = 5, x = 0): SceneJSON {
  const { manifest, behavior } = loadExample(dir)
  const pkg = buildPackage(manifest, behavior)
  // the spawners' products, handed to the world as the editor's forSim hands them to the worker
  const products = [loadExample('box'), loadExample('pallet'), loadExample('polybag')].map((e) => buildPackage(e.manifest, e.behavior))
  products.push(containerPart('tote'))
  const res = validateScene({
    version: SCENE_VERSION,
    packages: [pkg, ...products],
    parts: [{ id: 'sp', type: 'part', packageId: manifest.id, position: [x, y, 0], rotationY: 0, params }],
  })
  if (!res.ok) throw new Error(`scene invalid: ${res.errors.join('; ')}`)
  return res.scene
}

/** [r,g,b] of the i-th cargo body in spawn order (frame() lists boxes oldest-first). */
function colorOf(w: SimWorld, i: number): [number, number, number] {
  const f = w.frame()
  return [f.colors[i * 3]!, f.colors[i * 3 + 1]!, f.colors[i * 3 + 2]!]
}
/** [hx,hy,hz] half-extents of the i-th cargo body. */
function sizeOf(w: SimWorld, i: number): [number, number, number] {
  const f = w.frame()
  return [f.halfExtents[i * 3]!, f.halfExtents[i * 3 + 1]!, f.halfExtents[i * 3 + 2]!]
}

describe('SDK spawner sim parity (first-tick / colours / random size / jitter / pallet Use)', () => {
  let world: SimWorld | null = null
  afterEach(() => {
    world?.dispose()
    world = null
    clearPackages()
  })

  it('drops the first box on the first sim tick, not after a full period', () => {
    world = spawnerWorld('box-spawner', { boxesPerMinute: 60 }) // period 1 s ≫ one tick
    expect(world.frame().count).toBe(0) // nothing before the first step
    world.step()
    expect(world.frame().count).toBe(1) // a box on tick 1, despite the 1 s period
  })

  it('uses the selected Box body type while retaining the feed size', () => {
    const productSettings = JSON.stringify({ cargoModel: 'softParcel', length: 2 })
    const scene = spawnerScene('box-spawner', { productSettings, length: .5, boxesPerMinute: 60 })
    world = new SimWorld(Contacts, scene)
    world.step()
    const frame = world.frame()
    expect(world.componentState()).toContain('fixedFeed')
    const reference = new SimWorld(Contacts, scene, { signalMode: 'reference' })
    try {
      reference.step()
      expect(frame).toEqual(reference.frame())
    } finally { reference.dispose() }
    expect(frame.deformations).toHaveLength(1)
    expect(frame.deformations![0]!.id).toBe(frame.ids[0])
    expect(frame.halfExtents[0]).toBeCloseTo(.25)
  })

  it('feeds polybags with their own size, fill and colour', () => {
    const productSettings = JSON.stringify({ fill: .4, length: .5, width: .3, height: .06, color: '#ff0000' })
    const scene = spawnerScene('box-spawner', { product: 'oip.polybag', productSettings, length: .7, boxesPerMinute: 60 })
    world = new SimWorld(Contacts, scene)
    const reference = new SimWorld(Contacts, scene, { signalMode: 'reference' })
    try {
      for (let i = 0; i < 70; i++) { world.step(); reference.step() }
      const frame = world.frame()
      expect(frame).toEqual(reference.frame())
      expect(frame.count).toBe(2)
      expect(frame.deformations).toHaveLength(2)
      expect(sizeOf(world, 1).map(v => +(v * 2).toFixed(4))).toEqual([.5, .06, .3])
      expect(Object.values(frame.shapeRefs!)[0]).toMatchObject({ packageId: 'oip.polybag', params: { fill: .4 } })
    } finally { reference.dispose() }
  })

  it('retains alternate product settings when the script changes its default product', () => {
    const { manifest, behavior } = loadExample('box-spawner')
    const feed = buildPackage(manifest, behavior.replace('product: string = "oip.box"', 'product: string = "oip.pallet"'))
    const pallet = loadExample('pallet')
    const source = createSdkPart(feed, 'feed', [0, 5, 0], 0)
    source.params.productSettings = '{"size":"1200x800"}'
    world = new SimWorld(Contacts, { version: SCENE_VERSION,
      packages: [feed, buildPackage(pallet.manifest, pallet.behavior)], parts: [source] })
    world.step()
    expect(world.frame().kinds[0]).toBe(CARGO_KIND_PALLET)
    expect(sizeOf(world, 0).map(v => +(v * 2).toFixed(4))).toEqual([1.2, 0.135, 0.8])
  })

  it('keeps its pace while it is moved: a move every step drops no extra boxes', () => {
    world = spawnerWorld('box-spawner', { boxesPerMinute: 60 })
    world.step()
    expect(world.frame().count).toBe(1)
    // a drag sends the part at a new pose on every frame, and each one rebuilds it
    for (let i = 1; i <= 30; i++) {
      world.updateScene(spawnerScene('box-spawner', { boxesPerMinute: 60 }, 5, i * 0.01))
      world.step()
    }
    expect(world.frame().count).toBe(1) // half a second into a 1 s period
    // and the next box drops from where the spawner now is
    for (let i = 0; i < DEFAULT_SIM_HZ; i++) world.step()
    expect(world.frame().count).toBe(2)
    expect(world.frame().positions[3]).toBeCloseTo(0.3, 5)
  })

  it('cycles boxColors one colour per box (red, blue, red, …)', () => {
    world = spawnerWorld('box-spawner', { boxesPerMinute: 600, boxColors: '#ff0000,#0000ff', randomColors: false })
    for (let i = 0; i < 20 && world.frame().count < 3; i++) world.step()
    expect(world.frame().count).toBeGreaterThanOrEqual(3)
    expect(colorOf(world, 0)).toEqual([1, 0, 0]) // #ff0000
    expect(colorOf(world, 1)).toEqual([0, 0, 1]) // #0000ff
    expect(colorOf(world, 2)).toEqual([1, 0, 0]) // wraps back to red
  })

  it('randomColors draws from the boxColors list (both colours appear, all from the palette)', () => {
    world = spawnerWorld('box-spawner', { boxesPerMinute: 1200, boxColors: '#ff0000,#0000ff', randomColors: true })
    for (let i = 0; i < 40 && world.frame().count < 8; i++) world.step()
    const n = world.frame().count
    expect(n).toBeGreaterThanOrEqual(6)
    const seen = new Set<string>()
    for (let i = 0; i < n; i++) {
      const [r, g, b] = colorOf(world, i)
      expect(g).toBe(0) // neither palette colour has a green channel
      expect(r === 1 || b === 1).toBe(true) // every box is red or blue, nothing off-palette
      seen.add(`${r},${b}`)
    }
    expect(seen.size).toBeGreaterThan(1) // the draw actually varies (not a stuck colour)
  })

  it('randomSize varies each box within the min/max random-size range', () => {
    world = spawnerWorld('box-spawner', { boxesPerMinute: 1200, randomSize: true })
    for (let i = 0; i < 40 && world.frame().count < 6; i++) world.step()
    const n = world.frame().count
    expect(n).toBeGreaterThanOrEqual(4)
    const xs = new Set<number>()
    for (let i = 0; i < n; i++) {
      const [hx, hy, hz] = sizeOf(world, i)
      // half-extents = full [0.4,0.8]×[0.3,0.5]×[0.3,0.5] / 2 (BOX_RANDOM_SIZE_MIN/MAX)
      expect(hx).toBeGreaterThanOrEqual(0.2 - 1e-6)
      expect(hx).toBeLessThanOrEqual(0.4 + 1e-6)
      expect(hy).toBeGreaterThanOrEqual(0.15 - 1e-6)
      expect(hy).toBeLessThanOrEqual(0.25 + 1e-6)
      expect(hz).toBeGreaterThanOrEqual(0.15 - 1e-6)
      expect(hz).toBeLessThanOrEqual(0.25 + 1e-6)
      xs.add(+hx.toFixed(4))
    }
    expect(xs.size).toBeGreaterThan(1) // dimensions actually vary box-to-box
  })

  it('a fixed box uses the authored length×height×width (default 0.6×0.4×0.4)', () => {
    world = spawnerWorld('box-spawner', { boxesPerMinute: 60, length: 0.6, height: 0.4, width: 0.4 })
    world.step()
    const [hx, hy, hz] = sizeOf(world, 0) // half of 0.6×0.4×0.4 (Float32, so compare with tolerance)
    expect(hx).toBeCloseTo(0.3, 5)
    expect(hy).toBeCloseTo(0.2, 5)
    expect(hz).toBeCloseTo(0.2, 5)
  })

  it('fixedRate off holds the mean rate - ±50% jitter averages out over the run', () => {
    // 120/min = 2/s over 4 s ⇒ ~8 boxes either way; the jittered run stays within a couple of the fixed run.
    const steps = DEFAULT_SIM_HZ * 4
    const fixed = spawnerWorld('box-spawner', { boxesPerMinute: 120, fixedRate: true })
    for (let i = 0; i < steps; i++) fixed.step()
    const fixedCount = fixed.frame().count
    fixed.dispose()
    world = spawnerWorld('box-spawner', { boxesPerMinute: 120, fixedRate: false })
    for (let i = 0; i < steps; i++) world.step()
    const jitterCount = world.frame().count
    expect(fixedCount).toBe(8) // the fixed cadence is exact
    expect(Math.abs(jitterCount - fixedCount)).toBeLessThanOrEqual(3) // jitter preserves the mean
  })

  it('the translucent drop-cone is render-only - spawned cargo falls straight through it', () => {
    // the drop cone sits right where cargo emerges (offset y −0.2, cone at y −0.21). A `cone` link builds no
    // collision body, so the box must free-fall past it rather than rest on a phantom collider.
    world = spawnerWorld('box-spawner', { boxesPerMinute: 60 }) // one box on tick 1 (period 1 s)
    world.step()
    const y1 = world.frame().positions[1]!
    for (let i = 0; i < 30; i++) world.step()
    const y2 = world.frame().positions[1]!
    expect(y2).toBeLessThan(y1 - 0.5) // kept falling - not caught on the cone
  })

  it('the pallet spawner emits real pallet cargo on the first tick', () => {
    world = spawnerWorld('palletSpawner', { palletsPerMinute: 60 })
    world.step()
    const f = world.frame()
    expect(f.count).toBe(1)
    expect(f.kinds[0]).toBe(CARGO_KIND_PALLET) // a real EUR pallet, not a box
  })

  it('the pallet spawner drops pallets of the size it is set to', () => {
    world = spawnerWorld('palletSpawner', { palletsPerMinute: 60, palletSize: '1200x800' })
    world.step()
    expect(world.frame().kinds[0]).toBe(CARGO_KIND_PALLET)
    expect(sizeOf(world, 0).map((v) => +(v * 2).toFixed(4))).toEqual([1.2, 0.135, 0.8])
  })

  it('a pilot "Use" toggles the pallet spawner off, then on again', () => {
    world = spawnerWorld('palletSpawner', { palletsPerMinute: 600 }, 1) // low so pallets rest on the floor
    world.step() // first pallet
    const afterFirst = world.frame().count
    expect(afterFirst).toBe(1)

    world.usePart('sp') // pilot click → latch the line OFF
    for (let i = 0; i < 30; i++) world.step()
    const whileOff = world.frame().count
    expect(whileOff).toBe(afterFirst) // no new pallets while toggled off

    world.usePart('sp') // pilot click → latch the line back ON
    for (let i = 0; i < 30; i++) world.step()
    expect(world.frame().count).toBeGreaterThan(whileOff) // production resumes
  })

  // A pallet magazine is commanded, not paced: the PLC demo pulses its run tag for about a second per pallet
  // change and expects exactly one pallet to fall, which only works if each re-enable re-arms the drop. If the
  // countdown carried across the hold, the first pulse would dispense (the timer starts at zero) and every pulse
  // after it would only take a second off a ten-second period, so the cell would build its second load onto a
  // bare deck.
  it('dispenses on every re-enable, not just the first - the gate re-arms the drop', () => {
    world = spawnerWorld('palletSpawner', { palletsPerMinute: 6 }, 1) // 10 s period ≫ the ~1 s command pulse
    world.step()
    expect(world.frame().count).toBe(1)

    world.usePart('sp') // held off between pallet changes
    for (let i = 0; i < 30; i++) world.step()
    expect(world.frame().count).toBe(1) // nothing falls while it is held

    world.usePart('sp') // commanded again
    world.step()
    expect(world.frame().count).toBe(2) // a pallet now, not nine seconds from now
  })

  // ...and one per command, not a burst: the rate still paces it while the gate is held open.
  it('drops exactly one pallet per command pulse (the rate paces it while the gate stays open)', () => {
    world = spawnerWorld('palletSpawner', { palletsPerMinute: 6 }, 1)
    for (let i = 0; i < DEFAULT_SIM_HZ; i++) world.step() // a full second of "feed"
    expect(world.frame().count).toBe(1)
  })

  /** The real box spawner interlocked to a belt that runs, stops at `offSec`, and runs again at `onSec`. */
  function gatedBoxSpawner(periodSec: number, offSec: number, onSec: number): SimWorld {
    const { manifest, behavior } = loadExample('box-spawner')
    const gate = buildPackage(
      {
        id: 'acme.gate',
        name: 'Gate',
        geometry: {
          kind: 'rig',
          links: [{ name: 'deck', shape: { kind: 'box', size: [2, 0.1, 1] }, offset: [0, -0.05, 0], conveys: true }],
          joints: [],
          bounds: { length: 2, width: 1, top: 0.1 },
        },
      },
      `let t = 0
       definePart({ step(ctx) {
         t += ctx.dt
         const running = t < ${offSec} || t >= ${onSec}
         ctx.setSurfaceVelocity({ x: running ? 1 : 0, y: 0, z: 0 })
       } })`,
    )
    const res = validateScene({
      version: SCENE_VERSION,
      packages: [gate, buildPackage(manifest, behavior), buildPackage(loadExample('box').manifest, loadExample('box').behavior)],
      parts: [
        { id: 'belt', type: 'part', packageId: 'acme.gate', position: [5, 1, 0], rotationY: 0, params: {} },
        { id: 'sp', type: 'part', packageId: manifest.id, position: [0, 1, 0], rotationY: 0, params: { boxesPerMinute: 60 / periodSec, conveyorId: 'belt' } },
      ],
    })
    if (!res.ok) throw new Error(`scene invalid: ${res.errors.join('; ')}`)
    return new SimWorld(Contacts, res.scene)
  }
  /** run to `seconds` of sim time (the world starts at 0) */
  const runTo = (w: SimWorld, seconds: number): number => {
    while (w.frame().simTime < seconds) w.step()
    return w.frame().count
  }

  // A hopper is paced, not commanded: what the author sets is the interval between boxes, so that is what a hold
  // preserves. The countdown keeps running while the gate is shut, so a hopper released after longer than a period
  // drops at once instead of waiting out the remainder of an interval it spent standing still. That remainder is
  // costly on an interlocked line: in the PLC demo it measured ~2.7 s of empty lane at the top of every row, twice
  // a layer. (The pallet spawner's rule above is the opposite: a magazine is commanded.)
  it('a hold does not cost a period: a gated hopper drops as soon as the interlock clears', () => {
    world = gatedBoxSpawner(3, 1, 4) // 3 s period; held from t=1 to t=4, i.e. a hold longer than the 2 s left
    expect(runTo(world, 0.5)).toBe(1) // the first box, on the first tick
    expect(runTo(world, 3.9)).toBe(1) // nothing falls while the belt is stopped, however long the hold
    expect(runTo(world, 4.2)).toBe(2) // released → now, not 2 s into the run
  })

  // ...and floored at zero, which is what keeps that safe. If the countdown ran negative across a long hold, it
  // would accumulate a box per period, all released in the same tick the moment an interlock clears, so a conveyor
  // that stutters would get a burst onto the lane it just restarted.
  // Release: a 5 s interval with the gate pulsed open for 0.5 s every 3 s, the way a program asking for one item at a
  // time pulses a run tag. A steady interval keeps the gap since its last drop, so it drops on every other pulse; on
  // each enable treats every pulse as an order.
  function pulsedSpawner(release: 'interval' | 'enable'): SimWorld {
    const { manifest, behavior } = loadExample('box-spawner')
    const gate = buildPackage(
      { id: 'acme.pulse', name: 'Pulse', geometry: { kind: 'rig', links: [{ name: 'deck', shape: { kind: 'box', size: [2, 0.1, 1] }, offset: [0, -0.05, 0], conveys: true }], joints: [], bounds: { length: 2, width: 1, top: 0.1 } } },
      `let t = 0
       definePart({ step(ctx) {
         const open = t % 3 < 0.5 - 1e-9
         t += ctx.dt
         ctx.setSurfaceVelocity({ x: open ? 1 : 0, y: 0, z: 0 })
       } })`,
    )
    const res = validateScene({
      version: SCENE_VERSION,
      packages: [gate, buildPackage(manifest, behavior), buildPackage(loadExample('box').manifest, loadExample('box').behavior)],
      parts: [
        { id: 'belt', type: 'part', packageId: 'acme.pulse', position: [5, 1, 0], rotationY: 0, params: {} },
        { id: 'sp', type: 'part', packageId: manifest.id, position: [0, 5, 0], rotationY: 0, params: { boxesPerMinute: 12, conveyorId: 'belt', release } },
      ],
    })
    if (!res.ok) throw new Error(`scene invalid: ${res.errors.join('; ')}`)
    return new SimWorld(Contacts, res.scene)
  }

  // A conveyor is stopped until its behavior commands a speed. Its speed param says how fast it would run, so a
  // spawner interlocked to a belt a program has not started yet must not drop on the first step.
  it('holds from the first step while the conveyor it is interlocked to has not been started', () => {
    const { manifest, behavior } = loadExample('box-spawner')
    const belt = JSON.parse(readFileSync(join(repo, 'examples', 'parts', 'belt-conveyor', 'rig.json'), 'utf8')) as PackageManifest
    const res = validateScene({
      version: SCENE_VERSION,
      packages: [buildPackage(belt, shippedBehavior('belt-conveyor')), buildPackage(manifest, behavior), buildPackage(loadExample('box').manifest, loadExample('box').behavior)],
      parts: [
        { id: 'belt', type: 'part', packageId: belt.id, position: [0, 1, 0], rotationY: 0, params: { runTag: 'BeltRun' } },
        { id: 'sp', type: 'part', packageId: manifest.id, position: [0.5, 1.5, 0], rotationY: 0, params: { boxesPerMinute: 60, conveyorId: 'belt' } },
      ],
    })
    if (!res.ok) throw new Error(`scene invalid: ${res.errors.join('; ')}`)
    world = new SimWorld(Contacts, res.scene)
    world.setBehaviorDrivenTags(['BeltRun'])
    expect(runTo(world, 2)).toBe(0)
    world.setBehaviorInputTags({ BeltRun: true })
    expect(runTo(world, 2.2)).toBe(1)
  })

  it('release, steady interval: pulses quicker than the interval drop on every other one, keeping the gap', () => {
    world = pulsedSpawner('interval')
    expect([1, 4, 7, 10].map((t) => runTo(world!, t))).toEqual([1, 1, 2, 2])
  })

  it('release, on each enable: every pulse drops one', () => {
    world = pulsedSpawner('enable')
    expect([1, 4, 7, 10].map((t) => runTo(world!, t))).toEqual([1, 2, 3, 4])
  })

  it('never banks a burst across a long hold: one box on release, then the rate again', () => {
    world = gatedBoxSpawner(3, 1, 20) // held for 19 s - over six periods' worth
    expect(runTo(world, 0.5)).toBe(1)
    expect(runTo(world, 20.2)).toBe(2) // exactly one, not the seven an accumulated countdown would release
    expect(runTo(world, 22.9)).toBe(2) // and the rate paces it from there
    expect(runTo(world, 23.3)).toBe(3)
  })
})

// A spawned item may be turned about the vertical (ctx.spawn `yaw`), through the shipped Spawner's Turn and Random
// turn: each item is read on the step it appears, in free fall, before anything can have turned it.
describe('a spawned item is turned as the spawner says', () => {
  const FACING = 0.3 // the spawner's own heading (rad)
  const deg = (rad: number): number => (rad * 180) / Math.PI
  /** an angle in degrees, brought to within half a turn of zero */
  const wrap = (d: number): number => d - 360 * Math.round(d / 360)

  function example(dir: string): PartPackage {
    const { manifest, behavior } = loadExample(dir)
    return buildPackage(manifest, behavior)
  }

  let w: SimWorld | null = null
  afterEach(() => {
    w?.dispose()
    w = null
    clearPackages()
  })

  /** each item the spawner drops in `seconds`: how far it is turned from the spawner (degrees) */
  function dropped(params: Record<string, number | boolean | string>, seconds: number): { turn: number }[] {
    const res = validateScene({ version: SCENE_VERSION, packages: [example('box-spawner'), example('box')], parts: [
      { id: 'sp', type: 'part', packageId: 'oip.box-spawner', position: [0, 200, 0], rotationY: FACING, params: { boxesPerMinute: 60, ...params } },
    ] as never })
    if (!res.ok) throw new Error(`scene invalid: ${res.errors.join('; ')}`)
    w = new SimWorld(Contacts, res.scene)
    const seen = new Set<number>()
    const out: { turn: number }[] = []
    for (let i = 0; i < Math.round(seconds * 60); i++) {
      w.step()
      const f = w.frame()
      for (let k = 0; k < f.count; k++) {
        if (seen.has(f.ids[k]!)) continue
        seen.add(f.ids[k]!)
        const yaw = 2 * Math.atan2(f.quats[k * 4 + 1]!, f.quats[k * 4 + 3]!)
        out.push({ turn: wrap(deg(yaw - FACING)) })
      }
    }
    w.dispose()
    w = null
    clearPackages()
    return out
  }

  it('with no turn set, an item lies as the spawner does', () => {
    const items = dropped({}, 3.5)
    expect(items.length).toBe(4)
    for (const it of items) expect(Math.abs(it.turn)).toBeLessThan(0.01)
  })

  it('Turn turns every item the same way, counter-clockwise seen from above', () => {
    const items = dropped({ turn: 90 }, 3.5)
    expect(items.length).toBe(4)
    for (const it of items) expect(Math.abs(it.turn - 90)).toBeLessThan(0.01)
  })

  it('Any way up leaves items at any angle, with the lowest corner at the cone tip', () => {
    w = spawnerWorld('box-spawner', { orientation: 'any', boxesPerMinute: 120, length: 0.8, height: 0.3, width: 0.5 })
    let seen = 0, onEnd = 0, onSide = 0
    for (let i = 0; i < 1200; i++) {
      w.step()
      const f = w.frame()
      for (; seen < f.count; seen++) {
        const [x, y, z, q] = Array.from(f.quats.slice(seen * 4, seen * 4 + 4)) as [number, number, number, number]
        const up = [2 * (x * y + q * z), 1 - 2 * (x * x + z * z), 2 * (y * z - q * x)]
        const reach = Math.abs(up[0]!) * 0.4 + Math.abs(up[1]!) * 0.15 + Math.abs(up[2]!) * 0.25
        expect(Math.abs(f.positions[seen * 3 + 1]! - reach - 4.6)).toBeLessThan(0.005)
        onEnd += +(Math.abs(up[0]!) > 0.7)
        onSide += +(Math.abs(up[2]!) > 0.7)
      }
    }
    expect(seen).toBe(40)
    expect(onEnd).toBeGreaterThan(3)
    expect(onSide).toBeGreaterThan(3)
  })

  it('drops a layer of boxes over the release area at one height', () => {
    w = spawnerWorld('box-spawner', { releaseFrom: 'area', areaLength: 2.1, areaWidth: 1.5, perRelease: 9, boxesPerMinute: 60 })
    for (let i = 0; i < 2; i++) w.step()
    const f = w.frame()
    expect(f.count).toBe(9)
    const origin = [f.positions[12]!, f.positions[14]!] // the middle box is under the spawner
    for (let i = 0; i < 9; i++) {
      expect(f.positions[i * 3]! - origin[0]!).toBeCloseTo((i % 3 - 1) * 0.7, 3)
      expect(f.positions[i * 3 + 2]! - origin[1]!).toBeCloseTo((Math.floor(i / 3) - 1) * 0.5, 3)
      expect(Math.abs(f.positions[i * 3 + 1]! - 4.8)).toBeLessThan(0.01)
    }
  })

  it('holds the next box of a release at one point until the last has fallen clear', () => {
    w = spawnerWorld('box-spawner', { perRelease: 4, boxesPerMinute: 60 })
    const born: number[] = []
    for (let i = 0; i < 120; i++) {
      w.step()
      while (born.length < w.frame().count) born.push(i)
    }
    expect(born.length).toBe(4)
    // A 0.4 m box takes 0.286 s, about 17 steps, to fall its own height.
    for (let i = 1; i < 4; i++) expect(Math.abs(born[i]! - born[i - 1]! - 17)).toBeLessThanOrEqual(1)
  })

  it('Random turn spreads the items either side of Turn, and never further', () => {
    const items = dropped({ turn: 20, turnSpread: 30 }, 39.5)
    expect(items.length).toBe(40)
    for (const it of items) {
      expect(it.turn).toBeGreaterThanOrEqual(-10.01)
      expect(it.turn).toBeLessThanOrEqual(50.01)
    }
    // on both sides of Turn, and over most of the range
    expect(Math.min(...items.map((it) => it.turn))).toBeLessThan(0)
    expect(Math.max(...items.map((it) => it.turn))).toBeGreaterThan(40)
  })
})

function productExample(dir: string): PartPackage {
  const rig = JSON.parse(readFileSync(join(repo, 'examples', 'parts', dir, 'rig.json'), 'utf8')) as {
    id: string; name: string; category?: string; geometry: PackageManifest['geometry']; materials?: PackageManifest['materials']
  }
  const behavior = shippedBehavior(dir)
  return buildPackage({ id: rig.id, name: rig.name, category: rig.category, geometry: rig.geometry, ...(rig.materials ? { materials: rig.materials } : {}) }, behavior)
}

function productWorld(packages: PartPackage[], parts: object[]): SimWorld {
  const res = validateScene({ version: SCENE_VERSION, packages, parts: parts as never })
  if (!res.ok) throw new Error(`scene invalid: ${res.errors.join('; ')}`)
  return new SimWorld(Contacts, res.scene)
}

const runSeconds = (w: SimWorld, seconds: number): void => {
  for (let i = 0; i < Math.round(seconds * 60); i++) w.step()
}

// Spawning a product (ctx.spawn({ part, params })) and counting one (ctx.zone(zone, { part | kind })), through the
// shipped Spawner and Despawner: a spawned tote is the Tote part as if placed, at the size its settings pick, and a
// sink set to count totes counts a tote carrying a case once.
describe('spawning and counting products', () => {
  let w: SimWorld | null = null
  afterEach(() => {
    w?.dispose()
    w = null
    clearPackages()
    clearPartDiagnostics()
  })

  it('the Spawner drops the Tote part at the size its product settings pick, as if placed', () => {
    w = productWorld([productExample('box-spawner'), containerPart('tote'), productExample('box')], [
      { id: 'sp', type: 'part', packageId: 'oip.box-spawner', position: [0, 5, 0], rotationY: 0, params: { boxesPerMinute: 60, product: 'oip.tote', productSettings: '{"size":"400x300x220","color":"#d9a020"}' } },
    ])
    runSeconds(w, 0.1)
    const f = w.frame()
    expect(f.count).toBe(1)
    expect(f.kinds[0]).toBe(CARGO_KIND_TOTE)
    expect([0, 1, 2].map((k) => Math.round(f.halfExtents[k]! * 1000))).toEqual([200, 110, 150])
    // its own colour, not the spawner's cardboard one
    expect([0, 1, 2].map((k) => Math.round(f.colors[k]! * 255))).toEqual([0xd9, 0xa0, 0x20])
  })

  it('a product that is not in the run spawns nothing and says so on the spawner', () => {
    w = productWorld([productExample('box-spawner')], [
      { id: 'sp', type: 'part', packageId: 'oip.box-spawner', position: [0, 5, 0], rotationY: 0, params: { product: 'acme.nothing' } },
    ])
    runSeconds(w, 0.1)
    expect(w.frame().count).toBe(0)
    expect(partDiagnosticsFor('sp').map((d) => d.message)).toEqual(["spawn of 'acme.nothing' skipped: no such part in this project"])
  })

  it('a Despawner set to count totes counts a tote carrying a case once, and still removes both', () => {
    const H = 0.32
    const tote = { id: 't1', type: 'part', packageId: 'oip.tote', position: [0, H / 2, 0], rotationY: 0, params: {} }
    const kase = { id: 'c1', type: 'part', packageId: 'oip.box', position: [0, H / 2 - H / 2 + 0.023 + 0.1 + 0.005, 0], rotationY: 0, params: { length: 0.2, width: 0.2, height: 0.2 } }
    const sink = (id: string, x: number, countOnly: string) => ({ id, type: 'part', packageId: 'oip.despawner', position: [x, 0, 0], rotationY: 0, params: { length: 1, width: 1, height: 1, countOnly } })
    const at = (p: { id: string; position: number[] }, x: number) => ({ ...p, id: `${p.id}_${x}`, position: [x, p.position[1], p.position[2]] })
    w = productWorld([productExample('despawner'), containerPart('tote'), productExample('box')], [
      sink('all', 0, ''), at(tote, 0), at(kase, 0),
      sink('totes', 5, 'oip.tote'), at(tote, 5), at(kase, 5),
    ])
    runSeconds(w, 0.2)
    const displays = (w.frame().displays ?? {}) as Record<string, Record<string, unknown>>
    const count = (id: string): unknown => displays[id]?.count
    expect(count('all')).toBe(2)
    expect(count('totes')).toBe(1)
    expect(w.frame().count).toBe(0)
  })

  it('a Despawner set to count unit loads counts a pallet and its cases as one load', () => {
    const load = (id: string, x: number) => ({ id, type: 'part', packageId: 'oip.unit-load', position: [x, 0, 0], rotationY: 0, params: { courses: 1 } })
    const sink = (id: string, x: number, countOnly: string) => ({ id, type: 'part', packageId: 'oip.despawner', position: [x, 0, 0], rotationY: 0, params: { length: 2, width: 2, height: 2, countOnly } })
    w = productWorld([productExample('despawner'), productExample('unit-load'), productExample('pallet'), productExample('box')], [
      sink('all', 0, ''), load('l1', 0),
      sink('loads', 5, 'oip.unit-load'), load('l2', 5),
      sink('pallets', 10, 'oip.pallet'), load('l3', 10),
    ])
    runSeconds(w, 0.2)
    const displays = (w.frame().displays ?? {}) as Record<string, Record<string, unknown>>
    // a pallet and one course of five cases
    expect(displays.all?.count).toBe(6)
    expect(displays.loads?.count).toBe(1)
    expect(displays.pallets?.count).toBe(1)
    expect(w.frame().count).toBe(0)
  })

  it('a unit load given a mass shares it over its cases, the pallet keeping its own', () => {
    const load = (id: string, params: object) => ({ id, type: 'part', packageId: 'oip.unit-load', position: [0, 0, 0], rotationY: 0, params })
    w = productWorld([productExample('unit-load'), productExample('pallet'), productExample('box')], [])
    const cases = (params: object): unknown[] => unitPieces([], load('l', params) as never).slice(1).map((p) => (p as { params: { mass?: number } }).params.mass)
    // 600 kg on a 1200 x 800 pallet with four courses of four: 580 kg over 16 cases
    expect(cases({ courses: 4, size: '1200x800', mass: 600 })).toEqual(new Array(16).fill(36.25))
    expect(cases({ courses: 1 })).toEqual(new Array(5).fill(undefined))
    // a load lighter than its pallet: each case at the box part's least mass
    expect(cases({ courses: 1, mass: 10 })).toEqual(new Array(5).fill(0.01))
  })
})

// Where the Spawner puts an item, and the light items and small sinks the parts allow.
describe('the Spawner drop point, light items and a small Despawner', () => {
  let w: SimWorld | null = null
  afterEach(() => {
    w?.dispose()
    w = null
    clearPackages()
    clearPartDiagnostics()
  })

  /** the lowest underside among the bodies in the frame, after the first step (the item has fallen ~3 mm) */
  const lowestUnderside = (sw: SimWorld): number => {
    const f = sw.frame()
    let low = Infinity
    for (let i = 0; i < f.count; i++) low = Math.min(low, f.positions[i * 3 + 1]! - f.halfExtents[i * 3 + 1]!)
    return low
  }
  const spawner = (params: object) => ({ id: 'sp', type: 'part', packageId: 'oip.box-spawner', position: [0, 5, 0], rotationY: 0, params: { boxesPerMinute: 60, ...params } })

  it('drops every product with its underside at the tip of its drop cone, 0.4 m below its origin', () => {
    const cone = productExample('box-spawner').geometry
    const tip = cone.kind === 'rig' ? cone.links.find((l) => l.name === 'dropCone') : undefined
    expect(tip && tip.shape.kind === 'cone' ? tip.offset[1] - tip.shape.height / 2 : NaN).toBeCloseTo(-0.4, 9)
    const products: [string, object][] = [
      ['box 0.4 m tall', { length: 0.6, width: 0.4, height: 0.4 }],
      ['box 0.12 m tall', { length: 0.16, width: 0.22, height: 0.12 }],
      ['tote', { product: 'oip.tote' }],
      ['unit load', { product: 'oip.unit-load', productSettings: '{"courses":2}' }],
    ]
    for (const [what, params] of products) {
      w = productWorld([productExample('box-spawner'), productExample('box'), containerPart('tote'), productExample('unit-load'), productExample('pallet')], [spawner(params)])
      w.step()
      expect(w.frame().count, what).toBeGreaterThan(0)
      expect(lowestUnderside(w), what).toBeGreaterThan(5 - 0.4 - 0.005)
      expect(lowestUnderside(w), what).toBeLessThan(5 - 0.4 + 0.001)
      w.dispose()
      w = null
      clearPackages()
    }
  })

  it('a 0.3 kg and a 10 g pack ride a running belt end to end, and a 0.16 m Despawner takes each one', () => {
    const beltRig = JSON.parse(readFileSync(join(repo, 'examples', 'parts', 'belt-conveyor', 'rig.json'), 'utf8')) as PackageManifest & { conveyor?: PackageManifest['conveyor'] }
    const belt = buildPackage({ id: beltRig.id, name: beltRig.name, geometry: beltRig.geometry, ...(beltRig.materials ? { materials: beltRig.materials } : {}), ...(beltRig.conveyor ? { conveyor: beltRig.conveyor } : {}) }, shippedBehavior('belt-conveyor'))
    for (const mass of [0.3, 0.01]) {
      const res = validateScene({
        version: SCENE_VERSION,
        packages: [belt, productExample('box-spawner'), productExample('box'), productExample('despawner')],
        parts: [
          { id: 'b', type: 'part', packageId: 'oip.belt-conveyor', position: [0, 1, 0], rotationY: 0, params: { segments: [[4, 0]], width: 0.4, height: 0.2, speed: 1, fpmUnits: false, leftGuard: false, rightGuard: false, legs: false } },
        ] as never,
      })
      if (!res.ok) throw new Error(res.errors.join('; '))
      registerPackage(belt)
      const ends = conveyorEndsOf(res.scene.parts[0]!)
      const [a, b] = [ends[0]!, ends[1]!]
      const dir = Math.sign(b.x - a.x)
      // the spawner's cone tip 5 mm over the deck at one end, a sink 0.16 m square at each end
      const sink = (id: string, x: number) => ({ id, type: 'part', packageId: 'oip.despawner', position: [x, a.y, 0], rotationY: 0, params: { length: 0.16, width: 0.16, height: 0.2 } })
      w = productWorld([belt, productExample('box-spawner'), productExample('box'), productExample('despawner')], [
        ...res.scene.parts,
        { id: 'sp', type: 'part', packageId: 'oip.box-spawner', position: [(a.x + b.x) / 2, a.y + 0.405, (a.z + b.z) / 2], rotationY: 0, params: { boxesPerMinute: 30, length: 0.16, width: 0.22, height: 0.12, mass } },
        sink('sinkA', a.x + dir * 0.1),
        sink('sinkB', b.x - dir * 0.1),
      ])
      let lowest = Infinity
      for (let i = 0; i < 60 * 7; i++) {
        w.step()
        const f = w.frame()
        for (let k = 0; k < f.count; k++) lowest = Math.min(lowest, f.positions[k * 3 + 1]! - f.halfExtents[k * 3 + 1]!)
      }
      const displays = (w.frame().displays ?? {}) as Record<string, Record<string, number>>
      const removed = (displays.sinkA?.count ?? 0) + (displays.sinkB?.count ?? 0)
      // four dropped in 7 s at the middle of a 4 m belt at 1 m/s: the first three have reached an end and gone
      expect(displays.sp?.spawned, `${mass} kg`).toBe(4)
      expect(removed, `${mass} kg`).toBeGreaterThanOrEqual(3)
      // none ever sank into the deck or fell off it
      expect(lowest, `${mass} kg`).toBeGreaterThan(a.y - 0.01)
      const m = w.measurements()
      const sinkDisplay = (displays.sinkB?.count ?? 0) > 0 ? displays.sinkB : displays.sinkA
      expect(m.simSeconds, `${mass} kg`).toBeCloseTo(7, 1)
      expect(m.spawnedTotal, `${mass} kg`).toBe(displays.sp?.spawned)
      expect(m.completedTotal, `${mass} kg`).toBe(removed)
      expect(m.throughputPerMin, `${mass} kg`).toBeGreaterThan(0)
      expect(m.spawnThroughputPerMin, `${mass} kg`).toBeGreaterThan(0)
      expect(m.avgCycleSeconds, `${mass} kg`).toBeGreaterThan(0)
      expect(m.avgCycleSeconds, `${mass} kg`).toBeLessThan(7)
      expect(m.liveCount, `${mass} kg`).toBeGreaterThanOrEqual(0)
      expect(sinkDisplay?.count, `${mass} kg`).toBe(m.completedTotal)
      expect(sinkDisplay?.cycle, `${mass} kg`).toBeCloseTo(m.avgCycleSeconds, 9)
      expect(sinkDisplay?.rate, `${mass} kg`).toBeCloseTo(m.throughputPerMin, 9)
      w.dispose()
      w = null
      clearPackages()
    }
  })

  it('keeps a mass down to 10 g on a spawner and on a placed box, where a scene used to repair it to 10 kg', () => {
    const res = validateScene({
      version: SCENE_VERSION,
      packages: [productExample('box-spawner'), productExample('box')],
      parts: [spawner({ mass: 0.01 }), { id: 'b', type: 'part', packageId: 'oip.box', position: [0, 1, 0], rotationY: 0, params: { mass: 0.3 } }] as never,
    })
    expect(res.ok && res.scene.parts.map((p) => (p as { params: { mass?: number } }).params.mass)).toEqual([0.01, 0.3])
  })

  it('keeps a Despawner down to 0.05 m on a side, where a scene used to repair it to 0.2 m', () => {
    const res = validateScene({
      version: SCENE_VERSION,
      packages: [productExample('despawner')],
      parts: [{ id: 's', type: 'part', packageId: 'oip.despawner', position: [0, 0, 0], rotationY: 0, params: { length: 0.16, width: 0.05, height: 0.1 } }] as never,
    })
    const p = res.ok ? (res.scene.parts[0] as { params: Record<string, unknown> }).params : {}
    expect([p.length, p.width, p.height]).toEqual([0.16, 0.05, 0.1])
  })
})
