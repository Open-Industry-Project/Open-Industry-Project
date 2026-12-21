import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { defaultBuilding, emptyScene } from '../core/scene/scene'
import type { SdkPart } from '../core/types/parts'
import { LocalPlcLink, type TagValue } from '../plc'
import { buildPackage, type PackageManifest } from './buildPackage'
import { linked } from './fixtures/linkedWorld'
import { RecordDecoder } from './frameWire'
import { nativePorts } from './nativePlcPlan'
import type { MainToWorker } from './protocol'

function samples(run: Awaited<ReturnType<typeof linked>>) {
  const inputs = new RecordDecoder<TagValue>()
  const outputs = new RecordDecoder<TagValue>()
  let seq = 0
  let cursor = 0
  return async (steps = 1) => {
    const frame = await run.step(steps, ++seq)
    // Attach and detach commands can publish before the requested step.
    for (; cursor < run.posted.length; cursor++) {
      const msg = run.posted[cursor]!
      if (msg.type !== 'frame' || !msg.plc) continue
      const plc = msg.plc
      inputs.accept(plc.inputs, plc.ioPatches?.inputs, !!plc.ioKept?.includes('inputs'))
      outputs.accept(plc.outputs, plc.ioPatches?.outputs, !!plc.ioKept?.includes('outputs'))
    }
    return { frame, plc: frame.plc, inputs: frame.plc && inputs.value, outputs: frame.plc && outputs.value }
  }
}

it('decodes dense mixed values, sparse writes and fresh images after controller replacement', async () => {
  const source = `VAR_OUTPUT Signals : ARRAY[-3..60] OF DINT; Caption : STRING[12]; END_VAR
    VAR Ticks, i : DINT; END_VAR
    Ticks := Ticks + 1;
    IF Ticks = 1 THEN Caption := 'start';
    ELSIF Ticks = 2 THEN
      FOR i := -3 TO 60 DO Signals[i] := i + 11; END_FOR;
      Caption := 'many';
    ELSIF Ticks = 3 THEN Signals[-3] := -77; Caption := 'few';
    END_IF;`
  const wired = { inputs: [], outputs: Array.from({ length: 64 }, (_, i) => `Signals[${i - 3}]`) }
  const program: MainToWorker = {
    type: 'runProgram', runs: [{ controller: null, source, wired, periodSec: 0.01 }],
    nativePorts: nativePorts([new LocalPlcLink(source, wired)]),
  }
  const run = await linked({ ...emptyScene(), parts: [defaultBuilding()] }, [program])
  const sample = samples(run)
  const initial = (await sample(2)).outputs!
  expect(initial.Caption).toBe('start')
  const dense = await sample()
  expect(dense.outputs).toMatchObject({ 'Signals[-3]': 8, 'Signals[60]': 71, Caption: 'many' })
  expect(dense.plc?.ioPatches?.outputs?.values).toEqual(Object.values(dense.outputs!))
  const sparse = await sample()
  expect(sparse.outputs).toMatchObject({ 'Signals[-3]': -77, 'Signals[60]': 71, Caption: 'few' })
  expect(sparse.plc?.ioPatches?.outputs?.set).toEqual({ Caption: 'few', 'Signals[-3]': -77 })
  expect(initial['Signals[-3]']).toBe(0)
  expect(dense.outputs!['Signals[-3]']).toBe(8)
  await run.session.command({ type: 'forceTag', name: 'Caption', value: 'operator' })
  const held = await sample()
  expect(held.outputs).toBe(sparse.outputs)
  expect(held.plc?.ioKept).toContain('outputs')
  const write = await sample()
  expect(write.outputs!.Caption).toBe('operator')
  expect(write.plc?.ioPatches?.outputs?.set).toEqual({ Caption: 'operator' })
  await run.session.command({ type: 'stopProgram' })
  expect((await sample()).plc).toBeUndefined()
  await run.session.command(program)
  const attached = await sample()
  expect(attached.plc?.outputs).toEqual(initial)
  expect(attached.outputs).toEqual(initial)
  expect(run.transfers).toBe(0)
  expect(run.legacy).toHaveLength(0)
})

it('resets the dense PLC index after changing wiring order and dropping outputs', async () => {
  const source = `VAR_OUTPUT Signals : ARRAY[-3..60] OF DINT; END_VAR
    VAR Ticks, i : DINT; END_VAR
    Ticks := Ticks + 1;
    IF Ticks >= 4 THEN
      FOR i := -3 TO 60 DO Signals[i] := Ticks * 100 + i; END_FOR;
    END_IF;`
  const outputs = Array.from({ length: 64 }, (_, i) => `Signals[${i - 3}]`)
  const wired = { inputs: [], outputs }
  const run = await linked(emptyScene(), [
    { type: 'setDrivenTags', tags: outputs },
    { type: 'runProgram', runs: [{ controller: null, source, wired, periodSec: 0.01 }],
      nativePorts: nativePorts([new LocalPlcLink(source, wired)]) },
  ])
  const sample = samples(run)
  const first = await sample(2)
  expect(Object.keys(first.outputs!)).toEqual(outputs)
  const reversed = [...outputs].reverse()
  await run.session.command({ type: 'rebindProgram', wired: { inputs: [], outputs: reversed } })
  const next = await sample()
  expect(next.plc?.ioKept).toContain('outputs')
  const reordered = await sample()
  expect(Object.keys(reordered.plc!.outputs!)).toEqual(reversed)
  const dense = await sample()
  expect(dense.plc?.ioPatches?.outputs?.values).toEqual(reversed.map((_, i) => 460 - i))
  expect(dense.outputs).toMatchObject({ 'Signals[-3]': 397, 'Signals[60]': 460 })
  await run.session.command({ type: 'rebindProgram', wired: { inputs: [], outputs: ['Signals[60]'] } })
  await sample()
  expect((await sample()).outputs).toEqual({ 'Signals[60]': 660 })
  expect(dense.outputs!['Signals[-3]']).toBe(397)
  expect(run.transfers).toBe(0)
  expect(run.legacy).toHaveLength(0)
})

it('compacts the combined I/O of two small PLCs and keeps their same-named cells separate', async () => {
  const outputs = Array.from({ length: 32 }, (_, i) => `Lamp[${i}]`)
  const wired = { inputs: [], outputs }
  const runs = [null, 'Cell'].map(controller => ({
    controller, wired, periodSec: 0.01,
    source: `VAR_OUTPUT Lamp : ARRAY[0..31] OF BOOL; END_VAR
      VAR Ticks, i : DINT; END_VAR
      Ticks := Ticks + 1;
      IF Ticks = 2 THEN
        FOR i := 0 TO 31 DO Lamp[i] := TRUE; END_FOR;
      ${controller ? 'ELSIF Ticks = 3 THEN Lamp[31] := FALSE;' : ''}
      END_IF;`,
  }))
  const run = await linked(emptyScene(), [
    { type: 'setDrivenTags', tags: [...outputs, ...outputs.map(name => `Cell::${name}`)] },
    { type: 'runProgram', runs, nativePorts: nativePorts(runs.map(r => new LocalPlcLink(r.source, wired))) },
  ])
  const sample = samples(run)
  const first = await sample(2)
  expect(Object.keys(first.outputs!)).toHaveLength(64)
  const dense = await sample()
  expect(dense.outputs).toMatchObject({ 'Lamp[31]': true, 'Cell::Lamp[31]': true })
  const sparse = await sample()
  expect(sparse.outputs).toMatchObject({ 'Lamp[31]': true, 'Cell::Lamp[31]': false })
  expect(run.transfers).toBe(0)
  expect(run.legacy).toHaveLength(0)
  expect(dense.plc?.ioPatches?.outputs?.values).toBe('1'.repeat(64))
  expect(sparse.plc?.ioPatches?.outputs?.set).toEqual({ 'Cell::Lamp[31]': false })
})

it('records both signed zeros through a retained part, a sparse PLC patch and tag history', async () => {
  const manifest: PackageManifest = JSON.parse(readFileSync('examples/oip-script/array-io/manifest.json', 'utf8'))
  const probe = buildPackage(manifest, `oip Probe {
    input command: real = "Command";
    output row: [real; 128] = "Row";
    output delayed: real = "Delayed";
    write row[127] = command;
    write delayed = previous(row)[127];
  }`)
  const source = `VAR_INPUT Row : ARRAY[0..127] OF REAL; Delayed : REAL; END_VAR
    VAR_OUTPUT Echo : REAL; END_VAR Echo := Delayed;`
  const wired = { inputs: Array.from({ length: 128 }, (_, i) => `Row[${i}]`), outputs: [] }
  const part: SdkPart = { id: 'p', type: 'part', packageId: probe.id, position: [0, 1, 0], rotationY: 0, params: {} }
  const run = await linked({ ...emptyScene(), packages: [probe], parts: [part] }, [
    { type: 'setDrivenTags', tags: ['Echo', 'Command'] },
    { type: 'runProgram', runs: [{ controller: null, source, wired, periodSec: 0.01 }],
      nativePorts: nativePorts([new LocalPlcLink(source, wired)]) },
    { type: 'recordWatch', names: [], recordTags: true, epoch: 1 },
  ])
  const sample = samples(run)
  for (const value of [0, -0, 0]) {
    await run.session.command({ type: 'setTags', tags: { Command: value } })
    await sample()
    expect(run.frames.records.tags!.p!['Row[127]']).toBe(value)
    expect((await sample()).inputs!['Row[127]']).toBe(value)
    expect(run.frames.records.tags!.p!.Delayed).toBe(value)
    expect((await sample()).outputs!.Echo).toBe(value)
  }
  const changes = run.posted.flatMap(msg => msg.type === 'frame' ? msg.tagChanges ?? [] :
    msg.type === 'tagChanges' ? msg.changes : [])
  for (const key of ['Command', 'Row[127]', 'Delayed', 'Echo']) {
    expect(changes.filter(c => c.tag === key).map(c => c.value), key).toEqual([0, -0, 0])
  }
  expect(run.transfers).toBe(0)
})

it('combines dense and sparse panel updates with whole rows from a small part', async () => {
  const manifest: PackageManifest = JSON.parse(readFileSync('examples/oip-script/array-io/manifest.json', 'utf8'))
  const panel = buildPackage(manifest, `oip Panel {
    input primary: bool = "Power";
    input secondary: bool = "Signal";
    output lamps: [bool; 32] = "A";
    output bits: [bool; 32] = "B";
    for i in 0..32 {
      write lamps[i] = primary;
      write bits[i] = secondary && i < 16;
    }
  }`)
  const light = buildPackage({ ...manifest, id: 'example.small-light' }, `oip Light {
    input power: bool = "Other";
    output lamp: bool = "Q";
    write lamp = power;
  }`)
  const source = `VAR_INPUT A, B : ARRAY[0..31] OF BOOL; Q : BOOL; END_VAR
    VAR_OUTPUT Seen : BOOL; END_VAR Seen := A[31] AND B[15] AND Q;`
  const wired = { inputs: ['A', 'B'].flatMap(key => Array.from({ length: 32 }, (_, i) => `${key}[${i}]`)), outputs: [] }
  const part: SdkPart = { id: 'p', type: 'part', packageId: panel.id, position: [0, 1, 0], rotationY: 0, params: {} }
  const run = await linked({ ...emptyScene(), packages: [panel, light], parts: [
    part, { ...part, id: 'q', packageId: light.id, position: [1, 1, 0] },
  ] }, [
    { type: 'setDrivenTags', tags: ['Seen', 'Power', 'Signal', 'Other'] },
    { type: 'runProgram', runs: [{ controller: null, source, wired, periodSec: 0.01 }],
      nativePorts: nativePorts([new LocalPlcLink(source, wired)]) },
  ])
  const sample = samples(run)
  const first = await sample(2)
  const original = run.frames.records.tags!.p!
  expect(Object.keys(original)[0]).toBe('A[0]')
  await run.session.command({ type: 'setTags', tags: { Power: true, Signal: true, Other: true } })
  const dense = await sample()
  expect(dense.inputs).toBe(first.inputs)
  const previous = run.frames.records.tags!
  expect(previous.q!.Q).toBe(true)
  expect(previous.p).toMatchObject({ 'A[31]': true, 'B[15]': true, 'B[16]': false })
  await run.session.command({ type: 'setTags', tags: { Power: true, Signal: false, Other: false } })
  const sparse = await sample()
  expect(run.frames.records.tags!.q!.Q).toBe(false)
  expect(run.frames.records.tags!.p).toMatchObject({ 'A[31]': true, 'B[15]': false })
  expect(previous.p!['B[15]']).toBe(true)
  expect(original['A[31]']).toBe(false)
  expect(sparse.inputs).toMatchObject({ 'A[31]': true, 'B[15]': true, 'B[16]': false, Q: true })
  expect(sparse.plc?.ioPatches?.outputs?.set).toEqual({ Seen: true })
  await run.session.command({ type: 'rebindProgram', wired: { inputs: ['A[31]', 'B[15]'], outputs: [] } })
  await sample()
  const reduced = await sample()
  expect(reduced.inputs).toEqual({ 'A[31]': true, 'B[15]': false, Q: false })
  expect(run.transfers).toBe(0)
  expect(run.legacy).toHaveLength(0)
  expect(dense.frame.recordPatches?.tags?.cells?.p?.values).toBe('1'.repeat(48) + '0'.repeat(16))
  expect(sparse.frame.recordPatches?.tags?.cells?.p?.set).toMatchObject({ 'B[0]': false, 'B[15]': false })
})
