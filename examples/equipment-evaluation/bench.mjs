import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from '../../scripts/lib/cliVite.mjs'
import { lockDownForParts } from '../../scripts/lib/cliLockdown.mjs'

const exe = resolve('apps/native/target/release', process.platform === 'win32' ? 'oip-headless.exe' : 'oip-headless')

function measureNative(project, steps, batches) {
  if (!existsSync(exe)) throw Error('Build the release CLI with npm run native:headless:build')
  const temporary = typeof project !== 'string'
  const path = temporary ? resolve(tmpdir(), 'oip-bench-' + randomUUID() + '.oip') : project
  if (temporary) writeFileSync(path, project, { flag: 'wx' })
  try {
    return JSON.parse(execFileSync(exe, ['--project', path, '--steps', String(steps), '--benchmark', String(batches)],
      { encoding: 'utf8', timeout: 300_000, windowsHide: true }))
  } finally {
    if (temporary) unlinkSync(path)
  }
}

// Each observation is the mean time per step in one batch, in microseconds.
function stats(times) {
  times.sort((a, b) => a - b)
  const middle = Math.floor(times.length / 2)
  const median = (times[middle] + times[times.length - 1 - middle]) / 2
  return { medianUs: +median.toFixed(3), p95Us: +times[Math.ceil(0.95 * times.length) - 1].toFixed(3) }
}

/** Pass a .oip path or archive bytes and the caller's CLI Vite server. */
export async function benchmark(project, { vite, steps = 100, batches = 21, repeats = 5 }) {
  const bytes = typeof project === 'string' ? readFileSync(project) : project
  const { openWebProject } = await vite.ssrLoadModule('/src/sim/webProject.ts')
  const plan = await openWebProject(bytes)
  const { hz, name } = plan.summary
  const nativeTimes = [], wasmTimes = [], baseline = []
  for (let pass = 0; pass < repeats; pass++) {
    const native = measureNative(project, steps, batches)
    assert.equal(native.hz, hz)
    assert.equal(native.warmup, hz)
    assert.equal(native.steps, steps)
    assert.equal(native.samples.length, batches)
    const instance = plan.instance()
    try {
      instance.step(hz)
      for (const [i, sample] of native.samples.entries()) {
        const start = performance.now()
        instance.step(steps)
        wasmTimes.push((performance.now() - start) * 1000 / steps)
        nativeTimes.push(sample.usPerStep)
        const { step, plcHash, worldHash, scans } = instance.inspect()
        const { products } = instance.metrics()
        assert.equal(step, hz + (i + 1) * steps)
        const state = { step, plc: plcHash, world: worldHash, scans, products }
        assert.deepEqual(state, { ...sample.checkpoint, scans: sample.scans, products: sample.products },
          name + ' at step ' + step)
        if (pass === 0) baseline.push(state)
        else assert.deepEqual(state, baseline[i])
      }
    } finally { instance.dispose() }
  }
  return { hz, warmup: hz, steps, batches, repeats, native: stats(nativeTimes), wasm: stats(wasmTimes), final: baseline.at(-1) }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const paths = process.argv.slice(2)
  if (!paths.length) throw Error('Usage: node examples/equipment-evaluation/bench.mjs <project.oip> ...')
  const results = Object.create(null)
  const vite = await createServer({ logLevel: 'error' })
  try {
    await lockDownForParts(vite)
    for (const path of paths) {
      const key = basename(path, '.oip')
      if (key in results) throw Error('Duplicate project name ' + key)
      // Span the finite trial. A fixed long measurement mostly times resting equipment.
      const end = JSON.parse(process.env.OIP_TRIAL_ENDS ?? '{}')[key]
      const steps = end ? Math.ceil((end - 100) / 21) : 100
      results[key] = await benchmark(path, { vite, steps })
    }
    console.log(JSON.stringify(results))
  } finally { await vite.close() }
}
