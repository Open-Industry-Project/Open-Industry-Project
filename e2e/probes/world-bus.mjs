import assert from 'node:assert/strict'
import { createServer } from '../../scripts/lib/cliVite.mjs'
import { lockDownForParts } from '../../scripts/lib/cliLockdown.mjs'
import { arrayFixture } from '../../scripts/lib/oipArrayFixture.mjs'

// Exercise the editor's worker transport, including a sparse write to the
// last cell. A linked worker can fall back to a script after an unsupported edit.
export async function verifyWorldBus(page, { native }) {
  const tools = await createServer()
  let paired
  try {
    await lockDownForParts(tools)
    const { crossedArrays } = await tools.ssrLoadModule('/src/sim/fixtures/crossedArrays.ts')
    const { projectToScene } = await tools.ssrLoadModule('/src/core/project/project.ts')
    paired = projectToScene({ ...crossedArrays(10_000), simHz: 100 })
    for (const separateScalars of [false, true]) {
      const project = await arrayFixture(tools, { separateScalars })
      await page.evaluate(p => {
        const { controller, store } = window.__oip
        store.addUserPackage(p.packages[0])
        store.loadScene({ ...p.scene, packages: p.packages })
        store.setSimHz(p.simHz)
        store.loadStProgram(p.stProgram, { scanMs: p.stScanMs, controller: null })
        controller.run()
      }, project)
      await page.waitForFunction(() => (window.__oip.sim.plcState?.watch?.Scans ?? 0) > 2, null, { timeout: 90000 })
      const result = await page.evaluate(async () => {
        const { controller, sim } = window.__oip
        const advance = async steps => {
          const reply = await sim.stepBy({ steps })
          if (reply.steps !== steps) throw Error('Incomplete PLC steps ' + JSON.stringify(reply))
          const values = sim.plcState.watch
          return [values.Scans, values['Eye[0]'], values['Eye[9999]'], values['Lamp[9999]']]
        }
        sim.setPaused(true)
        try {
          const a = await advance(1)
          const b = await advance(1)
          sim.setForces({ 'Eye[9999]': false })
          const off = await advance(3)
          sim.setForces({ 'Eye[9999]': true })
          const on = await advance(3)
          sim.setForces({})
          const released = await advance(3)
          const next = await advance(1)
          const { nativeSceneCompiled, nativeWorld } = sim.stepStats
          return { a, b, off, on, released, next, nativeSceneCompiled, nativeWorld,
            linked: sim.linkedReplay, variant: sim.physicsInfo.variant }
        } finally {
          controller.stop()
        }
      })
      assert.equal(result.linked, true)
      assert.equal(result.nativeSceneCompiled, true)
      assert.equal(result.nativeWorld, native ? true : undefined)
      assert.equal(result.variant, native ? 'rust-native' : 'rust-wasm')
      const { a, b, off, on, released, next } = result
      assert.equal(a[0] + 1, b[0])
      for (const [count, low] of [a, b, off, on, released, next]) assert.equal(low, count % 2 === 1)
      for (const [, low, high, sample] of [a, b]) {
        assert.equal(high, low)
        assert.equal(sample, high)
      }
      assert.deepEqual(off.slice(2), [false, true])
      assert.deepEqual(on.slice(2), [true, false])
      assert.equal(released[2], released[3])
      assert.deepEqual(next.slice(2), [!released[2], !released[2]])
      console.log('PASS', result.variant, separateScalars ? 'scalar' : 'array',
        '10,000 inputs and outputs, feedback, last-cell hold and release')
    }
  } finally {
    await tools.close()
  }
  const faultLog = await verifyFaultBoundary(page, native ? 'rust-native' : 'rust-wasm')
  await verifyWideEditor(page, native)
  await verifyCrossed(page, paired, native ? 'rust-native' : 'rust-wasm')
  if (!native) {
    const script = new URL('/app/?hook&world=worker', page.url())
    await page.goto(script.href)
    await page.waitForFunction(() => window.__oip?.controller && window.__oip.getPackage?.('oip.belt-conveyor'),
      null, { timeout: 120000 })
    assert.deepEqual(await verifyFaultBoundary(page, 'worker'), faultLog)
    await verifyCrossed(page, paired, 'worker')
  }
}

async function verifyFaultBoundary(page, variant) {
  const source = `VAR q, scans : INT; d : INT := 1; END_VAR
scans := scans + 1;
IF scans > 100 THEN d := 0; END_IF;
q := DIV(10, d);`
  const result = await page.evaluate(async source => {
    const { controller, sim, store } = window.__oip
    store.loadScene({ version: 4, parts: [] })
    store.setSimHz(100)
    store.loadStProgram(source, { scanMs: 10, controller: null })
    const enabled = controller.recording.enabled
    controller.recording.enable(true)
    controller.run()
    controller.setPaused(true)
    try {
      const step = await controller.stepBy({ steps: 104 })
      const { end, cutoff, checks, finalWorld } = await sim.readRun()
      return {
        variant: sim.linkedReplay ? sim.physicsInfo.variant : 'worker',
        attached: controller.programStatus.attached, fault: controller.plcFault, step,
        recording: { end, cutoff, checks, finalWorld },
      }
    } finally {
      controller.stop()
      controller.recording.enable(enabled)
    }
  }, source)
  assert.equal(result.variant, variant)
  assert.equal(result.step?.steps, 104)
  assert.equal(result.attached, false)
  assert.deepEqual(result.fault, { source, message: 'division by zero', line: 4, col: 6, offset: source.indexOf('DIV') })
  assert.equal(result.recording.end, 101)
  assert.equal(result.recording.cutoff, 'fault')
  assert.deepEqual(result.recording.checks.map(c => c.step), [100])
  console.log('PASS', variant, 'main PLC fault, positioned diagnostic, continued physics and frozen recording')
  return result.recording
}

// Both controllers give their last output the same local name. The part
// crosses the banks so the other program must see a held value on its input.
async function verifyCrossed(page, project, variant) {
  const result = await page.evaluate(async p => {
    const { controller, sim, store } = window.__oip
    for (const pkg of p.scene.packages) store.addUserPackage(pkg)
    store.loadScene(p.scene)
    store.setSimHz(p.simHz)
    store.loadStProgram(p.stProgram, { scanMs: p.stScanMs, controller: p.controller })
    const key = 'LineB.Demand[9999]'
    const read = async () => {
      const reply = await controller.stepBy({ steps: 5 })
      if (reply?.steps !== 5) throw Error('Missing paired PLC scans ' + JSON.stringify(reply))
      const watch = sim.plcState.watch
      return [watch['LineA.Last'], watch['LineB.Last'], watch['LineA.Measurement[9999]'],
        watch[key], watch['LineB.Demand[9998]']]
    }
    controller.run()
    controller.setPaused(true)
    try {
      const initial = await read()
      const error = controller.forcePlcValue(key, '37')
      if (error) throw Error(error)
      const held = await read()
      controller.releasePlcForces(key)
      const released = await read()
      return { initial, held, released, variant: sim.linkedReplay ? sim.physicsInfo.variant : 'worker' }
    } finally {
      controller.releasePlcForces()
      controller.stop()
    }
  }, project)
  assert.equal(result.variant, variant)
  assert.deepEqual(result.initial, [-11, 22, -11, -11, 0])
  assert.deepEqual(result.held, [37, 22, 37, 37, 0])
  assert.deepEqual(result.released, result.initial)
  console.log('PASS', variant, 'crossed PLC Watch banks and high-index force through the peer scan')
}

// Read each command back through another PLC variable to avoid testing
// the optimistic copy the Watch panel shows before a scan completes.
async function verifyWideEditor(page, native) {
  const result = await page.evaluate(async () => {
    const { controller, sim, store } = window.__oip
    store.loadScene({ version: 4, parts: [] })
    store.setSimHz(100)
    store.loadStProgram(`VAR
  Tickets : ARRAY[0..9999] OF ULINT;
  TicketSeen : ULINT;
  Weight, WeightSeen : LINT;
  Caption, CaptionSeen : STRING[32];
END_VAR
TicketSeen := Tickets[9999];
WeightSeen := Weight;
CaptionSeen := Caption;`, { scanMs: 10, controller: null })
    const key = 'Tickets[9999]'
    const scan = async () => {
      const reply = await controller.stepBy({ steps: 4 })
      if (reply?.steps !== 4) throw Error('Missing Watch scans ' + JSON.stringify(reply))
      const watch = sim.plcState.watch
      return [watch.TicketSeen, watch.WeightSeen, watch.CaptionSeen, watch['Tickets[9998]']]
    }
    const check = reason => { if (reason) throw Error(reason) }
    controller.run()
    controller.setPaused(true)
    try {
      const initial = await scan()
      check(controller.writePlcValue(key, '18446744073709551615'))
      check(controller.writePlcValue('Weight', '-9223372036854775808'))
      check(controller.writePlcValue('Caption', '00018446744073709551615'))
      const written = await scan()
      const refused = Boolean(controller.writePlcValue(key, '18446744073709551616'))
      check(controller.forcePlcValue(key))
      check(controller.forcePlcValue('Weight'))
      controller.stop()
      controller.run()
      controller.setPaused(true)
      const restarted = await scan()
      const held = controller.plcForces[key]
      const heldWeight = controller.plcForces.Weight
      check(controller.writePlcValue(key + '.63', 'FALSE'))
      check(controller.writePlcValue('Weight.62', 'TRUE'))
      const bitCleared = await scan()
      controller.releasePlcForces(key)
      controller.releasePlcForces('Weight')
      check(controller.writePlcValue(key, '9007199254740993'))
      check(controller.writePlcValue('Weight', '-9007199254740993'))
      const released = await scan()
      return { initial, written, refused, restarted, held, heldWeight, bitCleared, released, linked: sim.linkedReplay,
        variant: sim.physicsInfo.variant }
    } finally {
      controller.releasePlcForces()
      controller.stop()
    }
  })
  assert.equal(result.linked, true)
  assert.equal(result.variant, native ? 'rust-native' : 'rust-wasm')
  assert.deepEqual(result.initial, [0, 0, '', 0])
  assert.deepEqual(result.written, ['18446744073709551615', '-9223372036854775808', '00018446744073709551615', 0])
  assert.equal(result.refused, true)
  assert.equal(result.held, '18446744073709551615')
  assert.equal(result.heldWeight, '-9223372036854775808')
  assert.deepEqual(result.restarted, ['18446744073709551615', '-9223372036854775808', '', 0])
  assert.deepEqual(result.bitCleared, ['9223372036854775807', '-4611686018427387904', '', 0])
  assert.deepEqual(result.released, ['9007199254740993', '-9007199254740993', '', 0])
  console.log('PASS', result.variant, 'exact scalar and array writes, text, overflow, forces across restart and release')
}
