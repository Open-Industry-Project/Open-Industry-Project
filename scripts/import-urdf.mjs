// Make a part folder from a URDF or xacro robot, headless: the import the app runs from Import part > A robot
// (unzipped folder)..., so an agent or a script can bring a robot into a project without the app.
//
//   npm run import-urdf -- <robot-folder> [--root <description>] [--arg <name>=<value>]... [--out <part-folder>]
//                          [--id <part-id>] [--name <text>] [--description <text>] [--attribution <text>]
//                          [--tool-axis <+z|-z|+y|-y|+x|-x>] [--force] [--json]
//
// <robot-folder> holds the description and its meshes: a ROS description package, or the repository it came from
// when a xacro file includes other packages. --root names the description inside it (a path relative to the
// folder) when there are several; otherwise the one nearest the top is taken, as the app does. --arg sets a xacro
// argument and repeats. --tool-axis names the tool frame's axis out of the flange when the robot's documentation says
// it is not +Z (ROS-Industrial's tool0): the app's tools hang along it. --name, --description and --attribution go into
// the manifest (a URDF carries none of them; the name is otherwise the robot's own, and a licence such as CC BY asks
// for the credit in --attribution).
//
// Same code as the app (editor/urdfImport.ts), run in a headless browser on the editor's dev server, since COLLADA
// meshes and their images need the browser's XML and image decoders. The folder written is what a project's
// parts/<slug>/ holds: manifest.json, one behavior file and the model under assets/. A robot arm gets the host's robot
// behavior, anything else New part's empty one. `npm run check-part -- <part-folder>` checks it, and `add-part`
// places it.
//
// Exit 0 = written, 1 = the robot could not be imported, 2 = usage/IO error.

/* global window */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, relative, resolve } from 'node:path'
import { splitEqualsArgs } from './lib/cliArgs.mjs'
import { behaviorConflict } from './lib/partBehavior.mjs'
import { behaviorFileName, EMPTY_OIP_PART } from '../src/core/parts/oipSource.ts'

const USAGE = 'usage: npm run import-urdf -- <robot-folder> [--root <description>] [--arg <name>=<value>]... [--out <part-folder>] [--id <part-id>] [--name <text>] [--description <text>] [--attribution <text>] [--tool-axis <+z|-z|+y|-y|+x|-x>] [--force] [--json]'
function fail(msg, code = 2) {
  console.error(msg)
  process.exit(code)
}

const argv = splitEqualsArgs()
const flags = new Map()
const xacroArgs = {}
const positional = []
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--help' || a === '-h') {
    console.log(USAGE)
    process.exit(0)
  } else if (a === '--json' || a === '--force') flags.set(a, true)
  else if (a === '--root' || a === '--out' || a === '--id' || a === '--arg' || a === '--tool-axis' || a === '--name' || a === '--description' || a === '--attribution') {
    const v = argv[++i]
    if (v === undefined) fail(`${a} needs a value\n${USAGE}`)
    if (a === '--arg') {
      const eq = v.indexOf('=')
      if (eq <= 0) fail(`--arg is <name>=<value>, not ${v}`)
      xacroArgs[v.slice(0, eq)] = v.slice(eq + 1)
    } else flags.set(a, v)
  } else if (a.startsWith('--')) fail(`unknown option ${a}\n${USAGE}`)
  else positional.push(a)
}
if (positional.length !== 1) fail(USAGE)
const TOOL_AXES = ['+x', '-x', '+y', '-y', '+z', '-z']
const toolAxis = flags.get('--tool-axis') ?? null
if (toolAxis !== null && !TOOL_AXES.includes(toolAxis)) fail(`--tool-axis is one of ${TOOL_AXES.join(', ')}, not ${toolAxis}`)
const folder = resolve(positional[0])
if (!existsSync(folder) || !statSync(folder).isDirectory())
  fail(`${folder} is not a folder. Give the folder that holds the robot's description and its meshes, and --root for the description.`)
const asJson = flags.has('--json')

// The folder's files, keyed as a folder picked in the app keys them: the folder's name, then the path inside it.
// The same ceiling as a robot archive in the app (ROBOT_ARCHIVE_MAX_BYTES), since every file is held in memory.
const MAX_BYTES = 200 * 1024 * 1024
const top = basename(folder)
const files = new Map()
let total = 0
const walk = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== '.git' && entry.name !== 'node_modules') walk(path)
    } else if (entry.isFile()) {
      total += statSync(path).size
      if (total > MAX_BYTES) fail(`${folder} holds more than ${MAX_BYTES / 1024 / 1024} MB. Give the robot's own package folder.`)
      files.set(`${top}/${relative(folder, path).replaceAll('\\', '/')}`, path)
    }
  }
}
walk(folder)
const root = flags.has('--root') ? `${top}/${flags.get('--root').replaceAll('\\', '/').replace(/^\.\//, '')}` : null
if (root && !files.has(root)) fail(`${flags.get('--root')} is not a file in ${folder}`)

// ---- import (browser side) --------------------------------------------------------------------------------------
const { startServer } = await import('../e2e/_server.mjs')
const { chromium } = await import('playwright')
const { url, vite } = await startServer({ appPath: '/', quiet: true }).catch((e) => fail(`the editor's dev server did not start (${e.message})`, 1))
const FILES = '/__import-urdf/'
let result
let browser
try {
  browser = await chromium.launch()
  const page = await browser.newPage()
  // the folder's files, served to the page from disk under a path of their own
  await page.route(`**${FILES}**`, (route) => {
    const key = decodeURIComponent(new URL(route.request().url()).pathname.slice(FILES.length))
    const path = files.get(key)
    return path ? route.fulfill({ status: 200, body: readFileSync(path) }) : route.fulfill({ status: 404 })
  })
  await page.goto(url)
  result = await page.evaluate(
    async ([prefix, keys, root, args, id, toolAxis]) => {
      await (await import('/src/core/wasmStore.ts')).prepareCoreWasm()
      const imp = await import('/src/editor/urdfImport.ts')
      const { XacroError, xacroArgChoices } = await import('/src/core/xacro.ts')
      const { splitAssetFiles, bytesToBase64 } = await import('/src/core/parts/partAssets.ts')
      const files = new Map()
      for (const k of keys) files.set(k, await (await fetch(prefix + encodeURIComponent(k))).blob())
      const roots = root ? [root] : await imp.urdfCandidates(files)
      if (roots.length === 0) return { ok: false, error: 'the folder has no robot description (.urdf, or a .xacro that builds a robot)' }
      if (roots.length > 1) return { ok: false, error: `the folder has ${roots.length} robot descriptions; pick one with --root`, roots }
      let r
      try {
        r = await imp.importUrdf(files, roots[0], args, undefined, toolAxis ?? undefined)
      } catch (e) {
        const choose = e instanceof XacroError ? xacroArgChoices(e, keys) : null
        return { ok: false, error: e.message, root: roots[0], ...(choose ? { choose } : {}) }
      }
      const manifest = {
        id: id ?? `user.${r.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'robot'}`,
        name: r.name,
        category: 'Equipment',
        geometry: r.geometry,
        ...(r.assets.length ? { assets: r.assets } : {}),
        ...(r.materials.length ? { materials: r.materials } : {}),
      }
      const split = splitAssetFiles(manifest)
      return {
        ok: true,
        root: roots[0],
        manifest: split.manifest,
        assetFiles: split.files.map((f) => ({ path: f.path, data: bytesToBase64(f.bytes) })),
        behavior: r.behavior,
        robot: r.behavior !== undefined,
        stats: r.stats,
        missing: r.missing,
        unreadable: r.unreadable,
        notes: r.notes,
        args: r.args,
        switches: r.switches,
        home: r.home ?? null,
        ratedJoints: r.ratedJoints,
      }
    },
    [FILES, [...files.keys()], root, xacroArgs, flags.get('--id') ?? null, toolAxis],
  )
} catch (e) {
  result = { ok: false, error: e instanceof Error ? e.message : String(e) }
} finally {
  await browser?.close()
  vite.kill()
}

if (result.ok) {
  for (const key of ['name', 'description', 'attribution']) {
    const v = flags.get(`--${key}`)?.trim()
    if (v) result.manifest[key] = v
  }
  const slug = result.manifest.id.replace(/^user\./, '').replace(/[^A-Za-z0-9._-]+/g, '-')
  const out = resolve(flags.get('--out') ?? slug)
  const behavior = result.behavior ?? EMPTY_OIP_PART
  const file = behaviorFileName(behavior)
  const conflict = behaviorConflict(out, file)
  if (conflict) {
    result = { ok: false, error: `${out}: ${conflict}` }
  } else if (existsSync(out) && readdirSync(out).length > 0 && !flags.has('--force')) {
    result = { ok: false, error: `${out} is not empty; give another --out, or --force to write over it` }
  } else {
    mkdirSync(out, { recursive: true })
    writeFileSync(join(out, 'manifest.json'), JSON.stringify(result.manifest, null, 2) + '\n')
    writeFileSync(join(out, file), behavior)
    for (const f of result.assetFiles) {
      mkdirSync(join(out, f.path, '..'), { recursive: true })
      writeFileSync(join(out, f.path), Buffer.from(f.data, 'base64'))
    }
    result.out = out
  }
}

if (asJson) {
  const { manifest: _m, assetFiles: _a, behavior: _b, ...report } = result
  console.log(JSON.stringify(result.ok ? { ...report, id: result.manifest.id } : report, null, 2))
} else if (!result.ok) {
  console.error(`could not import${result.root ? ` ${result.root}` : ''}: ${result.error}`)
  for (const r of result.roots ?? []) console.error(`  --root ${r.slice(top.length + 1)}`)
  if (result.choose) console.error(`  set --arg ${result.choose.arg}=<one of: ${result.choose.choices.join(', ')}>`)
} else {
  const s = result.stats
  console.log(`wrote ${result.out} (${result.manifest.id}, from ${result.root.slice(top.length + 1)})`)
  console.log(`  ${s.links} links, ${s.joints} joints, ${s.triangles} triangles${s.sourceTriangles > s.triangles ? ` (simplified from ${s.sourceTriangles})` : ''}, model ${(s.glbBytes / 1e6).toFixed(2)} MB`)
  console.log(`  behavior: ${result.robot ? "the host's robot controller (waypoints, jobs, grip)" : "New part's empty script (no arm was found)"}`)
  if (result.robot) console.log(`  tool hangs along the tool frame's ${toolAxis ?? '+z'}${toolAxis ? '' : ' (--tool-axis for another)'}`)
  if (result.home) console.log(`  idle pose and Home: ${result.home === 'solved' ? 'solved with the tool pointing down (no SRDF home or ready pose for the arm)' : result.home === 'zero' ? 'every joint at 0 (no SRDF home, and no ready pose solved for)' : `"${result.home.pose}" of ${result.home.srdf.slice(top.length + 1)}`}`)
  if (result.robot) console.log(`  speed per joint: ${result.ratedJoints ? `${result.ratedJoints} arm joint(s) from <limit velocity>` : 'none in the description (every joint at the Joint speed)'}`)
  if (Object.keys(result.args).length) console.log(`  xacro arguments: ${Object.entries(result.args).map(([k, v]) => `${k}=${v}`).join(' ')}`)
  for (const [k, v] of Object.entries(result.switches)) console.log(`  xacro switch ${k}=${v} (--arg ${k}=${!v} for the other robot)`)
  for (const m of result.missing) console.log(`  missing mesh (left out): ${m}`)
  for (const m of result.unreadable) console.log(`  unreadable mesh (left out): ${m}`)
  for (const n of result.notes) console.log(`  note: ${n.code} ${n.subject}`)
  console.log(`  next: npm run check-part -- ${result.out}`)
}
process.exit(result.ok ? 0 : 1)
