// Use the exact OIP sources from the SDK comparison. Node only prepares
// the inputs and reports timings from one native process.
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { cargoBin } from '../../build-engine.mjs'
import { oip } from '../sorterFixture.ts'

const warmup = 4
const samples = 24
const zones = 10_000
const sources = Array.from({ length: warmup + samples + 1 }, (_, i) => oip(zones, i))
const target = resolve(import.meta.dirname, 'target')
execFileSync(cargoBin, ['build', '--release', '--locked', '-j2', '--target-dir', target], {
  cwd: import.meta.dirname, stdio: 'inherit', windowsHide: true,
})
const bin = process.platform === 'win32' ? 'oip-sorter-edits.exe' : 'oip-sorter-edits'
const output = execFileSync(resolve(target, 'release', bin), [], {
  input: JSON.stringify(sources), encoding: 'utf8', windowsHide: true,
})
const rows = output.trim().split(/\r?\n/).map(line => JSON.parse(line))
const phases = ['compile', 'bind', 'migrate', 'install', 'step', 'verify', 'total']
for (const [arm, mode] of ['rebind', 'reuse'].entries()) {
  const times = rows.filter(([a, offset]) => arm === a && offset > warmup)
  if (times.length !== samples) throw Error('Missing edit samples')
  const stats = Object.fromEntries(phases.map((phase, index) => {
    const values = times.map(([, , ms]) => ms[index]).sort((a, b) => a - b)
    const mean = values.reduce((a, b) => a + b, 0) / samples
    const median = (values[samples / 2 - 1] + values[samples / 2]) / 2
    const p95 = values[Math.ceil(samples * 0.95) - 1]
    return [phase, [mean, median, p95].map(ms => +ms.toFixed(5))]
  }))
  console.log(JSON.stringify({ mode, zones, samples, columns: ['mean', 'median', 'p95'], stats }))
}
