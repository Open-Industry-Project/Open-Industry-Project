import { archivedBehavior, shippedBehavior } from './shippedParts.node'
import initContacts from './contactModule'
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { SCENE_VERSION, type SceneJSON } from '../core/types'
import type { RigDriver } from './rigDriver'
import type { BehaviorBus } from './behaviorBus'
import { buildPackage } from './buildPackage'
import { ConveyorState } from './conveyorState'
import { SimWorld } from './world'

const contacts = await initContacts()
const folders = ['belt-conveyor', 'roller-conveyor', 'curved-conveyor', 'curved-roller', 'spur-conveyor', 'spur-roller-conveyor']

function line(): SceneJSON {
  const packages = folders.map(folder => {
    const dir = 'examples/parts/' + folder
    return buildPackage(JSON.parse(readFileSync(dir + '/rig.json', 'utf8')),
      shippedBehavior(folder))
  })
  const parts: SceneJSON['parts'] = packages.map((pkg, i) => ({
    id: 'd' + i, type: 'part', packageId: pkg.id, position: [10 * i, 1, 0], rotationY: 0.3,
    params: { fpmUnits: i % 2 !== 0, speedTag: 'Speed', speedFpmTag: 'Fpm', runTag: 'Run',
      runningTag: 'Running', velocityTag: 'Feedback', pulseTag: 'Pulse', encoderTag: 'Distance',
      accelTime: 0.3, decelTime: 0.2, skew: 15, reverse: true },
  }))
  const custom = buildPackage({ id: 'test.reader', name: 'Reader',
    geometry: { kind: 'rig', links: [{ name: 'root', shape: { kind: 'frame' }, offset: [0, 0, 0] }], joints: [] },
  }, "definePart({ react(ctx) { ctx.writeTag('Running', ctx.conveyorRunning('d0')) } })")
  packages.push(custom)
  parts.splice(2, 0, { id: 'custom', type: 'part', packageId: custom.id, position: [0, 0, 0], rotationY: 0, params: {} })
  return { version: SCENE_VERSION, parts, packages }
}

const plan = (w: SimWorld) => (w as unknown as { bus: BehaviorBus }).bus.plan

it('shares a ramp while preserving per-drive outputs and a new attachment’s startup speed', () => {
  const source = line()
  const belt = source.parts[0]!
  if (belt.type !== 'part') throw Error('Expected a belt')
  const copy = (id: string, x: number) => ({
    ...belt, id, position: [x, 1, 0] as [number, number, number],
    params: { ...belt.params, encoderTag: id + 'Distance', velocityTag: id + 'Velocity' },
  })
  let scene = { ...source, parts: [copy('a', 0), copy('b', 10)] }
  const actual = new SimWorld(contacts, scene)
  const ref = new SimWorld(contacts, scene, { signalMode: 'reference' })
  try {
    for (const w of [actual, ref]) w.recordTagChanges(true)
    for (let i = 0; i < 100; i++) {
      if (i === 7) scene = { ...scene, parts: [...scene.parts, copy('c', 20)] }
      for (const w of [actual, ref]) {
        if (i === 7) w.updateScene(scene)
        if (i === 0 || i === 67) w.setBehaviorDrivenTags(['Speed', 'Run'])
        if (i === 55) w.setBehaviorDrivenTags([])
        w.setBehaviorInputTags({ Speed: i < 40 ? 0.6 : -0.3, Run: i < 40 || i >= 70 })
        w.step()
      }
      const values = actual.frame().values!
      if (i === 3) expect(values.a).toBe(values.b)
      if (i === 7) expect(values.c!.speed).toBeLessThan(values.a!.speed as number)
      expect(values).toEqual(ref.frame().values)
      expect(actual.drainTagChanges()).toEqual(ref.drainTagChanges())
      expect(actual.behaviorTagWrites()).toEqual(ref.behaviorTagWrites())
      expect(actual.stateHash()).toBe(ref.stateHash())
    }
  } finally { actual.dispose(); ref.dispose() }
})

it('batches six drives around a script with ordered writes, feedback, rebinds and live edits', () => {
  let scene = line()
  const actual = new SimWorld(contacts, scene)
  const ref = new SimWorld(contacts, scene, { signalMode: 'reference' })
  try {
    for (const w of [actual, ref]) w.recordTagChanges(true)
    for (let i = 0; i < 160; i++) {
      if (i === 6) scene = { ...scene, parts: scene.parts.map(p => p.id === 'd1' ? { ...p, rotationY: 1.2 } : p) }
      if (i === 90) scene = { ...scene, parts: scene.parts.filter(p => p.id !== 'd4') }
      for (const w of [actual, ref]) {
        if (i === 6 || i === 90) w.updateScene(scene)
        if (i === 0 || i === 80) w.setBehaviorDrivenTags(['Speed', 'Run'])
        if (i === 70) w.setBehaviorDrivenTags([])
        const sign = i < 35 ? 1 : -1
        w.setBehaviorInputTags({ Speed: sign * 0.6, Fpm: sign * 150, Run: i < 55 || i >= 95 })
        w.step()
      }
      expect(plan(actual).driveCount).toBe(i < 90 ? 6 : 5)
      expect(plan(ref).driveCount).toBe(0)
      expect(actual.drainTagChanges()).toEqual(ref.drainTagChanges())
      expect(actual.behaviorTagWrites()).toEqual(ref.behaviorTagWrites())
      expect(actual.frame().conveyorSpeeds).toEqual(ref.frame().conveyorSpeeds)
      expect(actual['facets'].surfaces).toEqual(ref['facets'].surfaces)
      expect(actual.stateHash(), 'tick ' + i).toBe(ref.stateHash())
    }
  } finally { actual.dispose(); ref.dispose() }
})

it('projects scheduled decks in batches and leaves settled encoder ticks out', () => {
  const source = line()
  const belt = source.parts[0]!
  if (belt.type !== 'part') throw Error('Expected a belt')
  const parts = Array.from({ length: 260 }, (_, i) => ({
    ...belt, id: 'belt' + i, position: [i * 5, 1, 0] as [number, number, number],
    params: { speedTag: 'Speed', encoderTag: 'Encoder' + i, accelTime: 0, decelTime: 0 },
  }))
  const w = new SimWorld(contacts, { ...source, parts })
  try {
    const runtime = plan(w)['decks']['runtime']
    const data = runtime.data.bind(runtime)
    const sizes: number[] = []
    Object.defineProperty(runtime, 'data', { value(n: number) {
      sizes.push(n)
      return data(n)
    } })
    w.setBehaviorDrivenTags(['Speed'])
    for (const speed of [1, -1, 0]) {
      sizes.length = 0
      w.setBehaviorInputTags({ Speed: speed })
      w.step()
      expect(sizes).toHaveLength(2)
      expect(sizes[0]).toBe(64 * sizes[1]!)
      const frame = w.frame()
      for (const id of ['belt0', 'belt255', 'belt256', 'belt259']) {
        expect(frame.values![id]!.speed).toBe(speed)
        expect(frame.conveyorSpeeds![id]).toBeCloseTo(speed)
      }
      sizes.length = 0
      w.step()
      expect(sizes).toEqual([])
    }
  } finally { w.dispose() }
})

it('keeps edited part programs on the SDK path even under a recognized package id', () => {
  const scene = line()
  const belt = scene.packages![0]!
  const legacy = JSON.parse(readFileSync('test-corpus/parts/oip.belt-conveyor/92432-2aul1v0se38.json', 'utf8'))
  const edited = { ...belt, behavior: legacy.behavior.replace('react(ctx) {', "react(ctx) { ctx.writeTag('Edited', true)") }
  const world = new SimWorld(contacts, { ...scene, packages: [edited], parts: scene.parts.slice(0, 1) })
  try {
    world.step()
    expect(plan(world).driveCount).toBe(0)
    expect(world.behaviorTagWrites().Edited).toBe(true)
  } finally { world.dispose() }
})

it('keeps live publications separate from interlocks across storage growth and slot reuse', () => {
  const speeds = new ConveyorState()
  for (let i = 0; i < 100; i++) speeds.set('d' + i, i)
  speeds.delete('d1')
  speeds.set('replacement', 0)
  const before = speeds.latch()
  speeds.set('d0', 2)
  speeds.set('replacement', 3)
  expect(before.running('d0')).toBe(false)
  expect(before.running('replacement')).toBe(false)
  expect(before.running('d1')).toBe(true)
  expect(speeds.get('d0')).toBe(2)
  expect(speeds.get('d99')).toBe(99)
  expect(speeds.latch().running('replacement')).toBe(true)
})

const devices = ['diffuse-sensor', 'color-sensor', 'laser-sensor', 'light-curtain', 'blade-stop', 'safety-gate', 'chain-transfer']

function deviceScene(): SceneJSON {
  const packages = devices.map(folder => {
    const dir = 'examples/parts/' + folder
    return buildPackage(JSON.parse(readFileSync(dir + '/rig.json', 'utf8')),
      shippedBehavior(folder))
  })
  const params: Record<string, string | number | boolean>[] = [
    { tag: 'Eye', normallyClosed: true }, { colorTag: 'Color', colors: '#ff0000,#ff0000' },
    { distanceTag: 'Distance' }, { tag: 'Clear', mutingLampTag: 'Mute' }, { tag: 'Raise' },
    { tag: 'Gate', normallyClosed: true }, { popupTag: 'Raise', fpmUnits: true, speedFpmTag: 'Rate' },
  ]
  return { version: SCENE_VERSION, packages, parts: packages.map((pkg, i) => ({
    type: 'part', id: devices[i]!, packageId: pkg.id, position: [i * 10, 1, 0], rotationY: 0, params: params[i]!,
  })) }
}

it('publishes only changed Rust actuators across ordered dispatch batches', () => {
  const scene = deviceScene()
  const blade = scene.parts.find(p => p.id === 'blade-stop')!
  if (blade.type !== 'part') throw Error('Expected a blade stop')
  const parts = Array.from({ length: 300 }, (_, i) => ({
    ...blade, id: 'stop' + i, position: [i * 2, 1, 0] as [number, number, number],
    params: { tag: i % 2 ? 'Raise' : 'Other' },
  }))
  const world = new SimWorld(contacts, { ...scene, parts })
  try {
    const simulation = plan(world)
    const prepare = simulation.prepare.bind(simulation)
    const counts: number[] = []
    Object.defineProperty(simulation, 'prepare', { value(work: Int32Array, n: number, dt: number) {
      counts.push(n / 2)
      prepare(work, n, dt)
    } })
    Object.defineProperty(simulation.devices, 'step', { value() {
      throw Error('Independent devices must not request a script input')
    } })
    world.setBehaviorDrivenTags(['Raise', 'Other'])
    world.setBehaviorInputTags({ Raise: false, Other: false })
    world.step()
    expect(counts).toEqual([256, 44])
    counts.length = 0
    world.setBehaviorInputTags({ Raise: true, Other: false })
    world.step()
    expect(counts).toEqual([150])
    const joints = world.frame().joints!
    for (const i of [1, 255, 257, 299]) {
      expect(joints['stop' + i]!.raise!).toBeGreaterThan(joints['stop' + (i - 1)]!.raise!)
    }
    for (let i = 0; i < 120; i++) world.step()
    counts.length = 0
    world.step()
    expect(counts).toEqual([])
    world.setBehaviorInputTags({ Raise: false, Other: false })
    world.step()
    expect(counts).toEqual([150])
  } finally { world.dispose() }
})

it('shares identical blade outputs while keeping separate motion and retained frames', () => {
  const scene = deviceScene()
  const blade = scene.parts.find(p => p.id === 'blade-stop')!
  if (blade.type !== 'part') throw Error('Expected a blade stop')
  const world = new SimWorld(contacts, { ...scene, parts: [blade,
    { ...blade, id: 'second', position: [50, 1, 0], params: { tag: 'Other' } },
  ] })
  try {
    world.setBehaviorDrivenTags(['Raise', 'Other'])
    world.setBehaviorInputTags({ Raise: false, Other: false })
    world.step()
    world.setBehaviorInputTags({ Raise: true, Other: true })
    world.step()
    const together = world.frame()
    const first = together.joints!['blade-stop']!
    const height = first.raise!
    expect(height).toBeGreaterThan(0)
    expect(together.joints!.second).toBe(first)
    expect(together.values!.second).toBe(together.values!['blade-stop'])
    world.setBehaviorInputTags({ Raise: true, Other: false })
    world.step()
    const split = world.frame()
    expect(split.joints!['blade-stop']!.raise).toBeGreaterThan(height)
    expect(split.joints!.second!.raise).toBeLessThan(height)
    expect(split.values!.second!.active).toBe(false)
    expect(together.values!.second!.active).toBe(true)
    expect(first.raise).toBe(height)
  } finally { world.dispose() }
})

it('forgets removed movers before the next flow check and retains the others', () => {
  const scene = deviceScene()
  const w = new SimWorld(contacts, scene)
  try {
    w.step()
    const driver = (w as unknown as { rigDriver: RigDriver }).rigDriver
    const moved = driver.moved
    const ids = moved.map(r => r.rec.partId)
    expect(ids).toContain('chain-transfer')
    expect(ids).toContain('blade-stop')
    w.updateScene({ ...scene, parts: scene.parts.filter(p => p.id !== 'chain-transfer') })
    expect(driver.moved).toBe(moved)
    expect(moved.map(r => r.rec.partId)).toEqual(ids.filter(id => id !== 'chain-transfer'))
    w.step()
  } finally { w.dispose() }
})

it('keeps beam hits, hand latches, joint motion and surface commands in sync with the SDK', async () => {
  let scene = deviceScene()
  const actual = new SimWorld(contacts, scene)
  const ref = new SimWorld(await initContacts(), scene, { signalMode: 'reference' })
  try {
    for (const w of [actual, ref]) {
      w.recordTagChanges(true)
      for (let i = 0; i < 4; i++) w.spawnBoxAt(10 * i, 2.2, 1, 0.2, 0.15, 0.2, 0, 5, [1, 0, 0])
    }
    let sawRed = false
    for (let t = 0; t < 150; t++) {
      if (t === 8) scene = { ...scene, parts: scene.parts.map(p => p.id === 'chain-transfer' ? { ...p, rotationY: 1 } : p) }
      for (const w of [actual, ref]) {
        if (t === 8) w.updateScene(scene)
        if (t === 12 || t === 83) w.setBehaviorDrivenTags(['Eye', 'Gate', 'Raise', 'Clear'])
        if (t === 38 || t === 100) w.setBehaviorDrivenTags([])
        if ([3, 14, 42, 102].includes(t)) for (const id of devices.slice(4)) w.usePart(id)
        w.setBehaviorInputTags({ Eye: t < 22, Gate: t > 19, Raise: t % 15 < 6, Clear: t >= 25, Mute: t % 7 === 0, Rate: t - 60 })
        w.step()
      }
      expect(plan(actual).devices.count).toBe(7)
      expect(plan(ref).devices.count).toBe(0)
      const a = actual.frame(), b = ref.frame()
      sawRed ||= actual.behaviorTagWrites().Color === 1
      expect(actual.drainTagChanges()).toEqual(ref.drainTagChanges())
      expect(actual.behaviorTagWrites()).toEqual(ref.behaviorTagWrites())
      expect([a.joints, a.values, a.lamps, a.conveyorSpeeds, a.beamHits], 'tick ' + t)
        .toEqual([b.joints, b.values, b.lamps, b.conveyorSpeeds, b.beamHits])
      expect(actual.stateHash()).toBe(ref.stateHash())
    }
    expect(sawRed).toBe(true)
  } finally { actual.dispose(); ref.dispose() }
})

it('keeps gate and transfer state when an earlier actuator is removed mid-stroke', async () => {
  const scene = deviceScene()
  const actual = new SimWorld(contacts, scene)
  const ref = new SimWorld(await initContacts(), scene, { signalMode: 'reference' })
  const smaller = { ...scene, parts: scene.parts.filter(p => p.id !== 'blade-stop') }
  try {
    for (const w of [actual, ref]) {
      w.step()
      w.setBehaviorDrivenTags(['Gate', 'Raise'])
      w.setBehaviorInputTags({ Gate: false, Raise: true, Rate: 60 })
      w.step()
    }
    const first = actual.frame()
    const angle = first.joints!['safety-gate']!.swing!
    const lift = first.joints!['chain-transfer']!.lift!
    expect(angle).toBeGreaterThan(0)
    expect(lift).toBeGreaterThan(0)
    for (let i = 0; i < 12; i++) {
      for (const w of [actual, ref]) {
        if (i === 0) w.updateScene(smaller)
        if (i === 3) w.setBehaviorDrivenTags([])
        w.step()
      }
      const a = actual.frame(), b = ref.frame()
      expect(plan(actual).devices.count).toBe(6)
      expect(a.joints).toEqual(b.joints)
      expect(a.values).toEqual(b.values)
      expect(actual.behaviorTagWrites()).toEqual(ref.behaviorTagWrites())
      if (i === 0) {
        expect(a.joints!['safety-gate']!.swing).toBeGreaterThan(angle)
        expect(a.joints!['chain-transfer']!.lift).toBeGreaterThan(lift)
      }
      if (i >= 3) {
        expect(a.values!['safety-gate']!.open).toBe(false)
        expect(a.values!['chain-transfer']!.raised).toBe(true)
      }
    }
    expect(first.joints!['safety-gate']!.swing).toBe(angle)
    expect(first.joints!['chain-transfer']!.lift).toBe(lift)
  } finally { actual.dispose(); ref.dispose() }
})

it('runs a modified sensor through the SDK even when it has the original package id', () => {
  const scene = deviceScene()
  const eye = scene.packages![1]!
  const edited = { ...eye, behavior: archivedBehavior('color-sensor').replace('react(ctx) {', "react(ctx) { ctx.writeTag('Custom', true)") }
  const world = new SimWorld(contacts, { ...scene, packages: [edited], parts: scene.parts.slice(1, 2) })
  try {
    world.step()
    expect(plan(world).devices.count).toBe(0)
    expect(world.behaviorTagWrites().Custom).toBe(true)
  } finally { world.dispose() }
})

const housing = {
  id: 'test.combo', name: 'Combined sensor',
  geometry: { kind: 'rig' as const, links: [
    { name: 'front', shape: { kind: 'frame' as const }, offset: [0, 0, 0] as [number, number, number],
      beam: { range: 3 } },
  ], joints: [] },
}
const header = `definePart({
  params: {
    limit: { type: 'number', default: 2 },
    present: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Present' },
    metres: { type: 'tag', dir: 'out', stType: 'REAL', default: 'Length' },
  },`
const combo = header + `
  components: [
    { kind: 'presence', beam: 'front', rangeParam: 'limit', tagParam: 'present' },
    { kind: 'distance', beam: 'front', rangeParam: 'limit', tagParam: 'metres' },
  ],
})`

it('compiles two readings on a custom beam independently of source formatting', () => {
  const script = header + `
    react(ctx) {
      const b = ctx.sense('front')
      const hit = b.hit && b.distance <= ctx.params.limit
      if (!ctx.tagDriven(ctx.params.present)) ctx.writeTag(ctx.params.present, hit)
      ctx.writeNumber(ctx.params.metres, hit ? b.distance : ctx.params.limit)
    }
  })`
  function trace(source: string, count: number) {
    const pkg = buildPackage(housing, source)
    const world = new SimWorld(contacts, { version: SCENE_VERSION, packages: [pkg], parts: [
      { id: 'combo', type: 'part', packageId: pkg.id, position: [0, 1, 0], rotationY: 0, params: { limit: 1.5 } },
    ] })
    try {
      world.spawnBoxAt(0, 2.2, 1, 0.2, 0.15, 0.2, 0, 5, [1, 0, 0])
      const trace = []
      for (let i = 0; i < 140; i++) {
        if (i === 8) world.setBehaviorDrivenTags(['Present'])
        if (i === 24) world.setBehaviorDrivenTags([])
        world.step()
        trace.push({ ...world.behaviorTagWrites() })
      }
      expect(plan(world).devices.count).toBe(count)
      return trace
    } finally { world.dispose() }
  }
  const expected = trace(script, 0)
  expect(expected.some(t => t.Present === true)).toBe(true)
  expect(expected[10]).toEqual({ Length: 1.5 })
  expect(trace(combo, 1)).toEqual(expected)
  expect(trace('// a geometry edit\n' + combo, 1)).toEqual(expected)
})

it('rejects invalid component wiring and conflicting callbacks during package validation', () => {
  for (const [from, to, error] of [
    ["beam: 'front'", "beam: 'typo'", /unknown beam/],
    ["rangeParam: 'limit'", "rangeParam: 'metres'", /number parameter/],
    ["tagParam: 'present'", "tagParam: 'metres'", /BOOL output/],
    ["kind: 'distance'", "kind: 'distance', lamp: 'missing'", /lamp/],
    ['components:', 'step() {}, components:', /cannot be combined/],
  ] as const) expect(() => buildPackage(housing, combo.replace(from, to))).toThrow(error)
})

it('reuses a removed drive slot without rebinding a surviving ramp or waking on the old command', () => {
  const source = line()
  const belt = source.parts[0]!
  if (belt.type !== 'part') throw Error('Expected a belt')
  const drive = (id: string, x: number, command: string) => ({
    ...belt, id, position: [x, 1, 0] as [number, number, number],
    params: { speedTag: command, accelTime: 0.5, decelTime: 0.5 },
  })
  const kept = drive('kept', 0, 'Speed')
  const scene = { ...source, parts: [drive('old', 4, 'Old'), kept] }
  const actual = new SimWorld(contacts, scene)
  const ref = new SimWorld(contacts, scene, { signalMode: 'reference' })
  try {
    for (const w of [actual, ref]) {
      w.setBehaviorDrivenTags(['Old', 'Speed', 'New'])
      w.setBehaviorInputTags({ Old: 1, Speed: 1, New: 0 })
      w.step()
    }
    const ir = plan(actual).drives!.ir
    const before = ir.ramp.slice()
    for (const w of [actual, ref]) {
      w.updateScene({ ...scene, parts: [kept, drive('new', 4, 'New')] })
      w.step()
    }
    expect(plan(actual).drives!.ir).toBe(ir)
    expect([...ir.ramp]).toEqual([before[1], before[0]])
    expect(actual.frame().values).toEqual(ref.frame().values)
    const schedule = (actual as unknown as { bus: BehaviorBus }).bus.schedule
    for (const w of [actual, ref]) {
      w.setBehaviorInputTags({ Old: -1, Speed: 1, New: 0 })
      w.step()
    }
    expect(schedule.next(1)).toBeGreaterThan(1)
    for (const w of [actual, ref]) {
      w.setBehaviorInputTags({ Old: -1, Speed: 1, New: -1 })
      w.step()
    }
    expect(actual.frame().values!.new!.speed).toBeLessThan(0)
    expect(actual.frame().values).toEqual(ref.frame().values)
    expect(actual.stateHash()).toBe(ref.stateHash())
  } finally { actual.dispose(); ref.dispose() }
})

it('splits an edited belt from its shared ramp without losing speed or encoder distance', () => {
  const source = line()
  const belt = source.parts[0]!
  if (belt.type !== 'part') throw Error('Expected a belt')
  const a = { ...belt, params: { speedTag: 'Speed', encoderTag: 'Travel', accelTime: 0.5 } }
  const b = { ...a, id: 'other', position: [6, 1, 0] as [number, number, number], params: { ...a.params, encoderTag: 'Other' } }
  const scene = { ...source, parts: [a, b] }
  const w = new SimWorld(contacts, scene)
  try {
    w.setBehaviorDrivenTags(['Speed'])
    w.setBehaviorInputTags({ Speed: 1 })
    for (let i = 0; i < 4; i++) w.step()
    const ir = plan(w).drives!.ir
    expect(ir.ramp[0]).toBe(ir.ramp[1])
    const speed = w.frame().values!.d0!.speed as number
    const travel = w.behaviorTagWrites().Travel as number
    const group = w['partGroups'].get(a.id)!
    expect(speed).toBeGreaterThan(0)
    w.updateScene({ ...scene, parts: [{ ...a, params: { ...a.params, accelTime: 1 } }, b] })
    w.step()
    expect(ir.ramp[0]).not.toBe(ir.ramp[1])
    expect(w['partGroups'].get(a.id)).toBe(group)
    expect(w.frame().values!.d0!.speed).toBeCloseTo(speed * 1.125, 7)
    expect(w.frame().values!.other!.speed).toBeCloseTo(speed * 1.25, 7)
    expect(w.behaviorTagWrites().Travel).toBeCloseTo(travel + speed * 1.125 / w.hz, 7)
  } finally { w.dispose() }
})

it('patches a shared command in place and only rebuilds the PLC image when feedback keys change', () => {
  const source = line()
  const belt = source.parts[0]!
  if (belt.type !== 'part') throw Error('Expected a belt')
  const parts = Array.from({ length: 5 }, (_, i) => ({
    ...belt, id: 'belt' + i, position: [10 * i, 1, 0] as [number, number, number],
    params: { speedTag: 'Speed', runningTag: 'Running' + i, accelTime: 0, decelTime: 0 },
  }))
  const scene = { ...source, parts }
  const w = new SimWorld(contacts, scene)
  try {
    w.setBehaviorDrivenTags(['Speed', 'Other'])
    w.setBehaviorInputTags({ Speed: 1, Other: 0 })
    w.step()
    const bus = w['bus'], ir = bus.plan.drives!.ir
    const slots = ir.ramp, shared = slots[0]
    expect(new Set(slots).size).toBe(1)
    const outputs = bus.outputSignals()!
    const bindings = w['facets'].bindLinear.bind(w['facets'])
    let bound = 0
    Object.defineProperty(w['facets'], 'bindLinear', { value(b: Parameters<typeof bindings>[0]) {
      bound++
      return bindings(b)
    } })
    bus.drainFrameChanges()
    const rewired = parts.map((p, i) => i % 2 ? p : { ...p, params: { ...p.params, speedTag: 'Other' } })
    w.updateScene({ ...scene, parts: rewired })
    w.step()
    expect(ir.ramp).toBe(slots)
    const split = slots[0]
    expect(split).not.toBe(shared)
    expect([...slots]).toEqual([split, shared, split, shared, split])
    expect(bus.outputSignals()).toBe(outputs)
    expect(outputs.read(outputs.slot('Running2'))).toBe(false)
    expect(outputs.read(outputs.slot('Running1'))).toBe(true)
    expect([...bus.drainFrameChanges()!.speeds]).toEqual(['belt0', 'belt2', 'belt4'])
    const feedback = rewired.map((p, i) => i === 2 ? { ...p, params: { ...p.params, runningTag: 'Running1' } } : p)
    w.updateScene({ ...scene, parts: feedback })
    w.step()
    expect([...slots]).toEqual([split, shared, split, shared, split])
    expect(bus.outputSignals()).not.toBe(outputs)
    expect(w.behaviorTagWrites().Running1).toBe(false)
    expect(w.behaviorTagWrites().Running2).toBeUndefined()
    expect(bound).toBe(0)
    w.setBehaviorInputTags({ Speed: 0, Other: 1 })
    w.step()
    expect(w.behaviorTagWrites()).toEqual({ Running0: true, Running1: true, Running3: false, Running4: true })
    // A structural edit before the next step invalidates pending indices.
    w.updateScene(scene)
    w.updateScene({ ...scene, parts: parts.slice(1) })
    w.step()
    expect(w.behaviorTagWrites()).toEqual({ Running1: false, Running2: false, Running3: false, Running4: false })
    expect(bound).toBe(4)
  } finally { w.dispose() }
})
