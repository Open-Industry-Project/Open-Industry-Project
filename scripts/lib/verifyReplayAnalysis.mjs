import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

// Drive the same binary protocol as the desktop pipe. Each request supplies
// the full recording, so a retest must work in a fresh process too.
function desktop(exe) {
  return {
    async prepare() { throw Error('Expected the Rust scene compiler') },
    async exchange(request) {
      const input = Buffer.allocUnsafe(4 + request.length)
      input.writeUInt32LE(request.length)
      input.set(request, 4)
      const packet = execFileSync(exe, ['--worker'], { input, windowsHide: true, timeout: 120000 })
      assert.equal(packet.readUInt32LE(), packet.length - 4)
      const header = JSON.parse(packet.subarray(8, 8 + packet.readUInt32LE(4)).toString())
      assert.notEqual(header.type, 'unsupported', header.reason)
      return packet.subarray(4)
    },
  }
}

export async function verifyReplayAnalysis(load, exe, worker) {
  const { analyzeRecording } = await load('sim/replayAnalysis')
  const { recordingHeader } = await load('core/replayState')
  const { emptyScene } = await load('core/scene/scene')
  const { nativeScene } = await load('sim/nativeScene')
  const scene = emptyScene()
  const source = `VAR_OUTPUT Bank : ARRAY[-1..65536] OF DINT; END_VAR
    VAR Index : DINT := 65536; Reading : LREAL; Setting : REAL; END_VAR
    Bank[Index] := Bank[Index] + 1;
    Bank[-1] := 0 - Bank[Index];`
  const outputs = ['Bank[-1]', 'Bank[65536]']
  const wired = { inputs: [], outputs }
  const runs = [{ source, controller: null, periodSec: 0.01, wired }]
  const run = await worker()
  run.send({ type: 'compile', scene: nativeScene(scene, true), hz: 100, recordInputs: true,
    ports: { ...wired, aliases: {} }, commands: [
    { type: 'setPaused', paused: true },
    { type: 'setDrivenTags', tags: outputs },
    { type: 'runProgram', runs },
  ] })
  assert.equal(run.last.get('ready').compiled, true)
  run.pump()
  for (const seq of [1, 2]) {
    run.send({ type: 'step', steps: 100, seq })
    for (let i = 0; i <= 100 && run.last.get('stepped')?.seq !== seq; i++) run.pump()
    assert.equal(run.last.get('stepped').seq, seq)
    if (seq === 1) {
      run.send({ type: 'writePlcVars', values: { 'Bank[65536]': 3000, Reading: -0 } })
      run.send({ type: 'setForces', forces: { Setting: -0 } })
    }
  }
  run.send({ type: 'readRun', seq: 3 })
  const saved = { ...run.last.get('runLog').log, scene, hz: 100, physics: run.last.get('ready').guided ? 'industrial' : 'rust' }
  const log = JSON.parse(new TextDecoder().decode(recordingHeader(saved)))
  run.send({ type: 'stop' })
  assert.equal(log.end, 200)
  const probe = { times: [2, 1, 1, 0], include: { plc: true, interventions: true }, variables: [...outputs, 'Reading', 'Setting', 'Bank[65537]'] }
  const changed = { source: source.replace('+ 1', '+ 2'), scanMs: 10 }
  const corrupted = structuredClone(log)
  corrupted.checks[1].plc ^= 1
  const compare = async (recording, sample, program) => {
    const web = await analyzeRecording(recording, sample, program)
    assert.ok(web, 'Expected recording analysis in WebAssembly')
    const native = await analyzeRecording(recording, sample, program, desktop(exe))
    assert.deepEqual(web, native)
    return web
  }
  const { states } = await compare(log, probe)
  assert.deepEqual(states.map(s => s.step), [0, 100, 200])
  assert.ok(states.every(s => s.verified))
  assert.deepEqual(states[1].plc.variables, { 'Bank[-1]': -99, 'Bank[65536]': 99, Reading: 0, Setting: 0 })
  assert.deepEqual(states[2].plc.variables, { 'Bank[-1]': -3099, 'Bank[65536]': 3099, Reading: -0, Setting: -0 })
  assert.deepEqual(states[2].plc.missing, ['Bank[65537]'])
  const retest = await compare(log, undefined, changed)
  assert.ok(retest.verified && retest.programChanged)
  assert.equal(retest.retest.firstPlcDifference, 100)
  const rejected = await compare(corrupted, undefined, changed)
  assert.equal(rejected.mismatch, 'plc')
  assert.equal(rejected.retest, undefined)
  console.log('PASS desktop and Wasm recording analysis, signed zero, retest, mismatched hash and signed PLC indices through 65,536')

  const { parcelScene, parcelProbe, parcelSteps } = await load('sim/fixtures/parcelGrip')
  const { default: contacts } = await load('sim/contactModule')
  const { SimulationEngine, contactFactory } = await load('sim/engine')
  const { stateAt } = await load('sim/stateAt')
  const { clearPackages } = await load('core/parts/partRegistry')
  const kernel = await contacts()
  const engine = new SimulationEngine(kernel, parcelScene(), { hz: 100, recordInputs: true })
  try {
    for (const { inputs, steps } of parcelSteps) {
      for (const input of inputs) engine.input(input)
      for (let i = 0; i < steps; i++) engine.step()
    }
    const recording = engine.readRun()
    const reference = stateAt(contactFactory(kernel), recording, parcelProbe)
    assert.ok(reference.states.every(s => s.verified))
    assert.deepEqual(await compare(recording, parcelProbe), reference)
    assert.deepEqual(reference.states.map(s => !!s.cargo.bodies[0].shellBounds), [true, true, false, false, false, true, true])
  } finally {
    engine.dispose()
    clearPackages()
  }
  console.log('PASS soft parcel pin, move, grab, carry and release across the script worker, Wasm and desktop')
}
