// Does a compiled program conform to the controller module interface (docs/controller-module.md)?
//
//   npm run check-module -- <module.wasm> <manifest.json> [--stamp]
//
// The files are read first, which runs nothing. Then the module is run on a worker, which is ended if it does not
// answer: that its scans return, that a restart puts it back, that it goes by the clock it is given, and that the same
// inputs give the same run. A task that seems to skip calls is a warning, and fails nothing. `--stamp` writes the module's SHA-256 into the manifest before any of it.
//
// Exit 0 = it conforms, 1 = it does not, 2 = usage/IO error.

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { createServer } from 'vite'
import { splitEqualsArgs } from './lib/cliArgs.mjs'

const args = splitEqualsArgs()
const stamp = args.includes('--stamp')
const [wasmPath, manifestPath, ...extra] = args.filter((a) => a !== '--stamp')
if (!wasmPath || !manifestPath || extra.length || !existsSync(wasmPath) || !existsSync(manifestPath)) {
  console.error('usage: npm run check-module -- <module.wasm> <manifest.json> [--stamp]')
  process.exit(2)
}
let failed = 0
const say = (ok, what, why = '') => {
  if (!ok) failed++
  console.log(`${ok ? '✓' : '✗'} ${what}${why ? `: ${why}` : ''}`)
}
const wasm = new Uint8Array(readFileSync(wasmPath))
let manifest
try {
  manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
} catch {
  console.error(`✗ ${manifestPath} is not valid JSON`)
  process.exit(1)
}
if (stamp) {
  manifest.module = createHash('sha256').update(wasm).digest('hex')
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
}

const vite = await createServer({
  configFile: false,
  root: resolve(dirname(fileURLToPath(import.meta.url)), '..'),
  logLevel: 'error',
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  appType: 'custom',
  optimizeDeps: { noDiscovery: true },
})
let read = null
try {
  const { projectModule, validateProjectModule } = await vite.ssrLoadModule('/src/core/project/projectModule.ts')
  const { moduleOf } = await vite.ssrLoadModule('/src/plc/moduleProgram.ts')
  const checked = validateProjectModule(projectModule('module', wasm, manifest))
  if (!checked.ok) throw new Error(checked.error)
  read = moduleOf(checked.module)
  say(true, 'the manifest and the module read', `${read.manifest.tasks.length} task(s), ${read.manifest.vars.length} variable(s)${read.manifest.skipped ? `, ${read.manifest.skipped} more left out` : ''}`)
} catch (e) {
  say(false, 'the manifest and the module read', e instanceof Error ? e.message : String(e))
} finally {
  await vite.close()
}

if (read) {
  const worker = new Worker(new URL('./lib/checkModuleWorker.mjs', import.meta.url), { workerData: read })
  let what = 'it loads'
  await new Promise((done) => {
    let late
    const wait = (ms) => {
      clearTimeout(late)
      late = setTimeout(() => {
        say(false, what, `it did not return within ${ms / 1000} s`)
        void worker.terminate().then(done)
      }, ms)
    }
    // (the worker's own code loads in the first wait)
    wait(60_000)
    worker.on('message', (m) => {
      if (m.end) {
        clearTimeout(late)
        void worker.terminate().then(done)
      } else if (m.next) {
        what = m.next
        wait(8_000)
      } else if (m.warn) console.log(`! ${m.warn}`)
      else if (m.note) console.log(`- ${m.note}`)
      else say(m.ok, m.what, m.why)
    })
    worker.on('error', (e) => {
      clearTimeout(late)
      say(false, what, e.message)
      done()
    })
  })
}
console.log(failed === 0 ? '\nit conforms to controller module interface 1' : `\n${failed} check(s) failed`)
process.exit(failed === 0 ? 0 : 1)
