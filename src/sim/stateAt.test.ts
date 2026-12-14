import initJolt from 'jolt-physics/wasm'
import { expect, it } from 'vitest'
import { PlcGroup } from './plcGroup'
import { reproduce } from './reproduce'
import { clipRunLog, RunRecorder, type RunLog } from './runLog'
import { stateAt } from './stateAt'
import { SimWorld } from './world'

const jolt = await initJolt()
const empty = { version: 4 as const, parts: [] }
const runs = [{
  source: 'PROGRAM Main VAR Count : DINT; T : TON; END_VAR Count := Count + 1; T(IN := TRUE, PT := T#10S); END_PROGRAM',
  controller: null, periodSec: 0.01,
}]

// A run recorded as the live worker records it, with the program's values noted at the steps asked about later.
function recordRun(): { log: RunLog; seen: Map<number, { count: unknown; et: unknown }> } {
  const w = new SimWorld(jolt, empty, { hz: 60 })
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
  const r = stateAt(jolt, log, { times: [0.5, 0.75, 1.5], include: { plc: true }, variables: ['Count', 'T.ET', 'Nope'] })
  expect(r.divergedBy).toBeUndefined()
  expect(r.states.map((s) => s.step)).toEqual([30, 45, 90])
  for (const s of r.states) {
    const plc = s.plc as { variables: Record<string, unknown>; missing: string[] }
    expect(plc.variables).toEqual({ Count: seen.get(s.step)!.count, 'T.ET': seen.get(s.step)!.et })
    expect(plc.missing).toEqual(['Nope'])
    expect(s.verified).toBe(true)
  }
  // the write at step 40 shows by step 45
  expect(Number((r.states[1]!.plc as { variables: { Count: number } }).variables.Count)).toBeGreaterThan(2000)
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
  const r = stateAt(jolt, tampered, { times: [0.5, 1.5], include: { plc: true }, variables: ['Count'] })
  expect(r.divergedBy).toBe(2)
  expect(r.states.map((s) => s.verified)).toEqual([true, false])
  // asked only up to 0.5 s, the replay ends at the checkpoint at 1 s and never reaches the tampered one
  expect(stateAt(jolt, tampered, { times: [0.5], include: { plc: true }, variables: ['Count'] }).divergedBy).toBeUndefined()
})

it('clips a saved log forward to the next checkpoint, so the whole clip replays and is checked at its end', () => {
  const clipped = clipRunLog(log, 70)
  expect(clipped).toMatchObject({ end: 120, finalWorld: log.checks[1]!.world })
  expect(clipped.checks.map((c) => c.step)).toEqual([60, 120])
  expect(reproduce(jolt, clipped)).toEqual({ step: 120, checked: 2, mismatch: null })
  // past the last checkpoint the whole log is kept
  expect(clipRunLog(log, 130)).toBe(log)
})

it('refuses a time past the recorded end', () => {
  expect(() => stateAt(jolt, log, { times: [3], include: { plc: true } })).toThrow(/0 to 2.5 s/)
})
