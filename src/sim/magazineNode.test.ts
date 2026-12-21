/// <reference types="node" />
import { shippedBehavior } from './shippedParts.node'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import initContacts from './contactModule'
import { afterEach, describe, expect, it } from 'vitest'
import { emptyHolds, fillHolds, holdCount, madeStock, setMadeStock } from '../core/heldStock'
import { validatePartPackage } from '../core/parts/partValidate'
import { clearPackages, registerPackage } from '../core/parts/partRegistry'
import { PROJECT_VERSION } from '../core/project/project'
import { projectToOipBytes } from '../core/project/projectArchive'
import { savedParts, validateScene } from '../core/scene/scene'
import { SCENE_VERSION } from '../core/types'
import type { PartInstance, SceneJSON, SdkPart } from '../core/types'
import { buildPackage } from './buildPackage'
import type { PackageManifest } from './buildPackage'
import { prepareNativeWorld } from './nativeWorldPlan'
import { openWebProject } from './webProject'
import { SimWorld } from './world'

// A magazine node (RigLink.magazine) under a link a joint moves: a machine with a shaft on a lifting unit. The part
// has no magazine code: its behavior lowers the lift on one tag and asks the magazine for an item on another. What
// it has to get right: the stock is filled and counted from the node alone, the whole stack rides the lift, the
// bottom item is let go below the stack while the lift is down, and the stack moves up one position.

const Contacts = await initContacts()
const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

function loadExample(dir: string): { manifest: PackageManifest; behavior: string } {
  const manifest = JSON.parse(readFileSync(join(repo, 'examples', 'parts', dir, 'rig.json'), 'utf8')) as PackageManifest
  const behavior = shippedBehavior(dir)
  return { manifest, behavior }
}

// Paired with engine/world/tests/devices/magazines.rs. Six places in each shaft
// force the component and both links to share one tick's request limit.
function stockScene(kind: string): SceneJSON {
  const box = loadExample('box')
  const component = kind === 'component'
  const { manifest, behavior }: ReturnType<typeof loadExample> = component ? {
    manifest: { id: 'acme.magazine', name: 'Shaft', geometry: { kind: 'rig', links: [], joints: [] } },
    behavior: `oip Magazine {
      param capacity: number = 6;
      param item: string = "oip.box" { product: true };
      param interval: number = 1;
      input run: bool = "Run";
      output count: int = "Count";
      component spawner { productParam: "item", intervalParam: "interval", offset: [3,0,0],
        runTagParam: "run", countTagParam: "count" };
    }`,
  } : loadExample(kind)
  if (manifest.geometry.kind !== 'rig') throw Error('Expected a rig')
  for (const name of component ? ['mag', 'rear'] : ['mag']) {
    manifest.geometry.links.push({
      name, shape: { kind: 'frame' }, offset: component ? [name === 'mag' ? 0 : 1, 0.22, 0] : [1, 3, 0],
      grip: { zone: { size: [0.18, 0.09, 0.12] } },
      array: { ...(component ? { count: 'capacity' } : { copies: 2 }), step: [0, 0.42, 0], posable: true },
      magazine: { part: 'oip.box', out: 'down', travel: 0.44, startsFull: true },
    })
  }
  const pkg = buildPackage({ ...manifest, id: 'acme.magazine' }, behavior)
  const params: SdkPart['params'] = {}
  if (kind === 'barcode-scanner') params.countTag = 'Count'
  if (kind === 'agv') {
    params.executeTag = 'Execute'
    params.waypoints = [[0, 4, 90, 0]]
  }
  return { version: SCENE_VERSION, packages: [pkg, buildPackage(box.manifest, box.behavior)],
    parts: [{ id: 'm', type: 'part', packageId: pkg.id, position: [0, 1, 0], rotationY: 0, params }] }
}

const DECK_Y = 0.5
const MACHINE_Y = DECK_Y + 0.4 // the machine's origin: the underside of its stack, above the deck
const P = 0.152 // a 150 mm carton and 2 mm clearance
const STROKE = 0.1
const BOX_H = 0.15

const machine: PackageManifest = {
  id: 'acme.shaft',
  name: 'Shaft',
  geometry: {
    kind: 'rig',
    links: [
      { name: 'lift', shape: { kind: 'frame' }, offset: [0, 0, 0] },
      {
        name: 'mag',
        parent: 'lift',
        shape: { kind: 'frame' },
        offset: [0, P / 2, 0],
        grip: { zone: { size: [0.18, 0.09, 0.12] } },
        array: { count: 'capacity', step: [0, P, 0], posable: true },
        magazine: { part: 'oip.box', out: 'down', travel: P + 0.01 },
      },
    ],
    joints: [{ name: 'lift', link: 'lift', type: 'prismatic', axis: [0, -1, 0], min: 0, max: STROKE }],
    bounds: { length: 0.4, width: 0.3, top: 1 },
  },
}
const machineBehavior = `
let lift = 0
definePart({
  params: {
    capacity: { type: 'number', default: 4, min: 1, max: 6, step: 1 },
    downTag: { type: 'tag', dir: 'in', stType: 'BOOL', default: '' },
    dispenseTag: { type: 'tag', dir: 'in', stType: 'BOOL', default: '' },
    countTag: { type: 'tag', dir: 'out', stType: 'INT', default: '' },
  },
  joints: ['lift'],
  step(ctx) {
    const p = ctx.params
    lift = ctx.approach(lift, ctx.readTag(p.downTag) === true ? ${STROKE} : 0, 0.5 * ctx.dt)
    ctx.setJoint('lift', lift)
    if (ctx.rising(p.dispenseTag)) ctx.dispense('mag')
    ctx.writeNumber(p.countTag, ctx.magazine('mag').count)
  },
})`

function scene(): SceneJSON {
  const box = loadExample('box')
  const deck = buildPackage(
    { id: 'acme.deck', name: 'Deck', geometry: { kind: 'rig', links: [{ name: 'deck', shape: { kind: 'box', size: [4, 0.1, 1.4] }, offset: [0, -0.05, 0] }], joints: [], bounds: { length: 4, width: 1.4, top: 0.1 } } },
    'definePart({ step() {} })',
  )
  const packages = [deck, buildPackage(machine, machineBehavior), buildPackage(box.manifest, box.behavior)]
  for (const pkg of packages) registerPackage(pkg)
  const parts: PartInstance[] = [
    { id: 'deck', type: 'part', packageId: 'acme.deck', position: [0, DECK_Y, 0], rotationY: 0, params: {} },
    { id: 'm', type: 'part', packageId: 'acme.shaft', position: [0, MACHINE_Y, 0], rotationY: 0, params: { downTag: 'Down', dispenseTag: 'D', countTag: 'C' } as SdkPart['params'] },
  ]
  const filled = fillHolds({ version: SCENE_VERSION, packages, parts }, 'm')
  if (!filled) throw new Error('Fill placed nothing')
  // The magazine holds 150 mm cartons. The 400 mm catalogue default
  // would intersect both the following box and the table on discharge.
  for (const p of filled.parts) if (p.type === 'part' && p.packageId === 'oip.box') p.params.height = BOX_H
  const res = validateScene(filled)
  if (!res.ok) throw new Error(`scene invalid: ${res.errors.join('; ')}`)
  return res.scene
}

const runFor = (w: SimWorld, seconds: number): void => {
  const until = w.frame().simTime + seconds
  while (w.frame().simTime < until) w.step()
}
const heldIds = (w: SimWorld): Set<number> => new Set((w as unknown as { holders: Map<number, unknown> }).holders.keys())
function ys(w: SimWorld, held: boolean): number[] {
  const f = w.frame()
  const ids = heldIds(w)
  const out: number[] = []
  for (let i = 0; i < f.count; i++) if (ids.has(f.ids[i]!) === held) out.push(f.positions[i * 3 + 1]!)
  return out.sort((a, b) => a - b)
}

describe('a magazine node under a moving link (RigLink.magazine, run by the host)', () => {
  let world: SimWorld | null = null
  afterEach(() => {
    world?.dispose()
    world = null
    clearPackages()
  })

  const shared = [
    { kind: 'component', expected: 1_616_696_920 },
    { kind: 'barcode-scanner', expected: 1_053_565_785 },
    { kind: 'push-button', expected: 1_229_114_505 },
    { kind: 'agv', expected: -1_366_842_419 },
  ]

  it.each([...shared, { kind: 'turntable-conveyor', expected: null }, { kind: 'flex-conveyor', expected: null }])(
    'runs $kind and its magazines together in the script worker', ({ kind, expected }) => {
      const scene = stockScene(kind)
      for (const pkg of scene.packages!) registerPackage(pkg)
      world = new SimWorld(Contacts, scene, { hz: 60 })
      if (kind === 'agv') world.setBehaviorInputTags({ Execute: true })
      if (kind === 'component') world.setBehaviorDrivenTags(['Run'])
      let digest = 0
      for (let i = 1; i <= 240; i++) {
        if ((i === 16 || i === 17) && kind === 'component') world.setBehaviorInputTags({ Run: i === 16 })
        if (i === 91) world.dispense('m', 'mag')
        world.step()
        digest = (Math.imul(digest, 31) + world.stateHash()) | 0
        if (i === 16 && kind === 'component') {
          const { count, positions } = world.frame()
          expect(Array.from({ length: count }, (_, row) => positions[row * 3])).toEqual([3, 0, 0, 0, 0, 0, 0, 1])
        }
        if (i === 90) expect(heldIds(world).size).toBe(kind === 'component' ? 12 : 2)
      }
      if (expected !== null) expect(digest).toBe(expected)
      expect(world.frame().count).toBe(kind === 'component' ? 13 : 2)
      if (kind === 'component') expect(world.frame().tags?.m?.Count).toBe(1)
      if (kind === 'barcode-scanner') expect(world.frame().tags?.m?.Count).toBe(0)
      if (kind === 'turntable-conveyor') expect(world.frame().joints?.m?.rotate).toBeDefined()
      if (kind === 'flex-conveyor') expect(world.frame().joints?.m?.h15).toBeDefined()
      expect(heldIds(world).size).toBe(kind === 'component' ? 11 : 1)
    },
  )

  it.each(shared)('matches $kind magazine contacts and poses in linked Wasm', async ({ kind, expected }) => {
    const { packages, ...scene } = stockScene(kind)
    const web = await openWebProject(await projectToOipBytes({ version: PROJECT_VERSION, name: kind, scene, packages }))
    const linked = web.instance()
    try {
      if (kind === 'agv') linked.input({ type: 'setTags', tags: { Execute: true } })
      if (kind === 'component') linked.input({ type: 'setDrivenTags', tags: ['Run'] })
      let digest = 0
      for (let i = 1; i <= 240; i++) {
        if ((i === 16 || i === 17) && kind === 'component') linked.input({ type: 'setTags', tags: { Run: i === 16 } })
        if (i === 91) linked.input({ type: 'dispense', partId: 'm', link: 'mag' })
        linked.step(1)
        digest = (Math.imul(digest, 31) + linked.inspect().worldHash) | 0
      }
      expect(digest).toBe(expected)
    } finally { linked.dispose() }
  })

  it('is valid, and Fill and the count work from the node alone, with no holds declaration', () => {
    const good = buildPackage(machine, machineBehavior)
    expect(validatePartPackage(good)).toEqual([])
    const s = scene()
    const m = s.parts.find((p) => p.id === 'm') as SdkPart
    expect(holdCount(s, m)).toEqual({ filled: 4, positions: 4 })
    const bad = { ...good, geometry: { ...good.geometry, links: [{ name: 'mag', shape: { kind: 'frame' }, offset: [0, 0, 0], magazine: { part: '', out: 'up', travel: -1, outlet: 'nowhere' } }], joints: [] } }
    const fields = validatePartPackage(bad as never).map((p) => p.field)
    expect(fields).toEqual(expect.arrayContaining(['geometry.links[0].magazine', 'geometry.links[0].magazine.part', 'geometry.links[0].magazine.out', 'geometry.links[0].magazine.travel', 'geometry.links[0].magazine.outlet']))
  })

  it('dispenses stock on linked Wasm and replays the same contact motion as the general worker', async () => {
    const box = loadExample('box')
    const part = buildPackage({
      id: 'acme.magazine', name: 'Shaft', geometry: { kind: 'rig', joints: [], links: [
        { name: 'mag', shape: { kind: 'frame' }, offset: [0, 0.22, 0],
          grip: { zone: { size: [0.18, 0.09, 0.12] } }, array: { count: 'capacity', step: [0, 0.42, 0], posable: true },
          magazine: { part: 'oip.box', out: 'down', travel: 0.44, startsFull: true } },
      ] },
    }, 'oip Magazine { param capacity: number = 3 { min: 1, max: 6, step: 1 }; passive; }')
    const scene: SceneJSON = { version: SCENE_VERSION, packages: [part, buildPackage(box.manifest, box.behavior)],
      parts: [{ id: 'm', type: 'part', packageId: part.id, position: [0, 1, 0], rotationY: 0, params: {} }] }
    await expect(prepareNativeWorld({ type: 'start', scene, hz: 60 }, [])).rejects.toThrow('requires the script host')
    const { packages, ...layout } = scene
    const web = await openWebProject(await projectToOipBytes({
      version: PROJECT_VERSION, name: 'Magazine', scene: layout, packages,
    }))
    const linked = web.instance({ recordInputs: true })
    const input = { type: 'dispense', partId: 'm', link: 'mag' } as const
    for (const pkg of scene.packages!) registerPackage(pkg)
    world = new SimWorld(Contacts, scene, { hz: 60 })
    // Paired with engine/world/tests/devices/magazines.rs.
    let digest = 0
    for (let i = 1; i <= 240; i++) {
      if (i === 91) {
        world.dispense('m', 'mag')
        linked.input(input)
      }
      world.step()
      linked.step(1)
      const hash = world.stateHash()
      expect(linked.inspect().worldHash, 'Magazine step ' + i).toBe(hash)
      digest = (Math.imul(digest, 31) + hash) | 0
      if (i === 90) expect(ys(world, true)).toHaveLength(3)
      if (i === 120) expect(linked.frame().subPoses).toEqual(world.frame().subPoses)
    }
    expect(digest).toBe(1_608_213_676)
    expect(ys(world, true)).toHaveLength(2)
    expect(ys(world, false)).toHaveLength(1)
    const log = linked.recording()
    expect(log.inputs).toEqual([{ step: 90, input }])
    const replay = web.replay(log)
    expect(replay.inspect()).toEqual(linked.inspect())
    expect(replay.motion()).toEqual(linked.motion())
    replay.dispose()
    linked.dispose()
  })

  it('rides the link it stands under, drops the bottom item from there, and moves the rest up one position', () => {
    world = new SimWorld(Contacts, scene())
    const w = world
    w.setBehaviorDrivenTags(['Down', 'D'])
    w.setBehaviorInputTags({ Down: false, D: false })
    runFor(w, 1)
    const up = ys(w, true)
    expect(up).toHaveLength(4)
    expect(w.frame().halfExtents[1]).toBeCloseTo(BOX_H / 2, 6)
    expect(up[0]! - MACHINE_Y).toBeCloseTo(P / 2, 2)
    expect(w.frame().tags?.['m']?.['C']).toBe(4)

    // the lift comes down: every stored item comes down with it
    w.setBehaviorInputTags({ Down: true, D: false })
    runFor(w, 1)
    const down = ys(w, true)
    for (let i = 0; i < 4; i++) expect(up[i]! - down[i]!).toBeCloseTo(STROKE, 3)

    // one item is asked for while it is down: it falls to the deck, and the other three move up one position
    w.setBehaviorInputTags({ Down: true, D: true })
    runFor(w, 2)
    const loose = ys(w, false)
    expect(loose).toHaveLength(1)
    expect(loose[0]! - DECK_Y).toBeCloseTo(BOX_H / 2, 2)
    const left = ys(w, true)
    expect(left).toHaveLength(3)
    expect(left[0]! - (MACHINE_Y - STROKE)).toBeCloseTo(P / 2, 2)
    expect(w.frame().tags?.['m']?.['C']).toBe(3)

    // and back up, with the three it still holds
    w.setBehaviorInputTags({ Down: false, D: false })
    runFor(w, 1)
    expect(ys(w, true)[0]! - MACHINE_Y).toBeCloseTo(P / 2, 2)
  })

  it('with a fixed number of positions (array.copies) needs no param, and lets one out when asked from outside (Test)', () => {
    clearPackages()
    const fixed = { ...machine, id: 'acme.fixed', geometry: { ...machine.geometry, links: (machine.geometry as { links: { name: string }[] }).links.map((l) => (l.name === 'mag' ? { ...l, array: { copies: 3, step: [0, P, 0], posable: true } } : l)) } } as PackageManifest
    const box = loadExample('box')
    const packages = [buildPackage(fixed, "definePart({ joints: ['lift'], step() {} })"), buildPackage(box.manifest, box.behavior)]
    for (const pkg of packages) registerPackage(pkg)
    const parts: PartInstance[] = [{ id: 'm', type: 'part', packageId: 'acme.fixed', position: [0, MACHINE_Y, 0], rotationY: 0, params: {} }]
    const filled = fillHolds({ version: SCENE_VERSION, packages, parts }, 'm')!
    expect(holdCount(filled, filled.parts.find((p) => p.id === 'm') as SdkPart)).toEqual({ filled: 3, positions: 3 })
    const res = validateScene(filled)
    if (!res.ok) throw new Error(res.errors.join('; '))
    world = new SimWorld(Contacts, res.scene)
    runFor(world, 1)
    expect(ys(world, true)).toHaveLength(3)
    world.dispense('m', 'mag')
    runFor(world, 1)
    expect(ys(world, true)).toHaveLength(2)
    expect(ys(world, false)).toHaveLength(1)
  })

  it('that starts full makes its own stock as the run starts: the scene holds none, and it rides and drops as authored stock does', () => {
    clearPackages()
    const full = { ...machine, id: 'acme.full', geometry: { ...machine.geometry, links: (machine.geometry as { links: { name: string }[] }).links.map((l) => (l.name === 'mag' ? { ...l, array: { copies: 3, step: [0, P, 0], posable: true }, magazine: { part: 'oip.box', out: 'down', travel: P + 0.01, startsFull: true } } : l)) } } as PackageManifest
    const box = loadExample('box')
    const packages = [buildPackage(full, "definePart({ joints: ['lift'], step() {} })"), buildPackage(box.manifest, box.behavior)]
    for (const pkg of packages) registerPackage(pkg)
    const parts: PartInstance[] = [{ id: 'm', type: 'part', packageId: 'acme.full', position: [0.4, MACHINE_Y, -0.2], rotationY: 0, params: {} }]
    const res = validateScene({ version: SCENE_VERSION, packages, parts })
    if (!res.ok) throw new Error(res.errors.join('; '))
    world = new SimWorld(Contacts, res.scene)
    runFor(world, 1.5)
    const held = ys(world, true)
    expect(held).toHaveLength(3)
    for (let i = 0; i < 3; i++) expect(held[i]! - MACHINE_Y).toBeCloseTo(P * (i + 0.5), 2)
    world.dispense('m', 'mag')
    runFor(world, 1)
    expect(ys(world, true)).toHaveLength(2)
    expect(ys(world, false)).toHaveLength(1)
  })

  it('that starts full with its grip zone off the node makes its stock in the zones, where its grips take it', () => {
    clearPackages()
    // the node stands at the underside of the stack, 0.3 m to the side of it, and the zone centre is each position
    const off = { ...machine, id: 'acme.off', geometry: { ...machine.geometry, links: (machine.geometry as { links: { name: string }[] }).links.map((l) => (l.name === 'mag' ? { ...l, offset: [-0.3, 0, 0], grip: { zone: { size: [0.18, 0.09, 0.12], offset: [0.3, P / 2, 0] } }, array: { copies: 3, step: [0, P, 0], posable: true }, magazine: { part: 'oip.box', out: 'down', travel: P + 0.01, startsFull: true } } : l)) } } as PackageManifest
    const box = loadExample('box')
    const packages = [buildPackage(off, "definePart({ joints: ['lift'], step() {} })"), buildPackage(box.manifest, box.behavior)]
    for (const pkg of packages) registerPackage(pkg)
    const parts: PartInstance[] = [{ id: 'm', type: 'part', packageId: 'acme.off', position: [0.4, MACHINE_Y, -0.2], rotationY: 0, params: {} }]
    const res = validateScene({ version: SCENE_VERSION, packages, parts })
    if (!res.ok) throw new Error(res.errors.join('; '))
    world = new SimWorld(Contacts, res.scene)
    runFor(world, 1.5)
    const held = ys(world, true)
    expect(held).toHaveLength(3)
    for (let i = 0; i < 3; i++) expect(held[i]! - MACHINE_Y).toBeCloseTo(P * (i + 0.5), 2)
  })

  it('that starts full takes its starting amount from the placed copy: Empty and Fill set a number, and place no parts', () => {
    clearPackages()
    const full = { ...machine, id: 'acme.full', geometry: { ...machine.geometry, links: (machine.geometry as { links: { name: string }[] }).links.map((l) => (l.name === 'mag' ? { ...l, array: { copies: 3, step: [0, P, 0], posable: true }, magazine: { part: 'oip.box', out: 'down', travel: P + 0.01, startsFull: true } } : l)) } } as PackageManifest
    const box = loadExample('box')
    const packages = [buildPackage(full, "definePart({ joints: ['lift'], step() {} })"), buildPackage(box.manifest, box.behavior)]
    for (const pkg of packages) registerPackage(pkg)
    const parts: PartInstance[] = [{ id: 'm', type: 'part', packageId: 'acme.full', position: [0, MACHINE_Y, 0], rotationY: 0, params: {} }]
    const scene: SceneJSON = { version: SCENE_VERSION, packages, parts }
    const m = (sc: SceneJSON): SdkPart => sc.parts.find((p) => p.id === 'm') as SdkPart
    expect(holdCount(scene, m(scene))).toEqual({ filled: 3, positions: 3 }) // full is the default
    expect(fillHolds(scene, 'm')).toBeNull()
    const emptied = emptyHolds(scene, 'm')!
    expect(emptied.parts).toHaveLength(1)
    expect(holdCount(emptied, m(emptied))).toEqual({ filled: 0, positions: 3 })
    const one = setMadeStock(emptied, 'm', 1)!
    expect(madeStock(m(one))).toEqual({ link: 'mag', amount: 1, positions: 3 })
    expect(holdCount(fillHolds(one, 'm')!, m(fillHolds(one, 'm')!))).toEqual({ filled: 3, positions: 3 })
    // the run starts with what the placed copy says
    const res = validateScene(one)
    if (!res.ok) throw new Error(res.errors.join('; '))
    world = new SimWorld(Contacts, res.scene)
    runFor(world, 1.5)
    expect(ys(world, true)).toHaveLength(1)
    world.dispose()
    const none = validateScene(emptied)
    if (!none.ok) throw new Error(none.errors.join('; '))
    world = new SimWorld(Contacts, none.scene)
    runFor(world, 1.5)
    expect(ys(world, true)).toHaveLength(0)
  })

  // the cases a magazine must get right beside the plain one: each a part of its own, with no stock in the scene
  let lastScene: SceneJSON | null = null
  const run = (id: string, links: unknown[], behaviorSrc: string, params: Record<string, unknown> = {}, extra: Partial<PartInstance> = {}, joints: unknown[] = [], others: PartInstance[] = []): SimWorld => {
    clearPackages()
    const pkg = { id, name: id, geometry: { kind: 'rig', links, joints, bounds: { length: 1, width: 1, top: 2 } } } as unknown as PackageManifest
    const box = loadExample('box')
    const packages = [buildPackage(pkg, behaviorSrc), buildPackage(box.manifest, box.behavior)]
    for (const p of packages) registerPackage(p)
    const parts = [{ id: 'm', type: 'part', packageId: id, position: [0, MACHINE_Y, 0], rotationY: 0, params, ...extra }, ...others] as PartInstance[]
    const res = validateScene({ version: SCENE_VERSION, packages, parts })
    if (!res.ok) throw new Error(res.errors.join('; '))
    lastScene = res.scene
    world = new SimWorld(Contacts, res.scene)
    return world
  }
  const node = (name: string, more: Record<string, unknown> = {}): Record<string, unknown> => ({
    name,
    shape: { kind: 'frame' },
    offset: [0, P / 2, 0],
    grip: { zone: { size: [0.18, 0.09, 0.12] } },
    array: { copies: 3, step: [0, P, 0], posable: true },
    magazine: { part: 'oip.box', out: 'down', travel: P + 0.01, startsFull: true },
    ...more,
  })
  const heldAt = (w: SimWorld): { x: number; y: number }[] => {
    const f = w.frame()
    const ids = heldIds(w)
    const out: { x: number; y: number }[] = []
    for (let i = 0; i < f.count; i++) if (ids.has(f.ids[i]!)) out.push({ x: f.positions[i * 3]!, y: f.positions[i * 3 + 1]! })
    return out.sort((a, b) => a.x - b.x || a.y - b.y)
  }

  it('forks a sleeping magazine after an external dispense request and releases one box in each run', () => {
    const mag = node('mag', {
      offset: [0, 0.205, 0],
      array: { copies: 3, step: [0, 0.41, 0], posable: true },
      magazine: { part: 'oip.box', out: 'down', travel: 0.42, speed: 0.9, startsFull: true },
    })
    const w = run('acme.stock', [mag], 'definePart({ react() {} })', { 'mag.stock': 2 })
    runFor(w, 1.5)
    expect(heldAt(w)).toHaveLength(2)
    w.dispense('m', 'mag')
    const point = w.captureContactTrial()!
    try {
      const copy = point.restore()
      try {
        for (let i = 0; i < 120; i++) {
          w.step()
          copy.step()
          expect(copy.stateHash()).toBe(w.stateHash())
        }
        expect(heldAt(copy)).toHaveLength(1)
        expect(ys(copy, false)).toHaveLength(1)
      } finally { copy.dispose() }
    } finally { point.dispose() }
  })

  it('turned, stands its items along its own turned axis and holds them', () => {
    // a quarter turn about Z: the node's +Y, the way its items stand, is the part's -X
    const w = run('acme.turned', [node('mag', { offset: [0, 0.3, 0], rotation: [0, 0, Math.PI / 2] })], 'definePart({ step() {} })')
    runFor(w, 1.5)
    const at = heldAt(w)
    expect(at).toHaveLength(3)
    for (let i = 0; i < 3; i++) {
      expect(at[i]!.x).toBeCloseTo(-P * (2 - i), 2)
      expect(at[i]!.y - MACHINE_Y).toBeCloseTo(0.3, 2)
    }
  })

  it('under a link a param places, and in a scaled part, makes its items where its positions are', () => {
    const lift = { name: 'lift', shape: { kind: 'frame' }, offset: [0, 0.1, 0], offsetParams: [{ axis: 1, param: 'rise' }] }
    const src = "definePart({ params: { rise: { type: 'number', default: 0.1, min: 0, max: 1 } }, step() {} })"
    const w = run('acme.raised', [lift, node('mag', { parent: 'lift' })], src, { rise: 0.4 })
    runFor(w, 1.5)
    const at = heldAt(w)
    expect(at).toHaveLength(3)
    expect(at[0]!.y - MACHINE_Y).toBeCloseTo(0.4 + P / 2, 2)
    w.dispose()
    const scaled = run('acme.scaled', [lift, node('mag', { parent: 'lift' })], src, { rise: 0.4, scale: 0.5 })
    runFor(scaled, 1.5)
    expect(heldAt(scaled).length).toBeGreaterThan(0) // made inside the grip areas of the scaled part, not beside them
  })

  it('two on one part both start full, though the host takes only a few new items a tick from one part', () => {
    const eight = { copies: 8, step: [0, P, 0], posable: true }
    const w = run('acme.two', [node('a', { offset: [-0.5, P / 2, 0], array: eight }), node('b', { offset: [0.5, P / 2, 0], array: eight })], 'definePart({ step() {} })')
    runFor(w, 2)
    expect(heldAt(w)).toHaveLength(16)
  })

  it('that starts full under a link a joint has moved makes its items where its positions stand', () => {
    const lift = { name: 'lift', shape: { kind: 'frame' }, offset: [0, 0, 0] }
    const src = `definePart({ joints: ['lift'], step(ctx) { ctx.setJoint('lift', ${STROKE}) } })`
    const w = run('acme.lowered', [lift, node('mag', { parent: 'lift' })], src, {}, {}, [{ name: 'lift', link: 'lift', type: 'prismatic', axis: [0, -1, 0], min: 0, max: STROKE }])
    runFor(w, 1.5)
    const at = heldAt(w)
    expect(at).toHaveLength(3)
    // the stroke is more than the grip area is tall: made at the joint's zero, the items would stand outside it
    expect(at[0]!.y - MACHINE_Y).toBeCloseTo(P / 2 - STROKE, 2)
  })

  it('takes in a loose item from an intake zone that covers only the next free position', () => {
    // a made box is 0.4 tall: a pitch of that and a little, so one dropped onto the stack lands in the next position
    const H = 0.41
    const mouth = { name: 'mouth', hidden: true, collision: 'none', shape: { kind: 'box', size: [0.3, H * 0.9, 0.3] }, offset: [0, H * 2.5, 0], zone: { size: [0.3, H * 0.9, 0.3] } }
    const mag = node('mag', { offset: [0, H / 2, 0], array: { copies: 3, step: [0, H, 0], posable: true }, magazine: { part: 'oip.box', out: 'down', travel: H + 0.01, startsFull: true, intake: 'mouth' } })
    const loose: PartInstance = { id: 'b', type: 'part', packageId: 'oip.box', position: [0, MACHINE_Y + H * 2.5 + 2.5, 0], rotationY: 0, params: {} }
    const w = run('acme.mouth', [mag, mouth], 'definePart({ step() {} })', { 'mag.stock': 2 }, {}, [], [loose])
    // the loose one is dropped from high enough to land on the stack after the start, when the two are held
    runFor(w, 0.6)
    expect(heldAt(w)).toHaveLength(2)
    runFor(w, 2.4)
    // the two it holds stand outside the zone, and the one that landed in it is taken in
    expect(heldAt(w)).toHaveLength(3)
  })

  it('built again in the middle of a run (a param of its part was edited) makes no second stock', () => {
    const src = "definePart({ params: { note: { type: 'number', default: 0 } }, step() {} })"
    const w = run('acme.edited', [node('mag')], src)
    runFor(w, 1.5)
    w.dispense('m', 'mag')
    runFor(w, 1.5)
    expect(heldAt(w)).toHaveLength(2)
    const scene = lastScene!
    w.updateScene({ ...scene, parts: scene.parts.map((p) => (p.id === 'm' ? ({ ...p, params: { ...(p as SdkPart).params, note: 1 } } as PartInstance) : p)) })
    runFor(w, 1.5)
    // the two it held are taken again, and the position the dispensed one left stays free
    expect(heldAt(w)).toHaveLength(2)
  })

  it('wakes a part that is called only when its inputs change: for a request from outside, and for its new count', () => {
    const src = "definePart({ params: { countTag: { type: 'tag', dir: 'out', stType: 'INT', default: '' } }, react(ctx) { ctx.writeNumber(ctx.params.countTag, ctx.magazine('mag').count) } })"
    const w = run('acme.waits', [node('mag')], src, { countTag: 'C' })
    runFor(w, 1.5)
    expect(w.frame().tags?.['m']?.['C']).toBe(3)
    w.dispense('m', 'mag')
    runFor(w, 1.5)
    expect(heldAt(w)).toHaveLength(2)
    expect(w.frame().tags?.['m']?.['C']).toBe(2)
  })

  it('keeps its starting amount through a save and a load, and drops one for a link the part has not got', () => {
    clearPackages()
    const pkg = buildPackage({ id: 'acme.kept', name: 'kept', geometry: { kind: 'rig', links: [node('mag')], joints: [], bounds: { length: 1, width: 1, top: 2 } } } as unknown as PackageManifest, 'definePart({ step() {} })')
    registerPackage(pkg)
    const parts = [{ id: 'm', type: 'part', packageId: 'acme.kept', position: [0, 0, 0], rotationY: 0, params: { 'mag.stock': 2, 'gone.stock': 1 } }] as unknown as PartInstance[]
    const res = validateScene({ version: SCENE_VERSION, packages: [pkg], parts })
    if (!res.ok) throw new Error(res.errors.join('; '))
    const kept = res.scene.parts[0]!.params as Record<string, unknown>
    expect(kept['mag.stock']).toBe(2)
    expect(kept['gone.stock']).toBeUndefined()
    const saved = savedParts(res.scene.parts, [pkg])[0] as { params: Record<string, unknown> }
    expect(saved.params['mag.stock']).toBe(2)
  })
})
