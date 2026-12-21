// Exercise the same authored array project through two independent bindings.
// Native reads the archive. Wasm receives the editor's scene and port layout.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { referenceLine } from '../e2e/_reference.mjs'
import { declareBuiltIns } from './lib/builtIns.mjs'
import { createServer } from './lib/cliVite.mjs'
import { lockDownForParts } from './lib/cliLockdown.mjs'
import { verifyPartSequences } from './lib/verifyPartSequences.mjs'
import { verifyPlcConversions } from './lib/verifyPlcConversions.mjs'
import { verifyReplayAnalysis } from './lib/verifyReplayAnalysis.mjs'
import { arrayFixture, mixedFixture } from './lib/oipArrayFixture.mjs'

const target = resolve('apps/native/target')
const exe = resolve(target, process.argv.includes('--debug') ? 'debug' : 'release',
  process.platform === 'win32' ? 'oip-headless.exe' : 'oip-headless')
const catalog = readFileSync('engine/world/web/catalog.json')
const vite = await createServer()
const load = name => vite.ssrLoadModule('/src/' + name + '.ts')
try {
  await lockDownForParts(vite)
  const { projectToOipBytes } = await load('core/project/projectArchive')
  const { prepareScene, projectControllers } = await load('sim/projectRuntime')
  const { nativePorts, nativeTransportPorts } = await load('sim/nativePlcPlan')
  const { nativeScene } = await load('sim/nativeScene')
  const { openWorld } = await load('sim/worldModule')
  const { openWebProject } = await load('sim/webProject')
  const { readWorldPacket } = await load('sim/nativeWorldFrame')
  const { RecordDecoder } = await load('sim/frameWire')

  async function worker() {
    const last = new Map()
    const inputs = new RecordDecoder()
    const outputs = new RecordDecoder()
    const engine = await openWorld(bytes => {
      const { message } = readWorldPacket(bytes)
      if (['unsupported', 'needsPlan', 'error'].includes(message.type)) {
        throw Error(message.reason ?? message.message ?? message.type)
      }
      const { plc } = message
      if (message.type === 'frame' && plc) {
        inputs.capture(plc.inputs, plc.ioPatches?.inputs, plc.ioKept?.includes('inputs'))
        outputs.capture(plc.outputs, plc.ioPatches?.outputs, plc.ioKept?.includes('outputs'))
      }
      last.set(message.type, message)
    })
    engine.catalog(catalog)
    return { last, pump: engine.pump, send: engine.send, inputs, outputs }
  }

  let reference
  for (const separateScalars of [false, true]) {
    const name = separateScalars ? 'scalar-io' : 'array-io'
    const project = await arrayFixture(vite, { separateScalars })
    const prepared = prepareScene(project)
    const { hz } = prepared
    const steps = 2 * hz
    const scene = nativeScene({ ...prepared.scene, packages: project.packages }, true)
    const { programs, links, driven } = projectControllers(prepared.scene, project.stProgram, undefined, project.stScanMs)
    const ports = nativeTransportPorts(nativePorts(links))
    assert.equal(ports.inputs.length, 10_000)
    assert.equal(ports.outputs.length, 10_000)
    assert.ok(ports.watchSize > 0)
    const commands = [
      { type: 'setPaused', paused: true },
      { type: 'setDrivenTags', tags: driven },
      { type: 'runProgram', runs: programs },
    ]

    const run = await worker()
    run.send({ type: 'compile', scene, hz, ports, recordInputs: true, compactIo: true, commands })
    assert.equal(run.last.get('ready').compiled, true)
    run.pump()
    // Read two successive editor images. Each release copies the preceding
    // inverted lamp bank. The first step runs the part before any PLC scan.
    function checkBank(count, seq, expectedStep) {
      run.send({ type: 'step', steps: count, seq })
      for (let i = 0; i <= count && run.last.get('stepped')?.seq !== seq; i++) run.pump()
      const reply = run.last.get('stepped')
      assert.equal(reply?.seq, seq)
      assert.equal(reply.steps, count)
      const { stepStats, plc } = run.last.get('frame')
      assert.equal(stepStats.nativeSceneCompiled, true)
      assert.equal(stepStats.nativePlcScans, expectedStep - 1)
      assert.ok(plc)
      const inputs = run.inputs.value
      const outputs = run.outputs.value
      const on = expectedStep % 2 === 0
      for (let i = 0; i < 10_000; i++) {
        assert.equal(inputs['Lamp[' + i + ']'], on, name + ' input ' + i)
        assert.equal(outputs['Eye[' + i + ']'], on, name + ' output ' + i)
      }
    }
    checkBank(steps - 1, 1, steps - 1)
    checkBank(1, 2, steps)
    run.send({ type: 'readRun', seq: 3 })
    const { log } = run.last.get('runLog')
    assert.equal(log.end, steps)
    assert.deepEqual(log.checks.map(c => c.step), [hz, steps])
    run.send({ type: 'stop' })

    const review = await worker()
    review.send({ type: 'review', scene, ports, hz, step: steps, log: { ...log, physics: 'rust' } })
    assert.deepEqual(review.last.get('frame').checkpoint, log.checks.at(-1))
    review.send({ type: 'seek', step: hz })
    assert.deepEqual(review.last.get('frame').checkpoint, log.checks[0])
    review.send({ type: 'seek', step: steps })
    assert.deepEqual(review.last.get('frame').checkpoint, log.checks.at(-1))

    mkdirSync(target, { recursive: true })
    const path = resolve(target, name + '.oip')
    const archive = await projectToOipBytes({ ...project, tests: [
      { name: 'scan boundary', duration: 2, checks: [
        { tag: 'Scans', at: 2, equals: steps - 1 },
        { tag: 'Eye[9999]', at: 2, equals: { tag: 'Eye[0]' } },
      ] },
      { name: 'stuck bank', duration: 1, faults: [
        { kind: 'sensorStuck', part: 'cell', at: 0.25, until: 0.75, value: true },
      ], checks: [
        { tag: 'Lamp[0]', at: 0.5, equals: true },
        { tag: 'Eye[9999]', at: 0.5, equals: true },
        { tag: 'Eye[9999]', eventually: true, from: 0.8, until: 1, equals: false },
      ] },
    ] })
    writeFileSync(path, archive)
    const result = JSON.parse(execFileSync(exe, ['--project', path, '--steps', String(steps),
      '--watch', 'Scans', '--watch', 'eye[9999]', '--watch', 'Lamp[9999]', '--watch', 'Scans.0'],
      { encoding: 'utf8', windowsHide: true, timeout: 120000 }))
    assert.equal(result.scans, steps - 1)
    assert.deepEqual(result.watch, { Scans: steps - 1, 'eye[9999]': true, 'Lamp[9999]': true, 'Scans.0': true })
    assert.deepEqual(result.checks, log.checks)
    if (!separateScalars) {
      const missing = spawnSync(exe, ['--project', path, '--steps', '1', '--watch', 'Eye[10000]'],
        { encoding: 'utf8', windowsHide: true, timeout: 120000 })
      assert.equal(missing.status, 1)
      assert.match(missing.stderr, /no PLC value for --watch Eye\[10000\]/)
    }
    if (reference) assert.deepEqual(log.checks, reference, 'scalar and array placements must produce identical images')
    else reference = log.checks
    const loaded = await openWebProject(archive)
    const tests = JSON.parse(execFileSync(exe, ['--test-project', path],
      { encoding: 'utf8', windowsHide: true, timeout: 120000 })).tests
    assert.equal(loaded.summary.tests, 2)
    assert.deepEqual(tests, [loaded.test(1), loaded.test(2)])
    assert.deepEqual(tests[0].final, log.checks.at(-1))
    assert.ok(tests.every(t => t.ok))
    console.log('PASS', name, '10,000 inputs and 10,000 outputs through the PLC, native project, Wasm, replay and seek',
      { steps, scans: result.scans, checks: log.checks })
  }

  const { emptyProject } = await load('core/project/project')
  const controlOnly = await projectToOipBytes({
    ...emptyProject('PLC only'), simHz: 100, stScanMs: 10,
    stProgram: `VAR_OUTPUT Bank : ARRAY[-5000..4999] OF DINT; END_VAR
      VAR Index : DINT := 4999; END_VAR
      Bank[Index] := Bank[Index] + 1;
      Bank[-5000] := 0 - Bank[Index];`,
  })
  async function checkArchive(name, archive, steps, expected) {
    const path = resolve(target, name + '.oip')
    writeFileSync(path, archive)
    const tags = Object.keys(expected)
    const result = JSON.parse(execFileSync(exe, ['--project', path, '--steps', String(steps),
      ...tags.flatMap(tag => ['--watch', tag])], { encoding: 'utf8', windowsHide: true, timeout: 120000 }))
    assert.deepEqual(result.watch, expected)
    const project = await openWebProject(archive)
    const run = project.instance({ recordInputs: true })
    try {
      run.step(steps)
      assert.deepEqual(run.inspect(tags).tags, expected)
      const log = run.recording()
      assert.deepEqual(log.checks, result.checks)
      const replay = project.replay(log)
      try { assert.deepEqual(replay.inspect(tags), run.inspect(tags)) } finally { replay.dispose() }
    } finally { run.dispose() }
    return result
  }
  const plcResult = await checkArchive('plc-only', controlOnly, 100, { 'Bank[-5000]': -99, 'Bank[4999]': 99 })
  console.log('PASS controller-only project and signed array bounds at 100 Hz', plcResult.checks)
  const ladder = await projectToOipBytes({
    ...await arrayFixture(vite),
    stProgram: `VAR_INPUT Lamp : ARRAY[0..9999] OF BOOL; END_VAR
      VAR_OUTPUT Eye : ARRAY[0..9999] OF BOOL; END_VAR
      VAR N : INT := 9999; Pulses : DINT; END_VAR
      LADDER
        |Lamp[N]| (Eye[N]);
        |P Lamp[N]| ADD(IN1 := Pulses, IN2 := 1, OUT => Pulses);
        SUB(IN1 := 9999, IN2 := N, OUT => N);
      END_LADDER`,
  })
  // The inverted feedback alternates ends. The one edge contact sees
  // true, true, false, false, so it counts scans 1, 5, ... 197.
  const indexed = await checkArchive('indexed-ladder', ladder, 200, {
    N: 0, Pulses: 50, 'Eye[9999]': false, 'Eye[0]': true, 'Eye[5000]': false, 'Lamp[5000]': true,
  })
  assert.equal(indexed.scans, 199)
  console.log('PASS indexed ladder contacts, edge history and coils with 10,000 feedback pairs', indexed.checks)
  const { failures } = await declareBuiltIns(vite)
  assert.deepEqual(failures, [])
  const { getPackage } = await load('core/parts/partRegistry')
  const { parts, packages, program } = referenceLine({ stations: 1000 }, getPackage)
  const stations = emptyProject('Reference stations')
  const line = await projectToOipBytes({
    ...stations, packages, scene: { ...stations.scene, parts }, simHz: 60, stScanMs: 10, stProgram: program,
  })
  const wideLine = await checkArchive('reference-stations', line, 60, {
    'Main.Zone0[0].Count': 98, 'Main.Zone999[169].Count': 98, 'Main.Zone500[100].Run': false,
  })
  assert.equal(wideLine.scans, 98)
  console.log('PASS 1,000 stations with 170 records each, two rungs per station and replay', wideLine.checks)

  const { crossedArrays } = await load('sim/fixtures/crossedArrays')
  const crossed = await projectToOipBytes({ ...crossedArrays(10000), simHz: 100 })
  const pair = await checkArchive('crossed-arrays', crossed, 100, { 'LineA.Last': -11, 'Peer::LineB.Last': 22 })
  assert.equal(pair.scans, 198)
  console.log('PASS two controllers with crossed 10,000-cell DINT banks and default bindings', pair.checks)
  const { networkArrays } = await load('sim/fixtures/networkArrays')
  const devices = await projectToOipBytes(networkArrays())
  const linked = await checkArchive('network-arrays', devices, 100, {
    'West.Result': 493, 'East.Result': 497, 'West.Rx[65535]': 0, 'East.Rx[65535]': 0,
  })
  console.log('PASS compact peer I/O and independent machine settings at index 65,536', linked.checks)
  await verifyPlcConversions(vite, exe, target)
  await verifyReplayAnalysis(load, exe, worker)

  const project = await mixedFixture(vite)
  const archive = await projectToOipBytes(project)
  const path = resolve(target, 'mixed-io.oip')
  writeFileSync(path, archive)
  const steps = 200
  const n = steps - 1
  const expected = { Scans: n, 'LaneIndex[2498]': 70000 }
  for (const [bank, bias] of [['A', 1], ['B', 5]]) {
    // The first part step sees zero commands. Each following step adds -3.
    const base = bias * n * (n + 1) / 2
    expected['Total' + bank + '[0]'] = base
    expected['Total' + bank + '[2499]'] = base - 3 * n * (n - 1) / 2
    expected['Echo' + bank + '[2499]'] = -3
    expected['Active' + bank + '[2499]'] = (n - 1) % 2 === 0
    expected['Reading' + bank + '[2499]'] = bias - 0.25
    expected['Reading' + bank + '[2498]'] = bias
  }
  const tags = Object.keys(expected)
  const native = JSON.parse(execFileSync(exe, ['--project', path, '--steps', String(steps),
    ...tags.flatMap(tag => ['--watch', tag])], { encoding: 'utf8', windowsHide: true, timeout: 120000 }))
  assert.deepEqual(native.watch, expected)
  const mixed = await openWebProject(archive)
  for (let trial = 0; trial < 2; trial++) {
    const run = mixed.instance({ recordInputs: true })
    try {
      run.step(steps)
      assert.deepEqual(run.inspect(tags).tags, expected)
      assert.deepEqual(run.recording().checks, native.checks)
    } finally { run.dispose() }
  }
  console.log('PASS mixed-io shared program, independent state, BOOL/INT/DINT/REAL arrays and indexed feedback', native.checks)
  await verifyPartSequences(vite, exe, target)
} finally { await vite.close() }
