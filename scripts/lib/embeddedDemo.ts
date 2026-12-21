import type { BoxFrame } from '../../src/core/frame'
import { prepareScriptCompiler } from '../../src/core/parts/oipBackend'
import { partDisplayNames } from '../../src/core/parts/partDisplayName'
import { TraceRecorder } from '../../src/core/project/projectTest'
import { lockdownRealm } from '../../src/core/realmLockdown'
import { demoProject, ladderSpec } from '../../src/editor/demo/demoAcceptance'
import { createPlcDemoScene, DEMO_OPENING_VIEW } from '../../src/editor/demo/demoScenes'
import { registerBundledPackages } from '../../src/editor/parts/bundledExamples'
import { runProjectTest } from '../../src/editor/project/projectTestRunner'
import { prepareProgramCompiler } from '../../src/plc/controllerCompiler'
import initContacts from '../../src/sim/contactModule'

// The first layer reaches the arm at 25 s. Keep the approach and the next row forming.
const start = 24, duration = 24, hz = 60

/** Build-time simulation. Leave the demo catalog registered for geometry capture. */
export async function embeddedDemo() {
  if (!lockdownRealm()) throw Error('Could not start the part sandbox')
  const [contacts] = await Promise.all([initContacts(), prepareProgramCompiler(), prepareScriptCompiler()])
  registerBundledPackages()
  const scene = createPlcDemoScene()
  const names = Object.fromEntries(partDisplayNames(scene.parts))
  const frames: BoxFrame[] = []
  const trace = new TraceRecorder(['ArmCmd'], [{ from: start, to: start + duration }])
  const { inputs, scanMs } = ladderSpec(scene)
  runProjectTest(contacts, demoProject(scene, hz), { duration: start + duration, inputs, scanMs, checks: [] }, {
    trace,
    flowFacts: false,
    onFrame(frame) {
      const step = Math.round((frame.simTime - start) * hz)
      if (step < 0) return
      if (step !== frames.length) throw Error(`Expected palletizer step ${frames.length}, received ${step}`)
      // Belt travel and suction cup compression are relative to the last command.
      const sample = { ...structuredClone(frame), simTime: step / hz }
      for (const motion of Object.values(sample.conveyorMotion ?? {})) motion.time -= start
      for (const signals of Object.values(sample.squash ?? {})) {
        for (const edge of Object.values(signals)) edge.time -= start
      }
      frames.push(sample)
    },
  })
  const commands = trace.result()[0]?.changes
  const pick = commands?.find(c => c.v === 1)
  const place = commands?.find(c => c.v === 2)
  if (frames.length !== duration * hz + 1) throw Error('The palletizer capture must include both endpoints')
  if (!pick || !place || place.t <= pick.t) {
    throw Error('The palletizer capture must include the first pick and place commands')
  }
  const stats = {
    hz, fps: hz, start, duration, parts: scene.parts.length, peakCargo: Math.max(...frames.map(f => f.count)),
    pick: pick.t - start, place: place.t - start,
  }
  return { scene, frames, names, camera: DEMO_OPENING_VIEW, stats }
}
