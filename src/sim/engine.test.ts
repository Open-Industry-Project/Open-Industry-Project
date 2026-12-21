import initContacts from './contactModule'
import { expect, it } from 'vitest'
import { RecordingEncoder } from '../core/live/recording'
import { LiveFrameDecoder } from '../core/live/liveFrameWire'
import { SCENE_VERSION, type SceneJSON } from '../core/types'
import { buildPackage } from './buildPackage'
import { contactFactory, SimulationEngine } from './engine'
import { EngineRecording } from './engineRecording'
import { saveProjectRun } from './projectCheckpoint'
import { PlcGroup } from './plcGroup'
import { ReplayCursor } from './replayCursor'
import { reproduce, resumeCheckpoint } from './reproduce'
import type { RunLog } from './runLog'
import { SimWorld } from './world'

const contacts = await initContacts()
const scene: SceneJSON = { version: SCENE_VERSION, parts: [] }
const runs = [{ controller: null, periodSec: 0.01,
  source: 'PROGRAM Main VAR_OUTPUT Count : DINT; END_VAR Count := Count + 1; END_PROGRAM' }]

it('binds an optional physics region once and refuses incomplete recordings', () => {
  const steps: number[] = []
  let bound = 0
  const physicsRegion = () => {
    bound++
    return (dt: number) => { steps.push(dt) }
  }
  expect(() => new SimulationEngine(contacts, scene, { physicsRegion, recordInputs: true })).toThrow('second solver')
  const engine = new SimulationEngine(contacts, scene, { hz: 120, physicsRegion })
  try {
    engine.step()
    engine.step()
    expect(steps).toEqual([1 / 120, 1 / 120])
    expect(bound).toBe(1)
  } finally {
    engine.dispose()
  }
})

it('matches direct scans and steps, including a command at a paused boundary', () => {
  const reference = new SimWorld(contacts, scene, { hz: 60 })
  const plc = new PlcGroup(runs)
  const engine = new SimulationEngine(contacts, scene, { hz: 60, recordInputs: true })
  try {
    engine.input({ type: 'runProgram', runs })
    for (let i = 0; i < 121; i++) {
      plc.beforeStep(reference, 1 / 60)
      if (i === 30) {
        engine.input({ type: 'writePlcVars', values: { Count: 99 } })
        plc.write({ Count: 99 })
      }
      reference.step()
      engine.step()
      expect(engine.controller!.stateHash()).toBe(plc.stateHash())
      expect(engine.world.stateHash()).toBe(reference.stateHash())
      if (i === 0) expect(engine.controller!.snapshot().scansRun).toBe(0)
    }
    const log = engine.readRun()!
    expect(log.checks.map(c => c.step)).toEqual([60, 120])
    expect(reproduce(contactFactory(contacts), log)).toEqual({ step: 121, mismatch: null, checked: 2 })
    log.checks[0] = { ...log.checks[0]!, plc: null }
    expect(reproduce(contactFactory(contacts), log)).toEqual({ step: 60, mismatch: 'plc', checked: 0 })
  } finally {
    engine.dispose()
    reference.dispose()
  }
})

it('rebuilds private script state, PLC memory and a paused write before continuing', () => {
  const pkg = buildPackage({
    id: 'test.memory', name: 'Memory',
    geometry: { kind: 'rig', links: [{ name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] }], joints: [] },
  }, "let n = 0; definePart({ step(ctx) { ctx.writeNumber('Ticks', ++n) } })")
  const original = new SimulationEngine(contacts, { ...scene, packages: [pkg], parts: [
    { id: 'p', type: 'part', packageId: pkg.id, position: [0, 1, 0], rotationY: 0, params: {} },
  ] }, { hz: 60, recordInputs: true })
  try {
    original.input({ type: 'runProgram', runs })
    for (let i = 0; i < 68; i++) original.step()
    original.input({ type: 'writePlcVars', values: { Count: 202 } })
    const point = saveProjectRun(original, contactFactory(contacts))
    expect(point.method).toBe('replay')
    expect(point.fallback).toEqual({ reason: 'script', partId: 'p' })
    const cursor = new ReplayCursor(original.readRun()!, contactFactory(contacts))
    try {
      const sample = cursor.seek(1)
      expect(sample.states[0]?.verified).toBe(true)
      expect(sample.fallback).toEqual(point.fallback)
    } finally { cursor.dispose() }
    const restored = point.restore()
    try {
      restored.step()
      expect(restored.world.behaviorTagWrites().Ticks).toBe(69)
    } finally { restored.dispose() }
    const checkpoint = original.checkpoint()
    const copy = resumeCheckpoint(contacts, checkpoint)
    try {
      for (let i = 0; i < 65; i++) {
        original.step()
        copy.step()
        expect(copy.controller!.stateHash()).toBe(original.controller!.stateHash())
        expect(copy.world.stateHash()).toBe(original.world.stateHash())
      }
      expect(copy.world.behaviorTagWrites().Ticks).toBe(133)
      expect(copy.readRun()).toEqual(original.readRun())
    } finally { copy.dispose() }
    expect(() => resumeCheckpoint(contacts, { ...checkpoint, plc: null })).toThrow(/controller mismatch/)
    checkpoint.log.checks[0]!.world++
    expect(() => resumeCheckpoint(contacts, checkpoint)).toThrow(/diverged at step 60/)
    original.endCapture()
    expect(() => original.checkpoint()).toThrow(/uninterrupted/)
  } finally { original.dispose() }
})

it('identifies the input that prevents a fixed layout copy', () => {
  const run = new SimulationEngine(contacts, scene, { recordInputs: true })
  try {
    run.step()
    run.input({ type: 'setPilotBody', position: null })
    const point = saveProjectRun(run, contactFactory(contacts))
    expect(point.method).toBe('replay')
    expect(point.fallback).toEqual({ reason: 'input', input: 'setPilotBody' })
    const restored = point.restore()
    try { expect(restored.readRun()).toEqual(run.readRun()) } finally { restored.dispose() }
  } finally { run.dispose() }
})

it('hands off current part tags before physics advances cargo and the clock', () => {
  const pkg = buildPackage({
    id: 'test.handoff', name: 'Handoff',
    geometry: { kind: 'rig', links: [{ name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] }], joints: [] },
  }, "definePart({ react(ctx) { ctx.writeTag('Ready', ctx.readTag('Start')) } })")
  const world = new SimWorld(contacts, {
    ...scene, packages: [pkg],
    parts: [{ type: 'part', id: 'p', packageId: pkg.id, position: [0, 0, 0], rotationY: 0, params: {} }],
  })
  try {
    world.spawnBoxAt(2, 3, 0, 0.1, 0.1, 0.1)
    let handoffs = 0
    for (const Start of [true, false]) {
      world.setBehaviorInputTags({ Start })
      const height = world.frame().positions[1]!
      world.step(() => {
        expect(world.stepCount).toBe(handoffs++)
        expect(world.behaviorTagWrites().Ready).toBe(Start)
        expect(world.frame().positions[1]).toBe(height)
      })
      expect(world.stepCount).toBe(handoffs)
      expect(world.frame().positions[1]).toBeLessThan(height)
    }
    expect(handoffs).toBe(2)
  } finally {
    world.dispose()
  }
})

it('keeps snapshots stable, retains a stopped prefix and refuses steps after disposal', () => {
  const engine = new SimulationEngine(contacts, scene, { recordInputs: true })
  try {
    engine.step()
    const first = engine.readRun()!
    engine.input({ type: 'setTags', tags: { Start: true } })
    engine.step()
    engine.endCapture()
    engine.input({ type: 'setTags', tags: { Start: false } })
    engine.step()
    expect(first.inputs).toHaveLength(0)
    expect(engine.readRun()).toMatchObject({ end: 2, cutoff: 'disabled', inputs: [{ step: 1 }] })
    engine.forgetRun()
    expect(engine.readRun()).toBeNull()
  } finally {
    engine.dispose()
  }
  engine.dispose()
  expect(() => engine.step()).toThrow(/disposed/)
})

it('uses pose deltas for headless recording and recovers after missed frames and spawns', () => {
  const engine = new SimulationEngine(contacts, scene, { hz: 60 })
  try {
    const w = engine.world
    const capture = new EngineRecording(engine)
    const full = new RecordingEncoder()
    const encoder = capture['encoder']
    const encode = encoder.encode.bind(encoder)
    const visits: number[] = []
    Object.defineProperty(encoder, 'encode', { value(...args: Parameters<typeof encode>) {
      visits.push(args[4]?.length ?? -1)
      const packet = encode(...args)
      expect(packet).toEqual(full.encode(args[0], args[1], args[2], args[3]))
      return packet
    } })
    const ids = Array.from({ length: 10 }, (_, i) => w.spawnBoxAt(i, 1, 0, 0.1, 0.1, 0.1))
    for (const id of ids) w.grabBody(id)
    engine.step()
    capture.sample()
    engine.step()
    capture.sample()
    w.setGrabbedPose(ids[4]!, [4, 2, 0], [0, 0, 0, 1])
    engine.step()
    capture.sample()
    w.frame()
    w.frame()
    engine.step()
    capture.sample()
    w.spawnBoxAt(11, 1, 0, 0.1, 0.1, 0.1)
    engine.step()
    capture.sample()
    expect(visits).toEqual([-1, 0, 1, -1, -1])
  } finally { engine.dispose() }
})

it('records only complete operator batches across controllers and replays the same PLC state', () => {
  const engine = new SimulationEngine(contacts, scene, { hz: 100, recordInputs: true })
  const remote = `TYPE Band : INT (0..5); END_TYPE
    PROGRAM Station
    VAR Gauge : Band; Words : ARRAY[0..9999] OF ULINT; END_VAR
    END_PROGRAM
    CONFIGURATION C
      RESOURCE R ON PLC
        TASK T(INTERVAL := T#10ms, PRIORITY := 1);
        PROGRAM LineB WITH T : Station;
      END_RESOURCE
    END_CONFIGURATION`
  const word = 'LineB.Words[9999]'
  const bad = { Reading: 7, [word]: '18446744073709551616' }
  const good = { Reading: -0, [word]: '18446744073709551615' }
  try {
    engine.input({ type: 'runProgram', runs: [
      { controller: null, source: 'VAR Reading : LREAL; END_VAR', periodSec: 0.01 },
      { controller: 'Cell2', source: remote, instances: ['LineB'] },
    ] })
    const group = engine.controller as PlcGroup
    expect(() => engine.input({ type: 'writePlcVars', values: bad })).toThrow(/ULINT/)
    expect(group.readTags(['Reading', word])).toEqual([0, 0])
    const outside = { Reading: 8, 'LineB.Gauge': 6 }
    expect(() => engine.input({ type: 'writePlcVars', values: outside })).toThrow(/outside/)
    expect(group.readTags(['Reading', 'LineB.Gauge'])).toEqual([0, 0])
    engine.input({ type: 'writePlcVars', values: good })
    expect(group.readTags(['Reading', word])).toEqual([-0, good[word]])
    engine.input({ type: 'setForces', forces: { Reading: 2, [word]: 4 } })
    expect(() => engine.input({ type: 'setForces', forces: bad })).toThrow(/ULINT/)
    expect(() => engine.input({ type: 'setForces', forces: outside })).toThrow(/outside/)
    for (let i = 0; i < 100; i++) engine.step()
    expect(group.readTags(['Reading', word])).toEqual([2, 4])
    const log = engine.readRun()!
    expect(log.inputs.map(row => row.input.type)).toEqual(['runProgram', 'writePlcVars', 'setForces'])
    expect(reproduce(contactFactory(contacts), log)).toEqual({ step: 100, mismatch: null, checked: 1 })
  } finally { engine.dispose() }
})

it('records input changes between frames without any parts in the scene', () => {
  const engine = new SimulationEngine(contacts, scene, { hz: 100, recordInputs: true })
  try {
    const capture = new EngineRecording(engine)
    for (let i = 0; i < 100; i++) {
      if (i === 0 || i === 4 || i === 7) engine.input({ type: 'setTags', tags: { Level: i === 4 ? -0 : 0 } })
      engine.step()
      if (i === 0 || i === 99) capture.sample()
    }
    const [header] = capture.file('test', true)
    const data = JSON.parse(new TextDecoder().decode(header))
    expect(data.tags.changes).toEqual([[0.04, 'Level', -0], [0.07, 'Level', 0]])
    expect(reproduce(contactFactory(contacts), data.replay.log)).toEqual({ step: 100, mismatch: null, checked: 1 })
  } finally { engine.dispose() }
})

it('writes decodable version 1 packets and an optional verified input log', () => {
  const pkg = buildPackage({
    id: 'test.reader', name: 'Reader',
    geometry: { kind: 'rig', links: [{ name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] }], joints: [] },
  }, "definePart({ react(ctx) { ctx.writeTag('Echo', ctx.readTag('Start')) } })")
  const engine = new SimulationEngine(contacts, {
    ...scene, packages: [pkg],
    parts: [{ type: 'part', id: 'r', packageId: pkg.id, position: [0, 0, 0], rotationY: 0, params: {} }],
  }, { hz: 60, recordInputs: true })
  try {
    const capture = new EngineRecording(engine)
    engine.input({ type: 'runProgram', runs })
    for (let i = 1; i <= 65; i++) {
      if (i === 17) engine.input({ type: 'setTags', tags: { Start: true } })
      engine.step()
      if (i % 5 === 0) capture.sample({ Tick: i })
    }
    const [header, ...packets] = capture.file('test', true)
    const data = JSON.parse(new TextDecoder().decode(header))
    expect(data).toMatchObject({ format: 'oip-recording', version: 1, lengths: packets.map(p => p.length) })
    expect(data.times).toHaveLength(13)
    expect(data.tags.changes).toContainEqual([16 / 60, 'Start', true])
    expect(data.tags.changes).toContainEqual([16 / 60, 'Echo', true, 'r'])
    const decoder = new LiveFrameDecoder()
    for (const packet of packets) expect(decoder.apply(packet)).toBe('applied')
    expect(capture.history.sample(65 / 60)?.watch.Tick).toBe(65)
    expect(reproduce(contactFactory(contacts), data.replay.log as RunLog)).toEqual({ step: 65, mismatch: null, checked: 1 })
    expect(JSON.parse(new TextDecoder().decode(capture.file('test')[0]))).not.toHaveProperty('replay')
  } finally {
    engine.dispose()
  }
})

it('matches reference encoder writes while asleep, changing direction, stopping and resuming', () => {
  const pkg = buildPackage({
    id: 'test.counter', name: 'Counter',
    geometry: { kind: 'rig', links: [{ name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] }], joints: [] },
  }, `let calls = 0
  definePart({ react(ctx) {
    ctx.writeNumber('Calls', ++calls)
    if (!ctx.readTag('Off')) ctx.countTravel({
      speed: ctx.readNumber('Speed'), encoderTag: ctx.readTag('PulseOnly') ? '' : 'Distance',
      pulseTag: 'Pulse', pulseEvery: 0.025
    })
  } })`)
  const line: SceneJSON = {
    ...scene, packages: [pkg],
    parts: [{ type: 'part', id: 'p', packageId: pkg.id, position: [0, 0, 0], rotationY: 0, params: {} }],
  }
  const indexed = new SimWorld(contacts, line, { hz: 120 })
  const reference = new SimWorld(contacts, line, { hz: 120, signalMode: 'reference' })
  try {
    indexed.recordTagChanges(true)
    reference.recordTagChanges(true)
    let step = 0
    for (const Speed of [1, -2, 0, 9, 1, 1]) {
      for (let tick = 0; tick < 25; tick++) {
        const tags = { Speed, PulseOnly: Speed === -2, Off: tick >= 17 && tick < 21, Other: tick }
        for (const w of [indexed, reference]) {
          w.setBehaviorInputTags(tags)
          w.step()
        }
        expect(indexed.behaviorTagWrites()).toEqual(reference.behaviorTagWrites())
        expect(indexed.drainTagChanges()).toEqual(reference.drainTagChanges())
        if (++step === 3) expect(indexed.behaviorTagWrites()).toMatchObject({ Calls: 1, Pulse: true, Distance: 0.025 })
      }
    }
    expect(indexed.behaviorTagWrites().Distance).toBeGreaterThan(0)
    expect(indexed.behaviorTagWrites().Calls).toBeLessThan(25)
  } finally {
    indexed.dispose()
    reference.dispose()
  }
})
