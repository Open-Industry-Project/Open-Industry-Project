// Drive the real worker through its command pipe. Each checkpoint is computed
// independently by the browser engine from the same authored scene and inputs.
import assert from 'node:assert/strict'
import console from 'node:console'
import { resolve } from 'node:path'
import { createServer } from './lib/cliVite.mjs'
import { lockDownForParts } from './lib/cliLockdown.mjs'
import { declareBuiltIns } from './lib/builtIns.mjs'
import { loadProject } from './lib/projectLibrary.mjs'
import { openWorker } from '../apps/native/headless/worker-client.mjs'

const exe = resolve(import.meta.dirname, '../apps/native/target/release', process.platform === 'win32' ? 'oip-headless.exe' : 'oip-headless')

async function palletizer({ plan, run }) {
  const { id: bodyId, spec: { partId } } = plan.cargo.stock[0]
  const toggle = { type: 'usePart', partId: plan.cargo.feeds[0].id }
  const pose = { type: 'setGrabbedPose', bodyId, position: [16, 1, 8], quat: [0, 1, 0, 0] }
  await run()
  await run({ type: 'freezeBody', partId, frozen: true },
    { type: 'moveBody', partId, position: [15, 2, 10], rotation: [0, 1, 0, 0] })
  await run({ type: 'moveBody', partId, position: [15, 1, 10] })
  await run({ type: 'holdBody', partId, held: true },
    { type: 'setHoldTarget', partId, position: [12, 1, 8], rotationY: 0.3 })
  await run({ type: 'setHoldTarget', partId, position: [12, 2, 9], rotationY: 0.8 },
    { type: 'setPilotBody', position: [16, 0, 8] })
  await run({ type: 'holdBody', partId, held: false }, { type: 'setPilotBody', position: [12, 0, 9] })
  await run({ type: 'setPilotBody', position: null }, { type: 'grabBody', bodyId }, pose)
  await run({ ...pose, position: [14, 2, 9] })
  await run({ type: 'releaseBody', bodyId })
  await run(toggle)
  await run(toggle)
}

async function sortStation({ run }) {
  const freeze = frozen => ({ type: 'freezeBody', partId: 'box', frozen })
  const blocked = await run(freeze(true), { type: 'setTags', tags: { Hold: true } })
  assert.equal(blocked.Seen, 2)
  assert.equal(blocked.Done, 0)
  const clear = await run(freeze(false), { type: 'setTags', tags: {} })
  assert.equal(clear.Seen, 0)
  assert.equal(clear.Done, 1)
  assert.ok(clear.Cycle > 0)
}

async function feedInterlock({ run, world, scene, worker }) {
  const stopped = await run({ type: 'setDrivenTags', tags: ['Motor'] },
    { type: 'setTags', tags: { Motor: false } })
  assert.equal(stopped.Made, 0)
  const moving = await run({ type: 'setTags', tags: { Motor: true } })
  assert.equal(moving.Made, 1)
  const frame = world.frame()
  const bodyId = frame.ids[0]
  assert.ok(bodyId)
  const partId = 'promoted'
  const product = {
    id: partId, type: 'part', packageId: 'oip.box', params: {},
    position: Array.from(frame.positions.slice(0, 3)), rotationY: 0,
  }
  await run({ type: 'adopt', bodyId, partId },
    { type: 'update', scene: { ...scene, parts: [...scene.parts, product] } },
    { type: 'freezeBody', partId, frozen: true })
  assert.equal(worker.frame.sceneRevision, 1)
  const moved = { ...product, position: [3, 2, 1] }
  await run({ type: 'moveBody', partId, position: moved.position, rotation: null },
    { type: 'updatePatch', changes: [[scene.parts.length, moved]] })
  assert.equal(worker.frame.sceneRevision, 2)
  assert.equal(world.frame().partIds[0], partId)
  assert.deepEqual(Array.from(world.frame().positions.slice(0, 3)), moved.position)
}

const vite = await createServer()
const load = src => vite.ssrLoadModule('/' + src + '.ts')
try {
  await lockDownForParts(vite)
  const { failures, packages } = await declareBuiltIns(vite)
  assert.deepEqual(failures, [])
  const { createPlcDemoScene } = await load('src/editor/demo/demoScenes')
  const { demoProject } = await load('src/editor/demo/demoAcceptance')
  const { createSdkPart } = await load('src/core/scene/scene')
  const { startProject } = await load('src/sim/projectRuntime')
  const { contactFactory } = await load('src/sim/engine')
  const { captureLayout, worldBindings } = await load('src/sim/nativeWorldPlan')
  const { plcConfig } = await load('scripts/lib/nativeWorldPlc')
  const mod = await (await load('src/sim/contactModule')).default()

  async function verify(project, exercise) {
    const capture = captureLayout(mod)
    const engine = startProject(contactFactory(capture.module), project)
    const worker = openWorker(exe)
    try {
      const { world } = engine
      const layout = capture.finish(world.contactWorldId)
      const plan = worldBindings(world, project, layout, plcConfig(project))
      const commands = [...(plan.plc?.commands ?? [])]
      commands.push({ type: 'setPaused', paused: true })
      worker.send({ type: 'init', plan, commands, recordInputs: true })
      assert.equal((await worker.receive('ready')).plc, !!plan.plc)
      let seq = 0
      const checks = []
      const inputs = commands.slice(0, -1).map(input => ({ step: 0, input }))
      async function run(...actions) {
        for (const msg of actions) {
          engine.input(msg)
          worker.send(msg)
          inputs.push({ step: world.stepCount, input: msg })
        }
        for (let i = 0; i < plan.hz; i++) engine.step()
        worker.send({ type: 'step', steps: plan.hz, seq: ++seq })
        await worker.receive('stepped')
        worker.send({ type: 'readRun', seq: ++seq })
        const { log } = await worker.receive('runLog')
        checks.push({ step: world.stepCount, world: world.stateHash(), plc: engine.controllerDigest(true) ?? null })
        assert.deepEqual(log.checks, checks)
        assert.deepEqual(log.inputs, inputs)
        return world.behaviorTagWrites()
      }
      await exercise({ plan, run, world, scene: project.scene, worker })
      console.log('PASS', exercise.name, checks.length, 'worker and Wasm checkpoints,', inputs.length, 'recorded commands')
    } finally {
      worker.close()
      engine.dispose()
    }
  }

  const demo = demoProject(createPlcDemoScene())
  await verify(demo, palletizer)
  function part(name, id, position, params) {
    const pkg = packages.find(p => p.id === 'oip.' + name)
    const result = createSdkPart(pkg, id, position, 0)
    Object.assign(result.params, params)
    return result
  }
  const station = parts => ({ version: demo.version, simHz: demo.simHz, scene: { version: demo.scene.version, parts } })
  await verify(station([
    part('box', 'box', [0, 0.3, 1], { color: '#17aa88' }),
    part('color-sensor', 'lens', [0, 0.2, 0], {
      colors: '#9c3300,#17aa88', tolerance: 2, maxRange: 1.5, colorTag: 'Seen',
    }),
    part('despawner', 'sink', [0, 0, 1], {
      length: 2, width: 2, height: 2, blockTag: 'Hold', countTag: 'Done', cycleTag: 'Cycle', rateTag: 'Rate',
    }),
  ]), sortStation)
  await verify(station([
    part('belt-conveyor', 'belt', [0, 0, 0], { speed: 0.8, fpmUnits: false, runTag: 'Motor' }),
    part('box-spawner', 'feed', [7, 3, 0], { boxesPerMinute: 6, conveyorId: 'belt', countTag: 'Made' }),
  ]), feedInterlock)

  // A pattern step can ask for the destination and a straight path in one scan.
  const { ROBOT_OP, ROBOT_MOVE } = await load('src/core/robot/robotController')
  const taught = [0, -5, 55, 0, 80, 0]
  await verify(station([
    part('six-axis-robot', 'robot', [0, 0, 0], {
      commandTag: 'Cmd', indexTag: 'Slot', executeTag: 'Exec',
      doneTag: 'Done', busyTag: 'Busy', faultTag: 'Fault',
      pose: [taught], waypoints: [taught, taught], lineSpeed: 50,
      pattern: [[1, 1, 2, 0, 0, 100, 0]],
      jobs: [[1, ROBOT_OP.movePattern, 1, ROBOT_MOVE.line, 100]],
    }),
  ]), async function robotPath({ run }) {
    const tags = (Exec, Slot) => ({ type: 'setTags', tags: { Exec, Cmd: 1, Slot } })
    await run({ type: 'setDrivenTags', tags: ['Exec', 'Cmd', 'Slot'] }, tags(false, 1))
    assert.equal((await run(tags(true, 1))).Busy, true)
    await run()
    assert.equal((await run()).Done, true)
    await run(tags(false, 2))
    assert.equal((await run(tags(true, 2))).Fault, true)
  })

  // Shorten the valid queue interval so a single paused request crosses
  // it. The new host must finish only the uncompleted part of the request.
  const { nativeGuided } = await load('src/sim/nativeGuided')
  const { projectPhysics } = await load('src/sim/projectPhysics')
  const { project: jam } = await loadProject(vite, resolve('examples/projects/jam-detect'))
  const plc = plcConfig(jam)
  const engine = startProject((await projectPhysics())(jam), jam)
  const guided = openWorker(exe)
  try {
    const { tags: outputs } = plc.commands.find(c => c.type === 'setDrivenTags')
    const commands = [...plc.commands, { type: 'setPaused', paused: true }]
    const jamPlan = nativeGuided(jam, engine.world.hz, plc)
    guided.send({ type: 'init', plan: jamPlan, commands, recordInputs: true })
    assert.equal((await guided.receive('ready')).guided, true)
    for (let i = 0; i < 4; i++) {
      if (i === 2) {
        const write = { type: 'writePlcVars', values: { Start: true } }
        engine.input(write)
        guided.send(write)
      }
      for (let step = 0; step < 60; step++) engine.step()
      guided.send({ type: 'step', steps: 60, seq: 2 * i })
      await guided.receive('stepped')
      guided.send({ type: 'readRun', seq: 2 * i + 1 })
      const { log } = await guided.receive('runLog')
      assert.deepEqual(log.checks.at(-1), { step: (i + 1) * 60, world: engine.world.stateHash(), plc: engine.controllerDigest(true) })
    }
    console.log('PASS guided line wake after a PLC write, 4 checkpoints')
    const eye = jamPlan.guided.spec.eyes.find(e => !e.measurement && e.tag)
    assert.ok(eye)
    const takeOver = { type: 'setDrivenTags', tags: [...outputs, eye.tag] }
    guided.send(takeOver)
    await guided.receive('requiresHost')
    guided.send({ type: 'handoff', seq: 9 })
    const handoff = await guided.receive('runLog')
    assert.deepEqual(handoff.pending, [takeOver])
    assert.equal(handoff.log.finalWorld, engine.world.stateHash())
    console.log('PASS sensor ownership changes transfer before the next scan')
  } finally {
    guided.close()
    engine.dispose()
  }
  const line = station([
    part('roller-conveyor', 'lane', [0, 0.75, 0], { length: 6, width: 0.6, speed: 1,
      fpmUnits: false, leftGuard: false, rightGuard: false }),
    ...[-1, 0].map((x, i) => part('box', 'box' + i, [x, 0.85, 0], { length: 0.2, width: 0.2, height: 0.2 })),
  ])
  const plan = nativeGuided({ ...line, packages }, 60, null)
  assert.ok(plan)
  const drag = openWorker(exe)
  try {
    drag.send({ type: 'init', plan, commands: [{ type: 'setPaused', paused: true }], recordInputs: true })
    assert.equal((await drag.receive('ready')).guided, true)
    const grab = { type: 'freezeBody', partId: 'box0', frozen: true }
    const move = { type: 'moveBody', partId: 'box0', position: [0, 2, 1], rotation: null }
    drag.send(grab)
    drag.send(move)
    await drag.receive('requiresHost')
    drag.send({ type: 'handoff', seq: 30 })
    const { log, pending } = await drag.receive('runLog')
    assert.deepEqual(log.inputs, [])
    assert.deepEqual(pending, [grab, move])
    console.log('PASS guided drag transfers both commands before freezing')
  } finally { drag.close() }
  const lane = new Uint32Array(plan.guided.layout.initial)
  new Float64Array(lane.buffer)[20] = 1.3
  plan.guided.layout.initial = Array.from(lane)
  const worker = openWorker(exe)
  try {
    worker.send({ type: 'init', plan, commands: [{ type: 'setPaused', paused: true }], recordInputs: true })
    assert.equal((await worker.receive('ready')).guided, true)
    worker.send({ type: 'step', steps: 120, seq: 31 })
    await worker.receive('requiresHost')
    worker.send({ type: 'handoff', seq: 32 })
    const { log, pending, paused } = await worker.receive('runLog')
    assert.ok(log.end > 0 && log.end < 120)
    assert.ok(paused)
    assert.deepEqual(pending, [{ type: 'step', steps: 120 - log.end, done: log.end, seq: 31 }])
    console.log('PASS guided transfer at step', log.end, 'with', pending[0].steps, 'steps left')
  } finally { worker.close() }
} finally {
  await vite.close()
}
