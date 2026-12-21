// One 100 Hz sorter project, with the SDK rule or the equivalent OIP Script.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { PerformanceObserver } from 'node:perf_hooks'
import { setImmediate } from 'node:timers/promises'
import { createServer } from '../lib/cliVite.mjs'
import { lockDownForParts } from '../lib/cliLockdown.mjs'

const width = 10_000, warmup = 100, steps = 1000
const dir = resolve('.bench-sim/sorter-standalone')
const manifest = JSON.parse(readFileSync('examples/oip-script/array-io/manifest.json', 'utf8'))
const mode = process.argv[2]
const verify = process.argv.includes('--verify')
assert.ok(['prepare', 'sdk', 'oip'].includes(mode))
const steady = `VAR_INPUT Divert : ARRAY[0..9999] OF BOOL; END_VAR
  VAR_OUTPUT Eye : ARRAY[0..9999] OF BOOL; Block : ARRAY[0..9999] OF BOOL; Reset : BOOL; Lane : DINT; END_VAR
  VAR tick : DINT; Full : ARRAY[0..9999] OF BOOL := [10000(TRUE)];
       Partial : ARRAY[0..9999] OF BOOL := [3356(FALSE), 6644(TRUE)]; END_VAR
  Reset := Divert[9999];
  IF tick MOD 3 = 0 THEN Lane := 9999; ELSE Lane := (tick * 13) MOD 10000; END_IF;
  IF tick MOD 2 = 0 THEN Eye := Full; ELSE Eye := Partial; END_IF;
  Block := Divert;
  tick := tick + 1;`

const vite = await createServer()
const load = name => vite.ssrLoadModule('/src/' + name + '.ts')
try {
  await lockDownForParts(vite)
  const { sdk, oip } = await vite.ssrLoadModule('/scripts/verify-engine/sorterFixture.ts')
  const { buildPackage } = await load('sim/buildPackage')
  const { SCENE_VERSION } = await load('core/types/index')
  const { PROJECT_VERSION } = await load('core/project/project')
  const { prepareScene, projectControllers } = await load('sim/projectRuntime')
  const { SimulationEngine } = await load('sim/engine')
  const { gcOverlap } = await vite.ssrLoadModule('/scripts/bench-factory/timing.ts')
  const contacts = await (await load('sim/contactModule')).default()

  function project(source) {
    const pkg = buildPackage(manifest, source(width, 0))
    return {
      name: 'Sorter', version: PROJECT_VERSION, simHz: 100, stScanMs: 10, stProgram: steady,
      packages: [pkg], scene: { version: SCENE_VERSION, parts: [
        { type: 'part', id: 'sorter', packageId: pkg.id, params: {}, position: [0, 1, 0], rotationY: 0 },
      ] },
    }
  }

  if (mode === 'prepare') {
    mkdirSync(dir, { recursive: true })
    const { projectToOipBytes } = await load('core/project/projectArchive')
    const { nativePorts } = await load('sim/nativePlcPlan')
    const { prepareNativeWorld } = await load('sim/nativeWorldPlan')
    writeFileSync(resolve(dir, 'sorter.oip'), await projectToOipBytes(project(oip)))
    const doc = project(sdk)
    const { scene, hz } = prepareScene(doc)
    scene.packages = doc.packages
    const { programs, links, driven } = projectControllers(scene, steady, undefined, doc.stScanMs)
    const ports = nativePorts(links)
    assert.equal(ports.inputs.length, width)
    assert.equal(ports.outputs.length, 2 * width + 2)
    const plan = await prepareNativeWorld({ type: 'start', scene, hz }, [
      { type: 'setDrivenTags', tags: driven }, { type: 'runProgram', runs: programs },
    ], ports)
    assert.ok(plan)
    writeFileSync(resolve(dir, 'sdk.world.json'), JSON.stringify(plan))
  } else {
    const doc = project(mode === 'sdk' ? sdk : oip)
    const scene = { ...doc.scene, packages: doc.packages }
    const outputs = Array.from({ length: width }, (_, i) => 'Divert[' + i + ']')
    const inputs = ['Lane', 'Reset', ...['Eye', 'Block'].flatMap(base =>
      Array.from({ length: width }, (_, i) => base + '[' + i + ']'))]
    const sim = new SimulationEngine(contacts, scene, { hz: doc.simHz })
    function check(tick) {
      const tags = sim.world.behaviorTagWrites()
      const lane = tick % 3 === 0 ? width - 1 : tick * 13 % width
      const active = tick % 3 !== 1 && (tick % 2 === 0 || lane >= 3356)
      if (!outputs.every((tag, i) => tags[tag] === (active && i === lane))) throw Error('Mismatch at scan ' + (tick + 1))
    }
    const events = []
    const observer = new PerformanceObserver(list => events.push(...list.getEntries()))
    try {
      sim.input({ type: 'setDrivenTags', tags: inputs })
      sim.input({ type: 'runProgram', runs: [
        { controller: null, periodSec: 0.01, wired: { inputs: outputs, outputs: inputs }, source: steady },
      ] })
      sim.step()
      assert.equal(sim.controller.perf.scans, 0)
      for (let i = 0; i < warmup; i++) {
        sim.step()
        if (verify || i === warmup - 1) check(i)
      }
      const starts = new Float64Array(steps), times = new Float64Array(steps)
      globalThis.gc()
      const before = process.memoryUsage()
      observer.observe({ entryTypes: ['gc'] })
      for (let i = 0; i < steps; i++) {
        const t = performance.now()
        sim.step()
        times[i] = performance.now() - t
        starts[i] = t
        if (verify) check(warmup + i)
      }
      const after = process.memoryUsage()
      await setImmediate()
      await setImmediate()
      events.push(...observer.takeRecords())
      events.sort((a, b) => a.startTime - b.startTime)
      const overlaps = starts.map((start, i) => gcOverlap(events, start, start + times[i]))
      check(warmup + steps - 1)
      assert.equal(sim.controller.perf.scans, warmup + steps)
      assert.equal(sim.world.physicsErrors.steps, 0)
      const checkpoint = { step: sim.world.stepCount, world: sim.world.stateHash(), plc: sim.controllerDigest(true) }
      console.log(JSON.stringify({ mode, verified: verify, steps, warmup, scans: sim.controller.perf.scans, checkpoint,
        times: Array.from(times), gcMs: overlaps.reduce((a, b) => a + b, 0),
        gcTicks: overlaps.filter(v => v > 0).length, maxGcMs: Math.max(...overlaps), before, after }))
    } finally {
      observer.disconnect()
      sim.dispose()
    }
  }
} finally { await vite.close() }
