// Build the placement-local bindings in the editor engine for the Rust rig
// compiler parity test. The native compiler only receives geometry and params.
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createServer } from './lib/cliVite.mjs'
import { lockDownForParts } from './lib/cliLockdown.mjs'
import { declareBuiltIns } from './lib/builtIns.mjs'
import { bakeFolder } from './lib/projectLibrary.mjs'

const vite = await createServer()
try {
  await lockDownForParts(vite)
  await declareBuiltIns(vite)
  const { contactCatalog } = await vite.ssrLoadModule('/scripts/lib/nativeContactCatalog.ts')
  const { registerPackage } = await vite.ssrLoadModule('/src/core/parts/partRegistry.ts')
  const { feederScene } = await vite.ssrLoadModule('/src/sim/fixtures/oipFeeder.ts')
  const root = 'examples/oip-script'
  const fixtures = []
  async function collect(pkg) {
    registerPackage(pkg, true)
    const [row] = await contactCatalog([pkg])
    fixtures.push({ geometry: pkg.geometry, conveyor: pkg.conveyor, row })
  }
  for (const dir of readdirSync(root, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue
    const { pkg, error } = await bakeFolder(vite, join(root, dir.name))
    if (!pkg) throw Error(error)
    await collect(pkg)
  }
  await collect(feederScene('oip', 'combined').source)
  const { aimedSensor } = await vite.ssrLoadModule('/src/sim/fixtures/aimedSensor.ts')
  await collect(aimedSensor())
  process.stdout.write(JSON.stringify(fixtures))
} finally { await vite.close() }
