import initContacts from '../../src/sim/contactModule'
import { expect, it } from 'vitest'
import { BUILDING_SECTION_SIZE, BUILDING_WALL_THICKNESS, toSimRate } from '../../src/core/types'
import { defaultBuilding } from '../../src/core/scene/scene'
import { bundledPackagesFromData } from '../../src/editor/parts/bundledPackageData'
import { projectSpec } from '../../src/sim/beltProject'
import { CargoWireDecoder, CargoWireEncoder } from '../../src/sim/cargoWire'
import { SimulationEngine } from '../../src/sim/engine'
import { factoryPlan } from '../../src/sim/factoryPhysics'
import { FrameWireDecoder, FrameWireEncoder } from '../../src/sim/frameWire'
import { saveProjectRun } from '../../src/sim/projectCheckpoint'
import { projectPhysics } from '../../src/sim/projectPhysics'
import { startProject } from '../../src/sim/projectRuntime'
import { runProjectTestWithEngine } from '../../src/sim/projectTestRunner'
import { replayRecording } from '../../src/sim/replayRecording'
import { loadProject } from '../bench-sim/loadProject'

const catalog = bundledPackagesFromData()
const project = await loadProject('examples/projects/jam-detect', catalog)
const hz = toSimRate(project.simHz)
const contacts = await initContacts()
const compile = await projectPhysics(async () => contacts)

function line() {
  const assembly = structuredClone(project)
  const sink = catalog.find(p => p.id === 'oip.despawner')!
  assembly.packages!.push(sink)
  const { parts } = assembly.scene
  Object.assign(parts.find(p => p.id === 'belt')!.params, {
    runningTag: 'Moving', encoderTag: 'Travel', pulseTag: 'Pulse', accelTime: 0, decelTime: 0,
  })
  Object.assign(parts.find(p => p.id === 'infeed')!.params, { countTag: 'Released' })
  parts.push({ id: 'out', type: 'part', packageId: sink.id, position: [3.3, 0.8, 0], rotationY: 0,
    params: { length: 0.58, height: 1, width: 1.2, countTag: 'Done', cycleTag: 'Mean', rateTag: 'Rate', blockTag: 'Hold' } })
  return assembly
}

function create(p = line()) {
  const physicsPlan = factoryPlan(p)
  expect(physicsPlan).toBeDefined()
  return new SimulationEngine(contacts, { ...p.scene, packages: p.packages }, { hz, physicsPlan, recordInputs: true, recordTags: true })
}

it('keeps device scans and rig statistics on idle lines with no feed or boxes', async () => {
  for (const removed of [['infeed'], ['infeed', 'belt'], ['infeed', 'belt', 'blade', 'eye', 'out']]) {
    const p = stoppedLine()
    p.scene.parts = p.scene.parts.filter(part => !removed.includes(part.id))
    const run = create(p)
    const reference = new SimulationEngine(contacts, { ...p.scene, packages: p.packages }, { hz })
    try {
      for (const engine of [run, reference]) {
        if (!removed.includes('blade')) engine.input({ type: 'usePart', partId: 'blade' })
        for (let i = 0; i < hz; i++) engine.step()
      }
      const { behaviorCount, rigCount } = reference.world.bodyStats()
      expect(run.world.bodyStats()).toMatchObject({ behaviorCount, rigCount, rustSteps: hz, bodies: 0 })
      expect(run.world.behaviorTagWrites()).toEqual(reference.world.behaviorTagWrites())
      expect(run.world.frame().joints).toEqual(reference.world.frame().joints)
      expect(await replayRecording(run.readRun()!, async () => contacts)).toMatchObject({ verified: true })
    } finally {
      run.dispose()
      reference.dispose()
    }
  }
})

it('compiles a spare inclined line without assigning cargo to it', () => {
  const p = stoppedLine()
  const belt = structuredClone(p.scene.parts.find(part => part.id === 'belt')!)
  belt.id = 'spare'
  belt.position[2] = 4
  Object.assign(belt.params, { segments: [[3, 5]], encoderTag: '', runningTag: '', pulseTag: '', speed: 2 })
  p.scene.parts.push(belt)
  p.scene.parts.find(part => part.id === 'blade')!.position[2] = 3.8
  const run = create(p)
  try {
    for (let i = 0; i < hz * 5; i++) run.step()
    expect(run.world.bodyStats().rustSteps).toBe(5 * hz)
    expect(run.world.measurements().completedTotal).toBe(2)
    expect(run.world.frame().conveyorSpeeds!.spare).toBe(2)
  } finally { run.dispose() }
})

it('bounds fixed equipment, instrument housings and opt-out solids around an active lane', () => {
  const p = line()
  const fixtures = ['guard-rail', 'fence', 'platform', 'stairs', 'rack', 'shape', 'bollards']
  for (const [i, id] of fixtures.entries()) {
    const pkg = catalog.find(x => x.id === 'oip.' + id)!
    p.packages!.push(pkg)
    p.scene.parts.push({ id, type: 'part', packageId: pkg.id,
      position: [0, 0, 8 * (i + 1)], rotationY: Math.PI / 2, params: {} })
  }
  const { solids } = projectSpec(p)
  for (const id of ['eye', 'fence', 'guard-rail', 'platform', 'rack', 'stairs', 'shape'])
    expect(solids.some(s => s.id === id), id).toBe(true)
  const run = create(p)
  try {
    for (let i = 0; i < hz * 5; i++) run.step()
    expect(run.world.bodyStats().rustSteps).toBe(5 * hz)
    expect(run.world.measurements().completedTotal).toBe(2)
  } finally { run.dispose() }
  const shape = p.scene.parts.find(part => part.id === 'shape')!
  shape.position = [2, 0.8, 0]
  expect(factoryPlan(p)).toBeUndefined()
  Object.assign(shape.params, { solid: false })
  expect(factoryPlan(p)).toBeDefined()
  p.scene.parts.find(part => part.id === 'eye')!.position[2] = 0
  expect(factoryPlan(p)).toBeUndefined()
})

function operatorLine() {
  const p = line()
  for (const id of ['oip.push-button', 'oip.stack-light']) p.packages!.push(catalog.find(pkg => pkg.id === id)!)
  p.scene.parts.push(
    { id: 'button', type: 'part', packageId: 'oip.push-button', position: [1, 1, 2], rotationY: Math.PI,
      params: { tag: 'Pressed', lampSource: 'tag', lampTag: 'Lit' } },
    { id: 'stop', type: 'part', packageId: 'oip.push-button', position: [1.2, 1, 2], rotationY: 0,
      params: { tag: 'Healthy', emergencyStop: true } },
    { id: 'tower', type: 'part', packageId: 'oip.stack-light', position: [2, 1, 2], rotationY: 0,
      params: { tag: 'Pattern', segments: 4, value: 1 } },
  )
  return p
}

it('retains live control scripts through a handoff, including a pending click and a releasing button', async () => {
  const p = operatorLine()
  const run = create(p)
  const reference = new SimulationEngine(contacts, { ...p.scene, packages: p.packages }, { hz })
  const requests = { links: [{ partId: 'button', link: 'cap' }, { partId: 'stop', link: 'cap' }], beams: [],
    lamps: [{ partId: 'tower', name: 'seg3' }, { partId: 'button', name: 'cap' }] }
  const m = run.world.bindMotion(requests), r = reference.world.bindMotion(requests)
  const encoder = new FrameWireEncoder(), decoder = new FrameWireDecoder()
  try {
    for (let i = 0; i < 2 * hz; i++) {
      for (const engine of [run, reference]) {
        if (i === 1 || i === 26) engine.input({ type: 'usePart', partId: 'stop' })
        if (i === 3 || i === 31) engine.input({ type: 'usePart', partId: 'button' })
        if (i === 4 || i === 31) engine.input({ type: 'usePart', partId: 'tower' })
        if (i === 12 || i === 24) engine.input({ type: 'setDrivenTags', tags: i === 12 ? ['Pattern', 'Lit'] : [] })
        if (i === 12) engine.input({ type: 'setTags', tags: { Pattern: 5, Lit: true } })
        if (i === 20) engine.input({ type: 'setTags', tags: { Pattern: 2, Lit: false } })
        if (i === 31) engine.input({ type: 'setPilotBody', position: [5, 0, 2] })
        engine.step()
      }
      const a = run.world.frame(), b = reference.world.frame()
      expect(a.tags!.button).toEqual(b.tags!.button)
      expect(a.tags!.stop).toEqual(b.tags!.stop)
      expect(a.subPoses).toEqual(b.subPoses)
      expect(a.lamps!.tower).toEqual(b.lamps!.tower)
      expect(a.lamps!.button).toEqual(b.lamps!.button)
      expect(a.values!.tower).toEqual(b.values!.tower)
      const current = m.read(), original = r.read()
      expect(current.linkPoses).toEqual(original.linkPoses)
      expect(current.lamps).toEqual(original.lamps)
      const update = run.world.publicationFrame(false, encoder)
      decoder.accept(structuredClone(update.records))
      const received = decoder.records
      expect(received.subPoses).toEqual(a.subPoses)
      expect(received.lamps!.tower).toEqual(a.lamps!.tower)
    }
    expect(run.world.bodyStats().rustSteps).toBe(31)
    expect(await replayRecording(run.readRun()!, async () => contacts)).toMatchObject({ verified: true })
  } finally {
    run.dispose()
    reference.dispose()
  }
})

it('runs normal saved tests and cargo probes without requiring a frame observer', () => {
  const make = compile(project)
  for (const spec of project.tests!) {
    const result = runProjectTestWithEngine(make, project, spec)
    expect(result.ok).toBe(true)
  }
})

it('publishes retained, shared and transferable frames while the solver owns the live poses', () => {
  const run = create()
  const { world } = run
  const records = new FrameWireEncoder(), wire = new CargoWireEncoder(), decoder = new CargoWireDecoder()
  const publish = () => decoder.accept(wire.encode(world.publicationFrame(true, records).frame, true))
  try {
    for (let i = 0; i < hz; i++) run.step()
    const first = world.frame()
    expect(first.count).toBe(1)
    expect(first.displays?.infeed).toMatchObject({ spawned: 1 })
    expect(first.values?.belt).toMatchObject({ speed: 1 })
    const x = first.positions[0]!
    const a = publish()
    expect(a.positions.buffer).toBeInstanceOf(SharedArrayBuffer)
    expect(a.positions[0]).toBe(x)
    run.step()
    const b = publish()
    expect(b.ids).toBe(a.ids)
    expect(b.quats).toBe(a.quats)
    expect(b.positions[0]).toBeGreaterThan(x)
    const f = world.publicationFrame(false, records).frame
    const raw = structuredClone(f, { transfer: [f.ids.buffer as ArrayBuffer] })
    expect(f.positions.byteLength).toBe(0)
    expect(raw.positions).toEqual(b.positions)
    expect(raw.caps).toEqual(a.caps)
    for (let i = 0; i < 5 * hz; i++) run.step()
    expect(world.bodyStats().rustSteps).toBe(6 * hz + 1)
    expect(world.frame().ids[0]).toBeGreaterThan(1)
    expect(first.positions[0]).toBe(x)
    expect(first.ids[0]).toBe(1)
    expect(a.positions[0]).toBe(x)
  } finally { run.dispose() }
})

it('publishes outlet rates without resending all display rows or changing retained frames', () => {
  const run = create(), encoder = new FrameWireEncoder(), decoder = new FrameWireDecoder()
  const next = () => {
    const msg = structuredClone(run.world.publicationFrame(false, encoder).records)
    decoder.accept(msg)
    expect(decoder.records.displays).toEqual(run.world.frame().displays)
    return msg
  }
  try {
    for (let i = 0; i < 4 * hz; i++) run.step()
    next()
    const first = decoder.records.displays!.out!
    const saved = { ...first }
    expect(first.count).toBeGreaterThan(0)
    run.step()
    const delta = next()
    expect(delta.outletTime).toBe((4 * hz + 1) / hz)
    expect(delta.displays).toBeUndefined()
    expect(delta.recordPatches?.displays?.set?.out).toBeUndefined()
    expect(decoder.records.displays!.out!.rate).toBeLessThan(first.rate)
    expect(first).toEqual(saved)
    encoder.reset()
    next()
    run.input({ type: 'setPilotBody', position: [4, 0, -3] })
    run.step()
    expect(next().outletTime).toBeUndefined()
  } finally { run.dispose() }
})

it('carries ids, feed clocks, held cases, sink totals and travel through an edit after removals', () => {
  const run = create()
  const { world } = run
  const reader = world.bindMotion({ links: [], lamps: [], beams: [] })
  try {
    for (let i = 0; i < 7 * hz; i++) run.step()
    const before = world.frame(), m = world.measurements(), tags = world.behaviorTagWrites()
    expect(before.ids[0]).toBeGreaterThan(1)
    expect(tags.Done).toBe(m.completedTotal)
    const id = before.ids[0]!
    expect(world.pinBody(id, true)).toBe(true)
    run.step()
    const sample = reader.read()
    const pending = world.behaviorTagWrites()
    run.input({ type: 'usePart', partId: 'infeed' })
    const scene = structuredClone(run.readRun()!.scene)
    scene.parts.find(p => p.id === 'eye')!.position[0] -= 0.1
    run.input({ type: 'update', scene })
    expect(world.measurements().completedTotal).toBe(m.completedTotal)
    expect(world.frame().positions).toEqual(sample.positions)
    expect(reader.read().ids).toEqual(sample.ids)
    // The moved beam gets its first reading at its new position next tick.
    expect(world.behaviorTagWrites()).toEqual({ ...pending, Eye: undefined })
    expect(world.pinBody(id, true)).toBe(false)
    expect(world.pinBody(id, false)).toBe(true)
    run.step()
    expect(world.behaviorTagWrites().Eye).toEqual(expect.any(Boolean))
    for (let i = 1; i < 3 * hz; i++) run.step()
    expect(world.bodyStats().rustSteps).toBe(7 * hz + 1)
    expect(world.measurements().spawnedTotal).toBe(m.spawnedTotal)
    expect(world.behaviorTagWrites().Travel).toBeGreaterThan(Number(tags.Travel))
    expect(world.behaviorTagWrites().Done).toBeGreaterThan(m.completedTotal)
    run.input({ type: 'usePart', partId: 'infeed' })
    for (let i = 0; i < hz * 2; i++) run.step()
    expect(world.frame().ids[0]).toBeGreaterThan(m.spawnedTotal)
  } finally { run.dispose() }
})

it('branches before an interaction and replays each input prefix through normal Play', async () => {
  const assembly = line()
  const make = compile(assembly)
  const run = startProject(make, assembly, true)
  try {
    run.input({ type: 'forceTag', name: 'Start', value: true })
    for (let i = 0; i < 6 * hz; i++) run.step()
    const point = saveProjectRun(run, make)
    expect(point.method).toBe('copy')
    for (const interact of [false, true]) {
      const branch = point.restore()
      try {
        expect(branch.physics).toBe('industrial')
        if (interact) {
          const id = branch.world.frame().ids[0]!
          branch.input({ type: 'grabBody', bodyId: id })
          branch.input({ type: 'releaseBody', bodyId: id })
        }
        for (let i = 0; i < 3 * hz; i++) branch.step()
        expect(await replayRecording(branch.readRun()!, async () => contacts)).toMatchObject({ physics: 'industrial', verified: true })
      } finally { branch.dispose() }
    }
  } finally { run.dispose() }
})

it('brakes, reverses and restarts the drive with the same PLC feedback and supported motion as Contacts', async () => {
  const p = line()
  Object.assign(p.scene.parts.find(part => part.id === 'belt')!.params, { speedTag: 'Demand', accelTime: 0.08, decelTime: 0.08 })
  const run = create(p)
  const reference = new SimulationEngine(contacts, { ...p.scene, packages: p.packages }, { hz })
  try {
    for (const engine of [run, reference]) engine.input({ type: 'setDrivenTags', tags: ['Demand', 'Infeed'] })
    let max = 0
    for (let i = 0; i < 3 * hz; i++) {
      for (const engine of [run, reference]) {
        if (i === 0 || i === hz || i === 2 * hz) {
          engine.input({ type: 'setTags', tags: { Demand: i === hz ? -0.65 : 1, Infeed: i === 0 } })
        }
        engine.step()
      }
      const a = run.world.frame(), b = reference.world.frame()
      expect(a.ids).toEqual(b.ids)
      expect(a.tags!.belt).toEqual(b.tags!.belt)
      expect(a.conveyorSpeeds).toEqual(b.conveyorSpeeds)
      if (i > hz / 2) max = Math.max(max, Math.abs(a.positions[0]! - b.positions[0]!))
      if (i === 2 * hz - 1) expect(run.world.cargoVelocities().velocities[0]).toBeCloseTo(-0.65)
    }
    expect(max).toBeLessThan(0.025)
    expect(run.world.bodyStats().rustSteps).toBe(3 * hz)
    expect(await replayRecording(run.readRun()!, async () => contacts)).toMatchObject({ verified: true })
  } finally {
    run.dispose()
    reference.dispose()
  }
})

it('reverses under load, then transfers exactly one tick when the returning case reaches a wall', async () => {
  const assembly = line()
  const hall = defaultBuilding('hall')
  hall.position[0] = (hall.params.lengthSections * BUILDING_SECTION_SIZE - BUILDING_WALL_THICKNESS) / 2
  assembly.scene.parts.push(hall)
  Object.assign(assembly.scene.parts.find(p => p.id === 'belt')!.params, { speedTag: 'Demand' })
  const run = create(assembly)
  const { world } = run
  try {
    run.input({ type: 'setDrivenTags', tags: ['Demand'] })
    run.input({ type: 'setTags', tags: { Demand: 1 } })
    for (let i = 0; i < 2 * hz; i++) run.step()
    const count = world.stepCount
    const before = world.frame()
    world.drainTagChanges()
    run.input({ type: 'setTags', tags: { Demand: -1 } })
    run.step()
    expect(world.stepCount).toBe(count + 1)
    expect(world.bodyStats().rustSteps).toBe(count + 1)
    expect(world.behaviorTagWrites().Released).toBe(2)
    expect(world.frame().ids[0]).toBe(before.ids[0])
    expect(Math.abs(world.frame().positions[0]! - before.positions[0]!)).toBeLessThan(0.02)
    for (let i = 1; i < 2 * hz; i++) run.step()
    expect(world.bodyStats().rustSteps).toBeGreaterThan(count + 1)
    expect(world.bodyStats().rustSteps).toBeLessThan(world.stepCount)
    expect(world.stepCount).toBe(4 * hz)
    expect(world.drainTagChanges().filter(c => c.tag === 'Demand')).toEqual([{ t: 2, tag: 'Demand', value: -1 }])
    expect(await replayRecording(run.readRun()!, async () => contacts)).toMatchObject({ physics: 'industrial', verified: true })
  } finally { run.dispose() }
})

it('reports outlet entry and exit, including cargo held by a closed gate', () => {
  const assembly = line(), run = create(assembly)
  const { world } = run
  const zone = { part: 'out', link: projectSpec(assembly).sinks[0]!.zone.name, cargo: 1, logOnly: true }
  const logs: unknown[] = []
  world.setFlowBreakpoints({ kinds: [], stallSeconds: 2, zones: [zone, { ...zone, exit: true }] }, hit => logs.push(hit))
  try {
    run.input({ type: 'setTags', tags: { Hold: true } })
    for (let i = 0; i < 175; i++) run.step()
    expect(logs).toMatchObject([{ kind: 'zone', part: 'out', cargo: 1 }])
    run.input({ type: 'setTags', tags: { Hold: false } })
    run.step()
    run.step()
    expect(logs).toMatchObject([{ kind: 'zone' }, { kind: 'zone', exit: true, cargo: 1 }])
    expect(world.bodyStats().rustSteps).toBe(177)
  } finally { run.dispose() }
})

function incline(angle: number, rollers: boolean) {
  const assembly = line()
  const { parts } = assembly.scene
  const belt = parts.find(p => p.id === 'belt')!
  if (belt.type !== 'part') throw Error('Missing belt')
  const delta = 2 * Math.cos(angle * Math.PI / 180)
  const rise = 2 * Math.sin(angle * Math.PI / 180)
  if (rollers) {
    assembly.packages!.push(catalog.find(p => p.id === 'oip.roller-conveyor')!)
    belt.packageId = 'oip.roller-conveyor'
    belt.position[0] = 0.75
    Object.assign(belt.params, { length: 1.5, width: 1.524 })
    const next = structuredClone(belt)
    Object.assign(next.params, { runningTag: '', encoderTag: '', pulseTag: '' })
    parts.push(
      { ...next, id: 'ramp', position: [1.5 + delta / 2, 0.8 + rise / 2, 0],
        params: { ...next.params, length: 2, tiltDeg: angle } },
      { ...next, id: 'top', position: [2.25 + delta, 0.8 + rise, 0] },
    )
  } else Object.assign(belt.params, { segments: [[1.5, 0], [2, angle], [1.5, -angle]] })
  parts.find(p => p.id === 'eye')!.position[1] += rise / 2
  parts.find(p => p.id === 'out')!.position = [2.65 + delta, 0.8 + rise, 0]
  return assembly
}

for (const rollers of [false, true]) for (const angle of [-10, 12]) {
  it('traverses both transitions at ' + angle + ' degrees on ' + (rollers ? 'snapped rollers' : 'a bent belt'), async () => {
    const p = incline(angle, rollers)
    const run = create(p)
    const reference = new SimulationEngine(contacts, { ...p.scene, packages: p.packages }, { hz })
    const requests = [{ partId: 'ramp', link: 'deck' }]
    try {
      let distance = 0, differences = 0, hits = 0
      for (let i = 0; i < 7 * hz; i++) {
        run.step()
        reference.step()
        const a = run.world.frame(), b = reference.world.frame()
        const blocked = run.world.behaviorTagWrites().Eye
        if (blocked !== reference.world.behaviorTagWrites().Eye) differences++
        if (blocked) hits++
        if (i < 4 * hz) distance = Math.max(distance,
          Math.hypot(a.positions[0]! - b.positions[0]!, a.positions[1]! - b.positions[1]!))
        if (i === 2 * hz) {
          expect(2 * Math.asin(a.quats[2]!)).toBeCloseTo(angle * Math.PI / 180, 1)
          expect(run.world.cargoContacts().get(1)).toContain(rollers ? 'ramp' : 'belt')
          expect(run.world.cargoVelocities().velocities[1]!).toBeCloseTo(Math.sin(angle * Math.PI / 180), 2)
          if (rollers) {
            const current = run.world.bindRigPoses(requests), original = reference.world.bindRigPoses(requests)
            current.read()
            original.read()
            expect(current.poses).toEqual(original.poses)
          }
        }
      }
      expect(distance).toBeLessThan(0.04)
      expect(hits).toBeGreaterThan(hz)
      expect(differences).toBeLessThanOrEqual(9)
      expect(run.world.bodyStats().rustSteps).toBe(7 * hz)
      expect(run.world.measurements().completedTotal).toBe(2)
      expect(reference.world.measurements().completedTotal).toBe(2)
      expect(await replayRecording(run.readRun()!, async () => contacts)).toMatchObject({ verified: true })
    } finally {
      run.dispose()
      reference.dispose()
    }
  })
}

it('declines a step at a ramp joint or a source partly embedded in the slope', () => {
  const p = incline(12, true)
  const top = p.scene.parts.find(part => part.id === 'top')!
  const feed = p.scene.parts.find(part => part.id === 'infeed')!
  top.position[1] += 0.01
  expect(factoryPlan(p)).toBeUndefined()
  top.position[1] -= 0.01
  feed.position = [2.5, 1.45, 0]
  expect(factoryPlan(p)).toBeUndefined()
  feed.position[1] += 0.1
  expect(factoryPlan(p)).toBeDefined()
})

function instrumentedLine() {
  const assembly = line()
  const { parts } = assembly.scene
  for (const name of ['roller-conveyor', 'laser-sensor', 'color-sensor', 'floor-marking']) {
    assembly.packages!.push(catalog.find(p => p.id === 'oip.' + name)!)
  }
  const belt = parts.find(p => p.id === 'belt')!
  if (belt.type !== 'part') throw Error('Missing belt')
  belt.packageId = 'oip.roller-conveyor'
  belt.position[0] = 2
  Object.assign(belt.params, { length: 4, width: 1.524 })
  Object.assign(parts.find(p => p.id === 'infeed')!.params, { boxColor: '#00ff00' })
  parts.push(
    { id: 'laser', type: 'part', packageId: 'oip.laser-sensor', position: [1.7, 0.9, -0.82], rotationY: 0,
      params: { distanceTag: 'Gap', maxRange: 1.8 } },
    { id: 'color', type: 'part', packageId: 'oip.color-sensor', position: [1.7, 0.9, -0.82], rotationY: 0,
      params: { colorTag: 'Tint', maxRange: 1.8 } },
    { id: 'paint', type: 'part', packageId: 'oip.floor-marking', position: [1, 0, 2], rotationY: 0, params: {} },
  )
  return assembly
}

it('senses range and color above a straight roller bed and declines a skewed roller', () => {
  const assembly = instrumentedLine()
  const spec = projectSpec(assembly)
  expect(spec.belts[0]!.drive.surface).toBe('roller')
  expect(spec.solids.length).toBeGreaterThan(0)
  const run = create(assembly)
  const reference = new SimulationEngine(contacts, { ...assembly.scene, packages: assembly.packages }, { hz })
  try {
    let hits = 0, differences = 0
    for (let i = 0; i < 6 * hz; i++) {
      run.step()
      reference.step()
      const actual = run.world.behaviorTagWrites(), expected = reference.world.behaviorTagWrites()
      if (actual.Tint !== expected.Tint) differences++
      if (actual.Tint === 2 && expected.Tint === 2) {
        hits++
        expect(actual.Gap).toBeCloseTo(Number(expected.Gap), 3)
        expect(actual.Gap).toBeLessThan(1)
      } else if (!actual.Tint && !expected.Tint) expect(actual.Gap).toBe(expected.Gap)
    }
    expect(run.world.bodyStats().rustSteps).toBe(6 * hz)
    expect(hits).toBeGreaterThan(40)
    expect(differences).toBeLessThanOrEqual(6)
    expect(run.world.measurements().completedTotal).toBe(reference.world.measurements().completedTotal)
    run.input({ type: 'setPilotBody', position: [2, 0, 4] })
    run.step()
    expect(run.world.behaviorTagWrites().Done).toBe(reference.world.behaviorTagWrites().Done)
  } finally {
    run.dispose()
    reference.dispose()
  }
  Object.assign(assembly.scene.parts.find(p => p.id === 'belt')!.params, { skew: 30 })
  expect(factoryPlan(assembly)).toBeUndefined()
})

it('publishes every curtain ray, its closest hit and its independent controller lamp', async () => {
  const p = line()
  p.packages!.push(catalog.find(pkg => pkg.id === 'oip.light-curtain')!)
  p.scene.parts.push({ type: 'part', packageId: 'oip.light-curtain', id: 'field', position: [1.7, 0.6, 0],
    rotationY: Math.PI / 2, params: { width: 1.4, fieldBottom: 0.3, fieldHeight: 0.9, tag: 'Clear', mutingLampTag: 'Muted' } })
  const rays = projectSpec(p).eyes.filter(eye => eye.id === 'field')
  expect(rays.length).toBeGreaterThan(2)
  const run = create(p), { world } = run
  const reference = new SimulationEngine(contacts, { ...p.scene, packages: p.packages }, { hz })
  const byName = (name: string) => ({ partId: 'field', name })
  const motion = world.bindMotion({ links: [], lamps: ['ossd', 'stop', 'muting'].map(byName),
    beams: ['beams', ...rays.map(r => r.beam)].map(byName) })
  const encoder = new FrameWireEncoder(), decoder = new FrameWireDecoder()
  try {
    let blocked = 0, mismatches = 0
    for (const engine of [run, reference]) engine.input({ type: 'setDrivenTags', tags: ['Muted'] })
    for (let tick = 0; tick < 4 * hz; tick++) {
      const muted = tick >= hz && tick < 2 * hz
      for (const engine of [run, reference]) {
        if (tick % hz === 0) engine.input({ type: 'setTags', tags: { Muted: muted } })
        engine.step()
      }
      const actual = world.frame(), expected = reference.world.frame()
      const hits = actual.beamHits!.field!, clear = !hits.beams!.hit
      if (!clear) blocked++
      expect(Object.keys(hits).sort()).toEqual(Object.keys(expected.beamHits!.field!).sort())
      expect(actual.tags!.field).toEqual({ Clear: clear })
      expect(actual.lamps!.field).toEqual({ ossd: clear, stop: !clear, muting: muted })
      if (clear !== expected.tags!.field!.Clear) mismatches++
      const sample = motion.read()
      expect([...sample.lamps]).toEqual([+clear, +!clear, +muted])
      expect(sample.distances[0]).toBe(Math.min(...sample.distances.slice(1)))
      if (!clear) expect(sample.distances[0]).toBeCloseTo(hits.beams!.distance)
      if (tick % 3 === 0) {
        decoder.accept(structuredClone(world.publicationFrame(false, encoder).records))
        expect(decoder.records.beamHits!.field).toEqual(hits)
        expect(decoder.records.lamps!.field).toEqual(actual.lamps!.field)
      }
      if (tick === Math.round(hz * 1.45)) {
        const restore = world.captureLocal()!()
        try {
          expect(restore.frame().lamps).toEqual(actual.lamps)
          expect(restore.frame().beamHits).toEqual(actual.beamHits)
        } finally { restore.dispose() }
      }
    }
    expect(blocked).toBeGreaterThan(hz / 2)
    expect(mismatches).toBeLessThanOrEqual(4)
    expect(world.bodyStats().rustSteps).toBe(4 * hz)
    run.input({ type: 'setPilotBody', position: [1.7, 0, 0] })
    run.step()
    expect(world.behaviorTagWrites().Clear).toBe(false)
    expect(await replayRecording(run.readRun()!, async () => contacts)).toMatchObject({ verified: true })
  } finally {
    run.dispose()
    reference.dispose()
  }
})

it('separates independent perpendicular lines and keeps both in one worker frame', async () => {
  const assembly = instrumentedLine()
  const { parts } = assembly.scene
  for (const part of structuredClone(project.scene.parts)) {
    part.position = [8 + part.position[2], part.position[1], 2 - part.position[0]]
    part.rotationY += Math.PI / 2
    if (part.id === 'eye') Object.assign(part.params, { tag: 'Eye2' })
    if (part.id === 'belt') Object.assign(part.params, { segments: [[2, 0], [2, 0]] })
    part.id += '2'
    parts.push(part)
  }
  parts.push({ type: 'part', id: 'out2', packageId: 'oip.despawner', position: [8, 0.8, -1.3],
    rotationY: Math.PI / 2, params: { length: 0.58, height: 1, width: 1.2, countTag: 'Done2' } })
  const run = create(assembly)
  const encoder = new FrameWireEncoder(), decoder = new FrameWireDecoder()
  const { world } = run
  try {
    let retained
    for (let i = 0; i < 8 * hz; i++) {
      run.step()
      if (i % 3) continue
      if (i === 2 * hz) encoder.reset()
      const { records, frame } = world.publicationFrame(true, encoder)
      decoder.accept({ ...records, ...encoder.encode(frame.partIds, frame.dressings, frame.shapes, frame.shapeRefs) })
      const full = world.frame()
      expect(decoder.records).toEqual({ tags: full.tags, beamHits: full.beamHits, lamps: full.lamps,
        values: full.values, conveyorSpeeds: full.conveyorSpeeds, conveyorMotion: full.conveyorMotion, displays: full.displays })
      if (!retained) retained = full
    }
    expect(retained?.displays?.out?.count).toBe(0)
    expect(world.measurements().completedTotal).toBe(6)
    expect(world.behaviorTagWrites()).toMatchObject({ Done: 3, Done2: 3 })
    expect(world.bodyStats().rustSteps).toBe(8 * hz)
    expect(await replayRecording(run.readRun()!, async () => contacts)).toMatchObject({ physics: 'industrial', verified: true })
  } finally { run.dispose() }
})

it('samples authored cargo before scan one without a feed and preserves its part binding on a drag', async () => {
  const assembly = instrumentedLine()
  assembly.scene.parts = assembly.scene.parts.filter(p => p.id !== 'infeed')
  assembly.scene.parts.push({ id: 'placed', type: 'part', packageId: 'oip.box', position: [1.7, 1, 0], rotationY: 0,
    params: { length: 0.55, height: 0.4, width: 0.4, color: '#0000ff' } })
  const run = create(assembly)
  const { world } = run
  try {
    const frame = world.frame()
    expect(frame.partIds).toEqual(['placed'])
    expect(frame.positions[0]).toBeCloseTo(1.7)
    expect(world.stepCount).toBe(0)
    expect(world.behaviorTagWrites()).toEqual({})
    run.step()
    expect(world.behaviorTagWrites()).toMatchObject({ Tint: 3, Done: 0 })
    expect(world.behaviorTagWrites().Gap).toBeLessThan(1)
    for (let i = 1; i < hz; i++) run.step()
    expect(world.bodyStats().rustSteps).toBe(hz)
    expect(world.frame().positions[0]).toBeGreaterThan(2)
    run.input({ type: 'freezeBody', partId: 'placed', frozen: true })
    run.input({ type: 'moveBody', partId: 'placed', position: [1, 1.1, 0], rotation: null })
    run.step()
    expect(world.frame().positions[0]).toBe(1)
    expect(world.frame().partIds).toEqual(['placed'])
    run.input({ type: 'freezeBody', partId: 'placed', frozen: false })
    for (let i = 1; i < 4 * hz; i++) run.step()
    expect(world.measurements()).toMatchObject({ liveCount: 0, spawnedTotal: 1, completedTotal: 1 })
    expect(await replayRecording(run.readRun()!, async () => contacts)).toMatchObject({ physics: 'industrial', verified: true })
  } finally { run.dispose() }
})

it('preserves placement ids when the front case leaves before the first one in the file', async () => {
  const assembly = instrumentedLine()
  const feed = projectSpec(assembly).spawners[0]!
  const { hx, hy, hz: halfWidth, mass, yaw } = feed
  const params = { length: 2 * hx, height: 2 * hy, width: 2 * halfWidth, mass }
  for (const [i, x] of [1.7, 2.5].entries()) assembly.scene.parts.push({
    id: 'placed' + i, type: 'part', packageId: 'oip.box', position: [x, 0.8 + hy, 0], rotationY: yaw,
    params: { ...params, color: i ? '#ff0000' : '#0000ff' },
  })
  const run = create(assembly)
  const reference = new SimulationEngine(contacts, { ...assembly.scene, packages: assembly.packages }, { hz })
  try {
    for (let i = 0; i < hz; i++) {
      run.step()
      reference.step()
      if (!i) expect(run.world.behaviorTagWrites()).toMatchObject({ Tint: 3, Released: 1, Done: 0 })
    }
    const a = run.world.frame(), b = reference.world.frame()
    expect(a.partIds).toEqual(['placed0', null])
    expect(a.ids).toEqual(Uint32Array.of(1, 3))
    expect(a.ids).toEqual(b.ids)
    expect(a.positions[0]).toBeCloseTo(b.positions[0]!, 1)
    expect(run.world.measurements().completedTotal).toBe(1)
    expect(run.world.bodyStats().rustSteps).toBe(hz)
    run.input({ type: 'freezeBody', partId: 'placed0', frozen: true })
    run.step()
    expect(run.world.frame().partIds).toEqual(['placed0', null])
    expect(run.world.frame().positions[0]).toBe(a.positions[0])
    expect(await replayRecording(run.readRun()!, async () => contacts)).toMatchObject({ physics: 'industrial', verified: true })
  } finally {
    run.dispose()
    reference.dispose()
  }
  Object.assign(assembly.scene.parts.at(-1)!.params, { mass: 3 * mass })
  expect(factoryPlan(assembly)).toBeUndefined()
})

function stoppedLine() {
  const assembly = instrumentedLine()
  assembly.packages!.push(catalog.find(p => p.id === 'oip.blade-stop')!)
  assembly.scene.parts.push({ type: 'part', id: 'blade', packageId: 'oip.blade-stop', position: [2, 0.8, 0],
    rotationY: 0, params: { tag: 'Raise', raiseHeight: 0.08 } })
  return assembly
}

it('runs, publishes and branches without allocating a Contacts world', () => {
  const unused = new Proxy({} as typeof contacts, { get() { throw Error('Unexpected Contacts access') } })
  const p = stoppedLine()
  const run = new SimulationEngine(unused, { ...p.scene, packages: p.packages }, {
    hz, physicsPlan: factoryPlan(p), recordInputs: true, recordTags: true,
  })
  const { world } = run
  try {
    world.setPilotBody(null)
    world.setFlowBreakpoints({ kinds: [], stallSeconds: 2 })
    const links = [{ partId: 'blade', link: 'collider' }]
    const rig = world.bindRigPoses(links), motion = world.bindMotion({ links, lamps: [], beams: [] })
    for (let i = 0; i < hz; i++) run.step()
    expect(rig.read()).toEqual(Uint32Array.of(0))
    expect(motion.read().linkPoses).toEqual(rig.poses)
    expect(world.drainFlowFacts()).toEqual([])
    expect(world.publicationFrame(false, new FrameWireEncoder()).frame.count).toBe(world.frame().count)
    expect(world.bodyStats().rustSteps).toBe(hz)
    const copy = world.captureLocal()!()
    try {
      copy.step()
      run.step()
      expect(copy.stateHash()).toBe(world.stateHash())
    } finally { copy.dispose() }
  } finally { run.dispose() }
})

it('drives a vertical blade, arrests the line and releases it with the same actuator commands as Contacts', async () => {
  const assembly = stoppedLine()
  const run = create(assembly)
  const reference = new SimulationEngine(contacts, { ...assembly.scene, packages: assembly.packages }, { hz })
  const motion = run.world.bindMotion({ links: [{ partId: 'blade', link: 'collider' }], lamps: [], beams: [] })
  const original = reference.world.bindMotion({ links: [{ partId: 'blade', link: 'collider' }], lamps: [], beams: [] })
  try {
    for (const engine of [run, reference]) engine.input({ type: 'setDrivenTags', tags: ['Raise'] })
    for (let i = 0; i < 8 * hz; i++) {
      if (i === 0 || i === 10 || i === 4 * hz) for (const engine of [run, reference])
        engine.input({ type: 'setTags', tags: { Raise: i === 10 } })
      run.step()
      reference.step()
      const a = motion.read(), b = original.read()
      expect(a.linkPoses).toEqual(b.linkPoses)
      if (i === 12 || i === 4 * hz - 1 || i === 4 * hz + 3) {
        const actual = run.world.frame(), expected = reference.world.frame()
        expect(actual.joints!.blade).toEqual(expected.joints!.blade)
        expect(actual.values!.blade).toEqual(expected.values!.blade)
      }
      if (i === 4 * hz - 1) {
        expect(a.positions[0]).toBeCloseTo(1.69, 1)
        expect(a.positions[0]).toBeCloseTo(b.positions[0]!, 1)
        expect(run.world.behaviorTagWrites().Done).toBe(0)
        expect(run.world.cargoContacts().get(1)).toContain('blade (collider)')
        expect(run.world.flowFactsOf().facts.some(f => f.against?.includes('blade (collider)'))).toBe(true)
      }
    }
    expect(run.world.behaviorTagWrites().Done).toBeGreaterThan(1)
    expect(run.world.measurements().completedTotal).toBe(reference.world.measurements().completedTotal)
    expect(run.world.bodyStats().rustSteps).toBe(8 * hz)
    expect(await replayRecording(run.readRun()!, async () => contacts)).toMatchObject({ physics: 'industrial', verified: true })
  } finally {
    run.dispose()
    reference.dispose()
  }
})

it('copies a partially raised manual blade and transfers its latch and stroke before direct contact', async () => {
  const assembly = stoppedLine()
  const run = create(assembly), copy = create(assembly)
  try {
    for (const engine of [run, copy]) {
      engine.step()
      engine.input({ type: 'usePart', partId: 'blade' })
      for (let i = 0; i < 4; i++) engine.step()
    }
    const snapshot = run.world.captureLocal()!
    const restored = snapshot()
    try {
      copy.input({ type: 'setPilotBody', position: [4, 0, -3] })
      for (let i = 0; i < 2 * hz; i++) {
        run.step()
        copy.step()
        restored.step()
        const f = run.world.frame()
        expect(copy.world.frame().joints!.blade).toEqual(f.joints!.blade)
        expect(restored.frame().joints!.blade).toEqual(f.joints!.blade)
      }
      expect(copy.world.bodyStats().rustSteps).toBe(5)
      expect(restored.stateHash()).toBe(run.world.stateHash())
      expect(copy.world.frame().positions[0]).toBeCloseTo(1.69, 1)
      expect(restored.frame().positions[0]).toBeCloseTo(1.69, 1)
      expect(await replayRecording(copy.readRun()!, async () => contacts)).toMatchObject({ physics: 'industrial', verified: true })
    } finally { restored.dispose() }
  } finally {
    run.dispose()
    copy.dispose()
  }
})
