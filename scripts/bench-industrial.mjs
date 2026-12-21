// Measure the same contact module that Play loads.
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { cargo, contacts, sourceHash } from './build-engine.mjs'
import { readFileSync } from 'node:fs'

const [suite = 'demo', ...filters] = process.argv.slice(2)
const root = resolve(import.meta.dirname, '..')
const suites = {
  demo: ['scripts/bench-factory/pallet.bench.ts'],
  test: filters.length ? filters : ['src/sim'],
  factory: ['scripts/bench-factory/factory.test.ts'],
  verify: filters.length ? filters : ['nativeContact.test.ts', 'guided.test.ts', 'interactive.test.ts', 'playWorker.test.ts'],
}
if (!Object.hasOwn(suites, suite)) throw Error('Expected demo, test, verify or factory')
if (suite === 'verify') {
  cargo('test', '--release', '-p', 'oip-rigid', '-p', 'oip-motion', '-p', 'oip-contact')
  cargo('build', '--release', '--bin', 'oip-replay')
  cargo('build', '--release', '-p', 'oip-contact', '--example', 'contact_trace')
}
if (suite === 'demo') {
  const world = resolve(root, 'engine/world')
  const digest = sourceHash('world', readFileSync(resolve(world, 'web/oipWorld.wasm')))
  if (digest !== readFileSync(resolve(world, 'wasm.sha256'), 'utf8').trim()) {
    throw Error('Run npm run build-engine to refresh the linked simulation module')
  }
} else {
  contacts('--verify-source')
}
const result = spawnSync(process.execPath, [
  'node_modules/vitest/vitest.mjs', 'run', '--no-fsModuleCache', '--maxWorkers', '4',
  '--config', 'scripts/bench-factory/industrial.config.mjs', '--silent=false', ...suites[suite],
], {
  cwd: root, stdio: 'inherit',
  env: { ...process.env, OIP_INDUSTRIAL_SUITE: suite, OIP_KERNEL_NATIVE: suite === 'verify' ? '1' : '' },
})
if (result.error) throw result.error
process.exitCode = result.status ?? 1
