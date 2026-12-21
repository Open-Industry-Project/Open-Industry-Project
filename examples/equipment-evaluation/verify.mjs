import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'
import { cpus } from 'node:os'
import { unzipSync, zipSync } from 'fflate'
import { openCore } from '../../scripts/lib/core.mjs'

const root = 'examples/equipment-evaluation'
const out = '.bench-sim/equipment-evaluation'
const args = process.argv.slice(2)
const only = args.filter(x => !x.startsWith('--'))
const cases = readdirSync(root).filter(x => /^\d\d-/.test(x) && (!only.length || only.includes(x.slice(0, 2)))).sort()
assert.ok(cases.length && cases.length === (only.length || 10), 'Use two-digit experiment numbers')
const probe = args.includes('--probe')
const general = args.includes('--general')
const read = path => readFileSync(path, 'utf8').replaceAll('\r\n', '\n')
const save = (file, data) => writeFileSync(out + '/' + file + '.json', JSON.stringify(data, null, 2) + '\n')
mkdirSync(out, { recursive: true })
const api = await openCore()
async function ask(op, args) {
  const reply = await api.request({ op, ...args })
  if (!reply.ok) throw Error(op + ' ' + JSON.stringify(reply.error))
  return reply.value
}

async function compile(folder) {
  const file = folder.startsWith('oip.') ? 'examples/parts/' + folder.slice(4) : root + '/' + folder
  const manifest = JSON.parse(read(file + (folder.startsWith('oip.') ? '/rig.json' : '/manifest.json')))
  const behavior = read(file + '/behavior.oips')
  const result = await ask('compilePart', { manifest, behavior })
  assert.ok(result.package, file + ' ' + JSON.stringify(result.diagnostics))
  return result.package
}

async function project(name, trial) {
  const packages = new Map()
  const parts = []
  for (const key of trial.dependencies ?? []) packages.set(key, await compile(key))
  for (const [id, folder, position, params = {}, rotationY = 0] of trial.layout) {
    if (!packages.has(folder)) packages.set(folder, await compile(folder))
    parts.push({ id, type: 'part', packageId: packages.get(folder).id, position, rotationY, params })
  }
  const machine = packages.get(name)
  assert.ok(machine)
  const doc = { name: machine.name, version: 9, simHz: 100, stScanMs: 10,
    stProgram: read(root + '/' + name + '/control.st'), packages: [...packages.values()], scene: { version: 4, parts } }
  const { session, repairs } = await ask('open', { project: doc })
  assert.deepEqual(repairs, [])
  const validation = await ask('validate', { session, ...(!general && { backend: 'linked' }) })
  assert.ok(validation.valid, JSON.stringify(validation))
  if (general) return { session, machine }
  const file = out + '/' + name + '.oip'
  writeFileSync(file, await ask('save', { session, format: 'oip' }))
  await ask('close', { session })
  const archive = await api.openPath(file)
  assert.ok(archive.ok, JSON.stringify(archive.error))
  assert.deepEqual(archive.value.repairs, [])
  return { session: archive.value.session, machine }
}

function near(actual, target, tolerance = 0.00001) {
  assert.ok(Number.isFinite(actual) && Math.abs(actual - target) <= tolerance, actual + ' outside ' + target + ' ± ' + tolerance)
}

async function sample(live, steps, tags) {
  const state = await ask('step', { ...live, steps, tags })
  if (!general) assert.equal(state.scans, state.step - 1)
  const frame = await ask('frame', live)
  const pos = id => {
    const i = frame.partIds.indexOf(id)
    assert.ok(i >= 0, 'missing ' + id)
    return Array.from(frame.positions.slice(i * 3, i * 3 + 3))
  }
  return { t: frame.tags.machine, all: frame.tags, plc: state.tags, pos, frame, near, assert }
}

async function verify(name) {
  const trial = await import('./' + name + '/trial.mjs')
  const { session, machine } = await project(name, trial)
  if (general) {
    const { plan } = await ask('plan', { session, backend: 'general' })
    const { run, backend } = await ask('start', { session, plan })
    assert.equal(backend, 'general')
    let step = 0
    for (const [at, check] of trial.tests.normal) {
      const s = await sample({ session, run }, at - step, trial.watch)
      if (probe) console.log(at, s.all, s.plc)
      else check(s)
      step = at
    }
    await ask('close', { session })
    return
  }
  const { plan } = await ask('plan', { session, backend: 'linked' })
  const start = async () => {
    const { run, backend } = await ask('start', { session, plan })
    assert.equal(backend, 'linked')
    return { session, run }
  }
  const { verifyReplay } = probe ? {} : await import('./replay.mjs')
  const results = {}
  for (const [scenario, checkpoints] of Object.entries(trial.tests)) {
    const live = await start()
    let step = 0
    if (+scenario) await ask('input', { ...live, input: { type: 'fieldInput', name: 'FaultCode', value: +scenario } })
    const evidence = []
    for (const [at, check] of checkpoints) {
      const s = await sample(live, at - step, trial.watch)
      step = at
      if (probe) console.log(scenario, step, JSON.stringify([s.all, s.plc, s.frame.partIds, s.frame.positions]))
      else evidence.push([at, check(s)])
    }
    if (!probe) results[scenario] = { evidence, replay: await verifyReplay(ask, live, []) }
    await ask('release', { session, handle: live.run })
  }
  if (!probe) {
    results.edit = await edit(start, machine, trial, verifyReplay, name)
    save(name, results)
  }
  await ask('close', { session })
  return results
}

async function edit(start, machine, trial, verifyReplay, name) {
  const { at, from, to, check } = trial.edit
  const live = await start()
  const { session } = live
  const source = machine.behavior
  assert.equal(source.split(from).length, 2, 'edit must have a unique target')
  const changed = source.replace(from, to)
  const reload = behavior => ({ type: 'reloadPackage', pkg: { id: machine.id, behavior } })
  await sample(live, at, trial.watch)
  const { checkpoint } = await ask('checkpoint', live)
  const branch = async () => ({ session, run: (await ask('restore', { session, checkpoint })).run })
  const old = await branch()
  const prior = await ask('frame', live)
  const bad = await api.request({ op: 'input', ...live, input: reload(source + '???') })
  assert.equal(bad.error?.code, 'invalid_edit')
  assert.deepEqual(await ask('frame', live), prior)
  const resized = source.replace('geometry {', 'geometry { frame "extra";')
  assert.notEqual(resized, source)
  const incompatible = await api.request({ op: 'input', ...live, input: reload(resized) })
  assert.match(incompatible.error?.message ?? '', /geometry\.links.*compatible/i)
  assert.deepEqual(await ask('frame', live), prior)
  const input = reload(changed)
  await ask('input', { ...live, input })
  const before = await sample(old, 1, trial.watch)
  const after = await sample(live, 1, trial.watch)
  assert.deepEqual(after.frame.positions, before.frame.positions)
  assert.deepEqual(after.plc, before.plc)
  const evidence = check(before, after)
  const delta = Object.keys(before.t).filter(key => before.t[key] !== after.t[key])
  assert.equal(delta.length, 1)
  const [tag] = delta
  // The PLC receives this frame on the following scan.
  const original = await sample(old, 1, [tag])
  const replacement = await sample(live, 1, [tag])
  assert.equal(original.plc[tag], before.t[tag])
  assert.equal(replacement.plc[tag], after.t[tag])
  const end = trial.edit.end ?? Math.max(200, at + 101)
  const final = await sample(live, end - at - 2, trial.watch)
  const outcome = trial.edit.outcome?.(final)
  const replay = await verifyReplay(ask, live, [{ step: at, input }])
  save(name + '-recording', await ask('recording', live))
  const warm = await branch()
  const install = [], untilFrame = []
  for (let i = 0; i < 24; i++) {
    const input = reload(i % 2 ? source : changed)
    const then = performance.now()
    await ask('input', { ...warm, input })
    const elapsed = performance.now() - then
    await ask('step', { ...warm, steps: 1 })
    const frame = await ask('frame', warm)
    const roundTrip = performance.now() - then
    assert.ok(tag in frame.tags.machine)
    if (i >= 4) {
      install.push(elapsed)
      untilFrame.push(roundTrip)
    }
  }
  return { evidence, tag, outcome, replay, reloadMs: stats(install), editToFrameMs: stats(untilFrame) }
}

function stats(samples) {
  samples.sort((a, b) => a - b)
  assert.equal(samples.length, 20)
  return { median: +((samples[9] + samples[10]) / 2).toFixed(4), p95: +samples[18].toFixed(4) }
}

const results = {}
try {
  for (const name of cases) {
    console.log(name)
    results[name] = await verify(name)
  }
} finally { await api.dispose() }
if (!general && !probe && !args.includes('--skip-bench')) {
  const paths = cases.map(name => out + '/' + name + '.oip')
  const schedule = Object.fromEntries(cases.map(name => [name, results[name].normal.replay.end]))
  const stats = JSON.parse(execFileSync(process.execPath, [root + '/bench.mjs', ...paths], {
    encoding: 'utf8', windowsHide: true, env: { ...process.env, OIP_TRIAL_ENDS: JSON.stringify(schedule) },
  }))
  for (const file of paths) {
    const name = basename(file, '.oip')
    results[name].timing = stats[name]
    assert.ok(results[name].timing)
  }
  const report = only.length ? 'selection' : 'report'
  save(report, { node: process.version, cpu: cpus()[0].model.trim(), platform: process.platform, results })
  if (!only.length) {
    const files = { 'report.json': readFileSync(out + '/report.json') }
    for (const name of cases) {
      files[name + '.oip'] = readFileSync(out + '/' + name + '.oip')
      files['recordings/' + name + '.json'] = readFileSync(out + '/' + name + '-recording.json')
    }
    const bundle = zipSync(files)
    for (const [name, bytes] of Object.entries(unzipSync(bundle))) {
      assert.ok(files[name].equals(bytes), name)
    }
    writeFileSync(out + '/equipment.zip', bundle)
  }
  console.table(cases.map(name => {
    const { timing, edit } = results[name]
    return { name, nativeUs: timing.native.medianUs, wasmUs: timing.wasm.medianUs, editMs: edit.editToFrameMs.median }
  }))
}
