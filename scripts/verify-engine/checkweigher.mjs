// Run from the repository root. Pass --save to keep the original line and the edited recording.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cargoBin } from '../build-engine.mjs'
import { openCore } from '../lib/core.mjs'

const native = !process.argv.includes('--wasm-only')
if (native) execFileSync(cargoBin, ['build', '--locked', '--manifest-path', 'apps/native/Cargo.toml',
  '-p', 'oip-headless', '--release', '--example', 'replay_core'], { windowsHide: true, stdio: 'inherit' })

const api = await openCore()
async function ask(op, args) {
  const reply = await api.request({ op, ...args })
  if (!reply.ok) throw Error(op + ' ' + JSON.stringify(reply.error))
  return reply.value
}

async function compile(folder, file = 'rig.json') {
  const manifest = JSON.parse(readFileSync(folder + '/' + file, 'utf8'))
  const behavior = readFileSync(folder + '/behavior.oips', 'utf8').replaceAll('\r\n', '\n')
  const result = await ask('compilePart', { manifest, behavior })
  assert.ok(result.package, JSON.stringify(result.diagnostics))
  return result.package
}

// The PLC starts the line and counts rising edges of Valid. All grading stays on the belt.
const plc = `VAR_INPUT
    Running, Centered, AtSeam, Valid, Underweight, InRange, Overweight : BOOL;
    RawKg, MeasuredKg : REAL;
    Count : DINT;
END_VAR
VAR_OUTPUT Run : BOOL; Ticks, Light, Accepted, Heavy, Seen : DINT; LastKg : REAL; END_VAR
VAR Prior : BOOL; END_VAR
Ticks := Ticks + 1;
Run := Ticks > 30 AND Ticks < 2250;
IF Valid AND NOT Prior THEN
    Seen := Count;
    LastKg := MeasuredKg;
    IF Underweight THEN Light := Light + 1; END_IF;
    IF InRange THEN Accepted := Accepted + 1; END_IF;
    IF Overweight THEN Heavy := Heavy + 1; END_IF;
END_IF;
Prior := Valid;`
const watch = ['Ticks', 'Light', 'Accepted', 'Heavy', 'Seen', 'LastKg']
const masses = [7, 10, 12, 10]
const grades = ['Underweight', 'InRange', 'Overweight', 'Overweight']
const flags = new Set(grades)

async function line(scale) {
  const roller = await compile('examples/parts/roller-conveyor')
  const box = await compile('examples/parts/box')
  const part = (id, pkg, x, params, y = 1) => ({
    type: 'part', id, packageId: pkg.id, params, position: [x, y, 0], rotationY: 0,
  })
  const belt = { length: 8, width: 1, speed: 0.4, fpmUnits: false, accelTime: 0, decelTime: 0,
    standHeight: 1, leftGuard: false, rightGuard: false, runTag: 'Run' }
  const parts = [part('feed', roller, -4.6, belt), part('scale', scale, 0, {}), part('exit', roller, 4.6, belt),
    ...masses.map((mass, i) => part('case' + i, box, -1.5 - 2.1 * i, { mass }, 1.2))]
  const { session, repairs } = await ask('open', { project: {
    name: 'Inline checkweigher', version: 9, simHz: 100, stScanMs: 10, stProgram: plc,
    packages: [scale, roller, box], scene: { version: 4, parts },
  } })
  assert.deepEqual(repairs, [])
  const { plan } = await ask('plan', { session, backend: 'linked' })
  const { run, backend } = await ask('start', { session, plan })
  assert.equal(backend, 'linked')
  return { session, run }
}

function compareNative(log, frame) {
  if (!native) return
  const exe = resolve('apps/native/target/release/examples', process.platform === 'win32' ? 'replay_core.exe' : 'replay_core')
  const result = JSON.parse(execFileSync(exe, [], { input: JSON.stringify(log), encoding: 'utf8', windowsHide: true }))
  assert.deepEqual(result.check, { step: log.end, world: log.finalWorld, plc: log.finalPlc })
  assert.equal(result.scans, log.end - 1)
  assert.deepEqual(result.tags.scale, frame.tags.scale)
}

function stats(samples) {
  samples.sort((a, b) => a - b)
  const n = samples.length
  return { samples: n, medianMs: +((samples[(n - 1) >> 1] + samples[n >> 1]) / 2).toFixed(4),
    p95Ms: +samples[Math.ceil(n * 0.95) - 1].toFixed(4) }
}

async function verify() {
  const scale = await compile('examples/oip-script/checkweigher', 'manifest.json')
  const edited = scale.behavior.replace('kg > 10.5', 'kg > 9.5')
  assert.notEqual(edited, scale.behavior)
  const reload = behavior => ({ type: 'reloadPackage', pkg: { id: scale.id, behavior } })
  const live = await line(scale)
  const { session } = live
  const decisions = []
  let held, checkpoint, editedAt, shared, settled = 0
  for (let step = 1; step <= 2300; step++) {
    const state = await ask('step', { ...live, steps: 1, tags: ['RawKg'] })
    assert.equal(state.step, step)
    assert.equal(state.scans, step - 1)
    const frame = await ask('frame', live)
    const t = frame.tags.scale
    const x = frame.positions[3 * frame.partIds.indexOf('case0')]
    assert.ok(Number.isFinite(x))
    if (step === 20 || step === 200) assert.equal(t.Running, step === 200)
    if (x < -0.95) assert.equal(t.RawKg, 0)
    if (Math.abs(x + 0.6) < 0.01) {
      assert.ok(!t.Valid && t.AtSeam)
      assert.ok(Math.abs(t.RawKg - masses[0] / 2) < 0.05)
      assert.ok(Math.abs(state.tags.RawKg - t.RawKg) < 0.05)
      shared = { x, kg: t.RawKg }
    }
    if (t.Valid && !held) {
      const i = decisions.length
      assert.ok(t.Centered && !t.AtSeam)
      assert.ok(Math.abs(t.MeasuredKg - masses[i]) < 0.05)
      assert.equal(t[grades[i]], true)
      held = { step, kg: t.MeasuredKg, grade: grades[i] }
      decisions.push(held)
    }
    if (!t.Valid) held = undefined
    assert.equal(t.Count, decisions.length)
    assert.equal(t.MeasuredKg, held?.kg ?? 0)
    for (const flag of flags) assert.equal(t[flag], flag === held?.grade)

    // Switch the limit halfway through the last settling window.
    if (decisions.length === 3 && !held && t.Centered && !t.AtSeam && Math.abs(t.RawKg - 10) < 0.05) {
      if (++settled === 8) {
        checkpoint = (await ask('checkpoint', live)).checkpoint
        editedAt = step
        await ask('input', { ...live, input: reload(edited) })
      }
    }
    if (decisions.length === 4 && step === held?.step) {
      assert.ok(step - editedAt < 15, 'settling restarted')
      const old = await ask('restore', { session, checkpoint })
      await ask('step', { session, run: old.run, steps: step - editedAt })
      const before = await ask('frame', { session, run: old.run })
      assert.deepEqual(before.positions, frame.positions)
      assert.deepEqual(before.tags.scale, { ...t, Overweight: false, InRange: true })
      const baseline = await ask('step', { session, run: old.run, steps: 2300 - step, tags: watch })
      assert.deepEqual(baseline.tags, { Ticks: 2299, Light: 1, Accepted: 2, Heavy: 1, Seen: 4, LastKg: 10 })
      compareNative(await ask('recording', live), frame)
    }
  }
  assert.ok(shared)
  assert.equal(decisions.length, 4)
  assert.equal(held, undefined)
  const log = await ask('recording', live)
  assert.deepEqual(log.inputs, [{ step: editedAt, input: reload(edited) }])
  const replay = await ask('replay', { session, log: JSON.parse(JSON.stringify(log)) })
  const runs = [live.run, replay.run]
  const states = await ask('inspect', { session, runs, tags: watch })
  for (const s of states) {
    assert.equal(s.worldHash, log.finalWorld)
    assert.equal(s.plcHash, log.finalPlc)
    assert.deepEqual(s.tags, { Ticks: 2299, Light: 1, Accepted: 1, Heavy: 2, Seen: 4, LastKg: 10 })
  }
  compareNative(log, await ask('frame', live))
  if (process.argv.includes('--save')) {
    mkdirSync('.bench-sim/checkweigher', { recursive: true })
    writeFileSync('.bench-sim/checkweigher/line.oip', await ask('save', { session, format: 'oip' }))
    writeFileSync('.bench-sim/checkweigher/recording.json', JSON.stringify(log))
  }

  // Time the same active line on a separate branch. Keep frame reads and replay out of both samples.
  const branch = { session, run: (await ask('restore', { session, checkpoint })).run }
  const edits = [], steps = []
  for (let i = 0; i < 28; i++) {
    const input = reload(i % 2 ? scale.behavior : edited)
    const start = performance.now()
    await ask('input', { ...branch, input })
    const elapsed = performance.now() - start
    if (i >= 4) edits.push(elapsed)
    await ask('step', { ...branch, steps: 1 })
  }
  const latched = (await ask('frame', branch)).tags.scale
  assert.equal(latched.Count, 4)
  assert.equal(latched.Valid, true)
  await ask('input', { ...branch, input: reload(latched.InRange ? edited : scale.behavior) })
  await ask('step', { ...branch, steps: 1 })
  assert.deepEqual((await ask('frame', branch)).tags.scale, latched)
  for (let i = 0; i < 240; i++) {
    const start = performance.now()
    await ask('step', { ...branch, steps: 1 })
    steps.push(performance.now() - start)
  }
  console.log(JSON.stringify({ native, shared, decisions, editedAt, checks: log.checks.length,
    end: log.end, world: log.finalWorld, plc: log.finalPlc, reload: stats(edits), step: stats(steps) }, null, 2))
}

try { await verify() } finally { await api.dispose() }
