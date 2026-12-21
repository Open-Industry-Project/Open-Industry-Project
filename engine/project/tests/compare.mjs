// Compare complete documents after the SDK resolves defaults and built-ins on each path.
import { deepStrictEqual, equal, ok } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createServer } from '../../../scripts/lib/cliVite.mjs'
import { lockDownForParts } from '../../../scripts/lib/cliLockdown.mjs'
import { declareBuiltIns } from '../../../scripts/lib/builtIns.mjs'

const projects = JSON.parse(readFileSync(0, 'utf8'))
const vite = await createServer()

// Set OIP_SIMULATION_EXE to include a real run through the packaged worker.
// The reference runs the checked-in browser Wasm with the same physics plan.
async function compareRun(executable, path, project) {
  const { startProject } = await vite.ssrLoadModule('/src/sim/projectRuntime.ts')
  const { SimulationEngine } = await vite.ssrLoadModule('/src/sim/engine.ts')
  const { factoryPlan } = await vite.ssrLoadModule('/src/sim/factoryPhysics.ts')
  const contacts = new WebAssembly.Module(readFileSync('engine/contact/web/oipContact.wasm'))
  const reference = startProject((scene, settings) =>
    new SimulationEngine(new WebAssembly.Instance(contacts).exports, scene,
      { ...settings, recordTags: true, physicsPlan: factoryPlan({ scene }) }), project, true)
  const steps = 120
  let expected
  try {
    for (let i = 0; i < steps; i++) reference.step()
    expected = reference.readRun()
  } finally {
    reference.dispose()
  }
  const native = JSON.parse(execFileSync(executable, ['--project', path, '--steps', String(steps)],
    { encoding: 'utf8', windowsHide: true, timeout: 300_000, env: { ...process.env, OIP_NATIVE_PLC: '1' } }))
  equal(native.steps, steps, path)
  for (const key of ['physics', 'hz', 'end', 'checks', 'finalWorld']) {
    deepStrictEqual(native[key], expected[key], `${path} ${key}`)
  }
  if (expected.checks.at(-1)?.step === steps) equal(native.finalPlc, expected.checks.at(-1).plc, path)
  ok(native.nativePlcScans > 0, path)
  equal(native.nativePlcBodies, native.nativePlcScans, path)
  console.log(`Matched ${path} at ${steps} steps`)
}

try {
  await lockDownForParts(vite)
  const { packages: builtIns } = await declareBuiltIns(vite)
  const { loadProject } = await vite.ssrLoadModule('/scripts/bench-sim/loadProject.ts')
  const { buildPackage } = await vite.ssrLoadModule('/src/sim/buildPackage.ts')
  const { validateProject } = await vite.ssrLoadModule('/src/core/project/project.ts')
  for (const [path, raw] of projects) {
    const expected = await loadProject(path, builtIns)
    const packages = raw.packages?.map(pkg => {
      if (pkg.format !== undefined) return pkg
      const { behavior, ...manifest } = pkg
      return buildPackage(manifest, behavior)
    })
    const result = validateProject({ ...raw, packages })
    if (!result.ok) throw new Error(result.errors.join('\n'))
    deepStrictEqual(result.project, expected, path)
    if (process.env.OIP_SIMULATION_EXE) await compareRun(process.env.OIP_SIMULATION_EXE, path, expected)
  }
} finally {
  await vite.close()
}
