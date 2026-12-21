import { expect, it } from 'vitest'
import { emptyScene } from '../core/scene/scene'
import { LocalPlcLink, type WiredBindings } from '../plc'
import type { Aliases } from '../plc/link/plcLink'
import { buildPackage } from './buildPackage'
import contacts from './contactModule'
import { SimulationEngine } from './engine'
import { linked, linkedReview } from './fixtures/linkedWorld'
import { networkArrays } from './fixtures/networkArrays'
import { panelWiring } from './fixtures/panelWiring'
import { nativePorts } from './nativePlcPlan'
import type { PlcRun } from './plcGroup'
import { projectControllers } from './projectRuntime'
import type { MainToWorker } from './protocol'
import { replayInto } from './replayRun'

it('rewires part ports around a live peer array link and verifies both recorded boundaries', async () => {
  const { scene, controller } = networkArrays()
  const { programs, links, driven } = projectControllers(scene, '', controller, 10)
  const west = programs.find(p => p.machinePlc === 'West')!
  const run = await linked(scene, [
    { type: 'setDrivenTags', tags: driven! },
    { type: 'runProgram', runs: programs, nativePorts: nativePorts(links) },
  ])
  expect((await run.step(3, 1)).plc?.outputs).toMatchObject({ 'West.Result': 10, 'East.Result': 10 })
  for (const add of [true, false]) {
    const wired = { ...west.wired, inputs: add ? ['West.Rx[0]'] : [], outputs: add ? ['West.Tx[0]'] : [] }
    await run.session.command({ type: 'rebindProgram', controller: west.controller!, wired })
    await run.session.command({ type: 'setDrivenTags', tags: [...driven!, ...wired.outputs] })
    expect(run.transfers).toBe(0)
    expect(run.legacy).toEqual([])
    const frame = await run.step(add ? 97 : 100, add ? 2 : 3)
    expect(frame.plc?.outputs).toMatchObject({
      'West.Tx[65536]': add ? 493 : 993, 'East.Tx[65536]': add ? 497 : 997,
    })
    expect(Object.hasOwn(frame.plc?.outputs ?? {}, 'West.Tx[0]')).toBe(add)
  }
  const log = await run.readRun(4)
  const review = await linkedReview()
  const variables = ['West.Result', 'East.Result']
  for (const time of [1, 2]) {
    const sample = await review({ ...(time === 1 && { log }), seek: { time, variables } })
    expect(sample).toMatchObject({ worldHash: log.checks[time - 1]!.world, plcHash: log.checks[time - 1]!.plc })
    expect(sample.states[0].plc.variables).toEqual({ 'West.Result': 500 * time - 7, 'East.Result': 500 * time - 3 })
  }
})

it('counts a deferred press before attachment and a later press in linked Play and replay', async () => {
  const { scene } = panelWiring()
  const source = `VAR_INPUT Unwired : BOOL; END_VAR VAR_OUTPUT Pulses : DINT; END_VAR
    VAR Held : BOOL; END_VAR
    IF NOT Unwired AND NOT Held THEN Pulses := Pulses + 1; END_IF;
    Held := NOT Unwired;`
  const wired = { inputs: ['Unwired'], outputs: ['Pulses'] }
  const press = { type: 'usePart', partId: 'panel' } as const
  const run = await linked(scene, [
    press,
    { type: 'setDrivenTags', tags: wired.outputs },
    { type: 'runProgram', runs: [{ source, controller: null, periodSec: 0.01, wired }],
      nativePorts: nativePorts([new LocalPlcLink(source, wired)]) },
  ])
  expect((await run.step(100, 1)).plc?.outputs).toEqual({ Pulses: 1 })
  await run.session.command(press)
  expect((await run.step(100, 2)).plc?.outputs).toEqual({ Pulses: 2 })
  expect(run.transfers).toBe(0)
  expect(run.legacy).toEqual([])
  const log = await run.readRun(3)
  expect(log.inputs.map(({ step, input }) => [step, input.type])).toEqual([
    [0, 'usePart'], [0, 'setDrivenTags'], [0, 'runProgram'], [100, 'usePart'],
  ])
  const engine = new SimulationEngine(await contacts(), scene, { hz: 100 })
  try {
    expect(replayInto(engine, log)).toMatchObject({ step: 200, checked: 2, mismatch: null })
  } finally { engine.dispose() }
  const review = await linkedReview()
  const sample = await review({ log, seek: { time: 2, variables: ['Pulses'] } })
  expect(sample).toMatchObject({ worldHash: log.finalWorld, plcHash: log.checks[1]!.plc })
  expect(sample.states[0].plc.variables).toEqual({ Pulses: 2 })
})

it.each([
  ['setForces', 'before', 99], ['setForces', 'after', 17],
  ['forceTag', 'before', 99], ['forceTag', 'after', 116],
  ['writePlcVars', 'before', 99], ['writePlcVars', 'after', 116],
  ['setScanPeriod', 'before', 99], ['setScanPeriod', 'after', 49],
  ['rebindProgram', 'before', 99], ['rebindProgram', 'after', 0],
  ['controlMachinePlc', 'before', 99], ['controlMachinePlc', 'after', 0],
] as const)('orders deferred %s %s attachment in linked Play and both replays', async (type, order, count) => {
  const { scene } = panelWiring()
  const source = `VAR Unwired : BOOL; END_VAR VAR_OUTPUT Count : DINT; END_VAR
    IF NOT Unwired THEN Count := Count + 1; END_IF;`
  const machine = type === 'controlMachinePlc'
  const name = machine ? 'West.Count' : 'Count'
  const wired = { inputs: [], outputs: [] }
  const runs: PlcRun[] = machine ? [
    { controller: null, source: '', instances: [], network: [], wired },
    { controller: '$machine/West', machinePlc: 'West', instances: ['West'], wired,
      source: `PROGRAM Station ${source} END_PROGRAM CONFIGURATION C RESOURCE R ON PLC
        TASK T(INTERVAL := T#10ms, PRIORITY := 1); PROGRAM West WITH T : Station;
      END_RESOURCE END_CONFIGURATION` },
  ] : [{ controller: null, source, periodSec: 0.01, wired }]
  const ports = nativePorts(runs.map(r => new LocalPlcLink(r.source, wired, machine)))
  const attach: MainToWorker = { type: 'runProgram', runs, nativePorts: ports }
  // The panel's normally closed contact only reaches a controller wired to it.
  const commands: Record<typeof type, MainToWorker> = {
    setForces: { type: 'setForces', forces: { Count: 17 } },
    forceTag: { type: 'forceTag', name, value: 17 },
    writePlcVars: { type: 'writePlcVars', values: { Count: 17 } },
    setScanPeriod: { type: 'setScanPeriod', periodSec: 0.02 },
    rebindProgram: { type: 'rebindProgram', wired: { inputs: ['Unwired'], outputs: [] } },
    controlMachinePlc: { type: 'controlMachinePlc', name: 'West', action: 'stop' },
  }
  const command = commands[type]
  const run = await linked(scene, [
    { type: 'setDrivenTags', tags: [name] },
    ...(order === 'before' ? [command, attach] : [attach, command]),
  ])
  const frame = await run.step(100, 1)
  expect(run.transfers).toBe(0)
  expect(run.legacy).toEqual([])
  expect(frame.plc?.outputs?.[name]).toBe(count)
  const log = await run.readRun(2)
  const engine = new SimulationEngine(await contacts(), scene, { hz: 100 })
  try {
    expect(replayInto(engine, log)).toMatchObject({ step: 100, checked: 1, mismatch: null })
  } finally { engine.dispose() }
  const review = await linkedReview()
  const sample = await review({ log, seek: { time: 1, variables: [name] } })
  expect(sample).toMatchObject({ worldHash: log.finalWorld, plcHash: log.checks[0]!.plc })
  expect(sample.states[0].plc.variables[name]).toBe(count)
}, 15_000)

async function expectWatchOnly(source: string, wired: WiredBindings, expected: Record<string, boolean | number | string>) {
  const { scene } = panelWiring()
  const link = new LocalPlcLink(source, wired)
  expect(link.inputs).toEqual([])
  expect(link.outputs).toEqual([])
  const run = await linked(scene, [
    { type: 'setDrivenTags', tags: [] },
    { type: 'runProgram', nativePorts: nativePorts([link]),
      runs: [{ source, controller: null, periodSec: 0.01, wired }] },
  ])
  expect((await run.step(5, 1)).plc?.outputs).toEqual({})
  await run.session.command({ type: 'rebindProgram', wired })
  expect((await run.step(95, 2)).plc?.outputs).toEqual({})
  expect(run.transfers).toBe(0)
  const log = await run.readRun(3)
  const engine = new SimulationEngine(await contacts(), scene, { hz: 100 })
  try {
    expect(replayInto(engine, log).mismatch).toBeNull()
  } finally { engine.dispose() }
  const review = await linkedReview()
  const sample = await review({ log, seek: { time: 1, variables: [...wired.inputs, ...wired.outputs] } })
  expect(sample).toMatchObject({ worldHash: log.checks[0]!.world, plcHash: log.checks[0]!.plc })
  expect(sample.states[0].plc.outputs.values).toEqual({})
  expect(sample.states[0].plc.variables).toEqual(expected)
}

it.each(['VAR', 'VAR_GLOBAL', 'VAR_OUTPUT'])('keeps %s aggregate fields in Watch and off the signal bus', async section => {
  const source = `TYPE Result : STRUCT Active : BOOL; Ended : BOOL; END_STRUCT; END_TYPE
    ${section} Status : Result; Matrix : ARRAY[0..1,0..1] OF BOOL; END_VAR
    Status.Active := NOT Status.Ended; Matrix[1,0] := Status.Active;`
  const wired = { inputs: ['Status.Ended'], outputs: ['Status.Active', 'Matrix[1,0]'] }
  await expectWatchOnly(source, wired, { 'Status.Ended': false, 'Status.Active': true, 'Matrix[1,0]': true })
})

it('keeps 64-bit integers exact in Watch and off the signal bus on rebind and replay', async () => {
  const source = `VAR_INPUT Inert : LINT; END_VAR VAR_OUTPUT Wide : LINT; END_VAR
    VAR Rows : ARRAY[0..9999] OF LINT; Sample AT %IL0 : LINT; END_VAR
    Wide := LINT#9007199254740993; Rows[9999] := -9;`
  const wired = { inputs: ['Inert', '%IL0'], outputs: ['Wide', 'Rows[9999]'] }
  await expectWatchOnly(source, wired, { Inert: 0, '%IL0': 0, Wide: '9007199254740993', 'Rows[9999]': -9 })
})

it('keeps long-word addresses local even when they hold floating-point values', async () => {
  const source = `VAR Sample AT %IL0 : LREAL; Total AT %QL0 : LREAL; END_VAR Total := Sample + 1.5;`
  const wired = { inputs: ['%IL0', 'Sample'], outputs: ['%QL0', 'Total'] }
  await expectWatchOnly(source, wired, { '%IL0': 0, Sample: 0, '%QL0': 1.5, Total: 1.5 })
})

it('keeps ladder state and its sole-instance alias readable without adding ports', async () => {
  const source = `PROGRAM Panel VAR I : BOOL := TRUE; J : BOOL; END_VAR
    LADDER |P I| (J); END_LADDER END_PROGRAM
    CONFIGURATION C RESOURCE R ON PLC
      TASK T(INTERVAL := T#10ms, PRIORITY := 1);
      PROGRAM Line WITH T : Panel;
    END_RESOURCE END_CONFIGURATION`
  const wired = { inputs: ['LD_E1'], outputs: ['Line.LD_E1'] }
  await expectWatchOnly(source, wired, { LD_E1: false, 'Line.LD_E1': false })
})

it.each([1, 2047])('resolves bare nested writes and forces through index %i across controller changes', async last => {
  function attach(instance: string) {
    const source = `TYPE Sample : STRUCT Count : DINT; History : ARRAY[-1..1] OF INT; END_STRUCT; END_TYPE
      PROGRAM Panel
      VAR State : Sample; Cells : ARRAY[-2..${last}] OF Sample; END_VAR
      VAR_OUTPUT Readout : DINT; END_VAR
      Readout := State.Count + Cells[-2].History[-1] + Cells[${last}].History[1];
      END_PROGRAM CONFIGURATION C RESOURCE R ON PLC
        TASK T(INTERVAL := T#10ms, PRIORITY := 1);
        PROGRAM ${instance} WITH T : Panel;
      END_RESOURCE END_CONFIGURATION`
    const link = new LocalPlcLink(source)
    const ports = nativePorts([link])
    const standalone = nativePorts([link], false)
    expect(standalone).toEqual({ inputs: [], outputs: [instance + '.Readout', 'Readout'],
      aliases: { Readout: instance + '.Readout' }, watchInstance: instance + '.' })
    if (last === 1) expect(ports).toEqual(standalone)
    else expect(ports).toMatchObject({ ...standalone, watchLayout: expect.anything() })
    expect((link.aliases as Aliases).built).toBe(false)
    return { type: 'runProgram' as const, nativePorts: ports, runs: [{ source, controller: null }] }
  }
  const run = await linked(emptyScene(), [attach('Line')])
  for (const seq of [1, 2]) {
    if (seq === 2) await run.session.command(attach('Station'))
    await run.session.command({ type: 'writePlcVars', values: { 'state.count': seq, [`cells[${last}].history[1]`]: 2 } })
    await run.session.command({ type: 'setForces', forces: { 'Cells[-2].History[-1]': 40 } })
    expect((await run.step(3, seq)).plc?.outputs).toMatchObject({ Readout: 42 + seq })
  }
  expect(run.transfers).toBe(0)
  expect(run.legacy).toEqual([])
})

it('preserves an empty array selection in recordings from either worker and after reattachment', async () => {
  const source = `PROGRAM Panel VAR_OUTPUT Lamps : ARRAY[-2..3] OF BOOL; END_VAR Lamps[-2] := TRUE;
    END_PROGRAM CONFIGURATION C RESOURCE R ON PLC
      TASK T(INTERVAL := T#10ms, PRIORITY := 1);
      PROGRAM Line WITH T : Panel;
    END_RESOURCE END_CONFIGURATION`
  const { scene } = panelWiring()
  const program = { type: 'runProgram' as const, runs: [{ source, controller: null, periodSec: 0.01 }] }
  const attach = { ...program, nativePorts: nativePorts([new LocalPlcLink(source)]) }
  const run = await linked(scene, [attach])
  expect((await run.step(100, 1)).plc?.outputs).toEqual({})
  await run.session.command(attach)
  expect((await run.step(100, 2)).plc?.outputs).toEqual({})
  const log = await run.readRun(3)
  const engine = new SimulationEngine(await contacts(), scene, { hz: 100, recordInputs: true })
  try {
    engine.input(program)
    for (let i = 0; i < 100; i++) engine.step()
    for (const saved of [log, engine.readRun()!]) {
      const review = await linkedReview()
      expect(saved.checks).toHaveLength(saved === log ? 2 : 1)
      for (const { step, world, plc } of saved.checks) {
        const seek = { time: step / 100, variables: ['Lamps[-2]'] }
        const sample = await review(step === 100 ? { log: saved, seek } : { seek })
        expect(sample).toMatchObject({ worldHash: world, plcHash: plc })
        expect(sample.states[0].plc.variables).toEqual({ 'Lamps[-2]': true })
        expect(sample.states[0].plc.outputs.values).toEqual({})
      }
    }
  } finally { engine.dispose() }
})

it.each([2, 9999])('keeps only the wired elements of a declared I/O array through index %i', async last => {
  const source = `PROGRAM Panel
    VAR_INPUT Eyes : ARRAY[0..${last}] OF BOOL; END_VAR
    VAR_OUTPUT Lamps : ARRAY[0..${last}] OF BOOL; END_VAR
    Lamps[0] := NOT Eyes[1]; Lamps[${last}] := TRUE;
    END_PROGRAM CONFIGURATION C RESOURCE R ON PLC
      TASK T(INTERVAL := T#10ms, PRIORITY := 1);
      PROGRAM Line WITH T : Panel;
    END_RESOURCE END_CONFIGURATION`
  const wired = { inputs: ['Eyes[1]'], outputs: ['Lamps[0]'] }
  const run = await linked(emptyScene(), [
    { type: 'setDrivenTags', tags: wired.outputs },
    { type: 'runProgram', nativePorts: nativePorts([new LocalPlcLink(source, wired)]),
      runs: [{ source, controller: null, periodSec: 0.01, wired }] },
  ])
  expect((await run.step(100, 1)).plc?.outputs).toEqual({ 'Lamps[0]': true })
  const log = await run.readRun(2)
  const review = await linkedReview()
  const sample = await review({ log, seek: { time: 1, variables: wired.outputs } })
  expect(sample.plcHash).toBe(log.checks[0]!.plc)
  expect(sample.states[0].plc.outputs.values).toEqual({ 'Lamps[0]': true })
  const outputs = [`Lamps[${last}]`]
  await run.session.command({ type: 'rebindProgram', wired: { inputs: [], outputs } })
  await run.session.command({ type: 'setDrivenTags', tags: outputs })
  expect(run.transfers).toBe(0)
  expect((await run.step(100, 3)).plc?.outputs).toEqual({ [outputs[0]!]: true })
  const replay = await linkedReview()
  const after = await replay({ log: await run.readRun(4), seek: { time: 2, variables: outputs } })
  expect(after.states[0].plc.outputs.values).toEqual({ [outputs[0]!]: true })
})

it.each([
  ['RUN AT %IX0.1 : BOOL', false],
  ['RUN : LINT := LINT#9007199254740993', '9007199254740993'],
] as const)('preserves the global %s when the sole instance has a matching output name', async (global, value) => {
  const source = `VAR_GLOBAL ${global}; END_VAR
    PROGRAM Panel VAR_OUTPUT Run : BOOL; END_VAR Run := TRUE; END_PROGRAM
    CONFIGURATION C RESOURCE R ON PLC
      TASK T(INTERVAL := T#10ms, PRIORITY := 1);
      PROGRAM Line WITH T : Panel;
    END_RESOURCE END_CONFIGURATION`
  const link = new LocalPlcLink(source)
  expect(link.outputs).toEqual(['Line.Run'])
  const run = await linked(emptyScene(), [
    { type: 'setDrivenTags', tags: link.outputs },
    { type: 'runProgram', nativePorts: nativePorts([link]), runs: [{ source, controller: null }] },
  ])
  expect((await run.step(100, 1)).plc?.outputs).toEqual({ 'Line.Run': true })
  const review = await linkedReview()
  const seek = { time: 1, variables: ['Run', 'RUN', 'Line.Run'] }
  const sample = await review({ log: await run.readRun(2), seek })
  expect(sample.states[0].plc.outputs.values).toEqual({ 'Line.Run': true })
  expect(sample.states[0].plc.variables).toEqual({ Run: value, RUN: value, 'Line.Run': true })
})

it.each([2, 9999])('reserves global names and array bases through index %i during rebind and replay', async last => {
  const source = `VAR_GLOBAL CELLS : ARRAY[-2..0] OF DINT; SPEED : DINT := 7; END_VAR
    PROGRAM Panel VAR_OUTPUT Cells : ARRAY[0..${last}] OF DINT; END_VAR
    VAR Speed : DINT; END_VAR
    Speed := 11; Cells[0] := 41; Cells[${last}] := 43; END_PROGRAM
    CONFIGURATION C RESOURCE R ON PLC
      TASK T(INTERVAL := T#10ms, PRIORITY := 1);
      PROGRAM Line WITH T : Panel;
    END_RESOURCE END_CONFIGURATION`
  const link = new LocalPlcLink(source)
  const key = `Cells[${last}]`
  const wired = { inputs: [], outputs: ['CELLS[0]', 'Cells[0]', key, 'Line.' + key, 'Speed', 'SPEED', 'Line.Speed'] }
  const bound = link.withBindings(wired)
  expect(bound.outputs).toEqual(['CELLS[0]', 'Line.' + key, 'SPEED', 'Line.Speed'])
  const run = await linked(emptyScene(), [
    { type: 'runProgram', nativePorts: nativePorts([link]), runs: [{ source, controller: null }] },
  ])
  await run.step(5, 1)
  await run.session.command({ type: 'rebindProgram', wired })
  await run.session.command({ type: 'setDrivenTags', tags: bound.outputs })
  const expected = { 'CELLS[0]': 0, ['Line.' + key]: 43, SPEED: 7, 'Line.Speed': 11 }
  expect((await run.step(95, 2)).plc?.outputs).toEqual(expected)
  expect(run.transfers).toBe(0)
  const review = await linkedReview()
  const seek = { time: 1, variables: ['Cells[0]', 'Line.Cells[0]', key, 'Speed', 'Line.Speed'] }
  const sample = await review({ log: await run.readRun(3), seek })
  expect(sample.states[0].plc.outputs.values).toEqual(expected)
  expect(sample.states[0].plc.variables).toEqual({ 'Cells[0]': 0, 'Line.Cells[0]': 41, [key]: 43, Speed: 7, 'Line.Speed': 11 })
})

it('uses declared tag spelling on live rebind even when Watch accepts other spellings', async () => {
  const { scene } = panelWiring()
  const source = `VAR unwired : BOOL; Lamps : ARRAY[-2..2] OF BOOL; Cells : ARRAY[0..9999] OF BOOL; END_VAR
    VAR_OUTPUT Alarm : BOOL; END_VAR Alarm := unwired; Lamps[-2] := TRUE; Cells[9999] := TRUE;`
  const wired = { inputs: [], outputs: [] }
  const edit = { inputs: ['Unwired'], outputs: ['lamps[-2]', 'cells[9999]', 'Lamps[1]'] }
  const link = new LocalPlcLink(source, wired)
  const bound = link.withBindings(edit)
  expect(bound.inputs).toEqual([])
  expect(bound.outputs).toEqual(['Alarm', 'Lamps[1]'])
  const run = await linked(scene, [
    { type: 'setDrivenTags', tags: link.outputs },
    { type: 'runProgram', nativePorts: nativePorts([link]),
      runs: [{ source, controller: null, periodSec: 0.01, wired }] },
  ])
  await run.step(5, 1)
  expect(run.frames.records.tags?.panel?.Unwired).toBe(true)
  await run.session.command({ type: 'rebindProgram', wired: edit })
  await run.session.command({ type: 'setDrivenTags', tags: bound.outputs })
  expect((await run.step(95, 2)).plc?.outputs).toEqual({ Alarm: false, 'Lamps[1]': false })
  expect(run.transfers).toBe(0)
  const log = await run.readRun(3)
  const engine = new SimulationEngine(await contacts(), scene, { hz: 100 })
  try {
    expect(replayInto(engine, log).mismatch).toBeNull()
  } finally { engine.dispose() }
})

it('reassigns a sparse array output before step one and restores the change from a saved log', async () => {
  const source = 'VAR Samples : ARRAY[0..9999] OF DINT; END_VAR Samples[9999] := Samples[9999] + 1;'
  const wired = { inputs: [], outputs: ['Samples[0]'] }
  const fresh = { inputs: [], outputs: ['Samples[9999]'] }
  const run = await linked(emptyScene(), [
    { type: 'setDrivenTags', tags: wired.outputs },
    { type: 'runProgram', nativePorts: nativePorts([new LocalPlcLink(source, wired)]),
      runs: [{ source, controller: null, periodSec: 0.01, wired }] },
    { type: 'rebindProgram', wired: fresh },
    { type: 'setDrivenTags', tags: fresh.outputs },
  ])
  const frame = await run.step(100, 1)
  expect(frame.plc?.outputs).toEqual({ 'Samples[9999]': 99 })
  const log = await run.readRun(2)
  const review = await linkedReview()
  const sample = await review({ log, seek: { time: 1, variables: fresh.outputs } })
  expect(sample.plcHash).toBe(log.checks[0]!.plc)
  expect(sample.states[0].plc.variables).toEqual({ 'Samples[9999]': 99 })
})

it('refreshes a shared logic output when an external controller takes over the beam', async () => {
  const { scene } = panelWiring()
  const copy = buildPackage({
    id: 'test.copy', name: 'Copy',
    geometry: { kind: 'rig', links: [{ name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] }], joints: [] },
  }, 'oip Copy { input a: bool = "Drive"; output b: bool = "Sense"; write b = a; }')
  const run = await linked({
    ...scene, packages: [...scene.packages!, copy], parts: [
      { type: 'part', id: 'first', packageId: copy.id, position: [0, 0, 0], rotationY: 0, params: {} },
      { type: 'part', id: 'last', packageId: 'oip.diffuse-sensor', position: [2, 0.5, -1], rotationY: 0,
        params: { tag: 'Sense' } },
    ],
  }, [
    { type: 'setDrivenTags', tags: ['Drive'] },
    { type: 'setTags', tags: { Drive: true } },
  ])
  await run.step(2, 1)
  expect(run.frames.records.tags?.first?.Sense).toBe(true)
  expect(run.frames.records.tags?.last?.Sense).toBe(false)

  // The new logic value matches the beam's last sample but changes the first part's own reading.
  await run.session.command({ type: 'setDrivenTags', tags: ['Drive', 'Sense'] })
  await run.session.command({ type: 'setTags', tags: { Drive: false, Sense: true } })
  await run.step(1, 2)
  expect(run.frames.records.tags?.first?.Sense).toBe(false)
  expect(run.frames.records.tags?.last?.Sense).toBeUndefined()
  await run.step(2, 3)
  expect(run.frames.records.tags?.first?.Sense).toBe(false)
  expect(run.transfers).toBe(0)
})

it('rewires a live sensor and lamp in linked Wasm and replays both sides of the edit', async () => {
  const { scene, source, edit, updates } = panelWiring()
  const wired = { inputs: [], outputs: [] }
  const run = await linked(scene, [
    { type: 'setDrivenTags', tags: [] },
    { type: 'runProgram', nativePorts: nativePorts([new LocalPlcLink(source, wired)]),
      runs: [{ source, controller: null, periodSec: 0.01, wired }] },
  ])
  await run.step(5, 1)
  expect(run.frames.records.tags?.panel?.Unwired).toBe(true)
  for (const update of updates) await run.session.command(update)
  expect(run.transfers).toBe(0)
  expect(run.legacy).toHaveLength(0)
  await run.step(95, 2)
  expect(run.frames.records.tags?.panel).toEqual({ Eye: true })
  expect(run.frames.records.lamps?.panel?.cap).toBe(true)
  const log = await run.readRun(3)
  expect(log.inputs.filter(row => row.input.type === 'rebindProgram')).toEqual([{ step: 5, input: edit }])
  for (const live of [true, false]) {
    const review = await linkedReview()
    const seek = { time: 1, variables: ['Eye', 'Run', 'Count'] }
    const sample = await review(live ? { port: await run.livePort(), seek } : { log, seek })
    expect(sample).toMatchObject({ worldHash: log.finalWorld, plcHash: log.checks[0]!.plc })
    expect(sample.states[0].plc.variables).toEqual({ Eye: true, Run: true, Count: 99 })
    for (const step of [4, 6, 7]) {
      const earlier = await review({ seek: { ...seek, time: step / 100 } })
      expect(earlier.states[0].plc.variables).toEqual({ Eye: step >= 7, Run: step >= 7, Count: step - 1 })
    }
    expect(await review({ seek })).toEqual(sample)
  }
  const engine = new SimulationEngine(await contacts(), scene, { hz: 100 })
  try {
    expect(replayInto(engine, log).mismatch).toBeNull()
  } finally { engine.dispose() }
})
