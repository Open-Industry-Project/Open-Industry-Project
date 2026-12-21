// Materialise the editor's configured example once. The standalone scanner
// takes only an ST file and a count and has no editor or Node dependency.
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { cargoBin } from './build-engine.mjs'
import { createServer } from './lib/cliVite.mjs'

const count = process.argv[2] ?? '9000'
if (!/^[1-9]\d*$/.test(count) || process.argv.length > 3) throw Error('Usage: npm run native:plc-demo -- [scans]')
const target = resolve('apps/native/target')
const file = resolve(target, 'demo-plc.st')
await mkdir(target, { recursive: true })
const server = await createServer()
try {
  const { DEMO_PROGRAM, DEMO_CONTROLLER } = await server.ssrLoadModule('/src/editor/demo/demoScenes.ts')
  const { controllerSource } = await server.ssrLoadModule('/src/plc/controller.ts')
  await writeFile(file, controllerSource(DEMO_PROGRAM, DEMO_CONTROLLER))
} finally {
  await server.close()
}
const result = spawnSync(cargoBin, [
  'run', '--release', '--locked', '--manifest-path', 'engine/plc-host/Cargo.toml',
  '--example', 'scan_st', '--', file, count,
], { stdio: 'inherit', env: { ...process.env, CARGO_TARGET_DIR: target } })
if (result.error) throw result.error
process.exitCode = result.status ?? 1
