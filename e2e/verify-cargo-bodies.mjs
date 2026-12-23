// Cargo with its own body in the app (docs/cargo-bodies.md): the Drum (src/sim/fixtures/containers/drum, built here from its
// source as a project that added it from Containers holds it), a rig declaring `cargo`.
//
//   1. placed drums draw as their own visual through the instanced cargo batches (render/scene/cargo.ts), not as
//      boxes, both stopped and running, and a lying drum and an upright one share no batch with the boxes
//   2. a Spawner set to the Drum spawns drums as their own shape (the frame names their shape, kind 'part')
//   3. 200 drums draw in the same few batches as 2: placing more drums adds no draws
//   4. a cargo part drawn by an embedded GLB with a hidden body box draws its model once the model loads, stopped
//      and running, and never draws the hidden box
//   5. an edit to a cargo part's look that keeps its colliders redraws the bodies the batch already draws
//
// The physics (a drum rolls where a box slides) is pinned headless in src/sim/cargoBodies.test.ts.
//
//   node e2e/verify-cargo-bodies.mjs [--headed] [--shot <dir>]
/* global window, localStorage, console, process, requestAnimationFrame */
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { createServer as createVite } from '../scripts/lib/cliVite.mjs'
import { lockDownForParts } from '../scripts/lib/cliLockdown.mjs'
import { startServer } from './_server.mjs'
import { cleanShot } from './_shot.mjs'

const shotDir = process.argv.includes('--shot') ? process.argv[process.argv.indexOf('--shot') + 1] : null
let failures = 0
const check = (n, ok, info = '') => {
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${info ? `  (${info})` : ''}`)
}

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const vite = await createVite({
  configFile: false,
  root: repo,
  logLevel: 'error',
  appType: 'custom',
  optimizeDeps: { noDiscovery: true },
})
await lockDownForParts(vite)
const { buildPackage } = await vite.ssrLoadModule('/src/sim/buildPackage.ts')
const drumDir = resolve(repo, 'src/sim/fixtures/containers/drum')
const drumPkg = buildPackage(JSON.parse(readFileSync(resolve(drumDir, 'manifest.json'), 'utf8')), readFileSync(resolve(drumDir, 'behavior.oips'), 'utf8'))
// A cargo part drawn only by an embedded GLB, with a hidden box as its body: how an imported product is made. The
// model is a shipped robot piece; any GLB serves. Embedded, it loads after the cargo batch is first built.
const GLB_CARGO_BODY = [0.4, 0.3, 0.5]
const glbCargoPkg = buildPackage(
  {
    id: 'test.glb-cargo',
    name: 'GLB Cargo',
    category: 'Products',
    geometry: {
      kind: 'rig',
      links: [
        { name: 'look', shape: { kind: 'mesh', asset: 'glb' }, offset: [0, -0.15, 0], collision: 'none' },
        { name: 'body', shape: { kind: 'box', size: GLB_CARGO_BODY }, offset: [0, 0, 0], hidden: true },
      ],
      joints: [],
      bounds: { length: 0.4, width: 0.5, top: 0.15, bottom: -0.15 },
    },
    cargo: { friction: 0.5 },
    assets: [{ id: 'glb', mime: 'model/gltf-binary', data: readFileSync(resolve(repo, 'public/part-assets/929d5eae36c065f460ac5bb80c287977bcf7c7d5596680a56ab2946d483cdb32.glb')).toString('base64') }],
  },
  'definePart({ step() {} })',
)
await vite.close()

const { port, vite: server } = await startServer()
const browser = await chromium.launch({ headless: !process.argv.includes('--headed') })
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } })

/** the cargo batches' state: rows per kind, and how many part shapes and batches exist */
const batches = () =>
  page.evaluate(() => {
    const { factory, table } = window.__oip.view.session
    const rows = new Set(table.visible())
    const shapes = new Set(), batches = new Set(), tinted = new Set()
    let boxRows = 0, partRows = 0
    for (const b of factory.cargo.bodies.values()) {
      if (!b.slots.length || b.slots.some(s => !rows.has(s.item))) continue
      if (!b.pkg) { boxRows++; continue }
      shapes.add(b.shape)
      partRows++
      for (const s of b.slots) {
        batches.add(s.item.batch)
        tinted.add(s.tinted)
      }
    }
    return { boxRows, partShapes: shapes.size, partBatches: batches.size, partRows, tinted: [...tinted] }
  })

const ready = () => page.waitForFunction(() => window.__oip.assetsBusy() === false, null, { timeout: 60000 })
const mainPassDraws = async () => {
  await ready()
  return page.evaluate(async () => {
    const view = window.__oip.view
    const { viewer, navigation } = view.session
    const frame = () => new Promise(r => requestAnimationFrame(() => r()))
    for (let i = 0; i < 4; i++) await frame()
    const samples = []
    for (let i = 0; i < 6; i++) {
      await frame()
      // An idle canvas retains the last edit's shadow and reflection draws.
      // Redraw the same camera with the lighting already current.
      viewer.draw(navigation.camera.matrix, true)
      samples.push(viewer.draw_calls())
    }
    if (!samples.every(n => n > 0 && n <= view.getStats().sceneDraws + 5)) throw Error('Expected main-pass draws ' + samples)
    return Math.max(...samples)
  })
}

const placeDrums = (drums) =>
  page.evaluate((list) => {
    const { store } = window.__oip
    const s = store.getState()
    const pkg = window.__oip.getPackage('oip.drum')
    const parts = list.map((d, i) => ({ id: `drum_${i}`, type: 'part', packageId: pkg.id, name: `Drum ${i}`, position: d.pos, rotationY: 0, ...(d.lying ? { rotationX: Math.PI / 2 } : {}), params: {} }))
    // embedded, as placing a part embeds it: the worker only knows the packages the scene carries
    const packages = [...(s.scene.packages ?? []).filter((p) => p.id !== pkg.id), pkg]
    store.commit('Place drums', { ...s.scene, packages, parts: [...s.scene.parts.filter((p) => !String(p.id).startsWith('drum_')), ...parts] })
  }, drums)

try {
  await page.goto(`http://localhost:${port}/app/?hook`)
  await page.evaluate(() => {
    localStorage.clear()
    localStorage.setItem('oip-web/tutorial-done', '1')
  })
  await page.reload()
  await page.waitForFunction(() => window.__oip?.controller && window.__oip.registerPackage, null, { timeout: 120000 })
  await page.evaluate((pkg) => window.__oip.registerPackage(pkg), drumPkg)
  await page.waitForFunction(() => window.__oip.assetsBusy?.() === false, null, { timeout: 120000 })

  // ── 1. placed drums draw as their own visual ──────────────────────────────────────────────────────
  await placeDrums([
    { pos: [0, 0.45, 0] },
    { pos: [2, 0.3, 0], lying: true },
  ])
  await ready()
  let b = await batches()
  check('stopped: the drums draw through their own shape batches', b.partShapes === 1 && b.partRows === 2, JSON.stringify(b))
  check('stopped: no drum is drawn as a box', b.boxRows === 0, `box rows ${b.boxRows}`)
  check("the drum's paint takes the body's colour, its bare rim does not", b.tinted.includes(true) && b.tinted.includes(false), JSON.stringify(b.tinted))
  if (shotDir) await cleanShot(page, `${shotDir}/drums-stopped.png`)

  await page.evaluate(() => window.__oip.controller.run())
  // a running frame has sim time; the stopped one is built at 0
  await page.waitForFunction(() => (window.__oip.view.session.factory.frame?.simTime ?? 0) > 1.5, null, { timeout: 60000 })
  b = await batches()
  check('running: the drums still draw through their own shape batches', b.partRows === 2 && b.boxRows === 0, JSON.stringify(b))
  if (shotDir) await cleanShot(page, `${shotDir}/drums-running.png`)
  await page.evaluate(() => window.__oip.controller.stop())
  await ready()

  // ── 2. a Spawner set to the Drum spawns drums as their own shape ─────────────────────────────────
  await page.evaluate(() => {
    const { store } = window.__oip
    const s = store.getState()
    const spawner = window.__oip.getPackage('oip.box-spawner')
    const drum = window.__oip.getPackage('oip.drum')
    const packages = [...(s.scene.packages ?? []).filter((p) => p.id !== spawner.id && p.id !== drum.id), spawner, drum]
    const part = { id: 'spawner_1', type: 'part', packageId: spawner.id, name: 'Spawner', position: [-4, 1.2, 0], rotationY: 0, params: { product: 'oip.drum', boxesPerMinute: 60 } }
    store.commit('Add a drum spawner', { ...s.scene, packages, parts: [...s.scene.parts, part] })
  })
  await page.evaluate(() => window.__oip.controller.run())
  await page.waitForFunction(
    () => {
      const f = window.__oip.view.session.factory.frame
      if (!f || !f.shapes) return false
      for (let i = 0; i < f.count; i++) if (f.partIds[i] === null && f.kinds[i] === 3 && f.shapes[i]) return true
      return false
    },
    null,
    { timeout: 30000 },
  ).then(() => check('a Spawner set to the Drum spawns drums as their own shape', true), () => check('a Spawner set to the Drum spawns drums as their own shape', false, 'no spawned body with a shape'))
  b = await batches()
  check('spawned drums draw with the placed ones, not as boxes', b.partRows > 2 && b.boxRows === 0, JSON.stringify(b))
  if (shotDir) await cleanShot(page, shotDir + '/drums-spawned.png')
  await page.evaluate(() => window.__oip.controller.stop())
  await ready()
  await page.evaluate(() => {
    const { store } = window.__oip
    const s = store.getState()
    store.commit('Remove the spawner', { ...s.scene, parts: s.scene.parts.filter((p) => p.id !== 'spawner_1') })
  })

  // ── 3. many drums, no more draws ──────────────────────────────────────────────────────────────────
  const few = await mainPassDraws()
  const fewBatches = await batches()
  await placeDrums(Array.from({ length: 200 }, (_, i) => ({ pos: [(i % 20) * 0.7 - 7, 0.45, Math.floor(i / 20) * 0.7 + 3] })))
  await ready()
  const many = await mainPassDraws()
  b = await batches()
  check('200 drums draw', b.partRows === 200, `rows ${b.partRows}`)
  check('the drums share the same material batch count', fewBatches.partRows === 2 && fewBatches.partBatches > 0 && b.partBatches === fewBatches.partBatches, `${fewBatches.partBatches} -> ${b.partBatches} batches`)
  check('200 drums cost the draws of 2 (one instanced batch per material)', many - few <= 1, `${few} -> ${many} draws`)
  if (shotDir) await cleanShot(page, `${shotDir}/drums-200.png`)

  // ── 4. a cargo part drawn by a GLB draws its model once it loads, stopped and running ──────────────
  // Stopped, the scene's cargo frame is reused until the scene changes, so nothing but the model's arrival can
  // bring the batch up to date. The hidden body box must not be drawn over the model.
  await page.evaluate((pkg) => {
    window.__oip.registerPackage(pkg)
    const { store } = window.__oip
    const s = store.getState()
    const packages = [...(s.scene.packages ?? []).filter((p) => p.id !== pkg.id), pkg]
    const part = { id: 'glb_cargo_1', type: 'part', packageId: pkg.id, name: 'GLB Cargo', position: [10, 0.15, 0], rotationY: 0, params: {} }
    store.commit('Place GLB cargo', { ...s.scene, packages, parts: [...s.scene.parts, part] })
  }, glbCargoPkg)
  const glbCargo = (body) =>
    page.evaluate((size) => {
      const { cargo } = window.__oip.view.session.factory
      const out = { boxRows: 0, batches: 0, rows: 0, hiddenBoxDrawn: false }
      for (const b of cargo.bodies.values()) {
        if (!b.pkg) out.boxRows++
        if (b.pkg?.id !== 'test.glb-cargo') continue
        const drawn = b.slots.filter(s => s.item.visible)
        if (drawn.length) out.rows++
        out.batches += drawn.length
        for (const { item, local } of drawn) {
          const { min, max } = item.batch.mesh
          const d = max.map((v, k) => (v - min[k]) * (local ? Math.hypot(...local.slice(k * 4, k * 4 + 3)) : 1))
          if (item.owner.link === 'body' || d.every((v, k) => Math.abs(v - size[k]) < 1e-3)) out.hiddenBoxDrawn = true
        }
      }
      return out
    }, body)
  const modelDrawn = async () => {
    await ready()
    await page.waitForFunction(() => [...window.__oip.view.session.factory.cargo.bodies.values()].some(
      b => b.pkg?.id === 'test.glb-cargo' && b.slots.some(s => s.item.visible)), null, { timeout: 15000 })
  }
  await modelDrawn()
  let g = await glbCargo(GLB_CARGO_BODY)
  check('stopped: the GLB cargo draws its model once it loads, not a box', g.batches > 0 && g.rows === 1 && g.boxRows === 0, JSON.stringify(g))
  check('stopped: its hidden body box is not drawn', !g.hiddenBoxDrawn, JSON.stringify(g))
  if (shotDir) await cleanShot(page, `${shotDir}/glb-cargo-stopped.png`)
  await page.evaluate(() => window.__oip.controller.run())
  await page.waitForFunction(() => (window.__oip.view.session.factory.frame?.simTime ?? 0) > 1.5, null, { timeout: 60000 })
  await modelDrawn()
  g = await glbCargo(GLB_CARGO_BODY)
  check('running: the GLB cargo draws its model, not a box', g.batches > 0 && g.rows === 1 && g.boxRows === 0, JSON.stringify(g))
  check('running: its hidden body box is not drawn', !g.hiddenBoxDrawn, JSON.stringify(g))
  await page.evaluate(() => window.__oip.controller.stop())

  // ── 5. an edit to a cargo part's look reaches the bodies the batch already draws ──────────────────
  // The batch draws each shape from visuals it keeps. An edit that leaves the colliders alone (a hot reload, a Part
  // Editor recolour) keeps the shape's key, and the kept visuals once went on drawing the part as it was.
  const bareColors = () =>
    page.evaluate(() => {
      const out = new Set()
      for (const b of window.__oip.view.session.factory.cargo.bodies.values()) {
        if (b.pkg?.id !== 'oip.drum') continue
        for (const s of b.slots) if (!s.tinted && s.item.visible) out.add(s.item.color.slice(0, 3).join(','))
      }
      return [...out]
    })
  const bareBefore = await bareColors()
  await page.evaluate(() => {
    const pkg = structuredClone(window.__oip.getPackage('oip.drum'))
    // the chimes carry no collider, so the drum's shape key stays what it was
    for (const l of pkg.geometry.links) if (l.name === 'chimeTop' || l.name === 'chimeBottom') l.color = [1, 0, 0]
    window.__oip.registerPackage(pkg)
  })
  await page
    .waitForFunction(
      () => {
        for (const b of window.__oip.view.session.factory.cargo.bodies.values()) {
          if (b.pkg?.id === 'oip.drum' && b.slots.some(s => !s.tinted && s.item.color.slice(0, 3).join(',') === '1,0,0')) return true
        }
        return false
      },
      null,
      { timeout: 8000 },
    )
    .catch(() => {})
  const bareAfter = await bareColors()
  b = await batches()
  check("an edit to a cargo part's look redraws its bodies", bareBefore.length > 0 && !bareBefore.includes('1,0,0') && bareAfter.includes('1,0,0'), `${bareBefore.join(' ')} -> ${bareAfter.join(' ')}`)
  check('and every drum is still drawn, none as a box', b.partRows >= 200 && b.boxRows === 0, JSON.stringify({ partRows: b.partRows, boxRows: b.boxRows, partShapes: b.partShapes }))
} catch (e) {
  failures++
  console.log(`FAIL  ${e instanceof Error ? e.message : e}`)
} finally {
  await browser.close()
  server.kill()
}
console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)
