// Alternate native builds on one compiled plan. A fresh process owns every run.
// node scripts/bench-factory/compare-worlds.mjs before.exe after.exe line.world.json
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { cpuBusyPct, cpuTimes } from '../../e2e/_load.mjs'

const { values, positionals } = parseArgs({
  options: { steps: { type: 'string', default: '240' }, pairs: { type: 'string', default: '3' } },
  allowPositionals: true,
})
const [before, after, ...plans] = positionals
const steps = Number(values.steps), pairs = Number(values.pairs)
assert.ok(plans.length, 'Expected two native executables and one or more .world.json files')
assert.ok(Number.isSafeInteger(steps) && steps > 0 && Number.isSafeInteger(pairs) && pairs > 0)

function run(exe, plan, hasPlc) {
  const cpu = cpuTimes()
  const start = performance.now()
  const result = JSON.parse(execFileSync(resolve(exe), ['--world', plan, '--steps', String(steps)], {
    windowsHide: true, encoding: 'utf8', timeout: 300000, stdio: ['ignore', 'pipe', 'inherit'],
  }))
  const processMs = performance.now() - start
  const busyPct = cpuBusyPct(cpu, cpuTimes())
  const { checks, end, finalWorld, hz, physics, products, scans, nativeSteps, nativePlcBodies,
    loadMs, runMs, totalMs, plcTotalMs, nativePhysicsMs } = result
  assert.equal(end, steps)
  assert.equal(result.steps, steps)
  assert.equal(nativePlcBodies, scans)
  assert.equal(checks.length, Math.ceil(steps / hz))
  assert.equal(finalWorld, checks.at(-1).world)
  for (const [i, check] of checks.entries()) {
    assert.equal(check.step, Math.min((i + 1) * hz, steps))
    assert.ok(Number.isInteger(check.world))
    assert.ok(hasPlc ? Number.isInteger(check.plc) : check.plc === null)
  }
  const stepMs = (totalMs + plcTotalMs) / steps
  assert.ok(stepMs > 0 && nativeSteps > 0 && loadMs > 0)
  return {
    state: { checks, hz, physics, products, scans },
    sample: { loadMs, runMs, stepMs, nativePhysicsMs, plcTotalMs, nativeSteps, processMs, busyPct },
  }
}

for (const plan of plans) {
  // A controller has an initial checkpoint even before the first scan.
  const hasPlc = JSON.parse(readFileSync(plan, 'utf8')).plc != null
  let expected
  const samples = []
  for (let pair = 0; pair <= pairs; pair++) {
    for (const build of pair % 2 ? ['after', 'before'] : ['before', 'after']) {
      const { state, sample } = run(build === 'before' ? before : after, plan, hasPlc)
      expected ??= state
      assert.deepEqual(state, expected, plan + ' diverged on ' + build + ' pair ' + pair)
      if (pair) samples.push({ build, pair, ...sample })
    }
  }
  const medians = ['before', 'after'].map(build => {
    const rows = samples.filter(sample => sample.build === build)
    function median(key) {
      const sorted = rows.map(row => row[key]).sort((a, b) => a - b)
      return (sorted[Math.floor((pairs - 1) / 2)] + sorted[Math.floor(pairs / 2)]) / 2
    }
    return { build, loadMs: median('loadMs'), stepMs: median('stepMs'), processMs: median('processMs') }
  })
  console.log(JSON.stringify({ plan, steps, ...expected, medians, samples }))
}
