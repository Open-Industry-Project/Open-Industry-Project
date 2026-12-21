// Exercise the project reader and paused session used by a linked browser worker.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { openWebProject } from '../../src/sim/webProject.ts'
import { readWorldPacket } from '../../src/sim/nativeWorldFrame.ts'

const [, , path, count] = process.argv
const steps = Number(count)
const start = performance.now()
const project = await openWebProject(readFileSync(path))
const { hz } = project.summary
let stats, completed, log, physics
const run = project.start(packet => {
  const { message } = readWorldPacket(packet)
  switch (message.type) {
    case 'error': case 'plcFault': case 'needsPlan': case 'requiresHost':
      throw Error(message.message ?? message.reason ?? message.type)
    case 'ready': physics = message.guided ? 'industrial' : 'rust'; break
    case 'frame': stats = message.stepStats; break
    case 'stepped': completed = message; break
    case 'runLog': log = message.log; break
  }
}, { paused: true, recordInputs: true })
const loadMs = performance.now() - start
try {
  run.send({ type: 'step', steps, seq: 1 })
  for (let i = 0; i <= steps && !completed; i++) run.pump()
  const elapsedMs = performance.now() - start
  assert.equal(completed?.steps, steps)
  assert.ok(!completed.interrupted && !completed.breakpoint)
  assert.equal(stats.steps, steps)
  run.send({ type: 'readRun', seq: 2 })
  const { end, checks, finalWorld, cutoff } = log
  assert.equal(cutoff, undefined)
  const { totalMs, plcTotalMs, nativeSteps, nativeGuidedSteps, nativePlcScans, nativePlcBodies } = stats
  console.log(JSON.stringify({ physics, hz, steps, end, checks, finalWorld, loadMs, elapsedMs,
    totalMs, plcTotalMs, nativeSteps, nativeGuidedSteps, nativePlcScans, nativePlcBodies }))
} finally {
  run.send({ type: 'stop' })
}
