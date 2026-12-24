import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { createServer } from '../../../scripts/lib/cliVite.mjs'
import { lockDownForParts } from '../../../scripts/lib/cliLockdown.mjs'
import { declareBuiltIns } from '../../../scripts/lib/builtIns.mjs'
import { openWorker } from './worker-client.mjs'

const exe = resolve(import.meta.dirname, '../target/release', process.platform === 'win32' ? 'oip-headless.exe' : 'oip-headless')
const part = (name, id, position, rotationY = 0, params = {}) =>
  ({ type: 'part', packageId: 'oip.' + name, id, position, rotationY, params })
const mixed = [
  part('belt-conveyor', 'belt', [-2, .8, 0], 0, { runTag: 'Drive', speed: 1 }),
  part('box', 'stock', [0, 1.02, 0]),
  part('diffuse-sensor', 'sensor', [.4, .8, -.9], 0, { tag: 'Seen' }),
  part('push-button', 'start', [3, 1, -3], 0, { tag: 'Start' }),
  part('stack-light', 'beacon', [4, 1, -3], 0, { tag: 'Beacon' }),
  part('six-axis-robot', 'robot', [3, 0, 3]),
  part('pallet', 'skid', [4, .15, 4]),
]
test('native contact compiler assembles rotated stock parts without a scene worker', {
  timeout: 120000,
}, async () => {
  const vite = await createServer()
  const load = name => vite.ssrLoadModule('/src/' + name + '.ts')
  try {
    await lockDownForParts(vite)
    const { failures, packages } = await declareBuiltIns(vite)
    assert.deepEqual(failures, [])
    const { SCENE_VERSION } = await load('core/types/index')
    const { SimWorld } = await load('sim/world')
    const { nativeScene } = await load('sim/nativeScene')
    const { prepareNativeWorld } = await load('sim/nativeWorldPlan')
    const { contactFactory } = await load('sim/engine')
    const { startProject } = await load('sim/projectRuntime')
    const mod = await (await load('sim/contactModule')).default()
    async function compare(parts, edit = false, tags, check) {
      const scene = { version: SCENE_VERSION, parts, packages }
      const engine = startProject(contactFactory(mod), { scene, packages })
      assert.ok(engine.world instanceof SimWorld)
      const w = openWorker(exe)
      try {
        const command = { type: 'compile', scene: nativeScene(scene), hz: engine.world.hz,
          commands: [{ type: 'setPaused', paused: true }, ...(tags ? [{ type: 'setTags', tags }] : [])], recordInputs: true }
        if (tags) engine.input({ type: 'setTags', tags })
        w.send(command)
        const ready = await w.receive('ready')
        assert.ok(ready.compiled && !ready.guided)
        const checks = []
        const gate = part('fence', 'gate', [3, 0, 0], Math.PI / 2)
        for (let i = 1; i <= (edit ? 4 : 3); i++) {
          if (edit && i > 1) {
            assert.ok(ready.editable)
            const row = i === 3 ? { ...gate, position: [6, 0, 0] } : gate
            const next = { ...scene, parts: i === 4 ? parts : [...parts, row] }
            engine.world.updateScene(next)
            w.send(i === 3 ? { type: 'updatePatch', changes: [[parts.length, row]] } : { type: 'update', scene: next })
          }
          for (let j = 0; j < command.hz; j++) engine.step()
          checks.push({ step: engine.world.stepCount, world: engine.world.stateHash() })
          w.send({ type: 'step', steps: command.hz, seq: i })
          await w.receive('stepped')
        }
        check?.(engine.world)
        w.send({ type: 'readRun', seq: 2 })
        const { log } = await w.receive('runLog')
        assert.deepEqual(log.checks.map(({ step, world }) => ({ step, world })), checks)
        if (edit) {
          assert.deepEqual(log.inputs.map(r => r.input.type), ['update', 'updatePatch', 'update'])
          const review = openWorker(exe)
          try {
            for (const i of [0, 2, 3, 1]) {
              review.send(i === 0 ? { ...command, type: 'review', log: { ...log, physics: 'rust' }, step: command.hz }
                : { type: 'seek', step: checks[i].step })
              const frame = await review.receive('frame')
              assert.equal(frame.checkpoint.world, checks[i].world)
            }
          } finally { review.close() }
          const invalid = openWorker(exe)
          try {
            invalid.send({ ...command, type: 'review', log: { ...log, physics: 'rust', finalWorld: -999 }, step: log.end })
            await invalid.receive('unsupported')
          } finally { invalid.close() }
        }
      } finally { w.close(); engine.dispose() }
    }
    for (const [kind, params] of [['box', { cargoModel: 'softParcel' }], ['polybag', { height: .1, fill: .4 }]]) {
    const softScene = { version: SCENE_VERSION, packages, parts: [
      part(kind, 'bag', [0, 1.3, 0], 0, params),
      part('belt-conveyor', 'feed', [-2, .8, 0]),
      part('diffuse-sensor', 'eye', [0, .9, -.5], Math.PI * 1.5, { tag: 'Beam' }),
    ] }
    const reference = startProject(contactFactory(mod), { scene: softScene, packages })
    const soft = openWorker(exe)
    try {
      const hz = reference.world.hz
      const plan = await prepareNativeWorld({ type: 'start', scene: softScene, hz }, [])
      assert.ok(plan.layout.bodies.some(b => b.parcel || b.bag))
      soft.send({ type: 'init', plan, commands: [{ type: 'setPaused', paused: true }], recordInputs: true })
      await soft.receive('ready')
      soft.send({ type: 'step', steps: hz * 2, seq: 1 })
      await soft.receive('stepped')
      assert.ok(soft.frame.surfaces[0][1] > 0)
      soft.send({ type: 'readRun', seq: 2 })
      const { log } = await soft.receive('runLog')
      for (const check of log.checks) {
        for (let j = 0; j < hz; j++) reference.step()
        assert.equal(check.world, reference.world.stateHash(), 'deformable stock at step ' + check.step)
      }
      assert.equal(log.checks.length, 2)
    } finally { reference.dispose(); soft.close() }
    }
    await compare(mixed, true)
    // A gantry catches a bag that is falling past its tool, carries it aside and keeps hold of it.
    await compare([
      part('polybag', 'bag', [0, .75, 0], 0, { length: .6, height: .02, width: .4, mass: 1 }),
      part('gantry', 'crane', [0, 0, 0], 0, { commandTag: 'Row', executeTag: 'Go', gripperTag: 'Vacuum' }),
    ], false, { Row: 1, Go: true, Vacuum: true }, world => {
      const { positions, deformations } = world.frame()
      assert.ok(Math.abs(positions[0] + 1.4) < .05 && Math.abs(positions[2] - .6) < .05, 'The gantry carries the bag')
      assert.equal(deformations?.length, 1, 'A gripped bag stays soft')
    })
    await compare([
      part('belt-conveyor', 'in', [0, .8, 3], Math.PI / 2),
      part('belt-conveyor', 'out', [0, .8, -1.17], Math.PI / 2),
      part('box', 'parcel', [0, 1.04, 1.7], Math.PI / 2),
      part('turntable-conveyor', 'turn', [0, .8, -7], Math.PI / 2),
      part('despawner', 'exit', [0, .8, -5], Math.PI / 2),
    ])
    await compare(packages.map((pkg, i) => part(pkg.id.slice(4), 'station' + i,
      [8 * (i % 6) - 20, .8, 8 * Math.floor(i / 6) - 20])))
  } finally { await vite.close() }
})
