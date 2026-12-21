import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createServer } from '../../../scripts/lib/cliVite.mjs'
import { lockDownForParts } from '../../../scripts/lib/cliLockdown.mjs'
import { declareBuiltIns } from '../../../scripts/lib/builtIns.mjs'
import { loadProject } from '../../../scripts/lib/projectLibrary.mjs'
import { openWorker } from './worker-client.mjs'

const target = resolve(import.meta.dirname, '../target')
const exe = resolve(target, 'release', process.platform === 'win32' ? 'oip-headless.exe' : 'oip-headless')

test('native conveyor placement and parameter edits agree with the browser solver', {
  timeout: 90000,
}, async () => {
  const { binding } = JSON.parse(readFileSync(resolve(target, 'palletizer.world.json')))
  const vite = await createServer()
  const load = path => vite.ssrLoadModule('/' + path + '.ts')
  try {
    await lockDownForParts(vite)
    const { failures } = await declareBuiltIns(vite)
    assert.deepEqual(failures, [])
    const { project: jam, errors } = await loadProject(vite, resolve('examples/projects/jam-detect'))
    assert.ok(jam, errors?.join('\n'))
    const { getPackage } = await load('src/core/parts/partRegistry')
    const { definitionsUsedBy } = await load('src/core/parts/partPackage')
    const { nativeScene } = await load('src/sim/nativeScene')
    const { prepareScene, startProject } = await load('src/sim/projectRuntime')
    const { projectPhysics } = await load('src/sim/projectPhysics')
    const { plcConfig } = await load('scripts/lib/nativeWorldPlc')
    const physics = await projectPhysics()

    function request(project) {
      const { scene, hz } = prepareScene(project)
      scene.packages = definitionsUsedBy(scene.parts, getPackage)
      const { ports, commands: initial } = plcConfig(project)
      const commands = [...initial, { type: 'setPaused', paused: true }]
      return { type: 'compile', scene: nativeScene(scene), hz, commands, ports, recordInputs: true }
    }

    async function compare(project, transfer) {
      const msg = request(project)
      for (const pkg of msg.scene.packages) {
        const recipe = binding.catalog.recipes.find(r => r.id === pkg.id)
        assert.equal(recipe?.signature, pkg.signature, pkg.id)
      }
      const engine = startProject(physics(project), project)
      const worker = openWorker(exe)
      try {
        worker.send(msg)
        const ready = await worker.receive('ready')
        assert.ok(ready.compiled && ready.guided && ready.plc)
        const checks = []
        for (let i = 0; i < 8; i++) {
          const input = i === 1 ? { type: 'writePlcVars', values: { Start: true } }
            : transfer === 'grab' && i === 3 ? { type: 'grabBody', bodyId: 1 }
              : transfer === 'grab' && i === 4 ? { type: 'releaseBody', bodyId: 1 }
                : null
          if (input) {
            engine.input(input)
            worker.send(input)
          }
          for (let step = 0; step < msg.hz; step++) engine.step()
          worker.send({ type: 'step', steps: msg.hz, seq: i })
          if ((transfer === 'grab' && i === 3) || (transfer === 'exit' && i === 5)) {
            const next = await worker.receive('worldCapabilities')
            assert.equal(next.guided, false)
            assert.equal(next.editable, true)
          }
          assert.equal((await worker.receive('stepped')).steps, msg.hz)
          checks.push({ step: (i + 1) * msg.hz, world: engine.world.stateHash(), plc: engine.controllerDigest(true) })
        }
        worker.send({ type: 'readRun', seq: 9 })
        assert.deepEqual((await worker.receive('runLog')).log.checks, checks)
        assert.ok(worker.frame.stepStats.nativeSceneCompiled)
        return checks
      } finally {
        worker.close()
        engine.dispose()
      }
    }

    const original = await compare(jam)
    const moved = structuredClone(jam)
    moved.scene.parts.find(p => p.id === 'eye').position[0] = 1.6
    assert.notDeepEqual(await compare(moved), original)
    const slower = structuredClone(jam)
    slower.scene.parts.find(p => p.id === 'belt').params.speed = 0.65
    assert.notDeepEqual(await compare(slower), original)
    assert.notDeepEqual(await compare(jam, 'grab'), original)
    const edge = structuredClone(jam)
    for (const part of edge.scene.parts) part.position[0] += 25
    await compare(edge, 'exit')

    // Live sensor edit on a running guided line switches to native contact
    // physics in-process and matches the browser solver's checkpoints.
    {
      const project = structuredClone(jam)
      const msg = request(project)
      const engine = startProject(physics(project), project)
      const worker = openWorker(exe)
      try {
        worker.send(msg)
        const ready = await worker.receive('ready')
        assert.ok(ready.compiled && ready.guided && ready.editable && ready.plc)
        const checks = []
        let seq = 0
        async function advance(seconds) {
          for (let k = 0; k < seconds; k++) {
            for (let s = 0; s < msg.hz; s++) engine.step()
            worker.send({ type: 'step', steps: msg.hz, seq: ++seq })
            assert.equal((await worker.receive('stepped')).steps, msg.hz)
            checks.push({ step: engine.world.stepCount, world: engine.world.stateHash(), plc: engine.controllerDigest(true) })
          }
        }
        await advance(2)
        const start = { type: 'writePlcVars', values: { Start: true } }
        engine.input(start)
        worker.send(start)
        await advance(2)
        assert.ok(engine.world.frame().ids.length > 0, 'expected live moving boxes before edit')
        const edited = structuredClone(project.scene)
        const eye = edited.parts.find(p => p.id === 'eye')
        eye.position = [eye.position[0] + 0.2, eye.position[1], eye.position[2]]
        const update = { type: 'update', scene: edited }
        engine.input(update)
        worker.send({ ...update, nativeSignatures: msg.scene.packages })
        assert.equal((await worker.receive('worldCapabilities')).guided, false)
        await advance(1)
        // A second edit via updatePatch stays native in contact mode.
        const eyeIndex = edited.parts.findIndex(p => p.id === 'eye')
        const shifted = { ...eye, position: [eye.position[0] + 0.15, eye.position[1], eye.position[2]] }
        const patch = { type: 'updatePatch', changes: [[eyeIndex, shifted]] }
        engine.input(patch)
        worker.send(patch)
        await advance(2)
        worker.send({ type: 'readRun', seq: ++seq })
        const { log } = await worker.receive('runLog')
        assert.deepEqual(log.checks, checks)
        assert.ok(worker.frame.stepStats.nativeWorld)
        assert.ok(worker.frame.stepStats.nativeGuidedSteps > 0)
      } finally {
        worker.close()
        engine.dispose()
      }
    }

    // An unsupported edit on a guided line must leave guided state untouched
    // and request host transfer with the exact pre-edit guided checkpoint.
    {
      const project = structuredClone(jam)
      const msg = request(project)
      const engine = startProject(physics(project), project)
      const worker = openWorker(exe)
      try {
        worker.send(msg)
        assert.ok((await worker.receive('ready')).editable)
        const start = { type: 'writePlcVars', values: { Start: true } }
        engine.input(start)
        worker.send(start)
        for (let s = 0; s < msg.hz * 2; s++) engine.step()
        worker.send({ type: 'step', steps: msg.hz * 2, seq: 1 })
        await worker.receive('stepped')
        const unsupported = structuredClone(project.scene)
        unsupported.parts.find(p => p.id === 'belt').params.speed = 0.5
        worker.send({ type: 'update', scene: unsupported, nativeSignatures: msg.scene.packages })
        await worker.receive('requiresHost')
        worker.send({ type: 'handoff', seq: 2 })
        const reply = await worker.receive('runLog')
        assert.equal(reply.log.finalWorld, engine.world.stateHash())
        assert.equal(reply.finalPlc, engine.controllerDigest(true))
      } finally {
        worker.close()
        engine.dispose()
      }
    }

    for (const edit of [
      scene => { scene.parts.find(p => p.id === 'belt').params.unknownParam = true },
      scene => { scene.packages.find(p => p.id === 'oip.diffuse-sensor').signature += 'edited' },
    ]) {
      const msg = request(structuredClone(jam))
      edit(msg.scene)
      const worker = openWorker(exe)
      try {
        worker.send(msg)
        assert.ok((await worker.receive('needsPlan')).reason)
      } finally { worker.close() }
    }
  } finally { await vite.close() }
})
