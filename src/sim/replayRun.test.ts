import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { clearPackages } from '../core/parts/partRegistry'
import initContacts from './contactModule'
import { contactFactory, SimulationEngine } from './engine'
import { PlcGroup } from './plcGroup'
import { replayInto, type ReplayPosition, type ReplayReport } from './replayRun'
import { reproduce } from './reproduce'
import { RunRecorder, type RunLog } from './runLog'
import { SimWorld } from './world'

const contacts = await initContacts()
const empty = { version: 4 as const, parts: [] }
const create = () => new SimulationEngine(contacts, empty, { hz: 60, recordInputs: true })

function record() {
  const run = create()
  try {
    for (let i = 0; i < 60; i++) run.step()
    run.input({ type: 'setTags', tags: { Start: true } })
    run.input({ type: 'setTags', tags: { Start: false } })
    for (let i = 0; i < 60; i++) run.step()
    run.input({ type: 'setTags', tags: { Start: true } })
    return run.readRun()!
  } finally { run.dispose() }
}

it('visits the checkpoint before its commands and replays every write once after a seek', () => {
  const log = record()
  const run = create()
  const checkpoints: ReplayPosition[] = []
  const observations: number[] = []
  const watch = {
    checkpoint(position: ReplayPosition) { checkpoints.push(position) },
    at() { observations.push(run.readRun()!.inputs.length) },
  }
  try {
    const first = replayInto(run, log, undefined, false, { ...watch, steps: [0, 60], stopAt: 60 })
    expect(first).toEqual({ step: 60, checked: 1, mismatch: null, stopped: true })
    expect(checkpoints).toEqual([{ step: 60, next: 0, checked: 1 }])
    const last = replayInto(run, log, undefined, false, { ...watch, steps: [60, 61, 120], stopAt: 120 }, checkpoints[0])
    expect(last).toEqual({ step: 120, checked: 2, mismatch: null })
    expect(checkpoints[1]).toEqual({ step: 120, next: 2, checked: 2 })
    expect(observations).toEqual([0, 0, 0, 2, 2])
    expect(run.readRun()).toEqual(log)
  } finally { run.dispose() }
})

it('withholds later save points after a comparison diverges even without a report', () => {
  const log = record()
  log.checks[0]!.world ^= 1
  const run = create()
  const saved: ReplayPosition[] = []
  try {
    const result = replayInto(run, log, undefined, true, {
      steps: [], stopAt: log.end, at() {}, checkpoint: p => saved.push(p),
    })
    expect(result.checked).toBe(2)
    expect(saved).toEqual([])
  } finally { run.dispose() }
})

it('keeps a nested comparison independent of the outer replay and its pending inputs', () => {
  const log = record()
  const outer = create(), inner = create()
  const report: ReplayReport = {}
  const changed = structuredClone(log)
  changed.checks[0]!.plc = changed.checks[0]!.plc === null ? 0 : null
  changed.checks[1]!.world ^= 1
  const saved: number[] = []
  try {
    const result = replayInto(outer, log, undefined, false, {
      steps: [60], stopAt: log.end,
      checkpoint: pos => saved.push(pos.step),
      at() {
        const nested = replayInto(inner, changed, report, true)
        expect(nested).toEqual({ step: log.end, checked: 2, mismatch: null })
        expect(outer.readRun()!.inputs).toHaveLength(0)
      },
    })
    expect(report).toMatchObject({ firstPlcDifference: 60, firstWorldDifference: 120 })
    expect(saved).toEqual([60, 120])
    expect(result).toEqual({ step: log.end, checked: 2, mismatch: null })
    expect(outer.readRun()).toEqual(log)
  } finally { outer.dispose(); inner.dispose() }
})

it('propagates a probe error and stops before applying that step’s inputs', () => {
  const log = record(), run = create()
  const failure = Error('probe failed')
  let error: unknown
  try {
    try {
      replayInto(run, log, undefined, false, {
        steps: [60, 61], stopAt: log.end,
        at() { throw failure },
      })
    } catch (cause) { error = cause }
    expect(error).toBe(failure)
    expect(run.world.stepCount).toBe(60)
    expect(run.readRun()!.inputs).toHaveLength(0)
  } finally { run.dispose() }
})

it('rejects a mismatched PLC before advancing physics and applying that step’s inputs', () => {
  const log = record()
  log.checks[0]!.plc = log.checks[0]!.plc === null ? 0 : null
  const run = create()
  try {
    expect(replayInto(run, log)).toEqual({ step: 60, checked: 0, mismatch: 'plc' })
    expect(run.world.stepCount).toBe(59)
    expect(run.readRun()!.inputs).toHaveLength(0)
  } finally { run.dispose() }
})

it('keeps the replayable prefix and preserves repeated external writes', () => {
  const w = new SimWorld(contacts, empty)
  try {
    const recorder = new RunRecorder(empty, w.hz, 720)
    const write = { type: 'setTags' as const, tags: { A: true } }
    recorder.input(w, write)
    recorder.input(w, write)
    w.step()
    recorder.input(w, write)
    w.step()
    const log = recorder.read(w)
    expect(log.inputs.map(i => i.step)).toEqual([0, 0])
    expect(log.cutoff).toBe('budget')
    expect(log.end).toBe(1)
    expect(reproduce(contactFactory(contacts), log).mismatch).toBeNull()
  } finally {
    w.dispose()
  }
})

it('checks the final frame between checkpoints', () => {
  const w = new SimWorld(contacts, empty)
  const recorder = new RunRecorder(empty, w.hz)
  w.step()
  const log = recorder.read(w)
  w.dispose()
  expect(reproduce(contactFactory(contacts), log).mismatch).toBeNull()
  expect(reproduce(contactFactory(contacts), { ...log, finalWorld: log.finalWorld ^ 1 }).mismatch).toBe('world')
})

it('keeps write order across a program replacement and detects a one-step shift', () => {
  const w = new SimWorld(contacts, empty, { hz: 60 })
  const recorder = new RunRecorder(empty, w.hz)
  const program = (increment: number) => [{
    source: `PROGRAM Main VAR Count : DINT; END_VAR Count := Count + ${increment}; END_PROGRAM`,
    controller: null, periodSec: 0.01,
  }]
  let plc = new PlcGroup(program(1))
  recorder.input(w, { type: 'runProgram', runs: program(1) })
  try {
    for (let i = 0; i < 120; i++) {
      if (i === 60) {
        recorder.input(w, { type: 'stopProgram' })
        plc = new PlcGroup(program(2))
        recorder.input(w, { type: 'runProgram', runs: program(2) })
      }
      plc.beforeStep(w, 1 / w.hz)
      if (i === 75) {
        for (const Count of [10, 20]) {
          recorder.input(w, { type: 'writePlcVars', values: { Count } })
          plc.write({ Count })
        }
      }
      w.step()
      if (recorder.due(w.stepCount)) recorder.checkpoint(w, plc.stateHash())
    }
    const log = recorder.read(w)
    expect(reproduce(contactFactory(contacts), log)).toEqual({ step: 120, checked: 2, mismatch: null })
    const later = structuredClone(log)
    later.inputs.at(-1)!.step++
    expect(reproduce(contactFactory(contacts), later)).toEqual({ step: 120, checked: 1, mismatch: 'plc' })
    const reversed = structuredClone(log)
    reversed.inputs.push(...reversed.inputs.splice(-2).reverse())
    expect(reproduce(contactFactory(contacts), reversed).mismatch).toBe('plc')
  } finally {
    w.dispose()
  }
})

// Invoked by e2e/verify-reproduce.mjs with OIP_DEMO_RUN pointing to a recorded demo log.
const demoLogPath = process.env.OIP_DEMO_RUN
if (demoLogPath) {
  it('reproduces the editor demo in Node with inline PLC scans', () => {
    const log: RunLog = JSON.parse(readFileSync(demoLogPath, 'utf8'))
    const result = reproduce(contactFactory(contacts), log)
    console.log('Headless replay', result)
    expect(result).toEqual({ mismatch: null, step: log.end, checked: log.checks.length })
    const withoutButton = { ...log, inputs: log.inputs.filter(i => i.input.type !== 'usePart') }
    expect(reproduce(contactFactory(contacts), withoutButton).mismatch).toBeTruthy()
    if (process.env.OIP_REPLAY_BENCH) measureDemo(log)
    const changed = structuredClone(log)
    changed.checks[1]!.plc = changed.checks[1]!.plc! ^ 1
    expect(reproduce(contactFactory(contacts), changed)).toEqual({ mismatch: 'plc', step: changed.checks[1]!.step, checked: 1 })
  }, 240000)
}

function measureDemo(log: RunLog): void {
  const once = (recordInputs: boolean) => {
    clearPackages()
    const engine = new SimulationEngine(contacts, log.scene, { hz: log.hz, recordInputs })
    let next = 0
    const start = performance.now()
    try {
      while (engine.world.stepCount < log.end) {
        while (log.inputs[next]?.step === engine.world.stepCount) engine.input(log.inputs[next++]!.input)
        engine.step()
      }
      const elapsed = performance.now() - start
      if (recordInputs) expect(engine.readRun()?.checks).toEqual(log.checks)
      return { enabled: recordInputs, ms: Math.round(elapsed) }
    } finally {
      engine.dispose()
    }
  }
  once(true)
  const samples = [false, true, true, false, true, false, false, true].map(once)
  console.log('Same-process demo A/B', samples)
}
