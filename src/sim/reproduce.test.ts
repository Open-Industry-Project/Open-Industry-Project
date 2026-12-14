import { readFileSync } from 'node:fs'
import initJolt from 'jolt-physics/wasm'
import { expect, it } from 'vitest'
import { clearPackages } from '../core/parts/partRegistry'
import { PlcGroup } from './plcGroup'
import { applyInput, needsScan } from './runInputs'
import { SimWorld } from './world'
import { RunRecorder, type RunLog } from './runLog'
import { reproduce } from './reproduce'

const jolt = await initJolt()
const empty = { version: 4 as const, parts: [] }

it('keeps the replayable prefix and preserves repeated external writes', () => {
  const w = new SimWorld(jolt, empty)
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
    expect(reproduce(jolt, log).mismatch).toBeNull()
  } finally {
    w.dispose()
  }
})

it('checks the final frame between checkpoints', () => {
  const w = new SimWorld(jolt, empty)
  const recorder = new RunRecorder(empty, w.hz)
  w.step()
  const log = recorder.read(w)
  w.dispose()
  expect(reproduce(jolt, log).mismatch).toBeNull()
  expect(reproduce(jolt, { ...log, finalWorld: log.finalWorld ^ 1 }).mismatch).toBe('world')
})

const demo = process.env.OIP_DEMO_RUN
it.runIf(demo)('reproduces the editor demo in Node with inline PLC scans', () => {
  const log: RunLog = JSON.parse(readFileSync(demo!, 'utf8'))
  const result = reproduce(jolt, log)
  console.log('Headless replay', result)
  expect(result).toEqual({ mismatch: null, step: log.end, checked: log.checks.length })
  const withoutButton = { ...log, inputs: log.inputs.filter(i => i.input.type !== 'usePart') }
  expect(reproduce(jolt, withoutButton).mismatch).toBeTruthy()
  if (process.env.OIP_REPLAY_BENCH) measure(log)
  const changed = structuredClone(log)
  changed.checks[1]!.plc = changed.checks[1]!.plc! ^ 1
  expect(reproduce(jolt, changed)).toEqual({ mismatch: 'plc', step: changed.checks[1]!.step, checked: 1 })
}, 240000)

// Optional same-process A/B. Exclude world construction and compilation, include every subsequent input.
function measure(log: RunLog): void {
  const runs = log.inputs.find(i => i.input.type === 'runProgram')!.input
  if (runs.type !== 'runProgram') throw Error('Missing program')
  const once = (enabled: boolean) => {
    clearPackages()
    const w = new SimWorld(jolt, log.scene, { hz: log.hz })
    const plc = new PlcGroup(runs.runs)
    const recorder = enabled ? new RunRecorder(log.scene, log.hz) : null
    const dt = 1 / log.hz
    let next = 0
    let recordingMs = 0
    const start = performance.now()
    try {
      while (w.stepCount < log.end) {
        while (log.inputs[next]?.step === w.stepCount) {
          const { input } = log.inputs[next++]!
          recorder?.input(w, input)
          if (input.type === 'runProgram') continue
          if (input.type === 'stopProgram') throw Error('Unexpected detach')
          if (needsScan(input)) plc.beforeStep(w, dt)
          applyInput(w, log.scene, plc, input)
        }
        plc.beforeStep(w, dt)
        w.step()
        if (recorder?.due(w.stepCount)) {
          const t = performance.now()
          recorder.checkpoint(w, plc.stateHash())
          recordingMs += performance.now() - t
        }
      }
      const elapsed = performance.now() - start
      if (recorder) expect(recorder.read(w).checks).toEqual(log.checks)
      return { enabled, ms: Math.round(elapsed), recordingMs: +recordingMs.toFixed(2) }
    } finally {
      w.dispose()
    }
  }
  once(true)
  const samples = [false, true, true, false, true, false, false, true].map(once)
  console.log('Same-process demo A/B', samples)
}

it('keeps write order across a program replacement and detects a one-step shift', () => {
  const w = new SimWorld(jolt, empty, { hz: 60 })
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
    expect(reproduce(jolt, log)).toEqual({ step: 120, checked: 2, mismatch: null })
    const later = structuredClone(log)
    later.inputs.at(-1)!.step++
    expect(reproduce(jolt, later)).toEqual({ step: 120, checked: 1, mismatch: 'plc' })
    const reversed = structuredClone(log)
    reversed.inputs.push(...reversed.inputs.splice(-2).reverse())
    expect(reproduce(jolt, reversed).mismatch).toBe('plc')
  } finally {
    w.dispose()
  }
})
