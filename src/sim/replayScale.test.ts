import { expect, it } from 'vitest'
import initJolt from 'jolt-physics/wasm'
import { createSdkPart } from '../core/scene/scene'
import { buildPackage } from './buildPackage'
import { SimWorld } from './world'
import { RunRecorder } from './runLog'

// OIP_REPLAY_SCALE=1 npm test -- replayScale --silent=false
it.runIf(process.env.OIP_REPLAY_SCALE)('compares input capture with 3072 independently moving bodies', async () => {
  const jolt = await initJolt()
  const pkg = buildPackage({
    id: 'bench.crate', name: 'Crate', cargo: { friction: 0.5 },
    geometry: { kind: 'rig', links: [{ name: 'body', shape: { kind: 'box', size: [0.2, 0.2, 0.2] }, offset: [0, 0, 0] }], joints: [] },
  }, "definePart({ params: { mass: { type: 'number', default: 2 } }, step() {} })")
  const parts = Array.from({ length: 3072 }, (_, i) => createSdkPart(pkg, 'b' + i, [(i % 64) * 0.4, 6 + i % 8, Math.floor(i / 64) * 0.4], 0))
  const scene = { version: 4 as const, parts, packages: [pkg] }
  const once = (enabled: boolean) => {
    const w = new SimWorld(jolt, scene, { hz: 60 })
    const recorder = enabled ? new RunRecorder(scene, 60) : null
    try {
      expect(w.frame().count).toBe(parts.length)
      const start = performance.now()
      let checks = 0
      for (let step = 0; step < 180; step++) {
        w.step()
        if (recorder?.due(w.stepCount)) {
          const t = performance.now()
          recorder.checkpoint(w, null)
          checks += performance.now() - t
        }
      }
      return { enabled, ms: Math.round(performance.now() - start), hashMs: +(checks / 3).toFixed(2), final: w.stateHash() }
    } finally {
      w.dispose()
    }
  }
  once(true)
  const results = [false, true, true, false, true, false, false, true].map(once)
  console.log(results)
  expect(new Set(results.map(r => r.final)).size).toBe(1)
}, 120000)
