// Screenshot a project folder, headless, for an agent that cannot look at the app:
//
//   node scripts/shot-project.mjs <project-folder> [--out <dir>] [--at <t>,<t>,...] [--test <file-or-name>]
//                                 [--parts <id>,<id>,...] [--focus <x>,<y>,<z>,<r>] [--views iso,top,front,side]
//
// Writes iso.png and top.png of the project's scene at REST into --out (default <project-folder>/shots/), framed on
// its parts (a building is left out of the frame, or a line would be a speck in its hall). --parts frames only those
// parts. --focus frames a sphere of radius r round the world point (x, y, z), for a close-up.
//
// --at adds a set at each sim time: the project is played in the editor, held, and stepped to that time with the
// program scanning, so a picture shows the cargo and the machines where a test at that time finds them
// (`iso-t12.5.png`). --test holds that test's `inputs` on the way, which is how a line that waits for Start is
// seen running. Times run in order in one run; a time past the test's duration is still stepped to.
//
// How, all existing machinery:
//   - READ: the folder through scripts/lib/projectFolderFiles.mjs and core's folderFilesToProject, as test-project does.
//   - RENDER: the real editor via e2e/_server.mjs startServer(), the scene loaded as a scene file
//     (window.__oip.loadSceneText), shot with e2e/_shot.mjs cleanShot().
//   - SETTLE: every part has its view entry and window.__oip.assetsBusy() is false.
//   - RUN: the controller's own Play, Pause and stepBy({ until }), the toolbar's Step. A test input is written with
//     writePlcValue, as typing a value into the running program does.
//   - FRAME: as shot-part: the world box of every visible mesh of the framed parts, a perspective camera fitted to
//     its bounding sphere. iso = from (+X, +Y, +Z), top = from +Y (X right), front = from +Z, side = from +X.
//
// A project's copy of a part the app ships is drawn as the app's own: those ids are the registry's.
//
// Exit 0 = shots written, 1 = render or run problem, 2 = usage/IO, 3 = the project does not load.

/* global window */
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { declareBuiltIns } from './lib/builtIns.mjs'
import { readProjectFolder } from './lib/projectFolderFiles.mjs'
import { collectTests, listedTestPaths, pickTests, readTestSpecs } from './lib/projectTests.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const USAGE = 'usage: npm run shot-project -- <project-folder> [--out <dir>] [--at <t>,<t>,...] [--test <file-or-name>] [--parts <id>,<id>,...] [--focus <x>,<y>,<z>,<r>] [--views iso,top,front,side] [--headed]'
const usage = (msg) => {
  if (msg) console.error(msg)
  console.error(USAGE)
  process.exit(2)
}

const ALL_VIEWS = {
  iso: { az: 45, el: 30 },
  top: { az: 0, el: 89.5 },
  front: { az: 0, el: 0 },
  side: { az: 90, el: 0 },
}

// ---- args -------------------------------------------------------------------------------------------------
const argv = process.argv.slice(2)
const opt = { out: null, at: null, test: null, parts: null, focus: null, views: null }
let folder = null
const headed = argv.includes('--headed')
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--headed') continue
  if (a.startsWith('--')) {
    const key = a.slice(2)
    if (!(key in opt)) usage(`unknown option ${a}`)
    const v = argv[++i]
    if (v === undefined) usage(`${a} needs a value`)
    opt[key] = v
  } else if (folder === null) folder = a
  else usage(`one project folder only (got ${folder} and ${a})`)
}
if (!folder) usage()
folder = resolve(folder)
if (!existsSync(folder) || !statSync(folder).isDirectory()) usage(`not a folder: ${folder}`)
const outDir = resolve(opt.out ?? join(folder, 'shots'))
const list = (s) => s.split(',').map((x) => x.trim()).filter(Boolean)
const times = opt.at === null ? [] : list(opt.at).map(Number).sort((a, b) => a - b)
if (times.some((t) => !Number.isFinite(t) || t < 0)) usage(`--at: expected sim times in seconds, got "${opt.at}"`)
if (opt.test !== null && times.length === 0) usage('--test needs --at: the times to picture the run at')
const partIds = opt.parts === null ? null : list(opt.parts)
const focus = opt.focus === null ? null : opt.focus.split(',').map(Number)
if (focus && (focus.length !== 4 || !focus.every(Number.isFinite) || focus[3] <= 0)) usage(`--focus: expected <x>,<y>,<z>,<r> in metres, got "${opt.focus}"`)
const viewNames = opt.views === null ? ['iso', 'top'] : list(opt.views)
for (const v of viewNames) if (!(v in ALL_VIEWS)) usage(`--views: no view "${v}" (${Object.keys(ALL_VIEWS).join(', ')})`)

// ---- read the folder (node side) --------------------------------------------------------------------------
let sceneText, sceneParts, projectName, inputs = []
{
  const vite = await createServer({
    configFile: false,
    root: repo,
    logLevel: 'error',
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    appType: 'custom',
    optimizeDeps: { noDiscovery: true },
  })
  try {
    await declareBuiltIns(vite)
    const { folderFilesToProject } = await vite.ssrLoadModule('/src/core/project/projectFolder.ts')
    const { projectToScene } = await vite.ssrLoadModule('/src/core/project/project.ts')
    const { serializeScene } = await vite.ssrLoadModule('/src/core/scene/scene.ts')
    const { validateTestSpec } = await vite.ssrLoadModule('/src/core/project/projectTest.ts')
    const { validatePart, formatPartDiagnostics } = await vite.ssrLoadModule('/src/sim/validatePart.ts')
    const bakePart = (manifestJson, behaviorJs) => {
      let manifest
      try {
        manifest = JSON.parse(manifestJson)
      } catch {
        return { error: 'manifest.json is not valid JSON' }
      }
      const r = validatePart(manifest, behaviorJs)
      return r.ok && r.package ? { package: r.package } : { error: formatPartDiagnostics(r.diagnostics) }
    }
    const loaded = folderFilesToProject(readProjectFolder(folder), { bakePart })
    if (!loaded.ok) {
      console.error(`✗ ${folder}: the project does not load`)
      for (const e of loaded.errors) console.error(`    ✗ ${e}`)
      console.error('  (npm run validate-project -- <folder> explains more)')
      process.exit(3)
    }
    const project = loaded.project
    projectName = project.name
    if (project.module && times.length > 0) usage('--at: this project runs a compiled program module, which this command does not load')
    if (opt.test !== null) {
      const { all, bad } = collectTests(loaded, listedTestPaths(folder), readTestSpecs(folder), validateTestSpec)
      const { specs, ambiguous } = pickTests(all, bad, opt.test)
      if (specs.length !== 1) usage(`--test "${opt.test}": ${specs.length === 0 ? 'no such test' : `matches ${specs.length} tests`}${ambiguous?.length ? ` (${ambiguous.join(', ')})` : ''}`)
      inputs = [...(specs[0].spec.inputs ?? [])].sort((a, b) => a.at - b.at)
    }
    const m = projectToScene(project)
    sceneParts = m.scene.parts.map((p) => ({ id: p.id, building: p.type === 'building' }))
    for (const id of partIds ?? []) if (!sceneParts.some((p) => p.id === id)) usage(`--parts: no part "${id}" (the scene's parts: ${sceneParts.map((p) => p.id).join(', ')})`)
    // the scene file's form: the layout with the definitions its parts use, and the program bound to it
    const scene = { ...m.scene, packages: project.packages ?? m.scene.packages }
    sceneText = serializeScene(scene, m.stProgram, m.stScanMs, { pretty: false }, m.controller, m.stDialect, m.simHz)
  } finally {
    await vite.close()
  }
}
const framed = partIds ?? (sceneParts.some((p) => !p.building) ? sceneParts.filter((p) => !p.building) : sceneParts).map((p) => p.id)
if (framed.length === 0 && !focus) usage('the scene has no parts to frame')

// ---- render (browser side) --------------------------------------------------------------------------------
const { startServer } = await import('../e2e/_server.mjs')
const { cleanShot } = await import('../e2e/_shot.mjs')
const { chromium } = await import('playwright')

const errors = []
const benign = (s) => /GLTFLoader: Couldn't load texture|Download the React DevTools|\[vite\]/.test(s)
const written = []
const notes = []
let failed = false

const { url, vite } = await startServer({ quiet: true }).catch((e) => {
  console.error(`✗ the editor's dev server did not start (${e.message}).`)
  console.error('  Vite runs one dev server per checkout. If `npm run dev` or another script has one up, use it: set OIP_SHARED_PORT to its port.')
  process.exit(1)
})
let browser
try {
  mkdirSync(outDir, { recursive: true })
  browser = await chromium.launch({ headless: !headed })
  const page = await browser.newPage({ viewport: { width: 1600, height: 1100 } })
  page.on('pageerror', (e) => !benign(String(e)) && errors.push(`pageerror: ${String(e)}`))
  page.on('console', (m) => m.type() === 'error' && !benign(m.text()) && errors.push(`console: ${m.text()}`))

  // a cold dev server reloads the page once, and a src/ save elsewhere fires HMR: boot again when that happens
  const boot = async () => {
    errors.length = 0
    await page.goto(url)
    await page.waitForFunction(() => !!(window.__oip?.store && window.__oip.view && window.__oip.controller && window.__oip.loadSceneText), null, { timeout: 60000 })
    await page.waitForFunction(() => window.__oip.store.getState().bundledPackages.length > 0, null, { timeout: 30000 }).catch(() => {})
    const loadError = await page.evaluate((text) => {
      const err = window.__oip.loadSceneText(text)
      window.__oip.store.setState({ selectedIds: [] })
      return err
    }, sceneText)
    if (loadError) throw new Error(`the editor refused the scene: ${loadError}`)
    await page.waitForFunction(
      (ids) => {
        const o = window.__oip
        if (ids.some((id) => !o.view.entries.get(id)?.visual.object) || (o.assetsBusy?.() ?? false)) {
          o.__shotQuiet = 0
          return false
        }
        o.__shotQuiet = (o.__shotQuiet ?? 0) + 1
        return o.__shotQuiet >= 10
      },
      framed,
      { timeout: 120000, polling: 'raf' },
    )
    await page.waitForTimeout(600) // idle-pose settle + a bundle re-record
  }
  for (let attempt = 1; ; attempt++) {
    try {
      await boot()
      break
    } catch (e) {
      if (attempt >= 4 || !/context was destroyed|navigation|Target closed/i.test(e.message)) throw e
      await page.waitForLoadState('load').catch(() => {})
    }
  }

  // the world box of every visible mesh of the framed parts (shot-part's measure, over several roots)
  const measure = () =>
    page.evaluate((ids) => {
      const min = [Infinity, Infinity, Infinity]
      const max = [-Infinity, -Infinity, -Infinity]
      const tx = (m, x, y, z) => [m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]]
      // meshes a draw-merge pass hid are still where they draw, and the fold's merged copy is skipped
      const merged = (o) => o.userData.poolHidden || o.userData.staticFoldSource
      const shown = (o) => {
        for (let p = o; p; p = p.parent) if (!p.visible && !(p === o && merged(o))) return false
        return true
      }
      for (const id of ids) {
        const root = window.__oip.view.entries.get(id)?.visual.object
        if (!root) continue
        root.updateMatrixWorld(true)
        root.traverse((o) => {
          if (!o.isMesh || !o.geometry || o.userData.staticFold || !shown(o)) return
          const g = o.geometry
          if (!g.boundingBox) g.computeBoundingBox()
          const b = g.boundingBox
          if (!b || !Number.isFinite(b.min.x)) return
          const W = o.matrixWorld.elements
          const inst = o.isInstancedMesh ? o.count : 1
          for (let k = 0; k < inst; k++) {
            const I = o.isInstancedMesh ? o.instanceMatrix.array.slice(k * 16, k * 16 + 16) : null
            for (let c = 0; c < 8; c++) {
              let p = [c & 1 ? b.max.x : b.min.x, c & 2 ? b.max.y : b.min.y, c & 4 ? b.max.z : b.min.z]
              if (I) p = tx(I, ...p)
              p = tx(W, ...p)
              for (let a = 0; a < 3; a++) {
                if (p[a] < min[a]) min[a] = p[a]
                if (p[a] > max[a]) max[a] = p[a]
              }
            }
          }
        })
      }
      return Number.isFinite(min[0]) ? { min, max } : null
    }, framed)

  const shoot = async (box, suffix) => {
    for (const name of viewNames) {
      const v = ALL_VIEWS[name]
      await page.evaluate(
        ([box, az, el]) => {
          const view = window.__oip.view
          const cam = view.camera
          const c = box.min.map((m, k) => (m + box.max[k]) / 2)
          const r = Math.max(0.05, Math.hypot(...box.max.map((m, k) => (m - box.min[k]) / 2)))
          const vfov = (cam.fov * Math.PI) / 180
          const hfov = 2 * Math.atan(Math.tan(vfov / 2) * cam.aspect)
          const d = (r / Math.sin(Math.min(vfov, hfov) / 2)) * 1.08
          const A = (az * Math.PI) / 180
          const E = (el * Math.PI) / 180
          const p = [c[0] + d * Math.cos(E) * Math.sin(A), c[1] + d * Math.sin(E), c[2] + d * Math.cos(E) * Math.cos(A)]
          if (cam.near > r * 0.05) {
            cam.near = Math.max(0.001, r * 0.05)
            cam.updateProjectionMatrix()
          }
          if (view.controls && view.controls.minDistance > d * 0.5) view.controls.minDistance = d * 0.5
          view.setCameraPose({ px: p[0], py: p[1], pz: p[2], tx: c[0], ty: c[1], tz: c[2] }, { instant: true })
        },
        [box, v.az, v.el],
      )
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
      await page.waitForTimeout(150)
      const file = join(outDir, `${name}${suffix}.png`)
      await cleanShot(page, file)
      written.push(file)
    }
  }

  const focusBox = focus ? { min: [focus[0] - focus[3], focus[1] - focus[3], focus[2] - focus[3]], max: [focus[0] + focus[3], focus[1] + focus[3], focus[2] + focus[3]] } : null
  const box = focusBox ?? (await measure())
  if (!box) {
    failed = true
    errors.push('the framed parts rendered no meshes')
  } else {
    await shoot(box, '')
  }

  if (box && times.length > 0) {
    // Play and hold in one turn, so the run is held before its first step
    const started = await page.evaluate(() => {
      const { controller, store } = window.__oip
      controller.run()
      if (!store.getState().running) return 'the project did not start'
      controller.setPaused(true)
      return null
    })
    if (started) throw new Error(started)
    const stepTo = (t) => page.evaluate((until) => window.__oip.controller.stepBy({ until }).then((d) => d?.simTime ?? null), t)
    const held = await page.evaluate(() => window.__oip.controller.stepBy({ steps: 0 }).then((d) => d?.simTime ?? null))
    if (held === null) throw new Error('the run could not be held')
    let next = 0
    for (const t of times) {
      for (; next < inputs.length && inputs[next].at <= t; next++) {
        const input = inputs[next]
        await stepTo(input.at)
        // An input stands until a later one for the same tag, as in test-project, so it is held and not written once:
        // a part wired to the tag (a push button at rest) would write over a single write on its next step.
        // a tag is held by its watch key: a program instance's variable answers to its bare name through the aliases
        // a text input is { text } in the spec (docs/project-tests.md)
        const shown = typeof input.value === 'object' && input.value !== null ? String(input.value.text) : String(input.value)
        const refused = await page.evaluate(([tag, value]) => {
          const c = window.__oip.controller
          const key = c.plcAliases.get(tag) ?? tag
          // a value a force refuses is still written once
          return c.forcePlcValue(key, value) && c.writePlcValue(key, value)
        }, [input.tag, shown])
        if (refused) notes.push(`input ${input.tag}=${shown} at ${input.at}s was not written: ${refused}`)
      }
      const reached = await stepTo(t)
      if (reached === null) throw new Error(`the run ended before t=${t}s`)
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
      await shoot(box, `-t${t}`)
    }
    await page.evaluate(() => {
      window.__oip.controller.releasePlcForces()
      window.__oip.controller.stop()
    })
  }
} catch (e) {
  failed = true
  errors.push(`script: ${e.message}`)
} finally {
  await browser?.close().catch(() => {})
  vite.kill()
}

for (const f of written) console.log(f)
for (const n of notes) console.log(`  ! ${n}`)
console.log(`${failed || errors.length ? '✗' : '✓'} "${projectName}": ${framed.length} part(s) framed, ${written.length} shot(s)${times.length ? `, at t=${times.join(', ')}s${opt.test ? ` with the inputs of ${opt.test}` : ''}` : ''}, ${errors.length} error(s)`)
for (const e of errors.slice(0, 10)) console.log(`    ✗ ${e}`)
process.exit(failed || errors.length ? 1 : 0)
