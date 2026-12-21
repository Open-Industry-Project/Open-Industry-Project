import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cargoBin } from '../build-engine.mjs'
import { createServer } from '../lib/cliVite.mjs'
import { openCore } from '../lib/core.mjs'

const native = !process.argv.includes('--wasm-only')
const exe = resolve('apps/native/target/release/examples', process.platform === 'win32' ? 'replay_core.exe' : 'replay_core')
if (native && (!existsSync(exe) || process.argv.includes('--build'))) {
  execFileSync(cargoBin, ['build', '--locked', '--manifest-path', 'apps/native/Cargo.toml',
    '-p', 'oip-headless', '--release', '--example', 'replay_core'], { windowsHide: true, stdio: 'inherit' })
}

const vite = await createServer({ logLevel: 'error' })
const api = await openCore()

async function ask(op, args) {
  const result = await api.request({ op, ...args })
  if (!result.ok) throw Error(op + ' ' + JSON.stringify(result.error))
  return result.value
}

async function compile(path, file = 'rig.json') {
  const manifest = JSON.parse(readFileSync(path + '/' + file, 'utf8'))
  const behavior = readFileSync(path + '/behavior.oips', 'utf8').replaceAll('\r\n', '\n')
  const result = await ask('compilePart', { manifest, behavior })
  assert.ok(result.package, JSON.stringify(result.diagnostics))
  return result.package
}

// The PLC observes the permit. All weighing and release logic stays on the station.
const plc = `VAR_INPUT
    LeftKg, RightKg, TotalKg, ImbalanceKg : REAL;
    Stable, ReleasePermit : BOOL;
END_VAR
VAR_OUTPUT
    Ticks, PermittedScans : DINT;
    Releasing : BOOL;
END_VAR
Ticks := Ticks + 1;
Releasing := ReleasePermit;
IF ReleasePermit THEN PermittedScans := PermittedScans + 1; END_IF;`
const watch = ['Ticks', 'PermittedScans', 'Releasing', 'TotalKg', 'ImbalanceKg', 'Stable', 'ReleasePermit']

const part = (id, pkg, x, y, params = {}) => ({
  id, type: 'part', packageId: pkg.id, position: [x, y, 0], rotationY: 0, params,
})
const move = (partId, x, y) => ({ type: 'moveBody', partId, position: [x, y, 0], rotation: null })
const send = (run, input) => ask('input', { ...run, input })
const restore = async (session, checkpoint) => ({ session, run: (await ask('restore', { session, checkpoint })).run })

function settledTest(name, left, right, permit) {
  const kg = (tag, value) => ({ always: true, from: 0.5, tag, near: +value.toFixed(2), tolerance: 0.05 })
  return {
    name, duration: 3, checks: [
      { always: true, until: 0.25, tag: 'ReleasePermit', equals: false },
      kg('LeftKg', left), kg('RightKg', right), kg('TotalKg', left + right), kg('ImbalanceKg', Math.abs(left - right)),
      { always: true, from: 0.5, tag: 'Stable', equals: true },
      { always: true, from: 0.5, tag: 'Releasing', equals: permit },
    ],
  }
}

async function station(packages, load, tests = []) {
  const parts = [part('scale', packages[0], 0, 0), ...load]
  const { session, repairs } = await ask('open', { project: {
    name: 'Two-platform pallet scale', version: 9, simHz: 100, stScanMs: 10, stProgram: plc,
    packages, scene: { version: 4, parts }, tests,
  } })
  assert.deepEqual(repairs, [])
  if (tests.length) {
    const result = await ask('test', { session })
    assert.ok(result.passed, JSON.stringify(result))
  }
  const { plan } = await ask('plan', { session, backend: 'linked' })
  const { run, backend } = await ask('start', { session, plan })
  assert.equal(backend, 'linked')
  return { session, run }
}

async function advance(run, steps) {
  const state = await ask('step', { ...run, steps, tags: watch })
  assert.equal(state.scans, state.step - 1)
  assert.equal(state.tags.Ticks, state.scans)
  const frame = await ask('frame', run)
  const t = frame.tags.scale
  assert.equal(t.TotalKg, t.LeftKg + t.RightKg)
  assert.equal(t.ImbalanceKg, Math.abs(t.LeftKg - t.RightKg))
  if (!t.Stable) assert.equal(t.ReleasePermit, false)
  return { plc: state.tags, t, frame }
}

function near(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 0.05, actual + ' kg, expected ' + expected + ' kg')
}

function reading({ t, plc }, left, right, stable, permit) {
  near(t.LeftKg, left)
  near(t.RightKg, right)
  near(t.TotalKg, left + right)
  near(t.ImbalanceKg, Math.abs(left - right))
  assert.equal(t.Stable, stable)
  assert.equal(t.ReleasePermit, permit)
  assert.equal(plc.ReleasePermit, permit)
  assert.equal(plc.Releasing, permit)
  assert.equal(plc.Stable, stable)
  near(plc.TotalKg, left + right)
  near(plc.ImbalanceKg, Math.abs(left - right))
}

// Only the live frame includes the active body count. Replay the Core inputs on
// the same archive and match every recorded checkpoint to tie it to the readings.
async function checkSleep(archive, log) {
  const { openWebProject } = await vite.ssrLoadModule('/src/sim/webProject.ts')
  const { readWorldPacket } = await vite.ssrLoadModule('/src/sim/nativeWorldFrame.ts')
  const web = await openWebProject(archive)
  const messages = new Map()
  const live = web.start(packet => {
    const { message } = readWorldPacket(packet)
    messages.set(message.type, message)
  }, { paused: true, recordInputs: true })
  let seq = 0, current = 0
  const active = {}
  try {
    const boundaries = new Set([1, 200, 901, 1001, ...log.inputs.map(e => e.step), log.end])
    for (const target of [...boundaries].sort((a, b) => a - b)) {
      const steps = target - current
      live.send({ type: 'step', steps, seq: ++seq })
      for (let i = 0; i <= steps && messages.get('stepped')?.seq !== seq; i++) live.pump()
      assert.equal(messages.get('stepped')?.seq, seq)
      const stats = messages.get('frame').stepStats
      assert.equal(stats.steps, target)
      active[target] = stats.active
      assert.equal(stats.active, target === 1 || target === 1001 ? 2 : 0, 'active at step ' + target)
      for (const event of log.inputs) if (event.step === target) live.send(event.input)
      current = target
    }
    live.send({ type: 'readRun', seq: ++seq })
    assert.deepEqual(messages.get('runLog').log.checks, log.checks)
    return active
  } finally { live.send({ type: 'stop' }) }
}

async function replay(live, log) {
  const { session } = live
  const copy = await ask('replay', { session, log: JSON.parse(JSON.stringify(log)) })
  const states = await ask('inspect', { session, runs: [live.run, copy.run], tags: watch })
  for (const s of states) {
    assert.equal(s.worldHash, log.finalWorld)
    assert.equal(s.plcHash, log.finalPlc)
    assert.equal(s.step, log.end)
    assert.deepEqual(s.tags, states[0].tags)
  }
  const tags = (await ask('frame', live)).tags.scale
  assert.deepEqual((await ask('frame', { session, run: copy.run })).tags.scale, tags)
  if (native) {
    const result = JSON.parse(execFileSync(exe, [], { input: JSON.stringify(log), encoding: 'utf8', windowsHide: true }))
    assert.deepEqual(result.check, { step: log.end, world: log.finalWorld, plc: log.finalPlc })
    assert.equal(result.scans, log.end - 1)
    assert.deepEqual(result.tags.scale, tags)
  }
}

function stats(samples) {
  samples.sort((a, b) => a - b)
  const n = samples.length
  return { samples: n, medianMs: +((samples[n / 2 - 1] + samples[n / 2]) / 2).toFixed(5),
    p95Ms: +samples[Math.ceil(0.95 * n) - 1].toFixed(5) }
}

async function benchmark(run, loose, strict) {
  const edits = [], single = [], batched = []
  for (let i = 0; i < 28; i++) {
    const input = i % 2 ? strict : loose
    const start = performance.now()
    await send(run, input)
    const elapsed = performance.now() - start
    if (i >= 4) edits.push(elapsed)
    const { t } = await advance(run, 1)
    assert.equal(t.ReleasePermit, input === loose)
    assert.equal(t.Stable, true)
  }
  for (const [steps, times, count] of [[1, single, 240], [100, batched, 24]]) {
    for (let i = 0; i < count + 4; i++) {
      const start = performance.now()
      await ask('step', { ...run, steps })
      const elapsed = performance.now() - start
      if (i >= 4) times.push(elapsed / steps)
    }
    reading(await advance(run, 1), 10.08, 19.92, true, false)
  }
  return { reload: stats(edits), stepWithInspection: stats(single), perStepIn100: stats(batched) }
}

async function verify() {
  const scale = await compile('examples/oip-script/pallet-scale', 'manifest.json')
  const pallet = await compile('examples/parts/pallet')
  const box = await compile('examples/parts/box')
  const packages = [scale, pallet, box]
  const base = mass => part('pallet', pallet, 0, 0.2175, { mass })
  const reload = behavior => ({ type: 'reloadPackage', pkg: { id: scale.id, behavior } })
  const strict = reload(scale.behavior)
  const loose = reload(scale.behavior.replace('kg <= 3', 'kg <= 12'))
  assert.notDeepEqual(strict, loose)

  // A small load on just one deck passes the difference test alone.
  const single = await station(packages, [part('case', box, -2, 0.2, { mass: 1 })])
  reading(await advance(single, 200), 0, 0, false, false)
  await send(single, move('case', -0.355, 0.35))
  reading(await advance(single, 200), 1, 0, false, false)
  await send(single, move('case', 0.355, 0.35))
  reading(await advance(single, 200), 0, 1, false, false)
  await ask('close', { session: single.session })

  const center = await station(packages, [base(17)], [settledTest('Release a centered pallet', 8.5, 8.5, true)])
  const centeredArchive = await ask('save', { session: center.session, format: 'oip' })
  assert.equal((await advance(center, 25)).t.Stable, false)
  const centered = await advance(center, 175)
  reading(centered, 8.5, 8.5, true, true)
  assert.deepEqual((await advance(center, 700)).t, centered.t)
  await send(center, move('pallet', -2, 0.0675))
  const clear = await advance(center, 1)
  assert.equal(clear.t.RawLeftKg, 0)
  assert.equal(clear.t.RawRightKg, 0)
  const cleared = await advance(center, 1)
  assert.equal(cleared.t.TotalKg, 0)
  assert.equal(cleared.t.Stable, false)
  assert.equal(cleared.t.ReleasePermit, false)
  reading(await advance(center, 1), 0, 0, false, false)
  await ask('close', { session: center.session })

  const live = await station(packages, [base(20), part('case', box, 0.3, 0.485, { mass: 10 })],
    [settledTest('Hold an off-center stack', 10.08, 19.92, false)])
  const { session } = live
  const archive = await ask('save', { session, format: 'oip' })
  const right = await advance(live, 200)
  reading(right, 10.08, 19.92, true, false)
  const asleep = await advance(live, 700)
  assert.deepEqual(asleep.t, right.t)
  assert.equal(asleep.plc.PermittedScans, 0)

  const { checkpoint } = await ask('checkpoint', live)
  await send(live, loose)
  const edited = await advance(live, 1)
  const old = await restore(session, checkpoint)
  const unedited = await advance(old, 1)
  assert.deepEqual(edited.frame.positions, unedited.frame.positions)
  assert.deepEqual(edited.frame.quats, unedited.frame.quats)
  assert.deepEqual(unedited.t, right.t)
  assert.deepEqual(edited.t, { ...right.t, ReleasePermit: true })
  assert.equal(edited.plc.Releasing, false)
  const accepted = await advance(live, 99)
  reading(accepted, 10.08, 19.92, true, true)
  assert.equal(accepted.plc.PermittedScans, 99)
  const denied = await advance(old, 99)
  reading(denied, 10.08, 19.92, true, false)
  assert.equal(denied.plc.PermittedScans, 0)
  await replay(live, await ask('recording', live))

  // Move the same case while both offsets are allowed. It must settle again.
  await send(live, move('case', -0.3, 0.485))
  assert.equal((await advance(live, 2)).t.Stable, false)
  assert.equal((await advance(live, 23)).t.Stable, false)
  const left = await advance(live, 375)
  reading(left, right.t.RightKg, right.t.LeftKg, true, true)
  await send(live, strict)
  assert.deepEqual((await advance(live, 1)).t, { ...left.t, ReleasePermit: false })
  const rejected = await advance(live, 99)
  reading(rejected, 19.92, 10.08, true, false)

  await send(live, move('case', 2, 0.2))
  reading(await advance(live, 200), 10, 10, true, true)
  await send(live, move('pallet', -2, 0.0675))
  reading(await advance(live, 200), 0, 0, false, false)
  await send(live, move('pallet', 0, 0.2175))
  await send(live, move('case', 0, 0.485))
  const final = await advance(live, 300)
  reading(final, 15, 15, true, true)

  const log = await ask('recording', live)
  assert.equal(log.end, 2200)
  assert.equal(log.checks.length, 22)
  assert.deepEqual(log.inputs.filter(e => e.input.type === 'reloadPackage'),
    [{ step: 900, input: loose }, { step: 1400, input: strict }])
  await replay(live, log)
  const active = await checkSleep(archive, log)
  const timings = await benchmark(await restore(session, checkpoint), loose, strict)
  const results = { native, centered: centered.t, unloaded: cleared.t, right: right.t, edited: edited.t,
    left: rejected.t, final: final.t, permittedScans: { edited: accepted.plc.PermittedScans, original: denied.plc.PermittedScans },
    active, checks: log.checks.length, end: log.end, world: log.finalWorld, plc: log.finalPlc, timings }
  if (process.argv.includes('--save')) {
    const dir = '.bench-sim/pallet-scale/'
    mkdirSync(dir, { recursive: true })
    writeFileSync(dir + 'centered.oip', centeredArchive)
    writeFileSync(dir + 'station.oip', archive)
    writeFileSync(dir + 'recording.json', JSON.stringify(log))
    writeFileSync(dir + 'results.json', JSON.stringify(results, null, 2) + '\n')
  }
  console.log(JSON.stringify(results, null, 2))
}

try { await verify() } finally { await api.dispose(); await vite.close() }
