import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { compileComponents } from '../core/parts/componentProgram'
import { catalogSignals } from '../core/parts/partCatalog'
import { instantiatePartScript, resolvePartParams } from '../core/parts/partScript'
import type { PackageManifest } from '../core/parts/partPackage'
import { SCENE_VERSION, type SceneJSON } from '../core/types'
import { LocalPlcLink, type TagValue } from '../plc'
import { buildPackage } from './buildPackage'
import { linked } from './fixtures/linkedWorld'
import { RecordDecoder } from './frameWire'
import { nativePorts } from './nativePlcPlan'
import initContacts from './contactModule'
import { DeviceRuntime } from './deviceRuntime'
import { SimulationEngine } from './engine'
import { threaded } from './plcThreadFixture'
import { resumeCheckpoint } from './reproduce'
import { signalNames } from './signalNames'
import { validatePart } from './validatePart'
import { SimWorld } from './world'

const contacts = await initContacts()
const dir = 'examples/oip-script/array-io/'
const manifest = JSON.parse(readFileSync(dir + 'manifest.json', 'utf8')) as PackageManifest
const alarm = readFileSync(dir + 'behavior.oips', 'utf8')

const relay = `oip Relay {
  input eyes: [bool; 10000] = "Eye";
  output lamps: [bool; 10000] = "Lamp";
  for i in 0..len(eyes) { write lamps[i] = eyes[i]; }
}`

function scene(source: string, params: Record<string, string> = {}): SceneJSON {
  return { version: SCENE_VERSION, packages: [buildPackage(manifest, source)], parts: [
    { id: 'p', type: 'part', packageId: manifest.id, position: [0, 1, 0], rotationY: 0, params },
  ] }
}

it('publishes wide PLC baselines, changed cells and retained columns to the editor', async () => {
  const source = `VAR_INPUT Lamp : ARRAY[0..9999] OF BOOL; END_VAR
    VAR_OUTPUT Eye : ARRAY[0..9999] OF BOOL; END_VAR
    VAR Scans : DINT; END_VAR
    Scans := Scans + 1;
    Eye[0] := TRUE;
    Eye[9999] := Scans >= 2;`
  const bank = (base: string) => Array.from({ length: 10_000 }, (_, i) => base + '[' + i + ']')
  const wired = { inputs: bank('Lamp'), outputs: bank('Eye') }
  const run = await linked(scene(relay), [
    { type: 'setDrivenTags', tags: wired.outputs },
    {
      type: 'runProgram', runs: [{ source, wired, controller: null, periodSec: 0.01 }],
      nativePorts: nativePorts([new LocalPlcLink(source, wired)]),
    },
  ])
  const inputs = new RecordDecoder<TagValue>()
  const outputs = new RecordDecoder<TagValue>()
  let cursor = 0
  const sample = async (steps: number, seq: number) => {
    const last = await run.step(steps, seq)
    for (; cursor < run.posted.length; cursor++) {
      const msg = run.posted[cursor]!
      if (msg.type !== 'frame' || !msg.plc) continue
      const plc = msg.plc
      inputs.accept(plc.inputs, plc.ioPatches?.inputs, !!plc.ioKept?.includes('inputs'))
      outputs.accept(plc.outputs, plc.ioPatches?.outputs, !!plc.ioKept?.includes('outputs'))
    }
    return last.plc!
  }
  await sample(2, 1)
  const first = outputs.value!
  expect(Object.keys(first)).toHaveLength(10_000)
  expect(first['Eye[0]']).toBe(true)
  expect(first['Eye[9999]']).toBe(false)
  const second = await sample(1, 2)
  const update = run.posted.filter(m => m.type === 'frame').at(-1)!
  expect(update.recordPatches?.tags?.cells?.p?.set).toEqual({ 'Lamp[9999]': true })
  expect(run.frames.records.tags?.p?.['Lamp[9999]']).toBe(true)
  expect(second.ioPatches?.outputs?.set).toEqual({ 'Eye[9999]': true })
  expect(first['Eye[9999]']).toBe(false)
  expect(outputs.value!['Eye[9999]']).toBe(true)
  expect(inputs.value!['Lamp[0]']).toBe(true)
  expect(inputs.value!['Lamp[9999]']).toBe(false)
  const third = await sample(1, 3)
  expect(third.ioPatches?.inputs?.set).toEqual({ 'Lamp[9999]': true })
  expect(third.ioKept).toContain('outputs')
  const retained = inputs.value
  const fourth = await sample(1, 4)
  expect(fourth.ioKept).toEqual(['inputs', 'outputs'])
  expect(inputs.value).toBe(retained)
  expect(inputs.value!['Lamp[9999]']).toBe(true)
  expect(run.transfers).toBe(0)
  expect(run.legacy).toHaveLength(0)
})

it('keeps wide bindings private and uses the edited program, schema and resolved tags', () => {
  function bind(source: string, params: Record<string, string> = {}, key = (tag: string) => tag) {
    const { def } = instantiatePartScript(source)
    const op = compileComponents(def!, resolvePartParams(def!.params, params), key)![0]
    if (op?.kind !== 'logic') throw Error('Expected a logic program')
    return op
  }
  const initial = bind('oip Probe { output q: real = "Q"; state x: number = -0; write q = x; }')
  expect(initial.registers[0]).toBe(0)
  const first = bind(relay)
  const code = first.code.slice()
  first.code.length = 0
  first.fields.push('bad')
  first.inputs[0]!.tag = 'bad'
  first.outputs[9999]!.tag = 'bad'
  const next = bind(relay)
  expect(next.inputs[0]!.tag).toBe('Eye[0]')
  expect(next.outputs[9999]!.tag).toBe('Lamp[9999]')
  expect(next.code).toEqual(code)
  expect(next.fields).not.toContain('bad')

  expect(bind(relay.replace('= eyes[i]', '= !eyes[i]')).code).not.toEqual(code)
  expect(bind(relay, { lamps: 'Light' }).outputs[9999]!.tag).toBe('Light[9999]')
  expect(bind(relay, {}, tag => tag.toUpperCase()).inputs[0]!.tag).toBe('EYE[0]')
  expect(() => bind(relay, { eyes: 'constructor' })).toThrow(/Invalid tag/)
  const shorter = bind(relay.replaceAll('10000', '4096'))
  expect(shorter.inputs).toHaveLength(4096)
  expect(shorter.outputs).toHaveLength(4096)
}, 30000)

it.each(['local', 'threaded'])('connects a JS producer to a 10,000-channel OIP relay via the %s PLC', mode => {
  const project = scene(relay)
  const producer = buildPackage({ ...manifest, id: 'test.producer' }, `
    let pulse = false
    definePart({
      params: { tag: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Pulse' } },
      step(ctx) { pulse = !pulse; ctx.writeTag(ctx.params.tag, pulse) }
    })`)
  project.packages!.push(producer)
  project.parts.push({ id: 'producer', type: 'part', packageId: producer.id, position: [1, 1, 0], rotationY: 0, params: {} })
  const inputs = Array.from({ length: 10000 }, (_, i) => 'Lamp[' + i + ']')
  const outputs = Array.from({ length: 10000 }, (_, i) => 'Eye[' + i + ']')
  const source = `VAR_INPUT Pulse : BOOL; Lamp : ARRAY[0..9999] OF BOOL; END_VAR
    VAR_OUTPUT Eye : ARRAY[0..9999] OF BOOL; END_VAR
    Eye := Lamp;
    Eye[0] := Pulse;
    Eye[1] := Lamp[9999];
    Eye[9999] := NOT Pulse;`
  const run = new SimulationEngine(contacts, project, { hz: 100, recordTags: true })
  try {
    run.input({ type: 'setDrivenTags', tags: outputs })
    const runs = [{ controller: null, periodSec: 0.01, source, wired: { inputs: [...inputs, 'Pulse'], outputs } }]
    if (mode === 'threaded') run.attach({ type: 'runProgram', runs }, threaded(runs).thread)
    else run.input({ type: 'runProgram', runs })
    run.step(true)
    const bus = run.world['bus']
    expect(bus.plan.devices.count).toBe(1)
    const first = run.world.behaviorTagWrites()
    expect(first.Pulse).toBe(true)
    expect(inputs.every(name => first[name] === false)).toBe(true)
    const lamps = bus.partIndex().byId.get('p')!
    const initial = lamps.tags!
    const names = signalNames(initial)
    expect(names).toEqual(inputs)
    let plcNames: readonly string[] | undefined
    run.world.drainTagChanges()
    const lit = [[0], [9999], [0, 1], [9999]]
    for (const [i, indices] of lit.entries()) {
      run.step(true)
      const tags = run.world.behaviorTagWrites()
      expect(tags.Pulse).toBe(i % 2 === 1)
      expect(inputs.every((name, j) => tags[name] === indices.includes(j))).toBe(true)
      expect(signalNames(lamps.tags!)).toBe(names)
      const changes = run.world.drainTagChanges()
      const lampsChanged = changes.filter(change => change.part === 'p').map(change => change.tag)
      const last = lit[i - 1] ?? []
      expect(lampsChanged).toEqual(inputs.filter((_, j) => last.includes(j) !== indices.includes(j)))
      if (!i) {
        plcNames = signalNames(bus.tags)
        expect(plcNames).toEqual(outputs)
      } else expect(signalNames(bus.tags)).toBe(plcNames)
    }
    expect(initial['Lamp[9999]']).toBe(false)
  } finally { run.dispose() }
}, 30000)

it('publishes sparse and dense 10,000-cell changes without mutating frames or overriding a later JS writer', () => {
  const project = scene(`oip Lamps {
    input pulse: bool = "Pulse";
    input full: bool = "Full";
    output lamps: [bool; 10000] = "Lamp";
    for i in 0..len(lamps) { write lamps[i] = full || (pulse && i == 9999); }
  }`)
  const alias = buildPackage({ ...manifest, id: 'test.alias' }, `definePart({
    params: { tag: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Lamp[9999]' } },
    step(ctx) { ctx.writeTag(ctx.params.tag, false) }
  })`)
  project.packages!.push(alias)
  project.parts.push({ id: 'alias', type: 'part', packageId: alias.id, position: [1, 1, 0], rotationY: 0, params: {} })
  const world = new SimWorld(contacts, project)
  try {
    const bus = world['bus']
    world.setBehaviorDrivenTags(['Pulse', 'Full'])
    function tick(Pulse: boolean, Full: boolean) {
      world.setBehaviorInputTags({ Pulse, Full })
      world.step()
      return bus.outputSignals()!
    }
    const image = tick(false, false)
    const owner = bus.partIndex().byId.get('p')!
    const bank = owner.logicTags!
    expect(bank.changed).toHaveLength(10000)
    const first = world.frame().tags!.p!
    const held = image.capture()
    const last = 'Lamp[9999]'
    expect(image.names[9999]).toBe(last)
    expect(image.slot(last)).toBe(10000)
    expect(tick(true, false)).toBe(image)
    expect(owner.logicTags).toBe(bank)
    expect(bank.changed[0]).toBe(9999)
    const sparse = owner.tags!
    expect(sparse[last]).toBe(true)
    expect(image.read(9999)).toBe(true)
    expect(image.read(image.slot(last))).toBe(false)
    expect(world.behaviorTagWrites()[last]).toBe(false)
    tick(true, true)
    const all = owner.tags!
    expect(Object.values(all).every(value => value === true)).toBe(true)
    expect(image.read(0)).toBe(true)
    const revision = bus.tagRevision
    tick(false, true)
    expect(bus.tagRevision).toBe(revision)
    expect(owner.tags).toBe(all)
    tick(false, false)
    expect(owner.logicTags).toBe(bank)
    expect(image.read(0)).toBe(false)
    expect(image.read(9999)).toBe(false)
    expect(first[last]).toBe(false)
    expect(held()['Lamp[0]']).toBe(false)
    expect(sparse['Lamp[0]']).toBe(false)
    expect(sparse[last]).toBe(true)
    expect(all['Lamp[0]']).toBe(true)
  } finally { world.dispose() }
}, 30000)

it('feeds a changed wide real output into the next scan without a snapshot read', () => {
  const world = new SimWorld(contacts, scene(`oip Accumulator {
    output levels: [real; 10000] = "Level";
    write levels[9999] = previous(levels)[9999] + 0.25;
  }`))
  try {
    world.step()
    const initial = world.frame().tags!.p!
    const image = world['bus'].outputSignals()!
    for (let scan = 2; scan <= 5; scan++) {
      world.step()
      expect(world['bus'].outputSignals()!.read(9999)).toBe(scan * 0.25)
    }
    expect(image.read(0)).toBe(0)
    expect(initial['Level[9999]']).toBe(0.25)
    expect(world.frame().tags!.p!['Level[9999]']).toBe(1.25)
  } finally { world.dispose() }
}, 30000)

it.each(['indexed', 'reference'] as const)('clears stale, unwired and blank array inputs in %s mode', signalMode => {
  const script = `oip Disconnect {
    input eyes: [bool; 10000] = "Eye";
    input wire: bool = "Wire";
    output lamps: [bool; 10000] = "Lamp";
    output wired: bool = "Wired";
    for i in 0..len(eyes) { write lamps[i] = eyes[i] || driven(eyes)[i]; }
    write wired = wire || driven(wire);
  }`
  for (const blank of [false, true]) {
    const world = new SimWorld(contacts, scene(script, blank ? { eyes: '', wire: '' } : {}), { signalMode })
    try {
      world.setBehaviorInputTags({ 'Eye[0]': true, 'Eye[9999]': true, '[0]': true, Wire: true })
      for (const tags of [['Eye[0]', 'Wire'], ['Eye[9999]', '[0]'], []]) {
        world.setBehaviorDrivenTags(tags)
        world.step()
        expect(world.behaviorTagWrites()).toMatchObject({
          'Lamp[0]': !blank && tags.includes('Eye[0]'),
          'Lamp[9999]': !blank && tags.includes('Eye[9999]'),
          Wired: !blank && tags.includes('Wire'),
        })
      }
    } finally { world.dispose() }
  }
}, 30000)

it('refreshes the Rust port view after memory growth and row reuse', () => {
  function logic(length: number) {
    const { def } = instantiatePartScript(`oip Copy {
      input x: [real; ${length}] = "X";
      output y: [real; ${length}] = "Y";
      for i in 0..len(x) { write y[i] = x[i]; }
    }`)
    const op = compileComponents(def!, resolvePartParams(def!.params, {}), name => name)![0]!
    if (op.kind !== 'logic') throw Error('Expected a logic program')
    return op
  }
  const devices = new DeviceRuntime()
  const small = logic(4)
  devices.bindLogic(0, small)
  const first = devices.logicIO(0, small)
  first[3] = 9.5
  const wide = logic(10000)
  devices.bindLogic(1, wide)
  const fresh = devices.logicIO(0, small)
  expect(fresh[3]).toBe(9.5)
  expect(fresh.buffer).toBe(devices.wasm.memory.buffer)
  devices.release(0, small)
  devices.bindLogic(0, wide)
  const commands = devices.commands(1)
  commands[0] = 0
  commands[1] = 1
  const data = devices.logicIO(0, wide)
  expect(data).toHaveLength(20000)
  data[9999] = -2.25
  devices.execute(1, 1 / 60)
  expect(devices.logicIO(0, wide)[19999]).toBe(-2.25)
  expect(devices.logicIO(1, wide)[19999]).toBe(0)
})

it('validates SDK tag lengths and supplies indexed names to JS callbacks', () => {
  const callback = `definePart({
    params: {
      sensor: { type: 'tag', dir: 'in', stType: 'REAL', length: 128, default: 'Source' },
      result: { type: 'tag', dir: 'out', stType: 'REAL', length: 128, default: 'Result' },
    },
    react(ctx) {
      for (let i = 0; i < 128; i++) {
        const suffix = '[' + i + ']'
        ctx.writeNumber(ctx.params.result + suffix, ctx.readNumber(ctx.params.sensor + suffix) + 1)
      }
    }
  })`
  expect(validatePart(manifest, callback).ok).toBe(true)
  for (const length of ['0', '1.5', '1048577', '"4"']) {
    const result = validatePart(manifest, callback.replace('length: 128', 'length: ' + length))
    expect(result.diagnostics.map(d => d.message).join(' ')).toContain('tag array')
  }
  const world = new SimWorld(contacts, scene(callback))
  try {
    world.setBehaviorDrivenTags(['Source[127]'])
    for (const value of [2, 4]) {
      world.setBehaviorInputTags({ 'Source[127]': value })
      world.step()
      expect(world.behaviorTagWrites()).toMatchObject({ 'Result[0]': 1, 'Result[127]': value + 1 })
    }
  } finally { world.dispose() }
})

it('binds 10,000 channels through three editable tag names and restores feedback', () => {
  const project = scene(alarm, { eyes: 'Fault', lamps: 'Alarm' })
  expect(project.packages![0]!.params).toMatchObject({
    eyes: { type: 'tag', dir: 'in', stType: 'BOOL', length: 10000 },
    lamps: { type: 'tag', dir: 'out', stType: 'BOOL', length: 10000 },
  })
  expect(catalogSignals(project.packages![0]!)).toMatchObject([
    { name: 'eyes', length: 10000 }, { name: 'reset' }, { name: 'lamps', length: 10000 },
  ])
  const run = new SimulationEngine(contacts, project, { recordInputs: true })
  const copies: SimulationEngine[] = []
  try {
    const faults = Object.fromEntries(Array.from({ length: 10000 }, (_, i) => ['Fault[' + i + ']', i % 3 === 0]))
    run.input({ type: 'setDrivenTags', tags: [...Object.keys(faults), 'Reset'] })
    run.input({ type: 'setTags', tags: faults })
    run.step()
    const first = run.world.behaviorTagWrites()
    expect(Object.keys(first)).toHaveLength(10000)
    expect(first).toMatchObject({ 'Alarm[0]': true, 'Alarm[64]': false, 'Alarm[9999]': true })
    expect(run.world['bus'].plan.devices.count).toBe(1)
    // Checkpoint a changed numeric column before any reader requests the new named frame.
    run.input({ type: 'setTags', tags: { 'Fault[65]': true } })
    run.step()
    const point = run.nativeCheckpoint(reason => { throw Error(JSON.stringify(reason)) })!
    try {
      copies.push(point.restore())
      copies.push(resumeCheckpoint(contacts, run.checkpoint()))
      for (const r of [run, ...copies]) {
        r.input({ type: 'setTags', tags: { 'Fault[0]': false, 'Fault[64]': true, 'Fault[9999]': false } })
        r.step()
        expect(r.world.behaviorTagWrites()).toMatchObject({ 'Alarm[0]': true, 'Alarm[64]': true, 'Alarm[65]': true, 'Alarm[9999]': true })
        r.input({ type: 'setTags', tags: { Reset: true } })
        r.step()
        expect(Object.values(r.world.behaviorTagWrites()).every(value => value === false)).toBe(true)
      }
    } finally { point.dispose() }
  } finally {
    for (const r of copies) r.dispose()
    run.dispose()
  }
}, 30000)

it('matches the SDK context and indexed reads with typed elements and out-of-range indices', () => {
  const project = scene(`oip Readings {
    input idx: int = "Index";
    input samples: [real; 80] = "Value";
    output selected: real = "Selected";
    output active: [bool; 80] = "Active";
    output counter: [dint; 80] = "Count";
    state totals: [number; 80] = [0; 80];
    for i in 0..len(samples) {
      next totals[i] = totals[i] + (samples[i] > 0 ? 1 : 0);
      write counter[i] = totals[i];
      write active[i] = driven(samples)[i];
    }
    write selected = samples[idx];
  }`)
  for (const signalMode of ['indexed', 'reference'] as const) {
    const world = new SimWorld(contacts, project, { signalMode })
    try {
      world.setBehaviorDrivenTags(['Index', 'Value[79]'])
      for (const [step, index] of [79, -1, 80].entries()) {
        world.setBehaviorInputTags({ Index: index, 'Value[79]': 3.5 })
        world.step()
        expect(world.behaviorTagWrites()).toMatchObject({
          Selected: index === 79 ? 3.5 : 0, 'Active[78]': false, 'Active[79]': true, 'Count[79]': step + 1, 'Count[78]': 0,
        })
      }
    } finally { world.dispose() }
  }
})

it('compiles and executes 10,000 independent scalar inputs and outputs', () => {
  const declarations = Array.from({ length: 10000 }, (_, i) =>
    'input x' + i + ': dint = "X' + i + '"; output y' + i + ': dint = "Y' + i + '"; write y' + i + ' = x' + i + ';')
  const world = new SimWorld(contacts, scene('oip Scalars {\n' + declarations.join('\n') + '\n}'))
  try {
    world.setBehaviorDrivenTags(['X0', 'X123', 'X9999'])
    world.setBehaviorInputTags({ X0: 11, X123: -456, X9999: 789 })
    world.step()
    const outputs = world.behaviorTagWrites()
    expect(Object.keys(outputs)).toHaveLength(10000)
    expect(outputs).toMatchObject({ Y0: 11, Y122: 0, Y123: -456, Y9999: 789 })
  } finally { world.dispose() }
}, 30000)
