import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createServer } from '../../../scripts/lib/cliVite.mjs'
import { lockDownForParts } from '../../../scripts/lib/cliLockdown.mjs'
import { openWorker } from './worker-client.mjs'

const target = resolve(import.meta.dirname, '../target')
const exe = resolve(target, 'release', process.platform === 'win32' ? 'oip-headless.exe' : 'oip-headless')

// SES freezes the realm, so every Wasm comparison shares one Vite server.
let server
async function wasmServer() {
  if (!server) {
    server = await createServer()
    await lockDownForParts(server)
  }
  return server
}
after(() => server?.close())

test('100 Hz native PLC recordings match the browser with no layout and across live rewiring', {
  timeout: 60000,
}, async t => {
  const vite = await wasmServer()
  const load = path => vite.ssrLoadModule('/src/' + path + '.ts')
  const { emptyScene } = await load('core/scene/scene')
  const { panelWiring } = await load('sim/fixtures/panelWiring')
  const { nativeScene } = await load('sim/nativeScene')
  const { projectPhysics } = await load('sim/projectPhysics')
  const { replayInto } = await load('sim/replayRun')
  const physics = await projectPhysics()
  const hz = 100
  const standalone = { scene: emptyScene(), source: 'VAR_OUTPUT Count : DINT; END_VAR Count := Count + 1;', updates: [] }
  for (const { scene, source, updates, guided } of [{ ...standalone, guided: true }, { ...panelWiring(), guided: false }]) {
    const binding = { scene: nativeScene(scene, true), hz }
    const outputs = guided ? ['Count'] : []
    const commands = [
      { type: 'setDrivenTags', tags: outputs },
      { type: 'runProgram', runs: [{ controller: null, source, periodSec: 0.01, wired: { inputs: [], outputs: [] } }] },
    ]
    const worker = openWorker(exe)
    t.after(worker.close)
    worker.send({ type: 'compile', ...binding, recordInputs: true, ports: { inputs: [], outputs, aliases: {} },
      commands: [...commands, { type: 'setPaused', paused: true }] })
    const ready = await worker.receive('ready')
    assert.ok(ready.compiled && ready.plc)
    assert.equal(ready.guided, guided)
    worker.send({ type: 'step', steps: 5, seq: 1 })
    await worker.receive('stepped')
    for (const update of updates) worker.send(update)
    worker.send({ type: 'step', steps: 195, seq: 2 })
    await worker.receive('stepped')
    worker.send({ type: 'readRun', seq: 3 })
    const { log } = await worker.receive('runLog')
    worker.close()
    assert.deepEqual(log.inputs, [...commands.map(input => ({ step: 0, input })), ...updates.map(input => ({ step: 5, input }))])
    assert.deepEqual(log.checks.map(c => c.step), [100, 200])
    const reference = physics({ scene, packages: scene.packages })(scene, { hz })
    const recording = { ...log, hz, physics: guided ? 'industrial' : 'rust' }
    try {
      assert.deepEqual(replayInto(reference, recording), { step: 200, mismatch: null, checked: 2 })
    } finally { reference.dispose() }
    const review = openWorker(exe)
    t.after(review.close)
    const variables = guided ? ['Count'] : ['Count', 'Eye', 'Run']
    for (const [i, step] of [200, 100, 4, 6, 7, 200].entries()) {
      review.send(i === 0 ? { type: 'review', ...binding, rebind: true, step, log: recording, variables }
        : { type: 'seek', step, variables })
      const frame = await review.receive('frame')
      if (step >= hz) assert.deepEqual(frame.checkpoint, log.checks[step / hz - 1])
      assert.equal(frame.plc.watch.Count, step - 1)
      if (!guided) {
        // The edited button publishes on step 6. The next scan consumes it.
        assert.equal(frame.plc.watch.Eye, step >= 7)
        assert.equal(frame.plc.watch.Run, step >= 7)
      }
    }
    review.close()
  }
})

function observeConveyor(id) {
  let current
  const worker = openWorker(exe, undefined, frame => {
    current = frame.conveyorSpeeds?.[id] ?? frame.recordPatches?.conveyorSpeeds?.set?.[id] ?? current
  })
  return { worker, speed: () => current }
}

test('external process images work before step one, alone and beside a local PLC', {
  timeout: 30000,
}, async t => {
  const plan = JSON.parse(readFileSync(resolve(target, 'palletizer.world.json')))
  const conveyor = plan.parts.find(p => p.drive?.setpoint === 'Infeed')
  for (const local of [false, true]) {
    const { worker, speed } = observeConveyor(conveyor.id)
    t.after(worker.close)
    const { send, receive } = worker
    const tags = local ? ['Infeed', 'Cell::LineB.Pulses'] : ['Infeed']
    const commands = [
      { type: 'setDrivenTags', tags },
      { type: 'setTags', tags: { Infeed: 0.5 } },
      ...(local ? [{ type: 'runProgram', runs: [counter('Cell', 'LineB', 25)] }] : []),
      { type: 'setPaused', paused: true },
    ]
    const request = { scene: plan.binding.scene, hz: plan.hz,
      ...(local && { ports: { inputs: [], outputs: ['LineB.Pulses'], aliases: {} } }) }
    send({ type: 'compile', ...request, recordInputs: true, commands })
    const ready = await receive('ready')
    assert.ok(ready.compiled)
    assert.equal(ready.plc, local)
    send({ type: 'step', steps: 12, seq: 1 })
    await receive('stepped')
    assert.equal(speed(), 0.5)
    if (local) assert.ok(worker.frame.plc.outputs['Cell::LineB.Pulses'] > 0)
    send({ type: 'setTags', tags: {} })
    send({ type: 'step', steps: 12, seq: 2 })
    await receive('stepped')
    assert.equal(speed(), 0)
    send({ type: 'readRun', seq: 3 })
    const { log } = await receive('runLog')
    assert.deepEqual(log.inputs.slice(0, -1), commands.slice(0, -1).map(input => ({ step: 0, input })))
    assert.deepEqual(log.inputs.at(-1), { step: 12, input: { type: 'setTags', tags: {} } })
    worker.close()
    const review = openWorker(exe)
    t.after(review.close)
    review.send({ type: 'review', ...request, step: 10, log: { ...log, physics: 'rust' } })
    const sample = await review.receive('frame')
    assert.equal(sample.conveyorSpeeds[conveyor.id], 0.5)
    if (local) assert.ok(sample.plc.outputs['Cell::LineB.Pulses'] > 0)
    review.close()
  }
})

test('external enable ownership takes effect before the first conveyor command', {
  timeout: 30000,
}, async t => {
  const plan = JSON.parse(readFileSync(resolve(target, 'palletizer.world.json')))
  const conveyor = plan.parts.find(p => p.drive?.setpoint === 'Infeed')
  plan.plc = null
  conveyor.drive.run = 'Remote::Enable'
  const { worker, speed } = observeConveyor(conveyor.id)
  t.after(worker.close)
  worker.send({ type: 'init', plan, commands: [
    { type: 'setDrivenTags', tags: ['Remote::Enable', 'Infeed'] },
    { type: 'setTags', tags: { Infeed: 0.5 } },
    { type: 'setPaused', paused: true },
  ] })
  await worker.receive('ready')
  worker.send({ type: 'step', steps: 12, seq: 1 })
  await worker.receive('stepped')
  assert.equal(speed(), 0)
  worker.send({ type: 'setTags', tags: { Infeed: 0.5, 'Remote::Enable': true } })
  worker.send({ type: 'step', steps: 12, seq: 2 })
  await worker.receive('stepped')
  assert.equal(speed(), 0.5)
})

test('manual steps stop on the exact PLC condition and sensor boundaries', {
  timeout: 30000,
}, async t => {
  const plan = JSON.parse(readFileSync(resolve(target, 'palletizer.world.json')))
  // Log entries are delivered once. A manual step can publish intermediate frames.
  const logged = []
  const worker = openWorker(exe, undefined, frame => {
    if (frame.loggedHits) logged.push(...frame.loggedHits)
  })
  t.after(worker.close)
  const { send, receive } = worker
  plan.plc = { hz: plan.hz, source: counter(null, 'LineA', 10).source }
  const sensor = plan.parts.find(part => part.zones?.length)
  sensor.zones.push({ name: 'all', cx: 0, cy: 0, cz: 0, hx: 100, hy: 100, hz: 100, cos: 1, sin: 0 })
  const zone = { part: sensor.id, link: 'all' }
  const config = { zones: [zone], kinds: [], stallSeconds: 3 }
  send({ type: 'init', plan, commands: [{ type: 'setPaused', paused: true }, { type: 'flowBreakpoints', config }] })
  await receive('ready')
  send({ type: 'step', steps: 20, seq: 1 })
  const first = await receive('stepped')
  assert.equal(first.steps, 1)
  assert.equal(first.breakpoint.kind, 'zone')
  assert.equal(first.breakpoint.t, 0)
  assert.equal(first.breakpoint.zoneKey, JSON.stringify([sensor.id, 'all', null, false]))
  const time = { id: 'deadline', test: { type: 'time', seconds: 2 / plan.hz }, hold: 0, once: true, logOnly: true }
  const predicate = { op: '>=', left: { op: 'key', key: 'LineA.Pulses' }, right: { op: 'literal', value: 3 } }
  const stop = { id: 'three', test: { type: 'expression', predicate }, hold: 1 / plan.hz, once: true }
  send({ type: 'flowBreakpoints', config: { ...config, conditions: [time, stop] } })
  send({ type: 'step', steps: 20, seq: 2 })
  const second = await receive('stepped')
  assert.equal(second.steps, 3)
  assert.deepEqual(second.breakpoint, worker.frame.breakpoint)
  assert.equal(second.breakpoint.rule.id, 'three')
  assert.equal(second.breakpoint.t, 3 / plan.hz)
  assert.deepEqual(second.breakpoint.values, [['LineA.Pulses', 5]])
  assert.deepEqual(logged.map(({ hit, time }) => [hit.rule.id, time]), [['deadline', 2 / plan.hz]])
  send({ type: 'flowBreakpoints', config: { ...config, conditions: [
    { id: 'label', test: { type: 'change', key: 'LineA.Label' }, hold: 0 },
  ] } })
  send({ type: 'step', steps: 20, seq: 3 })
  const third = await receive('stepped')
  assert.equal(third.breakpoint.before, 'off')
  assert.equal(third.breakpoint.after, 'on')
  send({ type: 'handoff', seq: 4 })
  const resume = await receive('runLog')
  assert.deepEqual(resume.breakpointChanges.map(c => c.step), [0, 1, 4])
  assert.deepEqual(resume.breakpointChanges[0].config, config)
  assert.equal(typeof resume.finalPlc, 'number')
  assert.deepEqual(resume.log.inputs, [])
  assert.equal(resume.log.finalPlc, undefined)
  assert.equal(resume.log.breakpointChanges, undefined)
})

function counter(controller, instance, ms) {
  return { controller, instances: [instance], source: `PROGRAM Counter
      VAR_OUTPUT Pulses : DINT; END_VAR
      VAR Lamp : BOOL; Label : STRING; END_VAR
      Pulses := Pulses + 1;
      Lamp := NOT Lamp;
      IF Lamp THEN Label := 'on'; ELSE Label := 'off'; END_IF;
    END_PROGRAM
    CONFIGURATION Line RESOURCE Res0 ON PLC
      TASK MainTask(INTERVAL := T#${ms}ms, PRIORITY := 10);
      PROGRAM ${instance} WITH MainTask : Counter;
    END_RESOURCE END_CONFIGURATION` }
}

test('indexed native Watch matches Wasm on the last unlisted element and held values', { timeout: 60000 }, async t => {
  const { binding, hz } = JSON.parse(readFileSync(resolve(target, 'palletizer.world.json')))
  const vite = await wasmServer()
  const { LocalPlcLink } = await vite.ssrLoadModule('/src/plc/link/plcLink.ts')
  const { nativePorts, nativeWatchPlan, nativeTransportPorts } = await vite.ssrLoadModule('/src/sim/nativePlcPlan.ts')
  const { memoryTable, watchKeysOf } = await vite.ssrLoadModule('/src/core/watchTable.ts')
  const source = `VAR samples : ARRAY [1..5000] OF INT; indexValue : DINT;
    durations : ARRAY [-3..9999] OF LTIME; seen : LTIME;
    stamps : ARRAY [-3..9999] OF LDT; END_VAR
    indexValue := indexValue + 1; samples[5000] := 2 * DINT_TO_INT(indexValue);
    durations[9999] := LT#0ns; seen := durations[9999];`
  const runs = [{ controller: null, source, periodSec: 0.01 }]
  const link = new LocalPlcLink(source)
  const ports = nativePorts([link])
  const plan = nativeWatchPlan(runs, ports)
  assert.ok(plan)
  const worker = openWorker(exe)
  t.after(worker.close)
  const { send, receive } = worker
  send({ type: 'compile', scene: binding.scene, hz, ports: nativeTransportPorts(ports), recordInputs: true, commands: [
    { type: 'runProgram', runs }, { type: 'setPaused', paused: true },
  ] })
  const ready = await receive('ready')
  assert.ok(ready.plc)
  for (const key of ['DURATIONS', 'STAMPS']) {
    assert.deepEqual(ready.writableArrays.find(([name]) => name === key), [key, -3, 9999, 'longTime'])
  }
  const values = { 'durations[-3]': '-9223372036854775808', 'stamps[9999]': '1709164800000000001' }
  send({ type: 'writePlcVars', values })
  link.write(values)
  let scans = 0, step = 0
  const scanUntil = target => {
    while (scans < target) { link.step({}, .01); scans++ }
  }
  for (const forces of [{ indexValue: 41, 'durations[9999]': '9223372036854775807' }, {}]) {
    // An operator command first settles any release due at this boundary.
    scanUntil(Math.floor(step * 100 / hz))
    send({ type: 'setForces', forces })
    link.setForces(forces)
    send({ type: 'step', steps: 10, seq: scans + 1 })
    await receive('stepped')
    step += 10
    const state = worker.frame.plc
    assert.ok(state.scansRun > scans)
    scanUntil(state.scansRun)
    assert.equal(state.watch, undefined)
    assert.equal(state.watchBytes.byteLength, plan.size)
    const actual = memoryTable(plan.layout, state.watchBytes)
    const expected = memoryTable(plan.layout, link.watchPlan().memory)
    assert.equal(actual.indexValue, expected.indexValue)
    assert.equal(actual['samples[5000]'], expected['samples[5000]'])
    for (const [name, value] of Object.entries({ ...values, seen: forces['durations[9999]'] ?? 0 })) {
      assert.equal(actual[name], value, name)
      assert.equal(actual[name], expected[name], name)
    }
    assert.ok(!watchKeysOf(actual).includes('samples[5000]'))
  }
  send({ type: 'readRun', seq: 100 })
  const { log } = await receive('runLog')
  assert.deepEqual(log.inputs[0].input, { type: 'runProgram', runs })
})

test('native devices match Wasm across a text link, private names and indexed Watch', { timeout: 60000 }, async t => {
  const { binding, hz } = JSON.parse(readFileSync(resolve(target, 'palletizer.world.json')))
  const vite = await wasmServer()
  const { PlcGroup } = await vite.ssrLoadModule('/src/sim/plcGroup.ts')
  const { LocalPlcLink } = await vite.ssrLoadModule('/src/plc/link/plcLink.ts')
  const { deviceProgram } = await vite.ssrLoadModule('/src/plc/deviceLink.ts')
  const { nativePorts, nativeTransportPorts, nativeWatchPlan } = await vite.ssrLoadModule('/src/sim/nativePlcPlan.ts')
  const { memoryTable } = await vite.ssrLoadModule('/src/core/watchTable.ts')
  const source = `PROGRAM Cell
    VAR_INPUT Message : STRING[3]; END_VAR
    VAR_OUTPUT Reply : STRING[6]; Received : STRING[3]; END_VAR
    VAR History : ARRAY [1..5000] OF INT; END_VAR
    Reply := 'hello';
    Received := Message;
    History[5000] := History[5000] + 1;
    END_PROGRAM
    CONFIGURATION Line RESOURCE Res ON PLC
      TASK Cycle(INTERVAL := T#10ms, PRIORITY := 1);
      PROGRAM Main WITH Cycle : Cell;
    END_RESOURCE END_CONFIGURATION`
  const runs = [
    { controller: null, source: '', instances: [], network: [{ from: 'Left.Reply', to: 'East::Main.Message', delayMs: 20 }] },
    { controller: '$machine/West', machinePlc: 'West', instances: ['Left'], source,
      device: { name: 'West', bindings: [{ local: 'Main', publicName: 'Left' }] } },
    { controller: '$machine/East', machinePlc: 'East', instances: [], source, device: { name: 'East', bindings: [] } },
  ]
  const links = runs.map(r => new LocalPlcLink(r.device ? deviceProgram(r.source, r.device) : r.source, undefined, true))
  const group = new PlcGroup(runs, { links })
  const ports = nativePorts(links)
  const plan = nativeWatchPlan(runs, ports)
  assert.ok(plan)
  const worker = openWorker(exe)
  t.after(worker.close)
  const { send, receive } = worker
  send({ type: 'compile', scene: binding.scene, hz, ports: nativeTransportPorts(ports), recordInputs: true, commands: [
    { type: 'setDrivenTags', tags: ports.flatMap(p => p.outputs) },
    { type: 'runProgram', runs }, { type: 'setPaused', paused: true },
  ] })
  assert.ok((await receive('ready')).plc)
  send({ type: 'step', steps: hz, seq: 1 })
  await receive('stepped')
  for (let stepCount = 0; stepCount < hz; stepCount++) {
    group.interleave({ stepCount, behaviorTagWrites: () => ({}), setBehaviorInputTags: () => {} }, 1 / hz)
  }
  assert.equal(worker.frame.plc.outputs['East::Main.Received'], 'hel')
  assert.deepEqual(worker.frame.plc.outputs, group.snapshot().outputs)
  const watch = memoryTable(plan.layout, worker.frame.plc.watchBytes)
  // A merged JSON snapshot omits array ranges. Read the source arenas directly.
  for (const [i, k] of [[2, 'East::Main.History[5000]'], [1, 'Left.History[5000]']]) {
    const expected = links[i].watchPlan()
    assert.equal(watch[k], memoryTable(expected.layout, expected.memory)[k])
    assert.ok(watch[k] > 0)
  }
  send({ type: 'handoff', seq: 2 })
  const { finalPlc } = await receive('runLog')
  assert.equal(finalPlc, group.stateHash())
  await worker.finish()
})

test('two native controllers match the Wasm arenas and every selected scan between frames', {
  timeout: 60000,
}, async t => {
  const { binding, hz } = JSON.parse(readFileSync(resolve(target, 'palletizer.world.json')))
  const vite = await wasmServer()
  const { PlcGroup } = await vite.ssrLoadModule('/src/sim/plcGroup.ts')
  const { LocalPlcLink } = await vite.ssrLoadModule('/src/plc/link/plcLink.ts')
  const { nativePorts } = await vite.ssrLoadModule('/src/sim/nativePlcPlan.ts')
  const runs = [counter(null, 'LineA', 10), counter('Cell', 'LineB', 25)]
  const ports = nativePorts(runs.map(r => new LocalPlcLink(r.source)))
  assert.ok(Array.isArray(ports))
  const names = ['LineA.Pulses', 'LineB.Lamp', 'LineB.Label', 'Missing']
  const group = new PlcGroup(runs)
  assert.ok(group.startTrace(names, 0))
  for (let stepCount = 0; stepCount < hz; stepCount++) {
    group.interleave({ stepCount, behaviorTagWrites: () => ({}), setBehaviorInputTags: () => {} }, 1 / hz)
  }
  const expected = group.stopTrace()
  assert.ok(expected.changes.length > hz)

  const batches = []
  const worker = openWorker(exe, batch => batches.push(batch))
  t.after(worker.close)
  const { send, receive } = worker
  const watch = { type: 'recordWatch', epoch: 11, names }
  send({ type: 'compile', scene: binding.scene, hz, ports, recordInputs: true, commands: [
    watch, { type: 'setDrivenTags', tags: [...ports[0].outputs, ...ports[1].outputs.map(name => 'Cell::' + name)] },
    { type: 'runProgram', runs }, { type: 'setPaused', paused: true },
  ] })
  const ready = await receive('ready')
  assert.ok(ready.compiled && ready.plc)
  const writable = new Map(ready.writableScalars)
  assert.equal(writable.get('LINEB.PULSES'), 32)
  assert.equal(writable.get('LINEB.LABEL'), 'text')
  send({ type: 'traceTags', seq: 1, names, seconds: 0.005 })
  const paused = await receive('traced')
  assert.equal(paused.result.scans, 0)
  send({ type: 'traceTags', seq: 2, names, seconds: 30 })
  send({ type: 'step', steps: hz, seq: 3 })
  assert.equal((await receive('stepped')).steps, hz)
  const snapshot = group.snapshot()
  assert.deepEqual(worker.frame.plc.outputs, snapshot.outputs)
  assert.deepEqual(worker.frame.plc.scanTimes.map(t => t.task), snapshot.scanTimes.map(t => t.task))
  send({ type: 'handoff', seq: 4 })
  const { result, seq } = await receive('traced')
  assert.equal(seq, 2)
  assert.ok(result.stopped)
  assert.equal(result.to, 1)
  const { log, pending, finalPlc, breakpointChanges } = await receive('runLog')
  assert.equal(finalPlc, group.stateHash())
  assert.deepEqual(breakpointChanges, [])
  assert.equal(log.checks[0].plc, group.stateHash())
  assert.deepEqual(log.inputs.map(i => i.input.type), ['setDrivenTags', 'runProgram'])
  assert.deepEqual(pending, [watch])
  assert.deepEqual(result.changes, expected.changes)
  assert.equal(result.scans, expected.scans)
  assert.deepEqual(result.initial, { ...expected.initial })
  assert.deepEqual(result.missing, ['Missing'])
  assert.ok(batches.every(b => b.epoch === 11))
  assert.deepEqual(batches.flatMap(b => b.delta.changes), expected.changes)
  assert.deepEqual(batches[0].delta.initial, { ...expected.initial })
  assert.ok(batches.slice(1).every(b => !b.delta.initial))
  await worker.finish()
})
