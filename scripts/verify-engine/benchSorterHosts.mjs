// From the repository root run node scripts/verify-engine/benchSorterHosts.mjs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cargoBin } from '../build-engine.mjs'

const dir = resolve('.bench-sim/sorter-standalone')
const exe = resolve('apps/native/target/release/examples', process.platform === 'win32' ? 'sorter_bench.exe' : 'sorter_bench')
const hosted = ['--expose-gc', 'scripts/verify-engine/sorterStandalone.mjs']
const cases = {
  nativeOip: [exe, resolve(dir, 'sorter.oip')],
  hostedSdk: [process.execPath, ...hosted, 'sdk'],
  nativeSdk: [exe, resolve(dir, 'sdk.world.json')],
  hostedOip: [process.execPath, ...hosted, 'oip'],
}
const opts = { windowsHide: true, stdio: 'inherit' }
execFileSync(cargoBin, ['build', '--locked', '--manifest-path', 'apps/native/Cargo.toml',
  '-p', 'oip-headless', '--release', '--example', 'sorter_bench'], opts)
execFileSync(process.execPath, [...hosted, 'prepare'], opts)

let checkpoint
function run(name, verify) {
  const [bin, ...args] = cases[name]
  if (verify) args.push('--verify')
  const raw = execFileSync(bin, args, { windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
  const row = JSON.parse(raw.trim().split(/\r?\n/).at(-1))
  assert.equal(row.scans, 1100)
  assert.equal(row.times.length, 1000)
  assert.equal(row.verified, verify)
  assert.equal(row.checkpoint.step, 1101)
  checkpoint ??= row.checkpoint
  assert.deepEqual(row.checkpoint, checkpoint, name + ' diverged')
  return { name, ...row }
}

// Read every output in separate runs to leave the timed loop undisturbed.
const order = Object.keys(cases)
for (const name of order) console.log(name, 'verified', run(name, true).checkpoint)
const rows = []
for (const names of [order, order.slice().reverse()]) {
  for (const name of names) {
    const row = run(name, false)
    rows.push(row)
    console.log(name, 'measured', row.steps, 'steps')
  }
}
writeFileSync(resolve(dir, 'times.json'), JSON.stringify(rows) + '\n')

const report = order.map(name => {
  const runs = rows.filter(r => r.name === name)
  const ms = runs.flatMap(r => r.times).sort((a, b) => a - b)
  const percentile = p => +ms[Math.ceil(p * ms.length) - 1].toFixed(3)
  const total = ms.reduce((a, b) => a + b, 0)
  const sum = key => runs.reduce((acc, row) => acc + row[key], 0)
  return { name, steps: ms.length, meanMs: +(total / ms.length).toFixed(3),
    medianMs: +((ms[ms.length / 2 - 1] + ms[ms.length / 2]) / 2).toFixed(3),
    p95Ms: percentile(0.95), p99Ms: percentile(0.99), maxMs: percentile(1),
    over10Ms: ms.filter(value => value > 10).length,
    gcPercent: name.startsWith('hosted') ? +(100 * sum('gcMs') / total).toFixed(2) : null,
    threadAllocations: name.startsWith('native') ? sum('allocations') : null }
})
console.table(report)
writeFileSync(resolve(dir, 'summary.json'), JSON.stringify({ checkpoint, report }, null, 2) + '\n')
