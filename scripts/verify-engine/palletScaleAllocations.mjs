// Run after the pallet scale verification with --save. The existing native
// allocation counter requires a working sorter and checks its PLC outputs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cargoBin } from '../build-engine.mjs'
import { openCore } from '../lib/core.mjs'

const dir = resolve('.bench-sim/pallet-scale')
const { project } = JSON.parse(readFileSync(resolve(dir, 'recording.json'), 'utf8'))
const sorterFile = '.bench-sim/sorter-standalone/sorter.oip'
const options = { windowsHide: true, stdio: 'inherit' }
const exe = resolve('apps/native/target/release/examples', process.platform === 'win32' ? 'sorter_bench.exe' : 'sorter_bench')
if (!existsSync(sorterFile)) execFileSync(process.execPath, ['scripts/verify-engine/sorterStandalone.mjs', 'prepare'], options)
if (!existsSync(exe) || process.argv.includes('--build')) {
  execFileSync(cargoBin, ['build', '--locked', '--manifest-path', 'apps/native/Cargo.toml',
    '-p', 'oip-headless', '--release', '--example', 'sorter_bench'], options)
}

const api = await openCore()
async function ask(op, args) {
  const reply = await api.request({ op, ...args })
  if (!reply.ok) throw Error(op + ' ' + JSON.stringify(reply.error))
  return reply.value
}

function measure(file) {
  const row = JSON.parse(execFileSync(exe, [file], { windowsHide: true, encoding: 'utf8' }))
  assert.equal(row.steps, 1000)
  assert.equal(row.checkpoint.step, 1101)
  return row
}

try {
  const opened = await api.openPath(sorterFile)
  assert.ok(opened.ok, JSON.stringify(opened.error))
  const sorter = await ask('project', { session: opened.value.session })
  const baseline = measure(sorterFile)
  const warmupSteps = baseline.checkpoint.step - baseline.steps
  const results = []
  let reference
  for (const cells of [2, 1, 0]) {
    const trial = structuredClone(project)
    trial.stProgram = sorter.stProgram
    trial.packages.push(...sorter.packages)
    trial.scene.parts.push({ ...sorter.scene.parts[0], position: [20, 1, 0] })

    // Preserve both collision shapes and the settled inputs to the station.
    // A marked link is sampled even without a corresponding script component.
    const scale = trial.packages.find(pkg => pkg.id === 'example.pallet-scale')
    for (const side of ['Left', 'Right'].slice(cells)) {
      const deck = side.toLowerCase() + 'Deck'
      delete scale.geometry.links.find(link => link.name === deck).loadCell
      const declaration = `component loadCell { link: "${deck}", tagParam: "raw${side}" };`
      assert.ok(scale.behavior.includes(declaration))
      scale.behavior = scale.behavior.replace(declaration, `write raw${side} = ${reference['Raw' + side + 'Kg']};`)
    }

    const { session, repairs } = await ask('open', { project: trial })
    assert.deepEqual(repairs, [])
    const file = resolve(dir, 'alloc' + cells + '.oip')
    writeFileSync(file, await ask('save', { session, format: 'oip' }))
    const { checkpoint, allocations, steps } = measure(file)
    const { plan } = await ask('plan', { session, backend: 'linked' })
    const { run } = await ask('start', { session, plan })
    await ask('step', { session, run, steps: warmupSteps })
    const settled = (await ask('frame', { session, run })).tags.scale
    const { step, worldHash, plcHash } = await ask('step', { session, run, steps })
    assert.deepEqual({ step, world: worldHash, plc: plcHash }, checkpoint)
    const tags = (await ask('frame', { session, run })).tags.scale
    assert.ok(tags.Stable && Math.abs(tags.TotalKg - 30) < 0.05)
    assert.deepEqual(tags, settled)
    reference ??= tags
    assert.deepEqual(tags, reference)
    results.push({ cells, steps, allocations, perStep: allocations / steps })
    await ask('close', { session })
  }
  const report = JSON.stringify({ warmupSteps, sorterOnly: baseline.allocations, results, tags: reference }, null, 2)
  writeFileSync(resolve(dir, 'allocations.json'), report + '\n')
  console.log(report)
} finally { await api.dispose() }
