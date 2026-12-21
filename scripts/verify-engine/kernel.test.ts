import { compareNative } from './native'
import { writeFileSync } from 'node:fs'
import initContacts from '../../src/sim/contactModule'
import { expect, it } from 'vitest'
import { registerPackage, setBuiltInPackages } from '../../src/core/parts/partRegistry'
import { PROJECT_VERSION, type ProjectJSON } from '../../src/core/project/project'
import { SCENE_VERSION } from '../../src/core/types'
import { bundledPackagesFromData } from '../../src/editor/parts/bundledPackageData'
import type { FactoryKernel } from '../../src/sim/factoryKernel'
import { projectEngine } from '../bench-sim/projectEngine'

function mixedLine(): ProjectJSON {
  const builtins = bundledPackagesFromData()
  for (const pkg of builtins) registerPackage(pkg, true)
  setBuiltInPackages(builtins)
  return {
    version: PROJECT_VERSION, name: 'Kernel comparison', simHz: 60, stScanMs: 10,
    scene: { version: SCENE_VERSION, parts: [
      { type: 'part', id: 'drive', packageId: 'oip.roller-conveyor', position: [0, 1, 0], rotationY: 0,
        params: { length: 4, width: 1, standHeight: 1, fpmUnits: false, runTag: '', speedTag: 'Request',
          speedAt30: 1, accelTime: 0.4, decelTime: 0.2, velocityTag: 'Feedback' } },
      { type: 'part', id: 'blade', packageId: 'oip.blade-stop', position: [1.3, 1, 0], rotationY: 0, params: { tag: 'Raise' } },
      { type: 'part', id: 'box', packageId: 'oip.box', position: [0, 1.205, 0], rotationY: 0,
        params: { length: 0.4, height: 0.4, width: 0.4, mass: 5 } },
    ] },
    stProgram: `VAR_INPUT Feedback : REAL; END_VAR
VAR_OUTPUT Request : REAL; Raise : BOOL; END_VAR
VAR Cycle : DINT; END_VAR
Cycle := Cycle + 1;
IF (Cycle MOD 150) < 75 THEN Request := 1.0; ELSE Request := -1.0; END_IF;
Raise := (Cycle MOD 48) < 24;`,
  }
}

/** Observe the export itself, after restore preparation and before finish() can change dirty rows. */
function capture(kernel: FactoryKernel) {
  const inputs: Buffer[] = [], outputs: Buffer[] = []
  const advance = kernel.advance.bind(kernel)
  let mixed = 0, strokesDone = 0, rampsDone = 0
  Object.defineProperty(kernel, 'advance', {
    value(...args: Parameters<FactoryKernel['advance']>) {
      const wasm = kernel['wasm']
      if (!wasm) return advance(...args)
      // WebAssembly exports are immutable. Use a private wrapper only for this call.
      kernel['wasm'] = { ...wasm, oip_tick(...call) {
        const [words, signals, motion, rows, drives, strokes, ramps, dt] = call
        const base = wasm.oip_base()
        const counts = new Uint32Array(wasm.memory.buffer, base, 2)
        const arena = new Uint8Array(wasm.memory.buffer, base + 8, words * 8)
        const snapshot = (m: number, d: number) => {
          const record = Buffer.allocUnsafe(40 + arena.length)
          record.write('OIP1')
          const fields = [words, signals, motion, rows, drives, m, d]
          fields.forEach((value, i) => record.writeUInt32LE(value, 4 + 4 * i))
          record.writeDoubleLE(dt, 32)
          record.set(arena, 40)
          return record
        }
        inputs.push(snapshot(strokes, ramps))
        const code = wasm.oip_tick(...call)
        outputs.push(snapshot(counts[0]!, counts[1]!))
        if (strokes && ramps) mixed++
        if (strokes > counts[0]!) strokesDone++
        if (ramps > counts[1]!) rampsDone++
        return code
      } }
      try { return advance(...args) }
      finally { kernel['wasm'] = wasm }
    },
  })
  return () => {
    expect(mixed).toBeGreaterThan(0)
    expect(strokesDone).toBeGreaterThan(1)
    expect(rampsDone).toBeGreaterThan(1)
    return { input: Buffer.concat(inputs), outputs }
  }
}

it.skipIf(process.env.OIP_KERNEL_NATIVE !== '1')('kernel native comparison', async () => {
  const engine = projectEngine(await initContacts(), mixedLine(), { signalMode: 'indexed' })
  try {
    const trace = capture(engine.world['bus'].plan['kernel'])
    for (let step = 0; step < 180; step++) engine.step()
    expect(engine.world.physicsErrors.steps).toBe(0)
    const { input, outputs } = trace()
    const target = process.env.OIP_KERNEL_TRACE_PATH
    if (target) writeFileSync(target, input, { flag: 'wx' })
    compareNative(input, outputs)
    console.log(`Matched ${outputs.length} OIP1 records (${input.length} bytes)`)
  } finally { engine.dispose() }
})
