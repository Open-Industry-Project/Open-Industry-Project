import { contactFactory, SimulationEngine } from './engine'
import initContacts from './contactModule'
import { describe, expect, it } from 'vitest'
import { PlcGroup } from './plcGroup'
import { ReplayBranch } from './replayBranch'
import { ReplayCursor } from './replayCursor'
import { reproduce } from './reproduce'
import { clipRunLog, RunRecorder, type RunLog } from './runLog'
import { stateAt } from './stateAt'
import { SimWorld } from './world'

const contacts = await initContacts()
const empty = { version: 4 as const, parts: [] }
const runs = [{
  source: 'PROGRAM Main VAR Count : DINT; T : TON; END_VAR Count := Count + 1; T(IN := TRUE, PT := T#10S); END_PROGRAM',
  controller: null, periodSec: 0.01,
}]

// A run recorded as the live worker records it, with the program's values noted at the steps asked about later.
function recordRun(): { log: RunLog; seen: Map<number, { count: unknown; et: unknown }> } {
  const w = new SimWorld(contacts, empty, { hz: 60 })
  const recorder = new RunRecorder(empty, w.hz)
  const plc = new PlcGroup(runs)
  recorder.input(w, { type: 'runProgram', runs })
  const seen = new Map<number, { count: unknown; et: unknown }>()
  try {
    for (let i = 0; i < 150; i++) {
      if (i === 30 || i === 45 || i === 90) {
        const watch = plc.snapshot().watch
        seen.set(i, { count: watch.Count, et: watch['T.ET'] })
      }
      plc.beforeStep(w, 1 / w.hz)
      if (i === 40) {
        for (const Count of [1000, 2000]) {
          recorder.input(w, { type: 'writePlcVars', values: { Count } })
          plc.write({ Count })
        }
      }
      w.step()
      if (recorder.due(w.stepCount)) recorder.checkpoint(w, plc.stateHash())
    }
    return { log: recorder.read(w), seen }
  } finally {
    w.dispose()
  }
}

const { log, seen } = recordRun()

it('reads a program variable and a block member at several times in one replay', () => {
  const r = stateAt(contactFactory(contacts), log, { times: [0.5, 0.75, 1.5], include: { plc: true }, variables: ['Count', 'T.ET', 'Nope'] })
  expect(r.divergedBy).toBeUndefined()
  expect(r.states.map((s) => s.step)).toEqual([30, 45, 90])
  for (const s of r.states) {
    const plc = s.plc as { variables: Record<string, unknown>; missing: string[] }
    expect(plc.variables).toEqual({ Count: seen.get(s.step)!.count, 'T.ET': seen.get(s.step)!.et })
    expect(plc.missing).toEqual(['Nope'])
    expect(s.verified).toBe(true)
    // The write at step 40 must be visible by step 45.
    if (s.step === 45) expect(plc.variables.Count).toBeGreaterThan(2000)
  }
})

it('lists the inputs before a time, a repeated write folded into one row', () => {
  const r = stateAt(null, log, { times: [0.75], include: { interventions: true }, window: 0.5 })
  expect(r.states[0]).toMatchObject({ step: 45, interventions: { rows: [{ type: 'writePlcVars', target: 'Count', count: 2, time: 40 / 60 }] } })
  const none = stateAt(null, log, { times: [0.5], include: { interventions: true }, window: 0.1 })
  expect(none.states[0]).toMatchObject({ interventions: { rows: [] } })
})

it('marks the states a diverged replay cannot vouch for, and stops at the first checkpoint after the last time', () => {
  const tampered = structuredClone(log)
  tampered.checks[1]!.world ^= 1
  const r = stateAt(contactFactory(contacts), tampered, { times: [0.5, 1.5], include: { plc: true }, variables: ['Count'] })
  expect(r.divergedBy).toBe(2)
  expect(r.states.map((s) => s.verified)).toEqual([true, false])
  // asked only up to 0.5 s, the replay ends at the checkpoint at 1 s and never reaches the tampered one
  expect(stateAt(contactFactory(contacts), tampered, { times: [0.5], include: { plc: true }, variables: ['Count'] }).divergedBy).toBeUndefined()
})

it('clips a saved log forward to the next checkpoint, so the whole clip replays and is checked at its end', () => {
  const clipped = clipRunLog(log, 70)
  expect(clipped).toMatchObject({ end: 120, finalWorld: log.checks[1]!.world })
  expect(clipped.checks.map((c) => c.step)).toEqual([60, 120])
  expect(reproduce(contactFactory(contacts), clipped)).toEqual({ step: 120, checked: 2, mismatch: null })
  // past the last checkpoint the whole log is kept
  expect(clipRunLog(log, 130)).toBe(log)
})

it('refuses a time past the recorded end', () => {
  expect(() => stateAt(contactFactory(contacts), log, { times: [3], include: { plc: true } })).toThrow(/0 to 2.5 s/)
})

it('keeps a verified world for forward seeks and rebuilds an unsupported earlier position in isolation', () => {
  const create = contactFactory(contacts)
  let starts = 0
  const cursor = new ReplayCursor(log, (scene, settings) => {
    starts++
    return create(scene, settings)
  })
  try {
    expect(cursor.seek(0.5, ['Count']).frame?.simTime).toBe(0.5)
    const replay = cursor.seek(1.5, ['count', 'T.ET'])
    expect(starts).toBe(1)
    expect(replay.states[0]?.plc?.variables).toEqual({ count: seen.get(90)!.count, 'T.ET': seen.get(90)!.et })
    expect(cursor.seek(0.75, ['Count']).states[0]?.plc?.variables?.Count).toBe(seen.get(45)!.count)
    expect(starts).toBe(2)
    expect(() => cursor.branch(90)).toThrow(/verified/)
    const fork = cursor.branch(45)
    try {
      expect(fork.world.stepCount).toBe(45)
      expect(fork.readRun()?.inputs).toEqual(log.inputs)
      fork.input({ type: 'writePlcVars', values: { Count: 6000 } })
      fork.step()
      expect(fork.controller!.snapshot().watch?.Count).toBe(6000)
    } finally { fork.dispose() }
    expect(cursor.seek(1.5, ['Count']).states[0]?.plc?.variables?.Count).toBe(seen.get(90)!.count)
  } finally { cursor.dispose() }
})

it('withholds the branch and historical frame if reconstruction does not match', () => {
  const tampered = structuredClone(log)
  tampered.checks[1]!.plc = 42
  const cursor = new ReplayCursor(tampered, contactFactory(contacts))
  try {
    expect(cursor.seek(1).states[0]?.verified).toBe(true)
    const replay = cursor.seek(1.5)
    expect(replay.divergedBy).toBe(2)
    expect(replay.fallback).toEqual({ reason: 'verification' })
    expect(replay.states[0]?.verified).toBe(false)
    expect(replay.frame).toBeUndefined()
    expect(replay.worldHash).toBeUndefined()
    expect(() => cursor.branch(90)).toThrow(/verified/)
    const earlier = cursor.seek(1)
    expect(earlier.states[0]?.verified).toBe(true)
    expect(earlier.fallback).toBeUndefined()
  } finally { cursor.dispose() }
})

describe('replay branch', () => {
  it('continues from the selected step without applying later inputs or editing the original program', () => {
    const engine = new SimulationEngine(contacts, { version: 4, parts: [] }, { hz: 60, recordInputs: true })
    const source = 'PROGRAM Main VAR Count : DINT; END_VAR Count := Count + 1; END_PROGRAM'
    engine.input({ type: 'runProgram', runs: [{ controller: null, periodSec: 1 / 60, source }] })
    for (let i = 0; i < 120; i++) {
      if (i === 60) engine.input({ type: 'writePlcVars', values: { Count: 9999 } })
      engine.step()
    }
    const branchLog = engine.readRun()!
    engine.dispose()
    const cursor = new ReplayCursor(branchLog, contactFactory(contacts))
    const branch = new ReplayBranch(cursor)
    try {
      const at = cursor.seek(1, ['Count'])
      const count = Number(at.states[0]?.plc?.variables?.Count)
      expect(at.worldHash).toBeDefined()
      expect(branch.run({ start: 60, variables: ['Count'] })).toMatchObject({ step: 60, source, watch: { Count: count } })
      expect(branch.run({ source: 'invalid' }).accepted).toBe(false)
      expect(branch.run({ source: source.replace('+ 1', '+ 10') }).accepted).toBe(true)
      expect(branch.run({ advance: 3 })).toMatchObject({ step: 63, watch: { Count: count + 21 } })
      branch.dispose()
      expect(() => branch.run({ advance: 1 })).toThrow(/No active/)
      expect(Number(cursor.seek(1.05, ['Count']).states[0]?.plc?.variables?.Count)).toBeGreaterThan(9999)
      expect(branchLog.inputs).toHaveLength(2)
    } finally {
      branch.dispose()
      cursor.dispose()
    }
  })
})
