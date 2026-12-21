// Run the browser worker in Node with the same single-threaded command sequence
// as the packaged headless executable (apps/native/headless/src/main.rs).
import '../../src/sim/worker.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { definitionsUsedBy } from '../../src/core/parts/partPackage.ts'
import { getPackage, registerPackage, setBuiltInPackages } from '../../src/core/parts/partRegistry.ts'
import { bundledPackagesFromData } from '../../src/editor/parts/bundledPackageData.ts'
import { DEFAULT_SCAN_MS } from '../../src/plc/scanEngine.ts'
import { readNativeProject } from '../../src/sim/nativeProject.ts'
import { prepareScene, projectControllers } from '../../src/sim/projectRuntime.ts'

const [, , path, count] = process.argv
const start = performance.now()
const raw = JSON.parse(readFileSync(path, 'utf8'))
const builtIns = bundledPackagesFromData()
for (const pkg of builtIns) registerPackage(pkg, true)
setBuiltInPackages(builtIns)
const { project } = readNativeProject(raw)
const { scene, hz } = prepareScene(project)
scene.packages = definitionsUsedBy(scene.parts, getPackage)
const { programs, driven } = projectControllers(scene, project.stProgram ?? '', project.controller, project.stScanMs ?? DEFAULT_SCAN_MS)
const send = data => self.onmessage({ data })
const steps = Number(count)
let stats, loadMs, elapsedMs, ids, positions
const result = new Promise((resolve, reject) => {
  self.postMessage = msg => {
    if (msg.type === 'error' || msg.type === 'plcFault') reject(Error(msg.message))
    if (msg.type === 'partDiagnostics') {
      const entry = msg.event.entry
      if (['compile', 'step', 'build'].includes(entry?.source)) reject(Error(entry.partId + ' ' + entry.message))
    }
    if (msg.type === 'cargoDetail' && msg.seq === 0) {
      if (msg.simTime !== 0) reject(Error('Unexpected step during project load'))
      loadMs = performance.now() - start
    }
    if (msg.type === 'frame') {
      stats = msg.stepStats
      ids = msg.partIds ?? ids
      positions = msg.poses?.positions ?? msg.positions ?? positions
    }
    if (msg.type === 'stepped') {
      elapsedMs = performance.now() - start
      if (msg.seq !== 1 || msg.steps !== steps || msg.interrupted || msg.breakpoint) reject(Error('Interrupted run'))
      else send({ type: 'readRun', seq: 2 })
    }
    if (msg.type === 'runLog' && msg.seq === 2) resolve(msg.log)
  }
})
send({ type: 'start', scene, hz, recordInputs: true, sandboxed: true, deferStepping: true })
if (driven) {
  send({ type: 'setDrivenTags', tags: driven })
  send({ type: 'runProgram', runs: programs })
}
send({ type: 'setPaused', paused: true })
// Queue a step-zero request behind the asynchronous world and PLC builds.
// Returning from send() only tells us the worker accepted the command.
send({ type: 'inspectCargo', seq: 0 })
send({ type: 'beginStepping' })
send({ type: 'step', steps, seq: 1 })
try {
  const { physics, end, checks, finalWorld, cutoff, hz: rate } = await result
  assert.equal(cutoff, undefined)
  assert.equal(rate, hz)
  assert.equal(stats.steps, steps)
  assert.equal(stats.nativeSteps, undefined)
  assert.equal(stats.physicsErrors, undefined)
  assert.ok(!stats.plcThread)
  // The world hash includes the step number. A changing hash alone cannot
  // confirm that the production conveyors moved every box.
  const boxes = scene.parts.filter(p => p.packageId === 'oip.box')
  for (const box of boxes) {
    const row = ids.indexOf(box.id)
    assert.ok(row >= 0 && positions[3 * row + 1] >= 1, 'Missing or fallen cargo ' + box.id)
    assert.ok(positions[3 * row] > box.position[0] + 0.05, 'Stopped cargo ' + box.id)
  }
  const { totalMs, plcTotalMs } = stats
  console.log(JSON.stringify({ physics, hz, steps, end, checks, finalWorld, loadMs, elapsedMs, totalMs, plcTotalMs }))
} finally {
  send({ type: 'stop' })
}
