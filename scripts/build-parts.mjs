// Build part.js sources and compile the built-in OIP scripts, or check the committed results.
//
//   npm run build-parts                     compile catalog scripts and the blank template
//   npm run build-parts -- box blade-stop   build the named ones (a bare name is an examples/parts/ folder)
//   npm run build-parts -- <path>...        build the part folder at <path> (any folder holding a part.js: a
//                                           project's parts/<slug>/, a library's source folder)
//   npm run build-parts -- --check [...]    check the cache and generated project files without writing
//   npm run build-parts -- <path> --force   overwrite a part folder's files even when they changed after its sources
//
// A JavaScript project can use <folder>/part.js. Its definePart() holds everything: `manifest` (the manifest minus its geometry,
// or with a static geometry), `rig(params)` (links, joints and bounds computed from the params), the params,
// geometry() and step(). It may import other modules by relative path (a project's parts/_shared/). From it this writes (scripts/lib/buildPart.mjs):
//   behavior.js   part.js with its imports joined in and `manifest` / `rig()` left out (scripts/lib/bundlePart.mjs),
//                 the script the app ships
//   manifest.json the manifest, its rig compiled from rig() (src/core/rig/rigCompile.ts)
// Catalog parts use rig.json and behavior.oips as sources. Build their exact-source cache
// together so an edit can never leave an obsolete program attached to the new source.
//
// Why the check exists: the output is the file anyone, most often an agent, opens first, and a change made there is
// silently reverted by the next build. With the check, that drift fails CI and says which source to edit.
//
// In a part folder outside examples/parts/, the app also writes those two files: the Part Editor and the agent tools
// edit a project's part through its manifest.json and behavior.js, and never read or change its part.js. A build there
// would undo such an edit, so a build refuses to overwrite a file that differs from the build and is newer than every
// source file it is built from, and says to move the change into part.js first (or pass --force).

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from './lib/cliVite.mjs'
import { lockDownForParts } from './lib/cliLockdown.mjs'
import { buildPart, hasPartSource, isExamplePart } from './lib/buildPart.mjs'
import { readPartBehavior } from './lib/partBehavior.mjs'
import { splitEqualsArgs } from './lib/cliArgs.mjs'

const repo = dirname(dirname(fileURLToPath(import.meta.url)))
const partsDir = join(repo, 'examples', 'parts')
// Parts that only the demo scene has. They join the script cache, so that opening the demo needs no compiler.
const demoParts = { 'demo-pedestal': join(repo, 'src', 'editor', 'demo', 'pedestal') }
const args = splitEqualsArgs()
const check = args.includes('--check')
const force = args.includes('--force')
const wanted = args.filter((a) => !a.startsWith('--'))
// npm runs a script from the repo root; a relative path is the caller's
const cwd = process.env.INIT_CWD || process.cwd()

const catalog = readdirSync(partsDir).filter(name =>
  ['rig.json', 'behavior.oips', 'part.js'].some(file => existsSync(join(partsDir, name, file)))
).sort()
// a bare name is an examples/parts/ folder; anything with a slash (or `.`) is a path
const isPath = (a) => /[\\/]/.test(a) || a === '.' || a === '..'
const isDir = (p) => {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}
const unknown = []
const builds = [] // { dir, label, example }
for (const w of wanted.length ? wanted : catalog) {
  if (!isPath(w)) {
    if (catalog.includes(w)) builds.push({ dir: join(partsDir, w), label: w, example: true })
    else unknown.push(`${w} (no catalog entry in examples/parts/${w})`)
    continue
  }
  const dir = resolve(cwd, w)
  const example = isExamplePart(dir, repo)
  if (!isDir(dir) || !(example ? catalog.includes(basename(dir)) : hasPartSource(dir))) {
    unknown.push(w + (example ? ' (no catalog entry)' : ' (no part.js there)'))
    continue
  }
  builds.push({ dir, label: example ? basename(dir) : w.replace(/\\/g, '/').replace(/\/$/, ''), example })
}
if (unknown.length) {
  console.error(`unknown part: ${unknown.join(', ')}\nbuildable examples: ${catalog.join(' ')}`)
  process.exit(2)
}

// core is TypeScript, so it loads through vite
const vite = await createServer({
  configFile: false,
  root: repo,
  logLevel: 'error',
  appType: 'custom',
  optimizeDeps: { noDiscovery: true },
})
await lockDownForParts(vite)
const broken = []
const stale = [] // { label, path }
const edited = [] // { label, path }: changed after the sources, so a build would undo that change
try {
  const { instantiatePartScript } = await vite.ssrLoadModule('/src/core/parts/partScript.ts')
  const { compileRig } = await vite.ssrLoadModule('/src/core/rig/rigCompile.ts')
  const norm = (s) => s.replace(/\r\n/g, '\n')
  const read = (path) => {
    try {
      return norm(readFileSync(path, 'utf8'))
    } catch {
      return null
    }
  }
  // Cache only exact sources so edits still reach the current compiler. Build
  // every row together, including when an OIP script is removed or renamed.
  if (!wanted.length || builds.some(b => b.example)) {
    const { compileScript } = await vite.ssrLoadModule('/src/core/parts/oipBackend.ts')
    const { EMPTY_OIP_PART } = await vite.ssrLoadModule('/src/core/parts/oipSource.ts')
    const rows = []
    const sources = []
    const drawings = []
    const shared = new Map()
    // Long descriptions occur verbatim in the source and compiler output.
    // Keep their quotes and escapes intact so both strings stay byte-exact.
    function expressions(source, result) {
      const quoted = /"(?:[^"\\\n]|\\.)*"/g
      const literals = new Set(source.match(quoted))
      const refs = new Map()
      for (const [literal] of result.matchAll(quoted)) {
        if (literal.length < 64 || !literals.has(literal)) continue
        if (!shared.has(literal)) shared.set(literal, shared.size)
        refs.set(literal, 'shared[' + shared.get(literal) + ']!')
      }
      return [source, result].map(text => {
        const parts = []
        let start = 0
        for (const match of text.matchAll(quoted)) {
          const ref = refs.get(match[0])
          if (!ref) continue
          parts.push(JSON.stringify(text.slice(start, match.index)), ref)
          start = match.index + match[0].length
        }
        parts.push(JSON.stringify(text.slice(start)))
        return parts.join(' + ')
      })
    }
    function addScript(name, source) {
      // Only the message of a failed drawing uses the source lines, and these scripts are tested. Leave them out to
      // keep the first load small.
      const result = compileScript(source).replace(/"drawLines":\[[\d,]*\],/, '')
      const { error, draw } = JSON.parse(result)
      if (error) {
        broken.push(name + ': ' + error)
        return
      }
      const [script, compiled] = expressions(source, result)
      if (name === 'New Part') {
        rows.push('  [' + script + ', ' + compiled + '],')
        return
      }
      const dir = JSON.stringify(name)
      sources.push('  ' + dir + ': ' + script + ',')
      let value = compiled
      if (draw) {
        // Reuse the same compiled mesh when a project selects this catalog drawing by name.
        const key = JSON.stringify(name.replace(/-([a-z])/g, (_, c) => c.toUpperCase()))
        drawings.push('  ' + key + ': ' + value + ',')
        value = 'compiledDrawings[' + key + ']!'
      }
      rows.push('  [catalogSources[' + dir + ']!, ' + value + '],')
    }
    addScript('New Part', EMPTY_OIP_PART)
    for (const [name, dir] of [...catalog.map(name => [name, join(partsDir, name)]), ...Object.entries(demoParts)]) {
      if (!existsSync(join(dir, 'rig.json')) || !existsSync(join(dir, 'behavior.oips'))) {
        broken.push(name + ': built-in and demo parts require rig.json and behavior.oips')
        continue
      }
      const behavior = readPartBehavior(dir)
      if (behavior.error) {
        broken.push(name + ': ' + behavior.error)
        continue
      }
      addScript(name, norm(behavior.source))
    }
    const file = join(repo, 'src/core/parts/oipBuiltins.generated.ts')
    const text = [
      '// Generated by npm run build-parts. Edit the behavior.oips files in examples/parts and src/editor/demo.',
      'const shared = [', ...[...shared.keys()].map(literal => '  ' + JSON.stringify(literal) + ','), ']',
      'export const catalogSources: Readonly<Record<string, string>> = {', ...sources, '}',
      'export const compiledDrawings: Readonly<Record<string, string>> = {', ...drawings, '}',
      'const compiled = new Map<string, string>([', ...rows, '])',
      'export function builtInScript(source: string): string | undefined { return compiled.get(source) }', '',
    ].join('\n')
    if (!broken.length && read(file) !== text) {
      if (check) broken.push('Stale OIP Script cache. Run npm run build-parts')
      else writeFileSync(file, text)
    }
    // the built-ins' text that locale packs translate (src/editor/partText.ts)
    const { builtInPartText } = await vite.ssrLoadModule('/src/sim/partTextList.node.ts')
    const listFile = join(repo, 'src/editor/locales/part-text.json')
    const list = JSON.stringify(builtInPartText(), null, 2) + '\n'
    if (!broken.length && read(listFile) !== list) {
      if (check) broken.push('Stale list of built-in part text. Run npm run build-parts')
      else writeFileSync(listFile, list)
    }
  }
  for (const b of builds) {
    if (b.example) continue
    const built = buildPart(b.dir, repo, { instantiatePartScript, compileRig })
    if (!built.files) {
      broken.push(...built.problems.map((p) => `${b.label}: ${p}`))
      continue
    }
    const shown = (file) => `${b.label}/${file}`
    const differ = built.files.filter((f) => read(join(b.dir, f.name)) !== f.text)
    if (check) {
      for (const f of differ) stale.push({ label: b.label, path: shown(f.name) })
      continue
    }
    if (!force) {
      const sourcesAt = Math.max(...built.modules.map((m) => statSync(m).mtimeMs))
      const newer = differ.filter((f) => read(join(b.dir, f.name)) !== null && statSync(join(b.dir, f.name)).mtimeMs > sourcesAt)
      if (newer.length) {
        for (const f of newer) edited.push({ label: b.label, path: shown(f.name) })
        continue
      }
    }
    for (const f of differ) {
      const path = join(b.dir, f.name)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, f.text)
    }
    console.log(`✓ ${b.label}`)
  }
} finally {
  await vite.close()
}

if (broken.length) {
  console.error(`✗ a part didn't build:\n${broken.map((b) => `  ${b}`).join('\n')}`)
  process.exit(1)
}
if (edited.length) {
  console.error('✗ these files changed after the part.js they are built from, so a build would undo that change:\n')
  for (const e of edited) console.error(`  ${e.path}`)
  console.error(
    '\nThe app (the Part Editor, an agent tool) edits a part through these files and never changes its part.js.\n' +
      'Move the change into the part.js (or the shared module it imports) and build again, or discard it:\n' +
      `  npm run build-parts -- ${[...new Set(edited.map((e) => e.label))].join(' ')} --force\n`,
  )
  process.exit(1)
}
// A fresh process reads the regenerated part cache in its own locked-down realm.
if (!stale.length && (!wanted.length || builds.some(b => b.example))) {
  execFileSync(process.execPath, [join(repo, 'scripts/build-world-catalog.mjs'), ...(check ? ['--check'] : [])], { stdio: 'inherit' })
}
if (!check) {
  console.log(`\n${builds.length} part${builds.length === 1 ? '' : 's'} built`)
  process.exit(0)
}
if (stale.length) {
  console.error('✗ built part files differ from what their part.js produces:\n')
  for (const s of stale) console.error(`  ${s.path}`)
  console.error(
    '\nThese files are OUTPUT. Put the change in the part.js (or the shared module it imports) and build again:\n' +
      `  npm run build-parts -- ${[...new Set(stale.map((s) => s.label))].join(' ')}\n` +
      'A change the app made to a part folder (the Part Editor, an agent tool) belongs in its part.js too, or the build undoes it.\n',
  )
  process.exit(1)
}
console.log(builds.length === 1 ? '✓ the built part matches its source' : `✓ ${builds.length} built parts match their sources`)
