// Compile only static bindings with the editor's scene compiler. No simulation
// steps or recorded state enter the artifact consumed by the Rust executable.
import { createServer } from './lib/cliVite.mjs'
import { lockDownForParts } from './lib/cliLockdown.mjs'
import { declareBuiltIns } from './lib/builtIns.mjs'
import { loadProject } from './lib/projectLibrary.mjs'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import console from 'node:console'
import { performance } from 'node:perf_hooks'
import process from 'node:process'
import { cargoBin } from './build-engine.mjs'

const { values: options } = parseArgs({ options: {
  exe: { type: 'string' }, repeat: { type: 'string' }, reference: { type: 'string' },
  input: { type: 'string', multiple: true, default: [] },
  out: { type: 'string' }, project: { type: 'string' }, build: { type: 'boolean' },
  run: { type: 'boolean' }, verify: { type: 'boolean' }, steps: { type: 'string' },
} })
const target = resolve('apps/native/target')
const dest = resolve(options.out ?? (options.project ? target + '/project.world.json' : target + '/palletizer.world.json'))
const executable = options.exe ? resolve(options.exe) : resolve(target, 'release/oip-headless' + (process.platform === 'win32' ? '.exe' : ''))

function runNative(steps, actions = []) {
  const args = ['--steps', String(steps), ...options.input.flatMap(value => ['--input', value]),
    ...actions.flatMap(([step, id]) => ['--use', step + ':' + id])]
  if (options.exe) args.push('--world', dest)
  return JSON.parse(execFileSync(executable, args, { encoding: 'utf8' }))
}

async function linkedDemo(project, scene) {
  const { projectToOipBytes } = await load('src/core/project/projectArchive')
  const { openWebProject } = await load('src/sim/webProject')
  const archive = await projectToOipBytes({ ...project, packages: scene.packages })
  return openWebProject(archive)
}

// Advance whole ranges in Rust. A CLI input numbered n applies before step n.
function verifyLinked(plan, native, actions, events) {
  const run = plan.instance()
  try {
    const schedule = [
      ...actions.map(([step, partId]) => [step, { type: 'usePart', partId }]),
      ...events.map(({ step, name, value }) => [step, { type: 'fieldInput', name, value }]),
    ].sort(([a], [b]) => a - b)
    let at = 0
    let next = 0
    function advance(to) {
      if (to > at) run.step(to - at)
      at = to
    }
    const checks = []
    const start = performance.now()
    for (const { step } of native.checks) {
      while (next < schedule.length && schedule[next][0] <= step) {
        const [before, input] = schedule[next++]
        advance(before - 1)
        run.input(input)
      }
      advance(step)
      const sample = run.inspect()
      checks.push({ step: sample.step, world: sample.worldHash, plc: sample.plcHash })
    }
    const elapsed = performance.now() - start
    assert.deepEqual(checks, native.checks, 'Linked Wasm checkpoints diverged')
    assert.equal(run.metrics().scans, native.scans, 'Linked Wasm scan count diverged')
    return elapsed
  } finally { run.dispose() }
}

function verify(engine, steps, linked, actions = []) {
  const { world } = engine
  const native = runNative(steps, actions)
  const reference = []
  const signals = {}
  const events = options.input.map(value => {
    const match = /^(\d+):([^=]+)=(.+)$/.exec(value)
    if (!match) throw Error('Invalid input ' + value)
    return { step: Number(match[1]), name: match[2], value: JSON.parse(match[3]) }
  })
  const port = {
    get stepCount() { return world.stepCount },
    behaviorTagWrites: () => ({ ...world.behaviorTagWrites(), ...signals }),
    setBehaviorInputTags: tags => world.setBehaviorInputTags(tags),
  }
  const start = performance.now()
  for (let step = 1; step <= steps; step++) {
    for (const [at, partId] of actions) if (step === at) engine.input({ type: 'usePart', partId })
    for (const e of events) if (e.step === step) signals[e.name] = e.value
    if (events.length) engine.scan(port)
    engine.step()
    if (step % world.hz === 0 || step === steps) {
      reference.push({ step, world: world.stateHash(), plc: engine.controllerDigest(true) })
    }
  }
  const scriptMs = performance.now() - start
  const { checks, scans, loadMs, runMs } = native
  assert.deepEqual(checks, reference, 'Script worker checkpoints diverged')
  assert.equal(engine.controller?.perf.scans ?? 0, scans, 'Script worker scan count diverged')
  if (options.reference && !actions.length) {
    const saved = JSON.parse(readFileSync(options.reference, 'utf8'))
    assert.deepEqual(checks, saved.simulation.checks, 'Browser recording diverged')
  }
  const times = { loadMs, runMs, scriptMs }
  if (linked) times.linkedMs = verifyLinked(linked, native, actions, events)
  console.log('PASS native and Wasm', { steps, checks: checks.length, scans, actions: actions.length + events.length, ...times })
  return times
}

const vite = await createServer()
const load = src => vite.ssrLoadModule('/' + src + '.ts')
try {
  await lockDownForParts(vite)
  const { failures, packages } = await declareBuiltIns(vite)
  if (failures.length) throw Error(JSON.stringify(failures))
  const { guidedCatalog } = await load('scripts/lib/nativeGuidedCatalog')
  const catalog = await guidedCatalog()
  const { contactCatalog } = await load('scripts/lib/nativeContactCatalog')
  catalog.contact = await contactCatalog(packages)
  let project
  if (options.project) {
    const result = await loadProject(vite, resolve(options.project))
    if (result.errors) throw Error(result.errors.join('\n'))
    project = result.project
  } else {
    const { createPlcDemoScene } = await load('src/editor/demo/demoScenes')
    const { demoProject } = await load('src/editor/demo/demoAcceptance')
    project = demoProject(createPlcDemoScene())
  }
  const { startProject, prepareScene, projectControllers } = await load('src/sim/projectRuntime')
  const { contactFactory } = await load('src/sim/engine')
  const { projectPhysics } = await load('src/sim/projectPhysics')
  const { nativeGuided } = await load('src/sim/nativeGuided')
  const { captureLayout, worldBindings, prepareNativeWorld } = await load('src/sim/nativeWorldPlan')
  const { plcConfig } = await load('scripts/lib/nativeWorldPlc')
  const mod = await (await load('src/sim/contactModule')).default()
  const plc = plcConfig(project)
  const guided = nativeGuided(project, prepareScene(project).hz, plc)
  const capture = captureLayout(mod)
  const create = guided ? (await projectPhysics())(project) : contactFactory(capture.module)
  const engine = startProject(create, project)
  try {
    const w = engine.world
    const compiled = guided ?? worldBindings(w, project, capture.finish(w.contactWorldId), plc)
    const { parts } = compiled
    mkdirSync(dirname(dest), { recursive: true })
    const { definitionsUsedBy } = await load('src/core/parts/partPackage')
    const { getPackage } = await load('src/core/parts/partRegistry')
    const { nativeScene } = await load('src/sim/nativeScene')
    const { scene, hz } = prepareScene(project)
    scene.packages = definitionsUsedBy(scene.parts, getPackage)
    const binding = { scene: nativeScene(scene), catalog }
    const data = JSON.stringify({ ...compiled, binding })
    // Some layout rows share live device arrays. Compare the initial bytes.
    const referencePlan = options.verify && !options.project ? JSON.stringify(compiled) : undefined
    if (!existsSync(dest) || readFileSync(dest, 'utf8') !== data) writeFileSync(dest, data)
    console.log('Compiled', dest, { parts: parts.length, physics: engine.physics,
      bodies: compiled.layout?.bodies.length, products: compiled.layout?.stock.length ?? compiled.guided.spec.authored.length })
    if (!options.exe && (options.build || options.run || options.verify)) {
      execFileSync(cargoBin, ['build', '--manifest-path', 'apps/native/Cargo.toml', '--locked', '--release', '-p', 'oip-headless'],
        { stdio: 'inherit', env: { ...process.env, OIP_BUILTIN_WORLD: dest } })
      console.log('Built', executable)
    }
    const steps = Number(options.steps ?? 90 * w.hz)
    if (options.verify) {
      const repeat = Number(options.repeat ?? 1)
      if (!Number.isSafeInteger(repeat) || repeat < 1) throw Error('Expected a positive run count')
      // The demo can also run from its project archive without the exported layout.
      const linked = options.project ? undefined : await linkedDemo(project, scene)
      const samples = [verify(engine, steps, linked)]
      for (let i = 1; i < repeat; i++) {
        const trial = startProject(create, project)
        try { samples.push(verify(trial, steps, linked)) } finally { trial.dispose() }
      }
      if (repeat > 1) {
        const median = key => {
          const a = samples.map(s => s[key]).sort((a, b) => a - b)
          return (a[Math.floor((repeat - 1) / 2)] + a[Math.floor(repeat / 2)]) / 2
        }
        const times = Object.fromEntries(Object.keys(samples[0]).map(key => [key, median(key)]))
        console.log('Median', { repeat, ...times })
      }
      if (!options.project && !options.input.length) {
        const operated = startProject(contactFactory(mod), project)
        try {
          const button = tag => parts.find(p => p.kind === 'button' && p.params.tag === tag).id
          const gate = parts.find(p => p.ops?.some(op => op.kind === 'gate')).id
          verify(operated, 180, linked, [[5, button('Start')], [61, button('Stop')], [75, button('EStop')],
            [102, button('EStop')], [130, gate], [158, gate]])
        } finally { operated.dispose() }
      }
      if (!options.project) {
        const { DEFAULT_SCAN_MS } = await load('src/plc/scanSettings')
        const { programs, links, driven } = projectControllers(scene, project.stProgram ?? '', project.controller,
          project.stScanMs ?? DEFAULT_SCAN_MS)
        const plan = await prepareNativeWorld({ type: 'start', hz, scene: structuredClone(scene) }, [
          { type: 'setDrivenTags', tags: driven }, { type: 'runProgram', runs: structuredClone(programs) },
        ])
        assert.ok(plan, 'The editor declined the built-in demo')
        // Only the editor publishes Watch. Check its arena sizes against the
        // controller layouts and compare every other binding with the CLI.
        const { indexedWatch } = await load('src/sim/plcWatchPlan')
        const expected = JSON.parse(referencePlan)
        if (indexedWatch(links)) {
          const rows = Array.isArray(expected.plc.ports) ? expected.plc.ports : [expected.plc.ports]
          assert.equal(rows.length, links.length)
          for (const [i, row] of rows.entries()) {
            assert.equal(row.watchSize, undefined)
            row.watchSize = links[i].watchPlan().memory.byteLength
          }
        }
        assert.ok(JSON.stringify(plan) === JSON.stringify(expected), 'The desktop and command-line bindings differ')
        console.log('PASS Play and standalone bindings')
      }
    } else if (options.run) {
      const { checks, ...stats } = runNative(steps)
      console.log({ ...stats, last: checks.at(-1) })
    }
  } finally { engine.dispose() }
} finally { await vite.close() }
