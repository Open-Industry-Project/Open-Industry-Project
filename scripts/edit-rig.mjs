// Change a part definition's rig by link and joint name, headless:
//
//   npm run edit-rig -- <part-folder...> [--links <json | @file>] [--joints <json | @file>] [--dry-run]
//
// Each edit names a link or joint: a field given replaces that field (a `shape` or `offset` is replaced whole), null
// drops it, and a name the rig lacks adds a new one (src/core/parts/rigMerge.ts, the same merge as the agent tool
// edit_part_definition's `links` and `joints`). So a model's collider is resized without sending its dozens of links
// back:
//
//   npm run edit-rig -- parts/wrapper --links '[{"name":"COL_Body_64","shape":{"kind":"box","size":[6.01,0.27,0.14]},"offset":[0,-0.13,0.52]}]'
//
// Several folders take the same edit (a project's copy and the copy a test project holds). Each folder's
// manifest.json is written only when check-part passes on the result; otherwise the folder is left as it was and
// check-part's problems are printed. The result's warnings are printed after a write, those the edit brought marked
// new. A folder whose part is written as one part.js is refused: its manifest.json is that file's build, so the rig
// changes in part.js. A change to a link a model made is replaced by the next `import-model --update`, which brings
// the model's links back as the model has them. A project keeps its own copy of a part, so an edit to the part's own
// folder reaches a project through `add-part <project> <folder>`, which this prints after a write.
//
// Exit 0 = written (or, with --dry-run, would be), 1 = check-part failed on a result or an edit did not apply,
// 2 = usage or IO.

import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const USAGE = 'usage: npm run edit-rig -- <part-folder...> [--links <json | @file>] [--joints <json | @file>] [--dry-run]'
const usage = (why) => {
  if (why) console.error(`✗ ${why}`)
  console.error(USAGE)
  process.exit(2)
}

const argv = process.argv.slice(2)
const folders = []
const edits = {}
let dryRun = false
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--dry-run') dryRun = true
  else if (a === '--links' || a === '--joints') {
    const v = argv[++i]
    if (v === undefined) usage(`${a} wants a JSON array, or @<file> holding one`)
    let text = v
    if (v.startsWith('@')) {
      try {
        text = readFileSync(v.slice(1), 'utf8')
      } catch (e) {
        usage(`${a}: cannot read ${v.slice(1)}: ${e.message}`)
      }
    }
    try {
      edits[a.slice(2)] = JSON.parse(text)
    } catch (e) {
      usage(`${a} is not JSON: ${e.message}`)
    }
  } else if (a.startsWith('--')) usage(`unknown flag ${a}`)
  else folders.push(resolve(a))
}
if (folders.length === 0) usage('give a part folder')
if (edits.links === undefined && edits.joints === undefined) usage('give --links or --joints')

const vite = await createServer({
  configFile: false,
  root: repo,
  logLevel: 'error',
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  appType: 'custom',
  optimizeDeps: { noDiscovery: true },
})
let exit = 0
try {
  const { mergeRigEdits, RigMergeError } = await vite.ssrLoadModule('/src/core/parts/rigMerge.ts')
  for (const folder of folders) {
    const manifestFile = join(folder, 'manifest.json')
    if (existsSync(join(folder, 'part.js'))) {
      console.error(`✗ ${folder}: the part is written as part.js, and manifest.json is its build. Change the rig in part.js, then npm run build-parts -- ${folder}`)
      exit = Math.max(exit, 2)
      continue
    }
    let before
    try {
      before = readFileSync(manifestFile, 'utf8')
    } catch {
      console.error(`✗ ${folder}: no manifest.json`)
      exit = Math.max(exit, 2)
      continue
    }
    const manifest = JSON.parse(before)
    let geometry
    try {
      geometry = mergeRigEdits(manifest.geometry ?? { kind: 'code' }, edits)
    } catch (e) {
      if (!(e instanceof RigMergeError)) throw e
      console.error(`✗ ${folder}: ${e.message}`)
      exit = Math.max(exit, 1)
      continue
    }
    const changes = describe(manifest.geometry, geometry)
    if (changes.length === 0) {
      console.log(`${folder}: nothing to change`)
      continue
    }
    const after = JSON.stringify({ ...manifest, geometry }, null, 2) + '\n'
    // checked in a copy of the folder, so the folder itself changes only once the result passes
    const trial = mkdtempSync(join(tmpdir(), 'oip-edit-rig-'))
    let check
    try {
      cpSync(folder, trial, { recursive: true })
      writeFileSync(join(trial, 'manifest.json'), after)
      // the folder as it is and the result in one run, so the result's warnings can be told apart from those it had
      check = spawnSync(process.execPath, [join(repo, 'scripts/check-part.mjs'), folder, trial, '--no-trial', '--json'], { encoding: 'utf8' })
    } finally {
      rmSync(trial, { recursive: true, force: true })
    }
    let was, now
    try {
      ;[was, now] = JSON.parse(check.stdout.slice(check.stdout.indexOf('[')))
    } catch {
      console.error(`✗ ${folder}: check-part did not run:`)
      console.error((check.stdout + check.stderr).trim().replaceAll(trial, folder).replace(/^/gm, '    '))
      exit = Math.max(exit, 2)
      continue
    }
    const own = (xs) => (xs ?? []).map((x) => (typeof x === 'string' ? x : x.message).replaceAll(trial, folder))
    if (!now.ok) {
      console.error(`✗ ${folder}: check-part fails on the result, so manifest.json is left as it was:`)
      for (const p of now.problems) console.error(`    ✗ [${p.kind}] ${p.where ? `${p.where}: ` : ''}${own([p.message])[0]}`)
      exit = Math.max(exit, 1)
      continue
    }
    if (!dryRun) writeFileSync(manifestFile, after)
    console.log(`${dryRun ? 'would write' : 'wrote'} ${manifestFile} (check-part passes)`)
    for (const c of changes) console.log(`  ${c}`)
    // a warning is advice, so it does not stop the write; one the edit brought is the one to read. A folder that failed
    // before the edit was never baked, so it has no warnings to compare: none is called new then
    const had = was.ok ? new Set(own(was.warnings)) : null
    const warnings = own(now.warnings)
    if (!had && warnings.length) console.log(`  (the folder failed check-part before this edit, so its warnings then are not known)`)
    for (const w of warnings) console.log(`  ! ${had && !had.has(w) ? 'new: ' : ''}${w}`)
    // a project holds its own copy of each part it uses, so an edit to the part's own folder reaches no project
    if (!dryRun && !(basename(dirname(folder)) === 'parts' && existsSync(join(folder, '..', '..', 'project.json')))) {
      console.log(`  a project that uses this part keeps its own copy: npm run add-part -- <project-folder> ${folder} replaces it`)
    }
  }
} finally {
  await vite.close()
}
process.exit(exit)

/** Each field of a link or joint that differs, old -> new, and each one added or removed. */
function describe(was, now) {
  const lines = []
  for (const key of ['links', 'joints']) {
    const old = new Map((was[key] ?? []).map((x) => [x.name, x]))
    for (const x of now[key]) {
      const o = old.get(x.name)
      if (!o) {
        lines.push(`${key.slice(0, -1)} ${x.name}: added`)
        continue
      }
      for (const f of new Set([...Object.keys(o), ...Object.keys(x)])) {
        const a = JSON.stringify(o[f])
        const b = JSON.stringify(x[f])
        if (a !== b) lines.push(`${key.slice(0, -1)} ${x.name}.${f}: ${a ?? '(none)'} -> ${b ?? '(none)'}`)
      }
    }
  }
  return lines
}
