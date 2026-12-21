// node scripts/native-factory-bench.mjs [seconds] [rounds] [--station-arrays] [--world] [--debug]
// Each host uses a fresh process. --world also measures plan export separately
// and supplies the plan to the native executable.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { build } from 'vite'
import { referenceLine } from '../e2e/_reference.mjs'
import { cpuBusyPct, cpuTimes } from '../e2e/_load.mjs'
import { warehouse } from '../e2e/probes/floor-scenes.mjs'
import { factory, kinds } from './bench-factory/line.mjs'
import { declareBuiltIns } from './lib/builtIns.mjs'
import { lockDownForParts } from './lib/cliLockdown.mjs'
import { createServer } from './lib/cliVite.mjs'

const { values, positionals: args } = parseArgs({
  options: {
    world: { type: 'boolean' }, 'station-arrays': { type: 'boolean' },
    case: { type: 'string' }, debug: { type: 'boolean' },
  },
  allowPositionals: true,
})
const world = !!values.world
const seconds = Number(args[0] ?? 5)
const rounds = Number(args[1] ?? 4)
assert.ok(Number.isInteger(seconds) && seconds >= 1 && seconds <= 15, 'Use 1 to 15 seconds so cargo stays on the line')
assert.ok(Number.isInteger(rounds) && rounds > 0, 'Expected a positive number of rounds')
const root = resolve(import.meta.dirname, '..')
const profile = values.debug ? 'debug' : 'release'
const executable = join(root, 'apps/native/target', profile, 'oip-headless' + (process.platform === 'win32' ? '.exe' : ''))
if (!existsSync(executable)) throw Error('Missing ' + executable + (values.debug ? '' : '. Run npm run native:headless:build'))
const work = join(root, 'apps/native/target/factory-bench')
const out = join(root, 'e2e/out/native/world')
const hz = 60
const steps = seconds * hz

// Bundle the linked session and script worker once. Both run under Node
// without the editor, rendering or IPC.
await build({
  root, configFile: false, publicDir: false, logLevel: 'warn',
  ssr: { noExternal: true },
  build: {
    ssr: true, target: 'esnext', outDir: work, emptyOutDir: false, minify: true,
    rolldownOptions: {
      input: ['wasmWorker', 'linkedWorker'].map(name => join(root, 'scripts/bench-factory/' + name + '.mjs')),
      output: {
        entryFileNames: '[name].mjs', chunkFileNames: 'lib/[name]-[hash].mjs',
        banner: 'globalThis.self ??= { name: "sim-noplcthread" }; globalThis.crossOriginIsolated = true;',
      },
    },
  },
})

// Use the same Play bindings as the desktop worker. A plan contains only
// static data and is compiled once, outside the runtime measurements.
async function compileWorld(vite, project, name) {
  const load = src => vite.ssrLoadModule('/src/' + src + '.ts')
  const { definitionsUsedBy } = await load('core/parts/partPackage')
  const { getPackage } = await load('core/parts/partRegistry')
  const { readNativeProject } = await load('sim/nativeProject')
  const { prepareScene, projectControllers } = await load('sim/projectRuntime')
  const { prepareNativeWorld } = await load('sim/nativeWorldPlan')
  const { DEFAULT_SCAN_MS } = await load('plc/scanSettings')
  const start = performance.now()
  const { project: validated } = readNativeProject(project)
  const { scene, hz } = prepareScene(validated)
  scene.packages = definitionsUsedBy(scene.parts, getPackage)
  const { nativePorts } = await load('sim/nativePlcPlan')
  const { programs, driven, links } = projectControllers(scene, validated.stProgram ?? '', validated.controller,
    validated.stScanMs ?? DEFAULT_SCAN_MS)
  const plan = await prepareNativeWorld({ type: 'start', scene, hz }, driven ? [
    { type: 'setDrivenTags', tags: driven }, { type: 'runProgram', runs: programs },
  ] : [], nativePorts(links))
  assert.ok(plan, name + ' requires the script host')
  const worldPath = join(work, name + '.world.json')
  writeFileSync(worldPath, JSON.stringify(plan))
  return { worldPath, bindMs: performance.now() - start }
}

async function fixtures() {
  const vite = await createServer({ root })
  try {
    await lockDownForParts(vite)
    const { failures } = await declareBuiltIns(vite)
    assert.deepEqual(failures, [])
    const { getPackage } = await vite.ssrLoadModule('/src/core/parts/partRegistry.ts')
    const { SCENE_VERSION } = await vite.ssrLoadModule('/src/core/types/index.ts')
    const { PROJECT_VERSION } = await vite.ssrLoadModule('/src/core/project/project.ts')
    const dense = warehouse({ scene: 'large' }, getPackage)
    const line = referenceLine({ stations: 500 }, getPackage)
    const production = factory({ parts: 1000, cargo: 200, mode: 'production' })
    assert.equal(dense.parts.filter(p => p.packageId === 'oip.roller-conveyor').length, 400)
    assert.equal(line.parts.length, 1000)
    assert.equal(production.parts.length, 1200)
    // Compare the same line at rest and with the editor's full reference PLC.
    const cases = {
      dense, reference: line,
      factory: { parts: line.parts, packages: line.packages },
      production: { ...production, packages: kinds.map(id => getPackage(id)) },
    }
    if (values['station-arrays']) {
      cases.stationArrays = referenceLine({ stations: 500, stationArrays: true }, getPackage)
      assert.deepEqual(cases.stationArrays.parts, line.parts)
    }
    const fixtures = []
    if (values.case && !Object.hasOwn(cases, values.case)) throw Error('Expected --case ' + Object.keys(cases).join('|'))
    for (const [name, { parts, packages, program }] of Object.entries(cases)) {
      if (values.case && values.case !== name) continue
      const path = join(work, name + '.json')
      const project = { version: PROJECT_VERSION, name, scene: { version: SCENE_VERSION, parts },
        packages, simHz: hz, ...(program ? { stProgram: program, stScanMs: 10 } : {}) }
      writeFileSync(path, JSON.stringify(project))
      const cargo = parts.filter(p => p.packageId === 'oip.box').length
      const bindings = world ? await compileWorld(vite, project, name) : {}
      fixtures.push({ name, path, hasPlc: !!program, installed: parts.filter(p => p.type === 'part').length - cargo, cargo, ...bindings })
    }
    return fixtures
  } finally {
    await vite.close()
  }
}

function run({ path, worldPath, hasPlc, cargo }, host) {
  const native = host === 'native'
  const exe = native ? executable : process.execPath
  const worker = host === 'script' ? 'wasmWorker.mjs' : 'linkedWorker.mjs'
  const args = !native ? [join(work, worker), path]
    : world ? ['--world', worldPath, '--steps'] : ['--project', path, '--steps']
  const cpu = cpuTimes()
  const start = performance.now()
  const data = JSON.parse(execFileSync(exe, [...args, String(steps)], {
    encoding: 'utf8', timeout: 300000, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
  }))
  const processMs = performance.now() - start
  const busyPct = cpuBusyPct(cpu, cpuTimes())
  const { checks, end, physics, finalWorld, ...stats } = data
  assert.equal(stats.steps, steps)
  assert.equal(end, steps)
  assert.equal(stats.hz, hz)
  assert.equal(checks.length, seconds)
  for (const [i, check] of checks.entries()) {
    assert.equal(check.step, (i + 1) * hz)
    assert.ok(Number.isInteger(check.world))
    assert.ok(hasPlc ? Number.isInteger(check.plc) : check.plc === null)
  }
  assert.equal(finalWorld, checks.at(-1).world)
  if (native) assert.equal(stats.products, cargo)
  if (host !== 'script') {
    // Idle guided lines keep their previous sample between solver calls.
    assert.ok(stats.nativeSteps > 0)
    if (physics === 'industrial') assert.equal(stats.nativeGuidedSteps, stats.nativeSteps)
    else assert.equal(stats.nativeSteps, steps)
    if (hasPlc) {
      assert.ok(stats.nativePlcScans > 0)
      assert.equal(stats.nativePlcBodies, stats.nativePlcScans)
    }
  }
  // The worker subtracts PLC time from totalMs. Neither counter includes
  // project binding or the final paused frame.
  const msPerStep = (stats.totalMs + stats.plcTotalMs) / steps
  assert.ok(msPerStep > 0 && stats.loadMs > 0 && stats.elapsedMs >= stats.loadMs)
  return { hashes: { physics, checks, finalWorld }, sample: { host, ...stats, msPerStep, processMs, busyPct } }
}

function median(values) {
  values.sort((a, b) => a - b)
  const mid = Math.floor(values.length / 2)
  return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2
}

const results = []
const hosts = ['wasm', 'native', 'script']
if (world) console.log('The executable loads a prepared plan. bindMs measures plan preparation separately.')
for (const fixture of await fixtures()) {
  const { name, installed, cargo, hasPlc, bindMs } = fixture
  const controller = name === 'reference' ? 'editor reference program'
    : name === 'stationArrays' ? 'one array per Station instance' : hasPlc ? 'production' : 'none'
  console.log(name, { installed, cargo, controller, ...(world && { bindMs }) })
  const samples = []
  let baseline
  for (let round = 0; round <= rounds; round++) {
    const offset = round % hosts.length
    for (const host of [...hosts.slice(offset), ...hosts.slice(0, offset)]) {
      const { hashes, sample } = run(fixture, host)
      baseline ??= hashes
      assert.deepEqual(hashes, baseline, name + ' diverged on ' + host + ' round ' + round)
      if (round) samples.push({ round, ...sample })
    }
  }
  const medians = hosts.map(host => {
    const runs = samples.filter(s => s.host === host)
    const fields = ['loadMs', 'elapsedMs', 'totalMs', 'plcTotalMs', 'msPerStep', 'processMs', 'busyPct']
    return { host, ...Object.fromEntries(fields.map(key => [key, +median(runs.map(s => s[key])).toFixed(4)])) }
  })
  results.push({ name, installed, cargo, controller, bindMs, ...baseline, samples, medians })
  console.log('PASS', name, 'matching checkpoints, first round discarded')
  console.table(medians)
}
mkdirSync(out, { recursive: true })
const report = join(out, 'factory-headless-' + seconds + (values.debug ? 's-debug.json' : 's.json'))
writeFileSync(report, JSON.stringify({ seconds, rounds, hz, world, profile, results }, null, 2) + '\n')
console.log('Saved', report)
