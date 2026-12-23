// Check each part on a contact floor and with automatic physics selection.
// The script host supplies reference hashes for the linked Rust targets.
// Pass --containers to run just the library projects.
import { createServer } from './lib/cliVite.mjs'
import { lockDownForParts } from './lib/cliLockdown.mjs'
import { declareBuiltIns } from './lib/builtIns.mjs'
import { bakeFolder } from './lib/projectLibrary.mjs'
import { openWorker } from '../apps/native/headless/worker-client.mjs'
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'

const containersOnly = process.argv.includes('--containers')
const dir = resolve('apps/native/target', containersOnly ? 'catalog-containers' : 'catalog')
mkdirSync(dir, { recursive: true })
const exe = resolve('apps/native/target', process.argv.includes('--debug') ? 'debug' : 'release', process.platform === 'win32' ? 'oip-headless.exe' : 'oip-headless')
const vite = await createServer()
const load = name => vite.ssrLoadModule('/src/' + name + '.ts')
try {
  await lockDownForParts(vite)
  const { packages, failures } = await declareBuiltIns(vite)
  assert.deepEqual(failures, [])
  const { SimWorld } = await load('sim/world')
  const { getPackage, registerPackage } = await load('core/parts/partRegistry')
  const { definitionsUsedBy } = await load('core/parts/partPackage')
  const { SCENE_VERSION } = await load('core/types/index')
  const { createSdkPart } = await load('core/scene/scene')
  const { PROJECT_VERSION } = await load('core/project/project')
  const { projectToOipBytes } = await load('core/project/projectArchive')
  const { factoryPlan } = await load('sim/factoryPhysics')
  const { nativeScene } = await load('sim/nativeScene')
  const { canLinkScene } = await load('sim/physicsSignature')
  const { openWebProject } = await load('sim/webProject')
  const { worldCatalog } = await load('sim/webWorld')
  const { captureLayout, worldBindings, prepareNativeWorld } = await load('sim/nativeWorldPlan')
  const mod = await (await load('sim/contactModule')).default()
  const catalog = JSON.parse(new TextDecoder().decode(await worldCatalog())).binding.catalog.contact
  const identities = rows => new Map(rows.map(({ id, signature }) => [id, signature]))
  assert.ok(packages.length > 0)
  assert.equal(catalog.length, packages.length)
  assert.deepEqual(identities(catalog), identities(nativeScene({ version: SCENE_VERSION, parts: [], packages }).packages),
    'Wasm catalog must match the installed definitions')

  // Supply only live package identities. A stale embedded catalog cannot
  // rebuild the part from source or request a plan from the script host.
  async function embeddedChecks(scene, guided) {
    const compact = nativeScene(scene, true)
    assert.equal(compact.sources, undefined, 'built-in missing from the editor catalog')
    const worker = openWorker(exe)
    try {
      worker.send({ type: 'compile', scene: compact, hz: 60, commands: [{ type: 'setPaused', paused: true }], recordInputs: true })
      const ready = await worker.receive('ready')
      assert.equal(ready.compiled, true)
      assert.equal(ready.guided, guided)
      worker.send({ type: 'step', steps: 120, seq: 120 })
      await worker.receive('stepped')
      worker.send({ type: 'readRun', seq: 120 })
      return (await worker.receive('runLog')).log.checks
    } finally { worker.close() }
  }

  async function sourcePart(folder) {
    const { pkg, error } = await bakeFolder(vite, folder)
    assert.ok(pkg, error)
    registerPackage(pkg, true)
    return pkg
  }

  // These products are local packages. The executable must bind their
  // manifest and script without access to the editor's contact plan.
  async function containerCases() {
    const cases = []
    for (const [folder, params, pose] of [
      ['drum', { diameter: 0.72, height: 0.69, mass: 188 }, { rotationX: Math.PI / 2 }],
      ['ibc-tote', { mass: 1065 }, { rotationY: Math.PI / 3 }],
      ['tote', { size: '400x300x220', mass: 7.5, color: '#317860' }, { rotationY: -Math.PI / 2 }],
    ]) {
      const pkg = await sourcePart(resolve('src/sim/fixtures/containers', folder))
      // The archive writer expands default parameters. Capture the same
      // inputs on the script host because a tote's shape key includes them.
      cases.push({ pkg, id: pkg.id, product: createSdkPart(pkg, 'unit', [0, 0.8, 0]) })
      const product = createSdkPart(pkg, 'unit', [1.25, 1.4, -0.375])
      Object.assign(product.params, params)
      cases.push({ pkg, id: pkg.id + '-custom', product: { ...product, ...pose } })
    }
    return cases
  }

  function verifyContainerFrame(id, reference, actual) {
    assert.equal(reference.count, 1, id + ' must place one body')
    assert.equal(actual.count, 1)
    for (const key of ['ids', 'partIds', 'positions', 'quats', 'halfExtents', 'kinds', 'caps', 'colors', 'shapes']) {
      assert.deepEqual(Array.from(actual[key]), Array.from(reference[key]), id + ' ' + key)
    }
    const shape = reference.shapes[0]
    assert.ok(reference.shapeRefs[shape], id + ' missing product source')
    assert.deepEqual(actual.shapeRefs[shape], JSON.parse(JSON.stringify(reference.shapeRefs[shape])), id + ' product parameters')
  }

  const results = []
  const library = await containerCases()
  const cases = []
  if (!containersOnly) {
    for (const pkg of packages) cases.push({ id: pkg.id, pkg, embedded: true })
    const root = resolve('examples/oip-script')
    for (const directory of readdirSync(root, { withFileTypes: true })) {
      if (!directory.isDirectory()) continue
      const pkg = await sourcePart(join(root, directory.name))
      cases.push({ id: pkg.id, pkg })
    }
  }
  for (const { pkg, id, product, embedded } of [...cases, ...library]) {
    const part = product ?? { id: 'unit', type: 'part', packageId: pkg.id, params: {}, position: [0, 0.8, 0], rotationY: 0 }
    const scene = { version: SCENE_VERSION, parts: [part] }
    const capture = captureLayout(mod)
    let world
    try {
      world = new SimWorld(capture.module, scene, { hz: 60 })
      const plan = worldBindings(world, { scene }, capture.finish(world.contactWorldId), null)
      const path = join(dir, id + '.json')
      writeFileSync(path, JSON.stringify(plan))
      const native = spawnSync(exe, ['--world', path, '--steps', '120', '--state', join(dir, id + '.state.json')],
        { encoding: 'utf8', windowsHide: true, timeout: 10000 })
      if (native.error) throw native.error
      if (native.status !== 0) throw Error(native.stderr.trim())
      const { checks } = JSON.parse(native.stdout)
      assert.deepEqual(checks.map(check => check.step), [60, 120])
      for (const check of checks) {
        while (world.stepCount < check.step) world.step()
        assert.equal(check.world, world.stateHash())
      }
      // Play includes the spawner's selected product and other dependencies.
      const definitions = definitionsUsedBy(scene.parts, getPackage)
      assert.ok(definitions.includes(pkg), 'missing primary package for ' + id)
      const project = { version: PROJECT_VERSION, name: id, simHz: 60, scene, packages: definitions }
      const live = { ...scene, packages: definitions }
      assert.ok(canLinkScene(live), 'scene requires the script worker')
      const physicsPlan = factoryPlan(project)
      if (product) assert.ok(!physicsPlan, 'library cargo requires contact physics')
      // Reuse the verified hashes when the project selects contact physics.
      let expected = checks
      if (physicsPlan) {
        const guided = new SimWorld(mod, live, { hz: 60, physicsPlan })
        try {
          expected = checks.map(({ step }) => {
            while (guided.stepCount < step) guided.step()
            return { step, world: guided.stateHash(), plc: null }
          })
        } finally { guided.dispose() }
      }
      const bytes = await projectToOipBytes(project)
      const archive = join(dir, id + '.oip')
      if (!embedded) writeFileSync(archive, bytes)
      const linked = (await openWebProject(bytes)).instance({ recordInputs: true })
      try {
        linked.step(120)
        assert.deepEqual(linked.recording().checks, expected, 'Wasm project binding for ' + id)
        if (product) verifyContainerFrame(id, world.frame(), linked.frame())
      } finally { linked.dispose() }
      if (!embedded) {
        const direct = spawnSync(exe, ['--project', archive, '--steps', '120'],
          { encoding: 'utf8', windowsHide: true, timeout: 10000 })
        if (direct.error) throw direct.error
        if (direct.status !== 0) throw Error(direct.stderr.trim())
        assert.deepEqual(JSON.parse(direct.stdout).checks, expected, 'native source binding for ' + id)
      } else {
        assert.deepEqual(await embeddedChecks(live, !!physicsPlan), expected, 'native catalog binding for ' + id)
      }
      results.push({ id, ok: true, automatic: physicsPlan ? 'guided' : 'contact', parts: plan.parts.length, stock: plan.layout.stock.length })
    } catch (error) {
      results.push({ id, ok: false, error: error.message })
      console.error(id, error.message)
    } finally { world?.dispose() }
  }
  writeFileSync(join(dir, 'results.json'), JSON.stringify(results, null, 2))
  const passed = results.filter(row => row.ok).length
  const counts = containersOnly ? '' : packages.length + ' catalog, ' + (cases.length - packages.length) + ' examples, '
  console.log(passed, 'of', results.length, 'cases matched (' + counts + library.length + ' container projects)')
  if (passed !== results.length) process.exitCode = 1

  const { accumulationScene } = await load('sim/fixtures/oipConveyor')
  const { feederScene } = await load('sim/fixtures/oipFeeder')
  const { aimedScene } = await load('sim/fixtures/aimedSensor')
  const { SimulationEngine } = await load('sim/engine')

  // Play and Review both accept a compiled plan or the original OIP source.
  // Every checkpoint comes from the browser engine, including the partial steps.
  async function verify(scene, exercise) {
    if (containersOnly) return
    await runFixture(scene, exercise, false)
    await runFixture(scene, exercise, true)
  }

  async function runFixture(scene, exercise, direct) {
    const hz = 60
    const init = { type: 'start', scene, hz }
    const commands = [{ type: 'setPaused', paused: true }]
    const plan = direct ? null : await prepareNativeWorld(init, commands)
    const linked = direct ? (await openWebProject(await projectToOipBytes({
      version: PROJECT_VERSION, name: exercise.name, simHz: hz, scene, packages: scene.packages,
    }))).instance({ recordInputs: true }) : null
    const engine = new SimulationEngine(mod, scene, { hz })
    const { world } = engine
    const worker = openWorker(exe)
    try {
      worker.send({ type: 'compile', scene: nativeScene(scene, direct), hz, commands, recordInputs: true })
      if (!direct) {
        await worker.receive('needsPlan')
        worker.send({ type: 'init', plan, commands, recordInputs: true })
      }
      const ready = await worker.receive('ready')
      assert.equal(ready.guided, false)
      assert.equal(ready.compiled, direct)
      const checks = []
      let log
      async function run(step, tags, driven = false) {
        const inputs = []
        if (driven) inputs.push({ type: 'setDrivenTags', tags: Object.keys(tags) })
        if (tags) inputs.push({ type: 'setTags', tags })
        for (const command of inputs) {
          engine.input(command)
          linked?.input(command)
          worker.send(command)
        }
        worker.send({ type: 'step', steps: step - world.stepCount, seq: step })
        linked?.step(step - world.stepCount)
        while (world.stepCount < step) {
          engine.step()
          if (world.stepCount % hz === 0) checks.push({ step: world.stepCount, world: world.stateHash(), plc: null })
        }
        await worker.receive('stepped')
        worker.send({ type: 'readRun', seq: step })
        log = (await worker.receive('runLog')).log
        assert.equal(log.finalWorld, world.stateHash(), exercise.name + ' at step ' + step)
        assert.deepEqual(log.checks, checks)
        if (linked) {
          const recorded = linked.recording()
          assert.equal(recorded.finalWorld, log.finalWorld, exercise.name + ' Wasm at step ' + step)
          assert.deepEqual(recorded.checks, checks)
        }
        return world.behaviorTagWrites()
      }
      await exercise(run, world)
      const review = openWorker(exe)
      try {
        review.send({ type: 'review', rebind: true, scene: nativeScene(scene, direct), hz, step: log.end, log: { ...log, physics: 'rust' } })
        if (!direct) {
          await review.receive('needsPlan')
          review.send({ type: 'init', plan: await prepareNativeWorld(init, commands) })
        }
        assert.deepEqual((await review.receive('frame')).checkpoint, checks.at(-1))
        const earlier = checks.at(-2)
        review.send({ type: 'seek', step: earlier.step })
        assert.deepEqual((await review.receive('frame')).checkpoint, earlier)
      } finally { review.close() }
      console.log('PASS', exercise.name, direct ? 'from OIP source' : 'from plan', 'live checkpoints, replay and backward seek')
    } finally {
      worker.close()
      linked?.dispose()
      engine.dispose()
    }
  }

  await verify(accumulationScene('oip', 2, 1), async function accumulation(run, world) {
    assert.equal((await run(1, { Release: false }, true)).Running0, false)
    assert.equal((await run(2)).Running0, true)
    const held = await run(180)
    assert.equal(held.Occupied0, true)
    assert.equal(held.Running0, false)
    assert.equal(held.Running1, true)
    const position = world.frame().positions[0]
    assert.equal((await run(190)).Travel0, held.Travel0)
    const tags = await run(240, { Release: true })
    assert.ok(world.frame().positions[0] > position + 0.23)
    assert.ok(tags.Travel1 > tags.Travel0)
  })

  if (!containersOnly) await verify(aimedScene(getPackage('oip.box')), async function aimedFollower(run) {
    assert.equal((await run(5, { Move: false }, true)).Seen, false)
    assert.equal((await run(6, { Move: true })).Seen, false)
    assert.equal((await run(60)).Seen, true)
    assert.equal((await run(120, { Move: false })).Seen, false)
  })

  await verify(feederScene('oip').scene, async function feeder(run, world) {
    const tags = { Move: true, Run: true, Block: false }
    assert.equal((await run(23, tags, true)).Made, 0)
    assert.equal((await run(34)).Made, 2)
    assert.equal(world.frame().lamps.p.ready, true)
    await run(35, { ...tags, Run: false })
    assert.equal(world.frame().lamps.p.ready, false)
    const blocked = await run(36, { ...tags, Block: true })
    assert.equal(blocked.Made, 3)
    assert.equal(blocked.Done, 2)
    assert.equal((await run(120, { ...tags, Move: false })).Done, 3)
  })

  await verify(feederScene('oip', 'combined').scene, async function combinedFeeder(run) {
    const tags = { Move: true, Run: true, Block: true }
    assert.equal((await run(30, tags, true)).Made, 1)
    const released = await run(31, { ...tags, Block: false })
    assert.equal(released.Made, 2)
    assert.equal(released.Done, 1)
    // Both pieces leave at step 31. The sensor only counted the first one.
    assert.equal((await run(32)).Done, 1)
    assert.ok((await run(120)).Done > 10)
  })

  await verify(feederScene('oip', 'carrying').scene, async function carryingFeeder(run, world) {
    await run(27, { Move: true, Run: false }, true)
    assert.ok(world.frame().positions[0] > 0.99)
    await run(30, { Move: true, Run: true })
    await run(45, { Move: false, Run: true })
    assert.ok(Math.abs(world.frame().positions[0]) < 0.01)
    await run(120, { Move: false, Run: false })
    assert.equal(world.frame().lamps.p.ready, false)
  })
} finally { await vite.close() }
