// Put a program compiled outside the app into a project folder, to run in place of its program text, or take it out:
//
//   npm run add-module -- <project-folder> <module.wasm> <manifest.json> [--name <name>]
//   npm run add-module -- <project-folder> --remove
//
// The module conforms to docs/controller-module.md. It is checked here as Play checks it, and none
// of it is run. Only the module's own files and project.json's `module` and `version` are written.
//
// Exit 0 = done, 1 = the module or the project was refused, 2 = usage/IO error.

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from './lib/cliVite.mjs'
import { declareBuiltIns } from './lib/builtIns.mjs'
import { loadProject } from './lib/projectLibrary.mjs'
import { splitEqualsArgs } from './lib/cliArgs.mjs'

const usage = (why) => {
  if (why) console.error(`✗ ${why}`)
  console.error('usage: npm run add-module -- <project-folder> <module.wasm> <manifest.json> [--name <name>]\n       npm run add-module -- <project-folder> --remove')
  process.exit(2)
}
const positional = []
let name = null
let remove = false
const argv = splitEqualsArgs()
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--name') name = argv[++i] ?? usage('--name wants a name')
  else if (argv[i] === '--remove') remove = true
  else if (argv[i].startsWith('--')) usage(`unknown option ${argv[i]}`)
  else positional.push(argv[i])
}
const [folder, wasmPath, describePath, ...extra] = positional
if (!folder || extra.length || (remove ? wasmPath : !describePath)) usage()
const manifestPath = join(folder, 'project.json')
for (const p of [manifestPath, ...(remove ? [] : [wasmPath, describePath])]) if (!existsSync(p)) usage(`no such file: ${p}`)

const vite = await createServer({
  configFile: false,
  root: resolve(dirname(fileURLToPath(import.meta.url)), '..'),
  logLevel: 'error',
  appType: 'custom',
  optimizeDeps: { noDiscovery: true },
})
let exit = 0
try {
  const { projectModule, moduleFolderFiles, validateProjectModule } = await vite.ssrLoadModule('/src/core/project/projectModule.ts')
  const { PROJECT_VERSION, DEVICE_PROJECT_VERSION, PARAMETER_PROJECT_VERSION, COMMENT_PROJECT_VERSION } = await vite.ssrLoadModule('/src/core/project/project.ts')
  const { moduleOf } = await vite.ssrLoadModule('/src/plc/moduleProgram.ts')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  // the layout this writes into: an older folder is converted by opening it in the app
  if (![PROJECT_VERSION, DEVICE_PROJECT_VERSION, PARAMETER_PROJECT_VERSION, COMMENT_PROJECT_VERSION].includes(manifest.version)) throw new Error(`${folder} is project format ${manifest.version}: open it in the app once, which brings it up to date`)
  await declareBuiltIns(vite)
  const loaded = await loadProject(vite, folder)
  if (loaded.errors && !remove) throw new Error(`${folder} does not load:\n  ${loaded.errors.join('\n  ')}`)

  let next = null
  if (!remove) {
    const made = projectModule(name ?? basename(wasmPath).replace(/\.wasm$/i, ''), new Uint8Array(readFileSync(wasmPath)), JSON.parse(readFileSync(describePath, 'utf8')))
    const checked = validateProjectModule(made)
    if (!checked.ok) throw new Error(checked.error)
    const { manifest: read } = moduleOf(checked.module)
    next = moduleFolderFiles(checked.module)
    console.log(`${made.name}: ${read.tasks.map((t) => `${t.name} every ${t.periodSec * 1000} ms`).join(', ')}; ${read.vars.length} variables${read.skipped ? `, ${read.skipped} more of a kind the app does not show` : ''}`)
  }
  const before = manifest.module
  const { module: _was, ...rest } = manifest
  // the files first, so a manifest never names one that is not there
  for (const f of next?.files ?? []) {
    const at = join(folder, ...f.path.split('/'))
    mkdirSync(dirname(at), { recursive: true })
    writeFileSync(at, f.contents)
  }
  writeFileSync(manifestPath, JSON.stringify({ ...rest, ...(next ? { module: next.entry } : {}) }, null, 2) + '\n')
  // the old module's own files, and only those: a path a hand-edited manifest names elsewhere is left alone
  const keep = new Set((next?.files ?? []).map((f) => f.path))
  for (const path of [before?.file, before?.manifest]) {
    if (typeof path !== 'string' || keep.has(path) || !/^plc\/(assets\/[0-9a-f]{64}\.wasm|module\.json)$/.test(path)) continue
    const at = join(folder, ...path.split('/'))
    if (existsSync(at)) unlinkSync(at)
  }
  console.log(next ? `${folder} now runs it` : before ? `${folder} runs its program text again` : `${folder} held no compiled program`)
} catch (e) {
  console.error(`✗ ${e instanceof Error ? e.message : String(e)}`)
  exit = 1
} finally {
  await vite.close()
}
process.exit(exit)
