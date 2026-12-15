import initJolt from 'jolt-physics'
import { expect, it } from 'vitest'
import { LiveFrameDecoder } from '../core/live/liveFrameWire'
import { SCENE_VERSION, type SceneJSON } from '../core/types'
import { buildPackage } from './buildPackage'
import { SimulationEngine } from './engine'
import { EngineRecording } from './engineRecording'
import { PlcGroup } from './plcGroup'
import { reproduce } from './reproduce'
import type { RunLog } from './runLog'
import { SimWorld } from './world'

const jolt = await initJolt()
const scene: SceneJSON = { version: SCENE_VERSION, parts: [] }
const runs = [{ controller: null, periodSec: 0.01,
  source: 'PROGRAM Main VAR_OUTPUT Count : DINT; END_VAR Count := Count + 1; END_PROGRAM' }]

it('matches direct scans and steps, including a command at a paused boundary', () => {
  const reference = new SimWorld(jolt, scene, { hz: 60 })
  const plc = new PlcGroup(runs)
  const engine = new SimulationEngine(jolt, scene, { hz: 60, recordInputs: true })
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
    expect(reproduce(jolt, log)).toEqual({ step: 121, mismatch: null, checked: 2 })
    log.checks[0] = { ...log.checks[0]!, plc: null }
    expect(reproduce(jolt, log)).toEqual({ step: 60, mismatch: 'plc', checked: 0 })
  } finally {
    engine.dispose()
    reference.dispose()
  }
})

it('hands off current part tags before physics advances cargo and the clock', () => {
  const pkg = buildPackage({
    id: 'test.handoff', name: 'Handoff',
    geometry: { kind: 'rig', links: [{ name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] }], joints: [] },
  }, "definePart({ react(ctx) { ctx.writeTag('Ready', ctx.readTag('Start')) } })")
  const world = new SimWorld(jolt, {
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
  const engine = new SimulationEngine(jolt, scene, { recordInputs: true })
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

it('writes decodable version 1 packets and an optional verified input log', () => {
  const pkg = buildPackage({
    id: 'test.reader', name: 'Reader',
    geometry: { kind: 'rig', links: [{ name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] }], joints: [] },
  }, "definePart({ react(ctx) { ctx.writeTag('Echo', ctx.readTag('Start')) } })")
  const engine = new SimulationEngine(jolt, {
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
    expect(reproduce(jolt, data.replay.log as RunLog)).toEqual({ step: 65, mismatch: null, checked: 1 })
    expect(JSON.parse(new TextDecoder().decode(capture.file('test')[0]))).not.toHaveProperty('replay')
  } finally {
    engine.dispose()
  }
})
