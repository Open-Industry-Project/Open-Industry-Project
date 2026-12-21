// From the repository root run node scripts/verify-engine/benchSorterEdits.mjs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cargoBin } from '../build-engine.mjs'
import { lockDownForParts } from '../lib/cliLockdown.mjs'
import { createServer } from '../lib/cliVite.mjs'
import { editController, oip } from './sorterFixture.ts'

const zones = 10_000
const manifest = JSON.parse(readFileSync('examples/oip-script/array-io/manifest.json', 'utf8'))
const project = {
  name: 'Sorter', version: 9, simHz: 100, stScanMs: 10, stProgram: editController(zones),
  packages: [{ ...manifest, behavior: oip(zones, 0) }],
  scene: { version: 4, parts: [
    { type: 'part', id: 'sorter', packageId: manifest.id, params: {}, position: [0, 1, 0], rotationY: 0 },
  ] },
}
execFileSync(cargoBin, ['build', '--locked', '--manifest-path', 'apps/native/Cargo.toml',
  '-p', 'oip-headless', '--release', '--example', 'sorter_edits'], { windowsHide: true, stdio: 'inherit' })
const bin = resolve('apps/native/target/release/examples', process.platform === 'win32' ? 'sorter_edits.exe' : 'sorter_edits')
const input = JSON.stringify(project)
const result = execFileSync(bin, [], { input, encoding: 'utf8', windowsHide: true })
const { warmup, edits, steady, allocations, checkpoint, end } = JSON.parse(result)

function match(run, expected) {
  const { step, scans, plcHash, worldHash } = run.inspect()
  assert.equal(scans, step - 1)
  assert.deepEqual({ step, plc: plcHash, world: worldHash }, expected)
}

// Replay the same edits on the linked engine outside the native timings.
const linked = !process.argv.includes('--native-only')
if (linked) {
  const vite = await createServer()
  try {
    await lockDownForParts(vite)
    const { openWebProject } = await vite.ssrLoadModule('/src/sim/webProject.ts')
    const plan = await openWebProject(new TextEncoder().encode(input))
    const run = plan.instance({ recordInputs: true })
    let replay
    try {
      run.step(1)
      for (let offset = 1; offset <= warmup + edits.length; offset++) {
        run.step(2)
        run.input({ type: 'reloadPackage', pkg: { id: manifest.id, behavior: oip(zones, offset) } })
        run.step(1)
      }
      match(run, checkpoint)
      const log = run.recording()
      assert.equal(log.inputs.length, warmup + edits.length)
      replay = plan.replay(log)
      match(replay, checkpoint)
      replay.step(steady.length)
      match(replay, end)
    } finally {
      replay?.dispose()
      run.dispose()
    }
  } finally { await vite.close() }
}

function stats(times) {
  times.sort((a, b) => a - b)
  const n = times.length
  const median = (times[(n - 1) >> 1] + times[n >> 1]) / 2
  return { samples: n, medianMs: +median.toFixed(4), p95Ms: +times[Math.ceil(n * 0.95) - 1].toFixed(4) }
}

// PLC time is part of the reload that settles the pending scan. The step includes physics.
const phases = ['reload', 'firstStep', 'verify', 'editToVerified', 'plc', 'physics']
const timings = Object.fromEntries(phases.map((key, i) => [key, stats(edits.map(row => row[i]))]))
assert.ok(timings.plc.p95Ms > 0 && timings.physics.p95Ms > 0)
console.log(JSON.stringify({ zones, warmup, ...timings, steady: stats(steady), allocations, checkpoint, end, linked }, null, 2))
