// Run against the Windows release and the same exported scene as the desktop.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { openWorker, packets } from './worker-client.mjs'

const target = resolve(import.meta.dirname, '../target')
const exe = resolve(target, 'release', process.platform === 'win32' ? 'oip-headless.exe' : 'oip-headless')
const factory = resolve(target, 'palletizer.world.json')

test('worker packets span split headers and adjacent binary frames', async () => {
  const frame = (header, payload) => {
    const text = Buffer.from(JSON.stringify(header))
    const prefix = Buffer.alloc(8)
    prefix.writeUInt32LE(4 + text.length + payload.length)
    prefix.writeUInt32LE(text.length, 4)
    return Buffer.concat([prefix, text, payload])
  }
  const bytes = Buffer.concat([
    frame({ type: 'probe' }, Buffer.from([42, 10])),
    frame({ type: 'frame', count: 1, watchBytesLength: 3, plc: {} }, Buffer.alloc(7 * 4 + 3, 55)),
    frame({ type: 'alive' }, Buffer.alloc(0)),
  ])
  for (const size of [1, 3, 8, 47, bytes.length]) {
    const chunks = []
    for (let i = 0; i < bytes.length; i += size) chunks.push(bytes.subarray(i, i + size))
    const [probe, pose, alive] = await Array.fromAsync(packets(chunks))
    assert.deepEqual([...probe.bytes], [42, 10])
    assert.deepEqual([...new Uint8Array(pose.plc.watchBytes)], [55, 55, 55])
    assert.equal(alive.type, 'alive')
  }
  for (const length of [2, 4, bytes.length - 1])
    await assert.rejects(Array.fromAsync(packets([bytes.subarray(0, length)])), /truncated world packet/)
  await assert.rejects(Array.fromAsync(packets([Buffer.alloc(4, 255)])), /invalid world packet size/)
  const invalid = Buffer.from(bytes)
  invalid.writeUInt32LE(bytes.length, 4)
  await assert.rejects(Array.fromAsync(packets([invalid])), /invalid world header size/)
})

test('desktop compiles the live scene and publishes the same world as the standalone executable', {
  timeout: 60000,
}, async t => {
  const plan = JSON.parse(readFileSync(factory))
  const steps = 90 * plan.hz
  const reference = JSON.parse(execFileSync(exe, ['--world', factory, '--steps', String(steps)], { windowsHide: true }))
  const worker = openWorker(exe)
  t.after(worker.close)
  const { send, receive } = worker
  const commands = [...plan.plc.commands, { type: 'setPaused', paused: true }]
  send({ type: 'compile', scene: plan.binding.scene, hz: plan.hz, ports: plan.plc.ports,
    commands, recordInputs: true })
  const ready = await receive('ready')
  assert.ok(ready.plc)
  assert.ok(ready.compiled)
  send({ type: 'step', steps, seq: 1 })
  assert.equal((await receive('stepped')).steps, steps)
  const { frame } = worker
  assert.equal(frame.simTime, steps / plan.hz)
  assert.ok(frame.stepStats.nativePublications < steps, 'the worker published every paused step')
  assert.equal(frame.paused, true)
  assert.ok(frame.stepStats.nativeWorld)
  assert.ok(frame.stepStats.nativeSceneCompiled)
  assert.equal(frame.stepStats.nativePlcBodies, reference.scans)
  assert.equal(frame.stepStats.nativePlcInputs, reference.scans)
  assert.equal(frame.stepStats.nativePlcOutputs, steps - 1)
  send({ type: 'inspectCargo', seq: 2 })
  const detail = await receive('cargoDetail')
  assert.equal(detail.ids.length, frame.count)
  assert.equal(detail.velocities.length, frame.count * 3)
  send({ type: 'readRun', seq: 3 })
  const { log } = await receive('runLog')
  assert.deepEqual(log.checks, reference.checks)
  assert.deepEqual(log.inputs.map(i => i.input), commands.slice(0, 2))
  assert.equal(log.finalWorld, reference.checks.at(-1).world)
  send({ type: 'endCapture' })
  const partId = ready.operable[0]
  assert.ok(partId)
  send({ type: 'usePart', partId })
  send({ type: 'setPaused', paused: false })
  const live = await receive('frame')
  if (live.paused) assert.ok(!(await receive('frame')).paused)
  send({ type: 'readRun', seq: 4 })
  assert.deepEqual((await receive('runLog')).log, { ...log, cutoff: 'disabled' })
  send({ type: 'handoff', seq: 5 })
  const resume = await receive('runLog')
  assert.deepEqual(resume.frozen, { ...log, cutoff: 'disabled' })
  assert.ok(resume.log.end > steps)
  assert.deepEqual(resume.log.inputs.at(-1), { step: steps, input: { type: 'usePart', partId } })
  await worker.finish()
})

test('a package edit requests the sandbox and starts the newly bound plan on the same pipe', {
  timeout: 15000,
}, async t => {
  const plan = JSON.parse(readFileSync(factory))
  const worker = openWorker(exe)
  t.after(worker.close)
  const scene = structuredClone(plan.binding.scene)
  scene.packages[0].signature += 'changed'
  const commands = [{ type: 'setPaused', paused: true }]
  worker.send({ type: 'compile', scene, hz: plan.hz, commands })
  const reason = (await worker.receive('needsPlan')).reason
  assert.ok(reason.includes('changed package ' + scene.packages[0].id), reason)
  worker.send({ type: 'init', plan, commands })
  assert.equal((await worker.receive('ready')).compiled, false)
  worker.send({ type: 'step', steps: 1, seq: 1 })
  assert.equal((await worker.receive('stepped')).steps, 1)
  worker.send({ type: 'handoff', seq: 2 })
  await worker.receive('runLog')
  await worker.finish()
})
