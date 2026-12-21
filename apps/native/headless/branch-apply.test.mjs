// Compare live online/warm PLC apply and replay branching between the browser
// engine and the standalone Rust worker.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { createServer } from '../../../scripts/lib/cliVite.mjs'
import { lockDownForParts } from '../../../scripts/lib/cliLockdown.mjs'
import { openWorker } from './worker-client.mjs'

const exe = resolve(import.meta.dirname, '../target/release', process.platform === 'win32' ? 'oip-headless.exe' : 'oip-headless')

const initialSource = `PROGRAM Main
VAR
  Count : DINT := 0;
  Step : DINT := 1;
  Label : STRING := 'init';
END_VAR
VAR RETAIN
  Saved : DINT := 0;
END_VAR
Count := Count + Step;
Saved := Saved + 1;
END_PROGRAM`

test('live applyProgram and native replay branching match browser engine hashes and watch values', {
  timeout: 60000,
}, async () => {
  const vite = await createServer()
  const load = path => vite.ssrLoadModule('/' + path + '.ts')
  try {
    await lockDownForParts(vite)
    const { sceneToProject } = await load('src/core/project/project')
    const { SCENE_VERSION } = await load('src/core/types/index')
    const { projectPhysics } = await load('src/sim/projectPhysics')
    const { prepareNativeWorld } = await load('src/sim/nativeWorldPlan')
    const { projectControllers, startProject } = await load('src/sim/projectRuntime')
    const { ReplayCursor } = await load('src/sim/replayCursor')
    const { ReplayBranch } = await load('src/sim/replayBranch')

    const project = sceneToProject(
      { version: SCENE_VERSION, parts: [] },
      initialSource, 'Main', 10, undefined, undefined, 60,
    )
    const physics = await projectPhysics()
    const factory = physics(project)
    const engine = startProject(factory, project, true)
    const { programs: runs } = projectControllers(project.scene, project.stProgram, project.controller, project.stScanMs ?? 10)
    const start = { type: 'start', scene: project.scene, hz: 60, recordInputs: true }
    const initCommands = [
      { type: 'runProgram', runs },
      { type: 'setPaused', paused: true },
    ]
    const plan = await prepareNativeWorld(start, initCommands)
    assert.ok(plan, 'expected project to bind natively')

    const baseSource = runs[0].source
    const online = baseSource.replace('Count := Count + Step;', 'Count := Count + 10;').replace('Saved := Saved + 1;', 'Saved := Saved + 2;')
    const incompatible = baseSource.replace('Step : DINT := 1;', 'Step : DINT := 1;\n  Added : DINT := 0;')
    const warm = online.replace('+ 10;', '+ 100;').replace('+ 2;', '+ 5;')

    const worker = openWorker(exe)
    let recordedLog
    try {
      worker.send({ type: 'init', plan, scene: project.scene, commands: initCommands, recordInputs: true })
      const ready = await worker.receive('ready')
      assert.ok(ready.plc)

      let seq = 0
      const stepTo = async target => {
        const delta = target - engine.world.stepCount
        for (let i = 0; i < delta; i++) engine.step()
        worker.send({ type: 'step', steps: delta, seq: ++seq })
        assert.equal((await worker.receive('stepped')).steps, delta)
      }

      await stepTo(30)
      // Compatible online edit: keeps live Count and Saved.
      const jsOnline = engine.applyProgram(online, false)
      worker.send({ type: 'applyProgram', source: online, warm: false, seq: ++seq })
      const rustOnline = await worker.receive('programApplied')
      assert.equal(jsOnline, true)
      assert.equal(rustOnline.accepted, true)

      await stepTo(60)
      // Incompatible layout edit is rejected both online and warm.
      const jsRejected = engine.applyProgram(incompatible, false)
      worker.send({ type: 'applyProgram', source: incompatible, warm: false, seq: ++seq })
      const rustRejected = await worker.receive('programApplied')
      assert.equal(jsRejected, false)
      assert.equal(rustRejected.accepted, false)

      const jsWarmRejected = engine.applyProgram(incompatible, true)
      worker.send({ type: 'applyProgram', source: incompatible, warm: true, seq: ++seq })
      const rustWarmRejected = await worker.receive('programApplied')
      assert.equal(jsWarmRejected, false)
      assert.equal(rustWarmRejected.accepted, false)

      // Compatible warm edit keeps RETAIN Saved while resetting non-retained Count.
      const jsWarm = engine.applyProgram(warm, true)
      worker.send({ type: 'applyProgram', source: warm, warm: true, seq: ++seq })
      const rustWarm = await worker.receive('programApplied')
      assert.equal(jsWarm, true)
      assert.equal(rustWarm.accepted, true)

      await stepTo(120)
      // String PLC write mid-run.
      const writeMsg = { type: 'writePlcVars', values: { 'Main.Label': 'batch-42' } }
      engine.input(writeMsg)
      worker.send(writeMsg)
      await stepTo(130)
      assert.equal(worker.frame.plc.watch['Main.Label'], 'batch-42')
      assert.equal(engine.controller.snapshot().watch['Main.Label'], 'batch-42')

      // Mid-run stopProgram + runProgram re-attach (without precomputed nativePorts).
      engine.input({ type: 'stopProgram' })
      worker.send({ type: 'stopProgram' })
      const stoppedCaps = await worker.receive('plcCapabilities')
      assert.equal(stoppedCaps.plc, false)
      await stepTo(140)
      assert.equal(engine.controller, null)

      const reattach = { type: 'runProgram', runs: [{ controller: null, source: baseSource, periodSec: 0.01 }] }
      engine.input(reattach)
      worker.send(reattach)
      const reattachedCaps = await worker.receive('plcCapabilities')
      assert.equal(reattachedCaps.plc, true)
      await stepTo(180)
      const jsSnap = engine.controller.snapshot()
      assert.ok(jsSnap.watch['Main.Count'] > 0)
      assert.ok(jsSnap.watch['Main.Saved'] > 0)
      assert.equal(worker.frame.plc.watch['Main.Count'], jsSnap.watch['Main.Count'])
      assert.equal(worker.frame.plc.watch['Main.Saved'], jsSnap.watch['Main.Saved'])
      assert.equal(worker.frame.plc.watch['Main.Label'], 'init')

      worker.send({ type: 'readRun', seq: ++seq })
      recordedLog = (await worker.receive('runLog')).log
      assert.equal(recordedLog.finalWorld, engine.world.stateHash())
      assert.equal(recordedLog.checks.at(-1).step, 180)
      assert.equal(recordedLog.checks.at(-1).plc, engine.controllerDigest(true))
      await worker.finish()
    } finally {
      worker.close()
      engine.dispose()
    }

    // Native replay review -> seek -> branchStart -> branchSource -> branchAdvance vs JS ReplayBranch.
    const fullLog = { ...recordedLog, hz: 60, physics: plan.guided ? 'industrial' : 'rust', scene: project.scene }
    const cursor = new ReplayCursor(fullLog, factory)
    const branch = new ReplayBranch(cursor)
    const review = openWorker(exe)
    try {
      const seekStep = 30
      const jsSeek = cursor.seek(seekStep / 60, ['Count', 'Saved'])
      assert.equal(jsSeek.states[0].verified, true)

      const { scene, ...logData } = fullLog
      review.send({ type: 'review', step: seekStep, hz: 60, plan, scene, log: logData })
      const rustSeek = await review.receive('frame')
      assert.equal(rustSeek.step, seekStep)
      assert.equal(rustSeek.checkpoint.world, jsSeek.worldHash)
      assert.equal(rustSeek.checkpoint.plc, jsSeek.plcHash)

      const jsStart = branch.run({ start: seekStep, variables: ['Main.Count', 'Main.Saved'] })
      review.send({ type: 'branchStart', step: seekStep })
      const rustStart = await review.receive('branchFrame')
      assert.equal(rustStart.step, jsStart.step)
      assert.ok(jsStart.watch['Main.Count'] > 0)
      assert.equal(rustStart.plc.watch['Main.Count'], jsStart.watch['Main.Count'])
      assert.equal(rustStart.plc.watch['Main.Saved'], jsStart.watch['Main.Saved'])

      const jsSource = branch.run({ source: online })
      review.send({ type: 'branchSource', source: online })
      const rustSource = await review.receive('branchFrame')
      assert.equal(rustSource.accepted, jsSource.accepted)
      assert.equal(rustSource.accepted, true)

      const jsAdv = branch.run({ advance: 30 })
      review.send({ type: 'branchAdvance', steps: 30 })
      const rustAdv = await review.receive('branchFrame')
      assert.equal(rustAdv.step, jsAdv.step)
      assert.ok(jsAdv.watch['Main.Count'] > jsStart.watch['Main.Count'] + 100)
      assert.equal(rustAdv.plc.watch['Main.Count'], jsAdv.watch['Main.Count'])
      assert.equal(rustAdv.plc.watch['Main.Saved'], jsAdv.watch['Main.Saved'])
    } finally {
      review.close()
      branch.dispose()
      cursor.dispose()
    }
  } finally {
    await vite.close()
  }
})
