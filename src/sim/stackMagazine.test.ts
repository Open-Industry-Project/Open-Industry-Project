/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import initJolt from 'jolt-physics'
import { afterEach, describe, expect, it } from 'vitest'
import { fillHolds, fitHolds, heldItems, holdCount } from '../core/heldStock'
import { clearPackages, registerPackage } from '../core/parts/partRegistry'
import { validateScene } from '../core/scene/scene'
import { SCENE_VERSION } from '../core/types'
import type { PartInstance, SceneJSON, SdkPart } from '../core/types'
import { buildPackage } from './buildPackage'
import type { PackageManifest } from './buildPackage'
import { SimWorld } from './world'

// The Stack Magazine (examples/parts/stack-magazine), driven headless in a real SimWorld: the committed behavior and
// the shared magazine module over the committed rig, its outlet over a plain conveying deck. It stores real boxes of
// the product it is set to: Fill places them, a dispense pushes out the bottom one (the same box), a box in the outlet
// holds the next one back, and a box dropped into the chute is taken in at the top.

const Jolt = await initJolt()
const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

function loadExample(dir: string): { manifest: PackageManifest; behavior: string } {
  const manifest = JSON.parse(readFileSync(join(repo, 'examples', 'parts', dir, 'rig.json'), 'utf8')) as PackageManifest
  const behavior = readFileSync(join(repo, 'examples', 'parts', dir, 'behavior.ts'), 'utf8')
  return { manifest, behavior }
}

const DECK_Y = 0.8
const L = 0.3 // the default product: a 300 x 200 x 150 mm box
const P = 0.153 // its pitch: 150 mm and the gap

interface Opts {
  params?: Record<string, unknown>
  fill?: boolean
  /** deck speed toward +x, m/s (0 leaves a dispensed box standing in the outlet) */
  speed?: number
}

function magazineScene({ params = {}, fill = false, speed = 0 }: Opts = {}): SceneJSON {
  const { manifest, behavior } = loadExample('stack-magazine')
  const box = loadExample('box')
  const deck = buildPackage(
    {
      id: 'acme.deck',
      name: 'Deck',
      geometry: {
        kind: 'rig',
        links: [{ name: 'deck', shape: { kind: 'box', size: [10, 0.1, 0.6] }, offset: [5 + L / 2 + 0.06, -0.05, 0], conveys: true }],
        joints: [],
        bounds: { length: 10, width: 0.6, top: 0.1 },
      },
    },
    `definePart({ step(ctx) { ctx.setSurfaceVelocity({ x: ${speed}, y: 0, z: 0 }) } })`,
  )
  const packages = [deck, buildPackage(manifest, behavior), buildPackage(box.manifest, box.behavior)]
  for (const pkg of packages) registerPackage(pkg)
  const parts: PartInstance[] = [
    { id: 'deck', type: 'part', packageId: 'acme.deck', position: [0, DECK_Y, 0], rotationY: 0, params: {} },
    { id: 'mag', type: 'part', packageId: manifest.id, position: [0, DECK_Y, 0], rotationY: 0, params: { standHeight: DECK_Y, ...params } as SdkPart['params'] },
  ]
  let scene: SceneJSON = { version: SCENE_VERSION, packages, parts }
  if (fill) scene = fillHolds(scene, 'mag') ?? scene
  const res = validateScene(scene)
  if (!res.ok) throw new Error(`scene invalid: ${res.errors.join('; ')}`)
  return res.scene
}

const runFor = (w: SimWorld, seconds: number): void => {
  const until = w.frame().simTime + seconds
  while (w.frame().simTime < until) w.step()
}

interface Item { id: number; x: number; y: number; z: number }
function items(w: SimWorld): Item[] {
  const f = w.frame()
  const out: Item[] = []
  for (let i = 0; i < f.count; i++) out.push({ id: f.ids[i]!, x: f.positions[i * 3]!, y: f.positions[i * 3 + 1]!, z: f.positions[i * 3 + 2]! })
  return out
}
const heldIds = (w: SimWorld): Set<number> => new Set((w as unknown as { holders: Map<number, unknown> }).holders.keys())
/** the stack, bottom first */
const stack = (w: SimWorld): Item[] => {
  const held = heldIds(w)
  return items(w).filter((p) => held.has(p.id)).sort((a, b) => a.y - b.y)
}
/** standing on the deck past the chute */
const out = (w: SimWorld): Item[] => items(w).filter((p) => p.x > L / 2 + 0.02 && p.y < DECK_Y + P && !heldIds(w).has(p.id))

describe('Stack Magazine (SDK part on the shared magazine module, headless)', () => {
  let world: SimWorld | null = null
  afterEach(() => {
    world?.dispose()
    world = null
    clearPackages()
  })

  it('Fill places its stored product, with the product settings, and Fit sizes the chute to it', () => {
    const scene = magazineScene({ fill: true })
    const mag = scene.parts.find((p) => p.id === 'mag') as SdkPart
    const placed = heldItems(scene, mag, { part: 'oip.box', positions: [], partParam: 'product' })
    expect(placed).toHaveLength(8)
    expect(placed.every((p) => p.type === 'part' && p.params.length === 0.3 && p.params.height === 0.15)).toBe(true)
    expect(holdCount(scene, mag)).toEqual({ filled: 8, positions: 8 })
    expect(fitHolds(scene, 'mag')).toBeNull() // the defaults already fit the default product

    // a taller, narrower product: Fit takes its size into the chute and the pitch
    const other = magazineScene({ params: { productSettings: '{"length":0.25,"width":0.15,"height":0.1}' } })
    const fitted = fitHolds(other, 'mag')!.parts.find((p) => p.id === 'mag') as SdkPart
    expect(fitted.params.itemLength).toBeCloseTo(0.25, 6)
    expect(fitted.params.itemWidth).toBeCloseTo(0.15, 6)
    expect(fitted.params.pitch).toBeCloseTo(0.103, 6)
  })

  it('Fit moves the stock it holds to the new positions, so it stays counted and Fill adds nothing', () => {
    const scene = magazineScene({ fill: true })
    // the product is now 100 mm tall: the pitch goes from 153 to 103 mm
    const changed = { ...scene, parts: scene.parts.map((p) => (p.id === 'mag' ? ({ ...p, params: { ...p.params, productSettings: '{"length":0.3,"width":0.2,"height":0.1,"mass":2}' } } as SdkPart) : p)) }
    const fitted = fitHolds(changed, 'mag')!
    const mag = fitted.parts.find((p) => p.id === 'mag') as SdkPart
    expect(mag.params.pitch).toBeCloseTo(0.103, 6)
    const ys = fitted.parts.filter((p) => p.parent === 'mag').map((p) => p.position[1]).sort((a, b) => a - b)
    expect(ys).toHaveLength(8)
    for (let i = 0; i < ys.length; i++) expect(ys[i]! - DECK_Y).toBeCloseTo(0.103 * (i + 0.5), 6)
    expect(holdCount(fitted, mag)).toEqual({ filled: 8, positions: 8 })
    expect(fillHolds(fitted, 'mag')).toBeNull()
  })

  it('grips the authored stock where it stands, and pushes out the bottom box on a Use: the same box', () => {
    world = new SimWorld(Jolt, magazineScene({ fill: true }))
    runFor(world, 2)
    const held = stack(world)
    expect(held).toHaveLength(8)
    for (let i = 1; i < held.length; i++) expect(held[i]!.y - held[i - 1]!.y).toBeCloseTo(P, 2)
    const bottom = held[0]!.id
    world.usePart('mag')
    runFor(world, 4)
    const gone = out(world)
    expect(gone.map((p) => p.id)).toEqual([bottom])
    expect(gone[0]!.y - DECK_Y).toBeGreaterThan(0.07)
    expect(gone[0]!.y - DECK_Y).toBeLessThan(0.08)
    expect(items(world)).toHaveLength(8) // nothing made, nothing deleted
    const after = stack(world)
    expect(after).toHaveLength(7)
    expect(after[0]!.y - DECK_Y).toBeCloseTo(P / 2, 2) // the stack moved down one box
  })

  it('holds the next box back while the outlet is blocked, and lets it out once the box there has left', () => {
    world = new SimWorld(Jolt, magazineScene({ fill: true, params: { blockedTag: 'Blk', countTag: 'Cnt' } }))
    runFor(world, 2)
    world.usePart('mag')
    runFor(world, 4)
    world.usePart('mag') // the first box still stands in the outlet: the deck is stopped
    runFor(world, 4)
    expect(stack(world)).toHaveLength(7)
    expect(world.frame().tags?.['mag']?.['Blk']).toBe(true)
    expect(world.frame().tags?.['mag']?.['Cnt']).toBe(7)
  })

  it('lets out one box per rising edge of its dispense tag, and reports Count, Empty and Full', () => {
    world = new SimWorld(Jolt, magazineScene({ fill: true, speed: 0.5, params: { capacity: 3, dispenseTag: 'D', countTag: 'C', emptyTag: 'E', fullTag: 'F' } }))
    const w = world
    const tag = (k: string): unknown => w.frame().tags?.['mag']?.[k]
    w.setBehaviorDrivenTags(['D'])
    w.setBehaviorInputTags({ D: false })
    runFor(w, 2)
    expect(tag('C')).toBe(3)
    expect(tag('F')).toBe(true)
    for (let k = 0; k < 3; k++) {
      w.setBehaviorInputTags({ D: true })
      runFor(w, 3) // held true: still only one
      w.setBehaviorInputTags({ D: false })
      runFor(w, 1)
    }
    expect(tag('C')).toBe(0)
    expect(tag('E')).toBe(true)
    expect(tag('F')).toBe(false)
    expect(items(w)).toHaveLength(3)
  })

  it('counts an edge that comes during a dispense, and serves it after', () => {
    world = new SimWorld(Jolt, magazineScene({ fill: true, speed: 0.5, params: { capacity: 4, dispenseTag: 'D', countTag: 'C' } }))
    const w = world
    w.setBehaviorDrivenTags(['D'])
    w.setBehaviorInputTags({ D: false })
    runFor(w, 2)
    // two edges 0.2 s apart: the second comes while the first box is still on its way out
    for (let k = 0; k < 2; k++) {
      w.setBehaviorInputTags({ D: true })
      runFor(w, 0.1)
      w.setBehaviorInputTags({ D: false })
      runFor(w, 0.1)
    }
    runFor(w, 8)
    expect(w.frame().tags?.['mag']?.['C']).toBe(2)
    expect(stack(w)).toHaveLength(2)
  })

  it('takes in a box dropped into the chute, on top of the stack', () => {
    const scene = magazineScene({ fill: true, params: { capacity: 4, countTag: 'C' } })
    // the four of Fill, and one more dropped in from above the chute
    const drop: PartInstance = { id: 'drop', type: 'part', packageId: 'oip.box', position: [0, DECK_Y + 1.2, 0], rotationY: 0, params: { length: 0.3, width: 0.2, height: 0.15, mass: 2 } }
    const withDrop = { ...scene, parts: [...scene.parts, drop] }
    world = new SimWorld(Jolt, withDrop)
    runFor(world, 2)
    world.usePart('mag') // room for one: the dropped box is taken in once there is
    runFor(world, 5)
    expect(stack(world)).toHaveLength(4)
    expect(world.frame().tags?.['mag']?.['C']).toBe(4)
  })
})
