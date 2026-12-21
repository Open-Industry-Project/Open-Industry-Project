import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { recordedBodies } from '../core/cargoSnapshot'
import { sceneToProject } from '../core/project/project'
import type { PackageManifest } from '../core/parts/partPackage'
import { SCENE_VERSION } from '../core/types'
import { buildPackage } from './buildPackage'
import initContacts from './contactModule'
import { contactFactory, SimulationEngine } from './engine'
import { EngineRecording } from './engineRecording'
import { accumulationScene } from './fixtures/oipConveyor'
import { projectPhysics } from './projectPhysics'
import { recordProject } from './projectRecording'
import { startProject } from './projectRuntime'
import { replayRecording } from './replayRecording'
import { reproduce } from './reproduce'
import { ScanTrace } from './scanTrace'
import * as worldModule from './worldModule'

const manifest = JSON.parse(readFileSync('examples/oip-script/array-io/manifest.json', 'utf8')) as PackageManifest
const relay = `oip Lamp {
  input pulse: bool = "Pulse";
  output light: bool = "Light";
  write light = pulse;
}`
const callback = `definePart({
  params: {
    pulse: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Pulse' },
    light: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Light' }
  },
  step(ctx) { ctx.writeTag(ctx.params.light, !!ctx.readTag(ctx.params.pulse)) }
})`
const source = `VAR_INPUT Light : BOOL; END_VAR
VAR_OUTPUT Pulse : BOOL; END_VAR
Pulse := NOT Pulse;`

function project(script: string, program = source) {
  const pkg = buildPackage({ ...manifest, id: script === callback ? 'test.callback' : 'test.bank' }, script)
  return sceneToProject({
    version: SCENE_VERSION, packages: [pkg],
    parts: [{ id: 'p', type: 'part', packageId: pkg.id, position: [0, 1, 0], rotationY: 0, params: {} }],
  }, program, 'Pulse', 10, undefined, undefined, 100)
}

it('records a one-step pulse between samples and replays both headless hosts', async () => {
  const script = await recordProject(project(callback), 1.07, 'test', true)
  const linked = await recordProject(project(relay), 1.07, 'test', true)
  expect(script.backend).toBe('worker')
  expect(linked.backend).toBe('linked')
  const headers = []
  for (const run of [script, linked]) {
    expect(run.steps).toBe(107)
    expect(run.hz).toBe(100)
    const header = JSON.parse(new TextDecoder().decode(run.packets[0]!))
    headers.push(header)
    expect(header.times.slice(0, 3)).toEqual([0.01, 0.05, 0.1])
    expect(header.times.slice(-2)).toEqual([1.05, 1.07])
    expect(header.lengths).toEqual(run.packets.slice(1).map(p => p.length))
    expect(header.tags.changes).toContainEqual([0.02, 'Light', false, 'p'])
    expect(header.tags.changes).toContainEqual([0.03, 'Light', true, 'p'])
    expect(await replayRecording(header.replay.log)).toMatchObject({ verified: true, step: 107, checked: 1 })
  }
  expect(headers[1].times).toEqual(headers[0].times)
  expect(headers[1].tags).toEqual(headers[0].tags)
})

it('surfaces PLC faults from the selected host', async () => {
  const fault = 'VAR_OUTPUT Pulse: BOOL; END_VAR VAR a: INT; b: INT; END_VAR a := 10 / b; Pulse := a > 0;'
  const expected = `PLC scan failed: division by zero (line 1, column ${fault.indexOf('/') + 1})`
  for (const behavior of [relay, callback]) {
    for (const replay of [false, true]) {
      await expect(recordProject(project(behavior, fault), 0.2, 'test', replay)).rejects.toMatchObject({ message: expected })
    }
  }
})

it('restarts an unattended recording only when Rust requests the script host', async () => {
  const header = new TextEncoder().encode(JSON.stringify({ type: 'requiresHost' }))
  const packet = new Uint8Array(4 + header.length)
  new DataView(packet.buffer).setUint32(0, header.length, true)
  packet.set(header, 4)
  const open = worldModule.openWorld
  const spy = vi.spyOn(worldModule, 'openWorld').mockImplementationOnce(async (receive, now) => {
    const world = await open(receive, now)
    let batches = 0
    return { ...world, pump() {
      if (++batches !== 2) return world.pump()
      receive(packet)
      return -1
    } }
  })
  try {
    const run = await recordProject(project(relay), 1.07, 'test', true)
    expect(run.backend).toBe('worker')
    expect(run.history.start).toBe(0.01)
    expect(run.history.count).toBe(23)
    expect(JSON.parse(new TextDecoder().decode(run.packets[0]!)).tags.changes).toHaveLength(210)
  } finally { spy.mockRestore() }
})

it('captures the same moving cargo, encoder and sensor values as a direct run', async () => {
  const line = sceneToProject(accumulationScene('oip', 1, 1), 'VAR_OUTPUT Release: BOOL; END_VAR Release := TRUE;')
  const run = await recordProject(line, 1.5, 'test', true)
  expect(run.backend).toBe('linked')
  const factory = (await projectPhysics())(line)
  const engine = startProject(factory, line, true)
  try {
    const reference = new EngineRecording(engine)
    for (let step = 1; step <= 90; step++) {
      engine.step()
      if (step === 1 || step % 3 === 0) reference.sample()
    }
    const { start, end } = reference.history
    const expected = reference.history.clip(start, end)
    expect(run.history.clip(start, end).times).toEqual(expected.times)
    expect(run.history.tags.clip(start, end)).toEqual(reference.tags.clip(start, end))
    expect(run.history.sample(end)!.frame.positions).not.toEqual(run.history.sample(start)!.frame.positions)
    for (const t of expected.times) {
      const frame = run.history.sample(t)!.frame
      const direct = reference.history.sample(t)!.frame
      expect(recordedBodies(frame)).toEqual(recordedBodies(direct))
      expect(frame.tags).toEqual(direct.tags)
    }
  } finally { engine.dispose() }
})

it('streams a dense bank between script-host frames, including changes hidden by an alias', async () => {
  const bank = buildPackage({ ...manifest, id: 'test.dense' }, `oip Bank {
    output lamps: [bool; 10000] = "Lamp";
    for i in 0..len(lamps) { write lamps[i] = !previous(lamps)[i]; }
  }`)
  const alias = buildPackage({ ...manifest, id: 'test.alias' }, callback)
  const mixed = sceneToProject({
    version: SCENE_VERSION, packages: [bank, alias],
    parts: [
      { id: 'p', type: 'part', packageId: bank.id, position: [0, 1, 0], rotationY: 0, params: {} },
      { id: 'alias', type: 'part', packageId: alias.id, position: [1, 1, 0], rotationY: 0, params: { light: 'Lamp[9999]' } },
    ],
  })
  mixed.simHz = 260
  const run = await recordProject(mixed, 0.05, 'test')
  expect(run.backend).toBe('worker')
  expect(run.history.count).toBe(2)
  const { tags, end } = run.history
  const changes = tags.changesOf('Lamp[9999]', 0, end, 'p')
  expect(changes.map(c => Math.round(c.t * 260))).toEqual(Array.from({ length: 12 }, (_, i) => i + 1))
  expect(changes.at(-1)!.value).toBe(true)
  expect(tags.valueAt('Lamp[9999]', end, 'alias')!.value).toBe(false)
}, 30000)

it('keeps every writer in a dense burst without embedding replay inputs', async () => {
  const wide = `oip Bank {
    input pulse: bool = "Pulse";
    output light: [bool; 10000] = "Light";
    for i in 0..len(light) { write light[i] = pulse; }
  }`
  const run = await recordProject(project(wide, source.slice(source.indexOf('VAR_OUTPUT'))), 0.05, 'test')
  expect(run.backend).toBe('linked')
  const header = JSON.parse(new TextDecoder().decode(run.packets[0]!))
  expect(header.times).toEqual([0.01, 0.05])
  expect(header.replay).toBeUndefined()
  for (const tag of ['Light[0]', 'Light[9999]']) {
    expect(header.tags.changes.filter((row: unknown[]) => row[1] === tag && row[3] === 'p').slice(-3)).toEqual([
      [0.02, tag, false, 'p'], [0.03, tag, true, 'p'], [0.04, tag, false, 'p'],
    ])
  }
}, 30000)

describe('scan recording', () => {
  const scanSource = 'VAR n : DINT; pulse : BOOL; END_VAR n := n + 1; pulse := NOT pulse;'
  const runs = [{ controller: null, source: scanSource, periodSec: 0.005 }]

  it('keeps selected one-scan pulses in a headless recording without adding inputs', async () => {
    const contacts = await initContacts()
    const engine = new SimulationEngine(contacts, { version: 4, parts: [] }, { hz: 60, recordInputs: true })
    try {
      const capture = new EngineRecording(engine, undefined, ['Pulse', 'missing'])
      engine.input({ type: 'runProgram', runs })
      capture.sample()
      for (let i = 0; i < 61; i++) {
        engine.step()
        if (i % 6 === 0) capture.sample()
      }
      const scans = capture.history.scans
      expect(scans.info().ranges).toEqual([{ keys: ['Pulse'], from: 0, to: 1, missing: ['missing'] }])
      expect(scans.read('pulse')!.changes).toHaveLength(200)
      expect(scans.read('pulse', 0, 1.1)).toBeUndefined()
      expect(scans.at(0.007)).toEqual({ Pulse: true })
      const { ranges } = scans.clip(0.007, 0.013)!
      expect(ranges[0]).toMatchObject({ from: 0.007, to: 0.013, initial: { Pulse: true } })
      expect(ranges[0]!.changes).toHaveLength(1)
      const data = JSON.parse(new TextDecoder().decode(capture.file('test', true)[0]))
      expect(data.scans.ranges[0].changes).toHaveLength(200)
      expect(data.replay.log.inputs).toHaveLength(1)
      expect(reproduce(contactFactory(contacts), data.replay.log).mismatch).toBeNull()
      engine.input({ type: 'stopProgram' })
      engine.step()
      engine.input({ type: 'runProgram', runs })
      engine.step()
      capture.sample()
      expect(scans.info().ranges).toHaveLength(2)
      expect(scans.read('pulse', 0, 62 / 60)).toBeUndefined()
    } finally {
      engine.dispose()
    }
  })

  it('reports missing releases and restarts from a fresh baseline after overflow', async () => {
    const contacts = await initContacts()
    const engine = new SimulationEngine(contacts, { version: 4, parts: [] }, { hz: 60 })
    try {
      const capture = new EngineRecording(engine, undefined, ['n', 'pulse'])
      engine.input({ type: 'runProgram', runs: [{ ...runs[0]!, periodSec: 0.001 }] })
      engine.step()
      capture.sample()
      for (let i = 0; i < 180; i++) engine.step()
      capture.sample()
      engine.step()
      capture.sample()
      const scans = capture.history.scans
      expect(scans.info().changesOmitted).toBe(6000)
      expect(scans.read('n', 1, 2)).toBeUndefined()
      expect(scans.read('n')!.valueAtFrom).toBe(3000)
      expect(scans.read('n')!.changes[0]).toMatchObject({ value: 3001, scan: 1 })
    } finally {
      engine.dispose()
    }
  })
})

describe('scan trace', () => {
  it('captures both edges inside a physics tick, in scan order, including text and changes of type', () => {
    const trace = new ScanTrace(['Pulse', 'Name', 'Gone', 'Value'], [false, 'A', undefined, 0], 1 / 60)
    const values = [true, 'B', undefined, false]
    trace.scan(0.01, values)
    trace.scan(0.02, values)
    values[0] = false
    values[1] = 'A'
    trace.scan(0.03, values)
    expect(trace.finish()).toEqual({
      from: 0.01, scans: 3, initial: { Pulse: false, Name: 'A', Value: 0 }, missing: ['Gone'],
      changes: [
        { scan: 1, t: 0.01, tag: 'Pulse', value: true },
        { scan: 1, t: 0.01, tag: 'Name', value: 'B' },
        { scan: 1, t: 0.01, tag: 'Value', value: false },
        { scan: 3, t: 0.03, tag: 'Pulse', value: false },
        { scan: 3, t: 0.03, tag: 'Name', value: 'A' },
      ],
    })
  })

  it('reports a bounded prefix and counts only changes that were omitted', () => {
    const trace = new ScanTrace(['Count'], [0], 0)
    for (let i = 1; i <= 405; i++) trace.scan(i / 100, [i])
    trace.scan(4.06, [405])
    const out = trace.finish()
    expect(out.changes).toHaveLength(400)
    expect(out.changes.at(-1)).toEqual({ t: 4, tag: 'Count', scan: 400, value: 400 })
    expect(out).toMatchObject({ scans: 406, changesOmitted: 5 })
  })

  it('bounds text in the thread reply and isolates successive traces', () => {
    const text = 'a'.repeat(40_000)
    const trace = new ScanTrace(['Large'], [text], 0)
    const second = new ScanTrace(['Count'], [NaN], 0)
    trace.scan(1, [text + '!'])
    second.scan(1, [NaN])
    second.scan(2, [1])
    expect(trace.finish()).toMatchObject({ changes: [], changesOmitted: 1 })
    expect(second.finish().changes).toEqual([{ t: 2, scan: 2, tag: 'Count', value: 1 }])
    expect(() => new ScanTrace(['TooLarge'], [text + text], 0)).toThrow(/too large/)
  })
})
