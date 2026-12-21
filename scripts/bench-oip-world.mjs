// Use the same project bytes, release count and sampling boundaries on both hosts.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createServer } from './lib/cliVite.mjs'
import { lockDownForParts } from './lib/cliLockdown.mjs'
import { arrayFixture } from './lib/oipArrayFixture.mjs'

const options = new Set(process.argv.slice(2))
for (const flag of options) {
  if (!['--quick', '--debug', '--json'].includes(flag)) throw Error('Unexpected option ' + flag)
}
const quick = options.has('--quick')
const batches = quick ? 3 : 7
const target = resolve('apps/native/target')
const exe = resolve(target, options.has('--debug') ? 'debug' : 'release',
  process.platform === 'win32' ? 'oip-headless.exe' : 'oip-headless')
if (!existsSync(exe)) throw Error('First build the native host with npm run native:headless:build')
const output = resolve(target, 'bench-oip-world')
mkdirSync(output, { recursive: true })
const median = values => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]
const metrics = samples => Object.fromEntries(['usPerStep', 'plcUs', 'physicsUs'].map(key =>
  [key, median(samples.map(sample => sample[key]))]))

const vite = await createServer()
try {
  await lockDownForParts(vite)
  const load = name => vite.ssrLoadModule('/src/' + name + '.ts')
  const { buildPackage } = await load('sim/buildPackage')
  const { projectToOipBytes } = await load('core/project/projectArchive')
  const { openWebProject } = await load('sim/webProject')
  const array = await arrayFixture(vite)
  const read = file => readFileSync('examples/oip-script/diffuse-sensor/' + file, 'utf8')
  const sensor = buildPackage(JSON.parse(read('manifest.json')), read('behavior.oips'))
  const small = {
    ...array, name: 'One diffuse sensor', packages: [sensor],
    scene: { ...array.scene, parts: [{ ...array.scene.parts[0], packageId: sensor.id, params: { normallyClosed: true } }] },
    stProgram: `VAR_INPUT Detected : BOOL; END_VAR
      VAR Scans : DINT; END_VAR
      IF Detected THEN Scans := Scans + 1; END_IF;`,
  }
  const idle = { ...array, stProgram: array.stProgram.replace('Eye := Lamp;', 'Eye[9999] := TRUE;') }
  const slow = { ...idle, stScanMs: 100 }
  const bank = buildPackage({ ...JSON.parse(read('manifest.json')), id: 'test.sensor-bank' },
    read('behavior.oips').replace('  lamp "led" = tag;', `  lamp "led" = tag;
      input eyes: [bool; 10000] = "Eye";
      output lamps: [bool; 10000] = "Lamp";
      for i in 0..len(eyes) { write lamps[i] = previous(tag) && !eyes[i]; }`))
  const feedback = {
    ...slow, name: '10,000 channels with local sensor feedback', packages: [bank],
    scene: { ...slow.scene, parts: [{ ...small.scene.parts[0], packageId: bank.id }] },
    stProgram: slow.stProgram.replace('VAR_INPUT', 'VAR_INPUT Detected : BOOL;'),
  }
  const sparse = { ...array, stProgram: array.stProgram.replace('Eye := Lamp;', 'Eye[9999] := Lamp[9999];') }
  const largeSteps = quick ? 100 : 1000
  const results = []
  let reference
  for (const [name, document, steps] of [
    ['one-sensor', small, quick ? 2000 : 20_000],
    ['settled-array-10000', idle, largeSteps],
    ['settled-10hz-10000', slow, largeSteps],
    ['feedback-10hz-10000', feedback, largeSteps],
    ['one-toggle-10000', sparse, largeSteps],
    ['array-10000', array, largeSteps],
    ['scalars-10000', await arrayFixture(vite, { separateScalars: true }), largeSteps],
  ]) {
    const bytes = await projectToOipBytes(document)
    const path = resolve(output, name + '.oip')
    writeFileSync(path, bytes)
    const native = JSON.parse(execFileSync(exe,
      ['--project', path, '--steps', String(steps), '--benchmark', String(batches)],
      { encoding: 'utf8', timeout: 300_000, windowsHide: true }))
    const plan = await openWebProject(bytes)
    const { hz } = plan.summary
    assert.equal(native.hz, hz)
    assert.equal(native.warmup, hz)
    assert.equal(native.samples.length, batches)
    assert.equal(native.steps, steps)
    const instance = plan.instance()
    const samples = []
    try {
      instance.step(hz)
      for (let i = 0; i < batches; i++) {
        const before = instance.metrics()
        const start = performance.now()
        instance.step(steps)
        const usPerStep = (performance.now() - start) * 1000 / steps
        const after = instance.metrics()
        const state = instance.inspect(['Scans', ...(document === small || document === feedback ? ['Detected'] : []),
          ...(document === small ? [] : ['Eye[0]', 'Lamp[0]', 'Eye[9999]', 'Lamp[9999]'])])
        assert.equal(state.step, hz + (i + 1) * steps)
        assert.equal(state.scans, Math.floor((state.step - 1) * 1000 / (hz * document.stScanMs)))
        assert.equal(state.tags.Scans, state.scans)
        if (document === small || document === feedback) assert.equal(state.tags.Detected, true)
        if (document !== small) {
          const settled = document === idle || document === slow || document === feedback
          const all = !settled && document !== sparse
          assert.equal(state.tags['Eye[0]'], all)
          assert.equal(state.tags['Lamp[0]'], true)
          assert.equal(state.tags['Eye[9999]'], true)
          assert.equal(state.tags['Lamp[9999]'], !settled)
        }
        const checkpoint = { step: state.step, plc: state.plcHash, world: state.worldHash }
        assert.deepEqual(checkpoint, native.samples[i].checkpoint, name + ' batch ' + i)
        assert.equal(after.scans, native.samples[i].scans)
        assert.equal(after.products, native.samples[i].products)
        samples.push({ usPerStep, checkpoint, plcUs: (after.plcMs - before.plcMs) * 1000 / steps,
          physicsUs: (after.physicsMs - before.physicsMs) * 1000 / steps })
      }
    } finally { instance.dispose() }
    const checks = samples.map(row => row.checkpoint)
    if (document === array) reference = checks
    if (name === 'scalars-10000') assert.deepEqual(checks, reference)
    results.push({ name, steps, warmup: hz, batches, final: checks.at(-1),
      native: metrics(native.samples), wasm: metrics(samples) })
  }
  if (options.has('--json')) console.log(JSON.stringify(results))
  else {
    console.log('Median microseconds per complete step. PLC and physics are included in each total.')
    console.table(results.map(({ name, steps, native, wasm }) => ({
      name, steps, native: +native.usPerStep.toFixed(3), wasm: +wasm.usPerStep.toFixed(3),
      nativePlc: +native.plcUs.toFixed(3), wasmPlc: +wasm.plcUs.toFixed(3),
      nativePhysics: +native.physicsUs.toFixed(3), wasmPhysics: +wasm.physicsUs.toFixed(3),
    })))
    console.log('Matched world and PLC hashes after each of', batches, 'batches per workload.')
  }
} finally { await vite.close() }
