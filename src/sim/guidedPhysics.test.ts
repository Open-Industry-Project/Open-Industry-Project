import { expect, it } from 'vitest'
import { SCENE_VERSION } from '../core/types'
import { beltEngine } from './beltEngine'
import type { ProjectSpec } from './beltProject'
import { guidedLayout } from './guidedLayout'
import { guidedKernel, GuidedSolver } from './guidedPhysics'
import { saveProjectRun } from './projectCheckpoint'
import { replayInto } from './replayRun'
import { ReplayCursor } from './replayCursor'
import { clipRunLog } from './runLog'

function line(): ProjectSpec {
  const base = { x: 0, z: 0, yaw: 0, friction: 0.5, runTag: 'Run' }
  return {
    belts: [{ ...base, id: 'deck', x: 5, hx: 5, y: 0.9, hy: 0.1, hz: 0.6,
      drive: { kind: 'surfaceDrive', surface: 'linear', speedParam: 'speed', unit: 1, fpm: false,
        run: 'Run', setpoint: '', running: '', velocity: '', authored: 1, rated: 2, accelTime: 0, decelTime: 0,
        sign: 1, cos: 1, sin: 0, radius: 1 } }],
    spawners: [{ ...base, id: 'feed', product: 'carton', x: 0.5, y: 1.25, hx: 0.25, hy: 0.25, hz: 0.2,
      periodSec: 2, mass: 4, keepSpacing: false, rearm: false, countTag: '', conveyor: '', disabled: false, color: [1, 1, 1] }],
    eyes: [{ id: 'eye', x: 2, y: 1.25, z: -0.6, dx: 0, dy: 0, dz: 1, range: 1.2,
      beam: 'lens', lamp: 'light', tag: 'Present', normallyClosed: false, precedingFeeds: 1, precedingSinks: 0 }],
    solids: [], sinks: [],
  }
}

it.each([1, 256])('keeps the nearest palette match separate from the beam lamp on %i guided sensors', count => {
  const p = line()
  const eye = p.eyes[0]!
  p.spawners[0]!.color = [1, 0.4, 0]
  p.spawners[0]!.runTag = ''
  p.eyes = Array.from({ length: count }, (_, i) => ({
    ...eye, x: 0.5, id: 'eye' + i, tag: 'Code' + i,
    measurement: { kind: 'color', colors: [0xff0000, 0xff8000], tolerance: i % 2 ? 25 : 26,
      beam: eye.beam, lamp: eye.lamp!, range: eye.range, tag: 'Code' + i },
  }))
  const create = beltEngine(p, hz => new GuidedSolver(guidedLayout(p), hz))
  const run = create({ version: SCENE_VERSION, parts: [] }, { hz: 60 })
  try {
    const { world } = run
    world.setBehaviorDrivenTags(['Run'])
    world.setBehaviorInputTags({ Run: false })
    for (let i = 0; i < 10; i++) run.step()
    const held = world.frame()
    const codes = world.behaviorTagWrites()
    for (let i = 0; i < count; i++) {
      expect(codes['Code' + i]).toBe(i % 2 ? 0 : 2)
      expect(held.lamps?.['eye' + i]?.light).toBe(true)
    }
    world.setBehaviorInputTags({ Run: true })
    for (let i = 0; i < 60; i++) run.step()
    const clear = world.frame()
    const after = world.behaviorTagWrites()
    for (let i = 0; i < count; i++) {
      expect(after['Code' + i]).toBe(0)
      expect(clear.lamps?.['eye' + i]?.light).toBe(false)
    }
  } finally { run.dispose() }
})

it('uses the authored friction, reaches belt speed and pins the leading case without closing the feed', () => {
  const solver = new GuidedSolver(guidedLayout(line()), 60)
  const speed = Float64Array.of(1)
  solver.spawn(0, 0)
  solver.step(speed)
  // Grip of 0.5 g from rest covers a t^2 / 2.
  expect(solver.positions[0]).toBeCloseTo(0.5 + 0.5 * 0.5 * 9.81 / 3600, 6)
  for (let i = 1; i < 96; i++) solver.step(speed)
  const stop = solver.positions[0]!
  expect(solver.deck(0)).toBe(0)
  expect(solver.target(0)).toBe(0)
  expect(solver.distance(0)).toBeCloseTo(0.4, 10)
  expect(solver.pin(0, true)).toBe(true)
  solver.spawn(0, 1)
  for (let i = 0; i < 120; i++) solver.step(speed)
  expect(solver.positions[0]).toBe(stop)
  expect(solver.positions[3]).toBeCloseTo(stop - 0.5, 6)
  solver.pin(0, false)
  for (let i = 0; i < 60; i++) solver.step(speed)
  expect(solver.positions[3]).toBeGreaterThan(stop)
  expect(solver.target(0)).toBe(-1)
})

it('reforms a flat queue after overlapping releases and holds its spacing through a long stop', () => {
  const p = line()
  const n = 128
  const belt = p.belts[0]!
  belt.x = belt.hx = n / 5
  p.belts.push({ ...belt, id: 'exit', x: 3 * belt.x })
  const solver = new GuidedSolver(guidedLayout(p), 60)
  const speed = Float64Array.of(1, 1)
  for (let i = 0; i < n; i++) {
    solver.spawn(0, i)
    // At the next release the tail is still partly over the feed.
    for (let j = 0; j < 32; j++) solver.step(speed)
  }
  const stop = solver.positions[0]!
  solver.pin(0, true)
  for (let i = 0; i < n * 2 + 180; i++) solver.step(speed)
  function checkQueue(front: number) {
    for (let i = 0; i < n; i++) {
      expect(solver.positions[3 * i]).toBeCloseTo(front - i / 2, 4)
      expect(solver.positions[3 * i + 1]).toBe(1.25)
      expect(solver.quats[4 * i + 2]).toBeCloseTo(0, 8)
    }
  }
  checkQueue(stop)
  solver.pin(0, false)
  for (let i = 0; i < 30; i++) solver.step(speed)
  checkQueue(solver.positions[0]!)
  // Half a second at 1 m/s, less the v^2 / 2a lost while friction speeds it up.
  expect(solver.positions[0]! - stop).toBeCloseTo(0.5 - 1 / 9.81, 3)
})

it('publishes authored placement order across pins, compacted rows, a branch and a new release', () => {
  const p = line()
  const feed = p.spawners[0]!
  p.authored = [2, 4, 3].map((x, i) => ({ ...feed, id: 'placed' + i, x, params: {} }))
  const solver = new GuidedSolver(guidedLayout(p), 60)
  for (let i = 0; i < p.authored.length; i++) solver.spawn(i + 1, i)
  solver.sample()
  const x = (s: GuidedSolver) => Array.from(s.positions.filter((_, i) => i % 3 === 0))
  expect(x(solver)).toEqual([2, 4, 3])
  expect(solver.target(0)).toBe(0)
  solver.pin(1, true)
  const speed = Float64Array.of(1)
  for (let i = 0; i < 120; i++) solver.step(speed)
  expect(x(solver)).toEqual([3, 4, 3.5])
  const branch = solver.capture()
  const run = (s: GuidedSolver) => {
    s.compact(Uint32Array.of(0, 1, 0))
    s.spawn(0, 2)
    s.pin(0, true)
    for (let i = 0; i < 30; i++) s.step(speed)
    const points = x(s)
    expect(points[0]).toBe(3)
    expect(points[1]).toBeCloseTo(3.5 + 0.5 - 1 / 9.81, 3)
    expect(points[2]).toBeLessThan(1)
    const velocities = s.velocities()
    expect(velocities[0]).toBe(0)
    expect(velocities[3]).toBe(1)
    s.compact(Uint32Array.of(0, 1, 0))
    s.step(speed)
    expect(x(s)[0]).toBe(3)
    expect(x(s)[1]).toBeLessThan(1)
    return s.stateHash()
  }
  expect(run(solver)).toBe(run(branch()))
  expect(x(branch())).toEqual([3, 4, 3.5])
})

it('isolates parallel lanes in reversed feed order and clips an oblique beam to the nearest case', () => {
  const p = line()
  p.belts.push({ ...p.belts[0]!, id: 'reverse', z: 2, drive: { ...p.belts[0]!.drive, authored: -1 } })
  p.spawners.unshift({ ...p.spawners[0]!, id: 'other', x: 9.5, z: 2, yaw: Math.PI * 0.5 })
  const eye = p.eyes[0]!
  Object.assign(eye, { x: 5, z: -1, range: 4 })
  p.eyes.push({ ...eye, id: 'oblique', x: 4.3, dx: 0.6, dz: 0.8 })
  const solver = new GuidedSolver(guidedLayout(p), 120)
  const speeds = Float64Array.of(1, -1)
  solver.spawn(0, 0)
  solver.spawn(1, 1)
  for (let i = 0; i < 552; i++) solver.step(speeds)
  expect(solver.positions[0]).toBeCloseTo(5, 2)
  expect(solver.positions[3]).toBeCloseTo(5, 2)
  expect(solver.deck(0)).toBe(1)
  expect(solver.deck(1)).toBe(0)
  expect(solver.target(0)).toBe(1)
  expect(solver.target(1)).toBe(1)
  expect(solver.distance(1)).toBeCloseTo(1, 6)
  solver.pin(0, true)
  for (let i = 0; i < 120; i++) solver.step(speeds)
  expect(solver.target(0)).toBe(0)
  expect(solver.distance(0)).toBeCloseTo(2.75, 6)
})

it('keeps a shared beam and parked outlet in a sparse solve across a pin, exit and drive restart', () => {
  const p = line()
  for (let i = 1; i < 8; i++) {
    p.belts.push({ ...p.belts[0]!, id: 'belt' + i, z: 2 * i })
    p.spawners.push({ ...p.spawners[0]!, id: 'feed' + i, z: 2 * i })
    p.eyes.push({ ...p.eyes[0]!, id: 'eye' + i, x: 0.5, z: 2 * i - 0.6 })
  }
  Object.assign(p.eyes[0]!, { x: 0.5, range: 3.2 })
  const sink = outlet()
  sink.zone.cz = 6
  p.sinks.push(sink)
  const layout = guidedLayout(p)
  const sparse = new GuidedSolver(layout, 60), full = new GuidedSolver(layout, 60)
  const speed = Float64Array.of(1, 0, 0, 0, 0, 0, 0, 0)
  for (const solver of [sparse, full]) for (let i = 0; i < 8; i++) solver.spawn(i, i)
  for (let step = 0; step < 115; step++) {
    if (step === 85) speed[2] = 1
    for (const solver of [sparse, full]) {
      if (step === 32 || step === 42) expect(solver.pin(0, step === 32)).toBe(true)
      if (step === 69) solver.compact(Uint32Array.of(0, 0, 0, 1, 0, 0, 0, 0))
      solver.step(speed, undefined, solver === full || step === 0 || step === 85)
    }
    if (step === 6) {
      expect(sparse.selection).toMatchObject({ rows: [0, 1], eyes: [0, 1] })
      expect(sparse.target(0)).toBe(0)
    }
    if (step === 29) {
      expect(sparse.target(0)).toBe(1)
      expect(sparse.distance(0)).toBeCloseTo(2.4)
      expect(sparse.outletRows).toEqual(Float64Array.of(3))
    }
    expect(sparse.stateHash()).toBe(full.stateHash())
    expect(sparse.positions).toEqual(full.positions)
    expect(sparse.quats).toEqual(full.quats)
    expect(sparse.outletRows).toEqual(full.outletRows)
  }
})

it('keeps independent motion cursors through a missed layout and a change of active lanes', () => {
  const p = line()
  for (let i = 1; i < 5; i++) {
    const belt = p.belts[0]!
    p.belts.push({ ...belt, id: 'belt' + i, z: 2 * i, drive: { ...belt.drive, run: 'Other' } })
    p.spawners.push({ ...p.spawners[0]!, id: 'feed' + i, z: 2 * i, runTag: 'OtherFeed' })
  }
  const create = beltEngine(p, hz => new GuidedSolver(guidedLayout(p), hz))
  const run = create({ version: SCENE_VERSION, parts: [] }, { hz: 60 })
  const { world } = run
  const requests = { links: [], beams: [{ partId: 'eye', name: 'lens' }], lamps: [] }
  const a = world.bindMotion({ ...requests, borrowUntilStep: true }), b = world.bindMotion(requests)
  world.setBehaviorDrivenTags(['Run', 'Other', 'OtherFeed'])
  world.setBehaviorInputTags({ Run: true, Other: false, OtherFeed: true })
  run.step()
  world.setBehaviorInputTags({ Run: true, Other: false, OtherFeed: false })
  function until(tick: number) { while (world.stepCount < tick) run.step() }
  until(10)
  for (const reader of [a, b]) {
    const first = reader.read()
    expect(first.moved).toBeUndefined()
    expect(first.signalsChanged).toBe(true)
    expect(reader.read().signalsChanged).toBe(false)
  }
  const held = b.read()
  const start = held.positions.slice()
  until(30)
  expect(a.read().moved).toEqual(Uint32Array.of(0))
  until(93)
  const hit = a.read()
  expect(hit.signalsChanged).toBe(true)
  expect(hit.distances[0]).toBeCloseTo(0.4)
  until(123)
  const appended = a.read()
  expect(appended.stablePrefix).toBe(5)
  expect(appended.moved).toEqual(Uint32Array.of(0, 5))
  until(245)
  expect(a.read().stablePrefix).toBe(6)
  expect(held.positions).toEqual(start)
  expect(held.ids).toEqual(Uint32Array.of(1, 2, 3, 4, 5))
  const late = b.read()
  expect(late.stablePrefix).toBeUndefined()
  expect(late.moved).toBeUndefined()
  run.step()
  expect(b.read().moved).toEqual(Uint32Array.of(0, 5, 6))
  world.setBehaviorInputTags({ Run: true, Other: true, OtherFeed: false })
  until(250)
  expect(a.read().moved).toBeUndefined()
  expect(b.read().moved).toBeUndefined()
  expect(b.read().moved).toHaveLength(0)
  run.dispose()
})

it('publishes raw lamp and beam data separately from normally closed inputs', () => {
  const p = line()
  p.eyes[0]!.normallyClosed = true
  const create = beltEngine(p, hz => new GuidedSolver(guidedLayout(p), hz))
  const engine = create({ version: SCENE_VERSION, parts: [] }, { hz: 60, flowFacts: false })
  const reader = engine.world.bindMotion({ lamps: [{ partId: 'eye', name: 'light' }],
    beams: [{ partId: 'eye', name: 'lens' }], links: [] })
  engine.step()
  expect(engine.world.behaviorTagWrites().Present).toBe(true)
  expect(reader.read().lamps[0]).toBe(0)
  expect(reader.read().distances[0]).toBe(Infinity)
  for (let i = 1; i < 96; i++) engine.step()
  expect(engine.world.behaviorTagWrites().Present).toBe(false)
  const hit = reader.read()
  expect(hit.lamps[0]).toBe(1)
  expect(hit.distances[0]).toBeCloseTo(0.4)
  expect(hit.ids[0]).toBe(1)
  engine.dispose()
})

it('reports a falling case, a queue against a pin and a case on the floor from the sampled pose', () => {
  const p = line()
  p.spawners[0]!.y += 0.1
  const create = beltEngine(p, hz => new GuidedSolver(guidedLayout(p), hz))
  const engine = create({ version: SCENE_VERSION, parts: [] }, { hz: 60, flowFacts: false })
  const { world } = engine
  engine.step()
  expect(world.cargoContacts().get(1)).toEqual([])
  while (world.stepCount < 100) engine.step()
  expect(world.pinBody(1, true)).toBe(true)
  while (world.stepCount < 218) engine.step()
  expect(world.cargoContacts()).toEqual(new Map([[1, ['cargo 2', 'deck']], [2, ['cargo 1', 'deck']]]))
  expect(world.pinBody(1, false)).toBe(true)
  while (world.stepCount < 14 * 60) engine.step()
  expect(world.cargoContacts().get(1)).toContain('floor')
  engine.dispose()
})

function outlet() {
  return {
    id: 'out', precedingFeeds: 1,
    zone: { name: 'mouth', cx: 0.5, cy: 1.25, cz: 0, hx: 0.3, hy: 0.5, hz: 0.4, cos: 1, sin: 0 },
    op: { kind: 'despawner' as const, zone: 'mouth', only: '', tag: 'Hold', count: 'Done', rate: 'Rate', cycle: 'Cycle' },
  }
}

it('reuses a stopped frame and wakes on a hold, gate, release, drive or feed interaction', () => {
  const p = line()
  p.spawners[0]!.runTag = 'Feed'
  p.spawners[0]!.countTag = 'Created'
  p.eyes[0]!.x = 0.5
  p.sinks.push(outlet())
  const wasm = guidedKernel()
  let calls = 0
  const create = beltEngine(p, hz => new GuidedSolver(guidedLayout(p), hz, {
    ...wasm, guided_step(...args) {
      calls++
      return wasm.guided_step(...args)
    },
  }))
  const run = create({ version: SCENE_VERSION, parts: [] }, { hz: 60 })
  const { world } = run
  function advance(n: number) { for (let i = 0; i < n; i++) run.step() }
  world.setBehaviorDrivenTags(['Run', 'Feed', 'Hold'])
  world.setBehaviorInputTags({ Run: false, Feed: true, Hold: true })
  run.step()
  world.setBehaviorInputTags({ Run: false, Feed: false, Hold: true })
  advance(180)
  expect(world.behaviorTagWrites()).toMatchObject({ Present: true, Created: 1 })
  const stopped = calls
  advance(90)
  expect(calls).toBe(stopped)
  expect(world.pinBody(1, true)).toBe(true)
  advance(2)
  expect(world.pinBody(1, false)).toBe(true)
  advance(2)
  expect(calls).toBe(stopped + 2)
  world.setBehaviorInputTags({ Run: false, Feed: false, Hold: false })
  run.step()
  expect(world.frame().count).toBe(0)
  expect(world.behaviorTagWrites()).toMatchObject({ Done: 1, Present: true })
  run.step()
  const rate = world.behaviorTagWrites().Rate as number
  expect(world.behaviorTagWrites().Present).toBe(false)
  advance(30)
  expect(world.behaviorTagWrites().Rate).toBeLessThan(rate)
  world.usePart('feed')
  world.setBehaviorInputTags({ Run: false, Feed: true, Hold: true })
  advance(30)
  expect(world.frame().count).toBe(0)
  world.usePart('feed')
  run.step()
  expect(world.frame().ids).toEqual(Uint32Array.of(2))
  expect(world.behaviorTagWrites()).toMatchObject({ Present: true, Created: 2 })
  advance(10)
  world.setBehaviorInputTags({ Run: true, Feed: false, Hold: true })
  run.step()
  expect(world.frame().positions[0]).toBeGreaterThan(0.5)
  run.dispose()
})

it('starts an interlocked feed one step after its conveyor wakes', () => {
  const p = line()
  Object.assign(p.spawners[0]!, { runTag: 'Feed', conveyor: 'deck' })
  const create = beltEngine(p, hz => new GuidedSolver(guidedLayout(p), hz))
  const run = create({ version: SCENE_VERSION, parts: [] }, { hz: 60 })
  run.world.setBehaviorDrivenTags(['Run', 'Feed'])
  run.world.setBehaviorInputTags({ Run: false, Feed: true })
  for (let i = 0; i < 60; i++) run.step()
  run.world.setBehaviorInputTags({ Run: true, Feed: true })
  run.step()
  expect(run.world.frame().count).toBe(0)
  run.step()
  expect(run.world.frame().count).toBe(1)
  run.dispose()
})

it('honours the order of a release, two eyes and an outlet on the same step', () => {
  const p = line()
  const eye = p.eyes[0]!
  eye.x = 0.5
  p.eyes.push({ ...eye, id: 'after', tag: 'After', precedingSinks: 1 })
  const sink = outlet()
  p.sinks.push(sink)
  for (const before of [0, 1]) {
    sink.precedingFeeds = before
    const create = beltEngine(p, hz => new GuidedSolver(guidedLayout(p), hz))
    const run = create({ version: SCENE_VERSION, parts: [] }, { hz: 60 })
    run.step()
    const { world } = run
    expect(world.behaviorTagWrites()).toEqual({ Done: before, Rate: 3600 * before, Cycle: 0, Present: true, After: !before })
    expect(world.frame().count).toBe(1 - before)
    run.step()
    expect(world.behaviorTagWrites()).toMatchObject({ Done: 1, Cycle: (1 - before) / 60, After: false })
    expect(world.frame().count).toBe(0)
    expect(world.measurements()).toMatchObject({ spawnedTotal: 1, completedTotal: 1, liveCount: 0 })
    run.dispose()
  }
})

it('filters outlet candidates without losing rotated zones, gate changes or simultaneous exits', () => {
  const p = line()
  p.spawners[0]!.periodSec = 1
  p.belts.push({ ...p.belts[0]!, id: 'other', z: 2 })
  p.spawners.push({ ...p.spawners[0]!, id: 'far', z: 2 })
  const first = outlet()
  Object.assign(first.zone, { cx: 2, cz: 1, hx: 1.1, hz: 0.12, cos: 0, sin: 1 })
  const second = outlet()
  Object.assign(second.zone, { cx: 3, cz: 1, hz: 1.2 })
  second.id = 'next'
  Object.assign(second.op, { count: 'Next', rate: '', cycle: '', tag: '' })
  p.sinks.push(first, second)
  const layout = guidedLayout(p)
  class FullScan extends GuidedSolver {
    override get outletRows() { return undefined }
  }
  function start(ctor: typeof GuidedSolver) {
    const create = beltEngine(p, hz => new ctor(layout, hz))
    return create({ version: SCENE_VERSION, parts: [] }, { hz: 60 })
  }
  const filtered = start(GuidedSolver), reference = start(FullScan)
  for (let tick = 0; tick < 420; tick++) {
    for (const engine of [filtered, reference]) {
      engine.world.setBehaviorInputTags({ Hold: tick < 120 })
      engine.step()
    }
    expect(filtered.world.stateHash()).toBe(reference.world.stateHash())
  }
  const outputs = filtered.world.behaviorTagWrites()
  expect(outputs.Next).toBe(2)
  expect(outputs.Done).toBeGreaterThan(2)
  expect(filtered.world.measurements()).toEqual(reference.world.measurements())
  filtered.dispose()
  reference.dispose()
})

it('recasts through a departing box and keeps an unrelated pin on its cargo id', () => {
  const p = line()
  p.belts.push({ ...p.belts[0]!, id: 'far', z: 2 })
  p.spawners.push({ ...p.spawners[0]!, id: 'other', z: 2, color: [0.25, 0.5, 1] })
  const eye = p.eyes[0]!
  Object.assign(eye, { x: 0.5, z: -1, range: 4, precedingFeeds: 2 })
  p.eyes.push({ ...eye, id: 'after', tag: 'After', precedingSinks: 1 })
  eye.tag = 'Code'
  eye.measurement = { kind: 'color', colors: [0xffffff, 0x4080ff], tolerance: 1,
    beam: eye.beam, lamp: eye.lamp!, range: eye.range, tag: eye.tag }
  const sink = outlet()
  sink.op.only = 'other-product'
  p.sinks.push(sink)
  const create = beltEngine(p, hz => new GuidedSolver(guidedLayout(p), hz))
  const run = create({ version: SCENE_VERSION, parts: [] }, { hz: 60 })
  const { world } = run
  const reader = run.world.bindMotion({ lamps: [], beams: p.eyes.map(e => ({ partId: e.id, name: 'lens' })), links: [] })
  world.setBehaviorInputTags({ Hold: true })
  run.step()
  expect(world.frame().count).toBe(2)
  expect(world.behaviorTagWrites().Code).toBe(1)
  expect(world.pinBody(2, true)).toBe(true)
  const held = world.frame().positions[3]
  world.setBehaviorInputTags({ Hold: false })
  run.step()
  const sample = reader.read()
  expect(sample.ids).toEqual(Uint32Array.of(2))
  expect(sample.colors).toEqual(Float32Array.of(0.25, 0.5, 1))
  expect(sample.distances[0]).toBeCloseTo(0.8)
  expect(sample.distances[1]).toBeCloseTo(2.8)
  expect(world.behaviorTagWrites()).toMatchObject({ Done: 0, After: true })
  expect(world.measurements().completedTotal).toBe(1)
  for (let i = 0; i < 15; i++) run.step()
  expect(world.behaviorTagWrites().Code).toBe(2)
  expect(world.frame().positions[0]).toBe(held)
  expect(world.pinBody(1, false)).toBe(false)
  expect(world.pinBody(2, false)).toBe(true)
  for (let i = 0; i < 120; i++) run.step()
  expect(world.frame().ids).toEqual(Uint32Array.of(2, 4))
  expect(world.frame().positions[0]).toBeGreaterThan(held!)
  expect(world.cargoContacts().get(4)).toEqual(['far'])
  run.dispose()
})

it('brakes and returns the same case on a reversed live command', () => {
  const p = line()
  p.belts[0]!.drive.setpoint = 'Speed'
  const create = beltEngine(p, hz => new GuidedSolver(guidedLayout(p), hz))
  const run = create({ version: SCENE_VERSION, parts: [] }, { hz: 60 })
  run.world.setBehaviorInputTags({ Speed: 1 })
  for (let i = 0; i < 45; i++) run.step()
  const start = run.world.frame()
  const forward = start.positions[0]!
  const acceleration = p.belts[0]!.friction * 9.81
  const toSpeed = 1 / acceleration
  const tick = 1 / 60
  // Starting from rest costs half the pickup interval at 1 m/s.
  const expectedX = p.spawners[0]!.x + 0.75 - toSpeed / 2
  expect(Math.abs(forward - expectedX)).toBeLessThan(tick)
  run.world.setBehaviorInputTags({ Speed: -1 })
  for (let step = 1; step <= 60; step++) {
    run.step()
    const expectedV = Math.max(-1, 1 - acceleration * step * tick)
    expect(run.world.cargoVelocities().velocities[0], `step ${step}`).toBeCloseTo(expectedV, 5)
  }
  const reverse = run.world.frame()
  expect(reverse.ids).toEqual(Uint32Array.of(1))
  // The +1 to -1 m/s ramp has zero net travel. The remaining time is at -1 m/s.
  expect(Math.abs(reverse.positions[0]! - (expectedX - (1 - 2 * toSpeed)))).toBeLessThan(tick)
  expect(start.conveyorMotion!.deck!.travel).toBe(0)
  expect(reverse.conveyorMotion!.deck).toEqual({ time: .75, travel: .75, distance: .75, reverse: true })
  expect(run.world.cargoVelocities().velocities[0]).toBeCloseTo(-1)
  run.dispose()
})

it('uses the finite floor and stops before reporting a case past a wall', () => {
  const p = line()
  p.groundHalf = 8
  expect(() => guidedLayout(p)).toThrow(/floor/)
  p.groundHalf = 30
  const wall = { ...p.belts[0]!, id: 'wall', x: 9, hx: 0.1, hz: 10 }
  p.solids.push(wall)
  expect(() => guidedLayout(p)).toThrow(/wall/)
  wall.x = 10.3
  const solver = new GuidedSolver(guidedLayout(p), 60)
  const speed = Float64Array.of(1)
  solver.spawn(0, 0)
  for (let i = 0; i < 9 * 60; i++) solver.step(speed)
  expect(() => {
    for (let i = 0; i < 120; i++) solver.step(speed)
  }).toThrow(/cargo 1 from feed reached a building/)
})

it('restores both lanes when a later slot crosses a wall during a handoff step', () => {
  const p = line()
  p.belts.push({ ...p.belts[0]!, id: 'deck2', z: 2 })
  p.spawners.push({ ...p.spawners[0]!, id: 'feed2', z: 2 })
  p.solids.push({ ...p.belts[0]!, id: 'wall', x: 10.3, hx: 0.1, hz: 10 })
  const wasm = guidedKernel()
  let edits = 0
  const solver = new GuidedSolver(guidedLayout(p), 60, {
    ...wasm, guided_edit(...args) {
      edits++
      return wasm.guided_edit(...args)
    },
  }, true)
  solver.spawnMany([{ feed: 0 }, { feed: 1 }], 0)
  expect(edits).toBe(1)
  solver.sample()
  const speeds = Float64Array.of(0.25, 1)
  for (let step = 0; step < 700; step++) {
    const positions = solver.positions.slice(), quats = solver.quats.slice()
    const velocities = solver.velocities()
    if (solver.step(speeds) !== null) continue
    expect(positions[0]).toBeLessThan(4)
    expect(positions[3]).toBeGreaterThan(9)
    expect(solver.positions).toEqual(positions)
    expect(solver.quats).toEqual(quats)
    expect(solver.velocities()).toEqual(velocities)
    return
  }
  throw Error('Expected a handoff at the wall')
})

it('wakes settled cases when the drive restarts or a pin releases', () => {
  const p = line()
  const feed = p.spawners[0]!
  feed.x = 9.75
  feed.y = 1.6
  const solver = new GuidedSolver(guidedLayout(p), 60)
  const speed = Float64Array.of(0)
  solver.spawn(0, 0)
  expect(solver.pin(0, true)).toBe(true)
  for (let i = 0; i < 60; i++) solver.step(speed)
  expect(solver.positions[1]).toBeCloseTo(feed.y)
  expect(solver.pin(0, false)).toBe(true)
  for (let i = 0; i < 90; i++) solver.step(speed)
  const before = solver.positions.slice()
  expect(before[1]).toBeCloseTo(1.25, 2)
  for (let i = 0; i < 60; i++) solver.step(speed)
  expect(solver.positions).toEqual(before)
  speed[0] = 1
  for (let i = 0; i < 30; i++) solver.step(speed)
  expect(solver.positions[0]).toBeGreaterThan(10)
})

it('grows the case and contact buffers without losing earlier rows or pin state', () => {
  const p = line()
  const n = 180
  Object.assign(p.belts[0]!, { x: n / 2, hx: n / 2 })
  const kernel = guidedKernel()
  const initial = kernel.memory.buffer.byteLength
  const solver = new GuidedSolver(guidedLayout(p), 60, kernel)
  const speed = Float64Array.of(1)
  for (let i = 0; i < n; i++) {
    solver.spawn(0, i)
    for (let j = 0; j < (i === n - 1 ? 30 : 37); j++) solver.step(speed)
  }
  const stopped = solver.positions[0]
  solver.pin(0, true)
  // The last release is early. The turn to contact solving needs more
  // memory than the whole guided queue, even though no case was removed.
  expect(kernel.memory.buffer.byteLength).toBe(initial)
  solver.spawn(0, n)
  for (let i = 0; i < 10; i++) solver.step(speed)
  expect(solver.positions[0]).toBe(stopped)
  expect(kernel.memory.buffer.byteLength).toBeGreaterThan(initial)
  expect(solver.positions.length).toBe(3 * (n + 1))
  expect(solver.quats.length).toBe(4 * (n + 1))
  expect(solver.positions.every(Number.isFinite)).toBe(true)
  expect(solver.quats.every(Number.isFinite)).toBe(true)
  expect(solver.pin(0, false)).toBe(true)
})

it('crosses two joints in travel order and respects each drive including a reversed installation', () => {
  const p = line()
  const first = p.belts[0]!
  p.belts.unshift({ ...first, x: 25, id: 'end' },
    { ...first, x: 15, id: 'middle', yaw: Math.PI, drive: { ...first.drive, authored: -1 } })
  const solver = new GuidedSolver(guidedLayout(p), 60)
  const speed = Float64Array.of(0, -2, 1)
  solver.spawn(0, 0)
  const sequence: number[] = []
  let middleX = 0
  for (let step = 1; step <= 18 * 60; step++) {
    solver.step(speed)
    const deck = solver.deck(0)
    if (deck !== sequence.at(-1)) sequence.push(deck)
    // The reversed middle belt carries the case in world +X at 2 m/s.
    if (step === 11 * 60) {
      expect(deck).toBe(1)
      middleX = solver.positions[0]!
    }
    if (step === 12 * 60) {
      expect(deck).toBe(1)
      expect(solver.positions[0]! - middleX).toBeCloseTo(2, 3)
    }
  }
  expect(sequence).toEqual([2, 1, 0])
  const stopped = solver.positions[0]!
  expect(stopped).toBeGreaterThan(20)
  expect(stopped).toBeLessThan(20.6)
  speed[0] = 1
  for (let i = 0; i < 60; i++) solver.step(speed)
  expect(solver.positions[0]).toBeGreaterThan(stopped + 0.8)
  speed.set([-1, 1, -1])
  const returning: number[] = []
  for (let i = 0; i < 15 * 60; i++) {
    solver.step(speed)
    const deck = solver.deck(0)
    if (deck !== returning.at(-1)) returning.push(deck)
  }
  expect(returning).toEqual([0, 1, 2])
  expect(solver.positions[0]).toBeLessThan(8)
})

it('keeps junctions in their own lane regardless of the order of the feeds', () => {
  const p = line()
  const first = p.belts[0]!
  p.spawners.unshift({ ...p.spawners[0]!, id: 'feed2', z: 2 })
  p.belts.push({ ...first, id: 'middle', x: 15 }, { ...first, id: 'parallel', z: 2 })
  const solver = new GuidedSolver(guidedLayout(p), 60)
  solver.spawn(0, 0)
  solver.spawn(1, 1)
  const speeds = Float64Array.of(1, 2, 0.25)
  for (let i = 0; i < 12 * 60; i++) solver.step(speeds)
  expect(solver.deck(0)).toBe(2)
  expect(solver.deck(1)).toBe(1)
  expect(solver.positions[0]).toBeCloseTo(3.5, 1)
  expect(solver.positions[3]).toBeGreaterThan(14)
})

it('rejects gaps, steps, opposing drives and a box spanning three belts', () => {
  const p = line()
  const a = p.belts[0]!
  const b = { ...a, id: 'second', x: 15.01 }
  p.belts.push(b)
  expect(() => guidedLayout(p)).toThrow(/adjoining/)
  b.x = 15
  b.y += 0.01
  expect(() => guidedLayout(p)).toThrow(/level/)
  b.y = a.y
  b.yaw = Math.PI
  expect(() => guidedLayout(p)).toThrow(/same way/)
  Object.assign(b, { yaw: 0, hx: 0.2, x: 10.2 })
  p.belts.push({ ...a, x: 15.4, id: 'third' })
  expect(() => guidedLayout(p)).toThrow(/two belts/)
})

it('rejects crossings, misaligned feeds, tilted footprints and guards in the cargo path', () => {
  const p = line()
  p.belts.push({ ...p.belts[0]!, id: 'cross', yaw: Math.PI / 2 })
  p.spawners.push({ ...p.spawners[0]!, id: 'other' })
  expect(() => guidedLayout(p)).toThrow(/parallel/)
  p.belts[1]!.yaw = 0
  expect(() => guidedLayout(p)).toThrow(/separate/)
  p.belts.pop()
  p.spawners.pop()
  const feed = p.spawners[0]!
  feed.yaw = 0.25
  expect(() => guidedLayout(p)).toThrow(/align/)
  feed.yaw = 0
  feed.z = 2
  expect(() => guidedLayout(p)).toThrow(/under/)
  feed.z = 0
  p.solids.push({ ...p.belts[0]!, hz: 0.05, z: -0.24 })
  expect(() => guidedLayout(p)).toThrow(/guard/)
})

it('keeps the requested line pose while verifying later steps and restoring a previous checkpoint', () => {
  const spec = line()
  const create = beltEngine(spec, hz => new GuidedSolver(guidedLayout(spec), hz))
  const run = create({ version: SCENE_VERSION, parts: [] }, { hz: 60, recordInputs: true })
  run.input({ type: 'setDrivenTags', tags: ['Run'] })
  run.input({ type: 'runProgram', runs: [{ source: 'PROGRAM Main VAR_OUTPUT Run : BOOL; END_VAR Run := TRUE; END_PROGRAM', controller: null }] })
  for (let i = 0; i < 90; i++) run.step()
  const x = run.world.frame().positions[0]!
  for (let i = 0; i < 94; i++) run.step()
  expect(run.world.frame().positions[0]).toBeGreaterThan(x)
  const log = run.readRun()!
  run.dispose()
  let starts = 0
  const cursor = new ReplayCursor(log, (scene, settings) => {
    starts++
    return create(scene, settings)
  })
  try {
    const frame = cursor.seek(1.5).frame!
    expect(frame.positions[0]).toBe(x)
    expect(cursor.seek(2.5).frame?.positions[0]).toBeGreaterThan(x)
    expect(cursor.seek(1.5).frame?.positions).toEqual(frame.positions)
    expect(frame.positions[0]).toBe(x)
    expect(starts).toBe(1)
  } finally { cursor.dispose() }
})

it('copies a running line at a PLC edit and replays both branches including later exits and encoder pulses', () => {
  const spec = line()
  const drive = spec.belts[0]!.drive
  Object.assign(drive, { accelTime: 1.6, decelTime: 0.7, velocity: 'Speed', running: 'Moving',
    encoder: { encoderKey: 'Travel', pulseKey: 'Pulse', pitch: 0.15 } })
  spec.spawners[0]!.countTag = 'Created'
  spec.spawners[0]!.periodSec = 1.2
  const sink = outlet()
  sink.zone.cx = 4.2
  spec.sinks.push(sink)
  const create = beltEngine(spec, hz => new GuidedSolver(guidedLayout(spec), hz))
  const fresh = () => create({ version: SCENE_VERSION, parts: [] }, { hz: 60, recordInputs: true })
  const source = `PROGRAM Counter
VAR_INPUT Present : BOOL; Pulse : BOOL; END_VAR
VAR_OUTPUT Run : BOOL; Counts : DINT; END_VAR
VAR Waited : TON; END_VAR
Waited(IN := Present, PT := T#200ms);
Run := TRUE;
IF Pulse OR Waited.Q THEN Counts := Counts + 1; END_IF;
END_PROGRAM`
  const edit = source.replace('+ 1', '+ 3')
  const run = fresh()
  run.input({ type: 'setDrivenTags', tags: ['Run'] })
  run.input({ type: 'runProgram', runs: [{ source, controller: null, periodSec: 0.023 }] })
  const tick = (r: typeof run, n: number) => { for (let i = 0; i < n; i++) r.step() }
  tick(run, 31)
  const before = run.readRun()
  expect(() => run.input({ type: 'usePart', partId: 'missing' })).toThrow(/interaction/)
  expect(() => run.input({ type: 'setTags', tags: {} })).toThrow(/Unsupported world input/)
  expect(run.readRun()).toEqual(before)
  const partial = saveProjectRun(run, create)
  expect(partial.method).toBe('copy')
  const start = run.world.behaviorTagWrites()
  const signals = run.world.behaviorSignals()!
  const travel = signals.bind(['Travel'])[0]!
  expect(signals.read(travel)).toBe(start.Travel)
  tick(run, 40)
  const ramp = partial.restore()
  tick(ramp, 40)
  expect(ramp.readRun()).toEqual(run.readRun())
  expect(ramp.world.frame().conveyorMotion).toEqual(run.world.frame().conveyorMotion)
  expect(ramp.controller!.stateHash()).toBe(run.controller!.stateHash())
  ramp.dispose()
  expect(start.Travel).toBeLessThan(signals.read(travel) as number)
  tick(run, 319)
  expect(run.world.measurements().completedTotal).toBeGreaterThan(0)
  expect(run.applyProgram(edit)).toBe(true)
  const pause = saveProjectRun(run, create)
  expect(pause.method).toBe('copy')
  const mark = run.readRun()!
  expect(mark.physics).toBe('guided')
  expect(clipRunLog(mark, 60).physics).toBe('guided')
  const checks = (r: typeof run) => [r.controller!.perf.scans, r.controller!.stateHash(), r.world.stateHash(),
    r.world.measurements(), r.world.behaviorTagWrites(), r.world.flowFactsOf()]
  const saved = checks(run)
  tick(run, 197)
  const expected = checks(run)
  const end = run.readRun()
  run.dispose()
  for (const branch of [true, false]) {
    const copy = pause.restore()
    expect(checks(copy)).toEqual(saved)
    expect(copy.readRun()).toEqual(mark)
    if (branch) {
      copy.input({ type: 'usePart', partId: 'feed' })
      expect(copy.applyProgram(edit.replace('Run := TRUE', 'Run := FALSE'))).toBe(true)
    }
    tick(copy, 197)
    if (branch) expect(checks(copy)).not.toEqual(expected)
    else {
      expect(checks(copy)).toEqual(expected)
      expect(copy.readRun()).toEqual(end)
    }
    const replay = fresh()
    const log = copy.readRun()!
    expect(() => replayInto(replay, { ...log, physics: 'rust' })).toThrow(/physics differ/)
    expect(replayInto(replay, log).mismatch).toBeNull()
    expect(checks(replay)).toEqual(checks(copy))
    replay.dispose()
    copy.dispose()
  }
})
