import type { ProjectJSON } from '../../src/core/project/project'
import { encodeWorldCommand } from '../../src/core/replayState'
import { openWebProject, ProjectRejected } from '../../src/sim/webProject'

type Options = {
  hz: number | null
  scanMs: number | null
  warm: number
  seconds: number
  engine: 'linked' | 'auto'
}

/** Compile once, then time independent instances of the same plan. The
 * command and motion samples use the same binary boundary as a worker. */
export async function linkedBenchmark(project: ProjectJSON, options: Options) {
  const { hz, scanMs, warm, seconds } = options
  const request = {
    ...project,
    ...(hz !== null && { simHz: hz }),
    ...(scanMs !== null && { stScanMs: scanMs }),
    ...(scanMs !== null && project.controller && {
      controller: { ...project.controller, tasks: project.controller.tasks.map(task => ({ ...task, intervalMs: scanMs })) },
    }),
  }
  let plan
  try {
    plan = await openWebProject(encodeWorldCommand(request))
  } catch (e) {
    if (options.engine !== 'auto' || !(e instanceof ProjectRejected)) throw e
    console.warn(`Using the script worker for this project (${e.message})`)
    return
  }
  const bound = plan
  const rate = bound.summary.hz
  const warmup = Math.round(warm * rate)
  const steps = Math.round(seconds * rate)
  if (steps < 1) throw Error('The measurement is shorter than one step')
  const batchSize = Math.max(1, Math.round(rate / 60))
  return function measure() {
    const run = bound.instance()
    try {
      if (warmup > 0) run.step(warmup)
      const before = run.metrics()
      let motionMs = 0, boxes = 0
      const start = performance.now()
      for (let i = 0; i < steps; i += batchSize) {
        const n = Math.min(steps - i, batchSize)
        run.step(n)
        const frame = performance.now()
        boxes += run.motion().ids.length * n
        motionMs += performance.now() - frame
      }
      const elapsed = performance.now() - start
      const after = run.metrics()
      const state = run.inspect()
      if (state.step !== warmup + steps) throw Error('Incomplete fixed-step benchmark')
      const scans = after.scans - before.scans
      const plc = (after.plcMs - before.plcMs) / steps
      const physics = (after.physicsMs - before.physicsMs) / steps
      const msPerStep = elapsed / steps
      const motion = motionMs / steps
      const checkpoint = { step: state.step, world: state.worldHash, plc: state.plcHash }
      return {
        facts: `${rate} Hz, linked Rust, ${bound.summary.parts} parts, ${after.products} products, ${state.scans} scans`,
        checkpoint,
        fingerprint: `${checkpoint.step}/${checkpoint.world}/${checkpoint.plc ?? 'none'}`,
        rep: {
          msPerStep, plc, physics, motion, other: msPerStep - plc - physics - motion,
          realtime: 1000 / (msPerStep * rate), coreAtRate: (msPerStep * rate) / 1000,
          scansPerStep: scans / steps, msPerScan: scans ? plc * steps / scans : 0,
          boxesAvg: boxes / steps,
        },
      }
    } finally { run.dispose() }
  }
}
