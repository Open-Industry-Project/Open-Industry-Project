// Compare distributed machine PLC execution and checkpoints between the browser
// engine and the standalone Rust worker across stop/start/disconnect/restart.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { createServer } from '../../../scripts/lib/cliVite.mjs'
import { lockDownForParts } from '../../../scripts/lib/cliLockdown.mjs'
import { openWorker } from './worker-client.mjs'

const exe = resolve(import.meta.dirname, '../target/release', process.platform === 'win32' ? 'oip-headless.exe' : 'oip-headless')

const source = `PROGRAM Station
VAR_INPUT PeerReady : BOOL; END_VAR
VAR_OUTPUT Ready : BOOL; Count : DINT; END_VAR
Count := Count + 1;
Ready := TRUE;
END_PROGRAM`

test('distributed machine PLCs and controls match browser PLC and world hashes', {
  timeout: 60000,
}, async () => {
  const vite = await createServer()
  const load = path => vite.ssrLoadModule('/' + path + '.ts')
  try {
    await lockDownForParts(vite)
    const { PROJECT_PLC } = await load('src/core/machinePlc')
    const { sceneToProject } = await load('src/core/project/project')
    const { createPart } = await load('src/core/scene/scene')
    const { SCENE_VERSION } = await load('src/core/types/index')
    const { projectPhysics } = await load('src/sim/projectPhysics')
    const { prepareNativeWorld } = await load('src/sim/nativeWorldPlan')
    const { projectControllers, startProject } = await load('src/sim/projectRuntime')

    const line = sceneToProject(
      { version: SCENE_VERSION, parts: [createPart('group', 'cell', [0, 0, 0])] },
      source, 'Line', 10, {
        tasks: [{ name: 'Cycle', intervalMs: 10, priority: 1 }],
        programs: [
          { name: 'Line', type: 'Station', task: 'Cycle' },
          { name: 'Receiver', type: 'Station', task: 'Cycle', machineRoot: 'cell', machinePlc: 'ReceiverPLC' },
        ],
        links: [{ from: 'Receiver.Ready', to: 'Line.PeerReady' }],
      }, undefined, 60,
    )

    const physics = await projectPhysics()
    const engine = startProject(physics(line), line, true)
    const { programs: runs } = projectControllers(line.scene, line.stProgram, line.controller, line.stScanMs ?? 10)
    const start = { type: 'start', scene: line.scene, hz: 60, recordInputs: true }
    const initCommands = [
      { type: 'runProgram', runs },
      { type: 'setPaused', paused: true },
    ]
    const plan = await prepareNativeWorld(start, initCommands)
    assert.ok(plan, 'expected distributed machine PLC project to bind natively')

    const worker = openWorker(exe)
    try {
      worker.send({ type: 'init', plan, scene: line.scene, commands: initCommands, recordInputs: true })
      const ready = await worker.receive('ready')
      assert.ok(ready.plc)

      let seq = 0
      const stepTo = async target => {
        const delta = target - engine.world.stepCount
        for (let i = 0; i < delta; i++) engine.step()
        worker.send({ type: 'step', steps: delta, seq: ++seq })
        assert.equal((await worker.receive('stepped')).steps, delta)
      }
      const command = (action, name = 'ReceiverPLC') => {
        const msg = { type: 'controlMachinePlc', name, action }
        engine.input(msg)
        worker.send(msg)
      }

      await stepTo(12)
      command('stop')
      await stepTo(24)
      command('start')
      await stepTo(30)
      command('disconnect')
      await stepTo(42)
      command('connect')
      await stepTo(48)
      command('restart')
      await stepTo(54)
      command('stop', PROJECT_PLC)
      await stepTo(60)

      const jsState = engine.controller.snapshot()
      const rustPlc = worker.frame.plc
      assert.deepEqual(rustPlc.machinePlcs, jsState.machinePlcs)
      assert.equal(rustPlc.watch['Receiver.Count'], jsState.watch['Receiver.Count'])
      assert.equal(rustPlc.watch['Line.PeerReady'], jsState.watch['Line.PeerReady'])

      worker.send({ type: 'readRun', seq: ++seq })
      const { log } = await worker.receive('runLog')
      assert.equal(log.finalWorld, engine.world.stateHash())
      assert.deepEqual(log.checks, [{
        step: 60,
        plc: engine.controllerDigest(true),
        world: engine.world.stateHash(),
      }])
      await worker.finish()
    } finally {
      worker.close()
      engine.dispose()
    }
  } finally {
    await vite.close()
  }
})
