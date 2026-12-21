// Independent local bindings for authored controllers, including physical
// edits that invalidate the complete catalog recipe.
import { readFileSync } from 'node:fs'
import { createServer } from './lib/cliVite.mjs'
import { lockDownForParts } from './lib/cliLockdown.mjs'
import { declareBuiltIns } from './lib/builtIns.mjs'

const vite = await createServer()
try {
  await lockDownForParts(vite)
  await declareBuiltIns(vite)
  const { contactCatalog } = await vite.ssrLoadModule('/scripts/lib/nativeContactCatalog.ts')
  const { registerPackage } = await vite.ssrLoadModule('/src/core/parts/partRegistry.ts')
  const { buildPackage } = await vite.ssrLoadModule('/src/sim/buildPackage.ts')
  const fixtures = []
  for (const [name, link, field, initial, replacement] of [
    ['box-spawner', 'marker', 'boxesPerMinute', 45, 90],
    ['palletSpawner', 'dropCone', 'palletsPerMinute', 12, 24],
    ['stretch-wrapper', 'eye', 'rpm', 18, 20],
    ['pallet-dispenser', 'colWN', 'capacity', 10, 7],
    ['gantry', 'xCarriage', 'frameLength', 4, 5],
    ['six-axis-robot', 'upperArm', 'speed', 120, 90],
    ['turntable-conveyor', 'leg0', 'rotationSpeedDeg', 20, 25],
    ['flex-conveyor', 'd0', 'length', 8, 9],
  ]) {
    const file = path => readFileSync('examples/parts/' + name + '/' + path, 'utf8')
    const manifest = JSON.parse(file('rig.json'))
    const literal = field + ': number = ' + initial
    let source = file('behavior.oips').replace(literal, field + ': number = ' + replacement)
    if (source === file('behavior.oips')) throw Error('Missing parameter ' + literal)
    manifest.id = 'fixture.' + name.toLowerCase()
    const { links, joints } = manifest.geometry
    links.find(l => l.name === link).offset[1] += 0.013
    if (name === 'gantry') joints[0].servo.maxVelocity = 3.5
    if (name === 'six-axis-robot') {
      joints[1].min = -2.3
      source = source.replace('param scale: number = 1', 'param scale: number = 0.85')
        .replace('param toolSizeX: number = 0.5', 'param toolSizeX: number = 0.6')
    }
    const pkg = buildPackage(manifest, source)
    registerPackage(pkg, true)
    const [row] = await contactCatalog([pkg])
    fixtures.push({ pkg, row })
  }
  process.stdout.write(JSON.stringify(fixtures))
} finally { await vite.close() }
