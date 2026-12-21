/* global console, process, window */
// The main pass includes reserved draws. Count after all assets settle and
// check both identical machines and differently sized copies.
// Run with --headed for WebGPU.
import { launchWebGpu } from './_webgpuBrowser.mjs'
import { chromium } from 'playwright'
import { startServer } from './_server.mjs'
import { sceneSettled, assetsLanded } from './_settle.mjs'

// ---- budgets -------------------------------------------------------------------------------
// Raise these deliberately, in the same commit as the thing that grew them, with the measurement.
// The demo uses 256 draws with metal finish parameters in the instance rows.
const BUDGET_DEMO_DRAWS = 288
// Exact copies share all their geometry, including moving links.
const BUDGET_MARGINAL_PER_COPY = 1
// A rack with a different span can add four distinct meshes.
const BUDGET_MARGINAL_VARIED = 4
// Report (never fail) when the demo sits this far under its ceiling - a budget nobody tightens
// stops being a budget.
const SLACK_WARN = 60

const { port: PORT, vite } = await startServer()
const EXTRA_Q = process.env.OIP_EXTRA_Q ? `&${process.env.OIP_EXTRA_Q}` : ''
let failures = 0
function check(name, ok, info = '') {
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? `  (${info})` : ''}`)
}

// Let asset work and staged reveals complete before counting the scene.
async function boot(page, url) {
  await page.goto(url)
  await sceneSettled(page)
  await pin(page)
  await settled(page)
}

/**
 * Pin the camera-dependent inputs to the count, or the budget is not a measurement. (The third is
 * the near-wall auto-hide, pinned by the `nowallhide` flag on the boot URL rather than here.)
 * `traverseVisible` skips hidden subtrees, and the building's roof auto-hides based on where the
 * camera is - so the same build reads differently at two window sizes (the headless 1280x800 run
 * and a headed 1500x950 one disagree by 45 without this). The mask gate pins the roof for the same
 * reason. Fixed camera too: per-object frustum culling would otherwise make the number depend on
 * framing.
 */
async function pin(page) {
  await page.evaluate(() => {
    const store = window.__oip.store
    const s = store.getState().scene
    if (s.parts.some((p) => p.type === 'building')) {
      store.loadScene({ ...s, parts: s.parts.map((p) => (p.type === 'building' ? { ...p, params: { ...p.params, roofVisible: false } } : p)) })
    }
    window.__oip.view.setCameraPose({ px:18, py:14, pz:18, tx:0, ty:0, tz:0 },{instant:true})
  })
  await assetsLanded(page)
}

async function settled(page) {
  await assetsLanded(page)
  await page.evaluate(async () => {
    const { view } = window.__oip
    await view.whenPartsRevealed()
    await new Promise(requestAnimationFrame)
  })
  await assetsLanded(page)
  return (await drawables(page)).total
}

async function drawables(page) {
  return page.evaluate(() => {
    const { sceneDraws } = window.__oip.view.getStats()
    if (!(sceneDraws > 0)) throw Error('Missing main pass draw count')
    return { total: sceneDraws }
  })
}

/** load N copies of one package, spaced out; returns the settled drawable count. With `varyKey`,
 *  every copy gets a different value for that number param, so the copies are the same part kind
 *  at different sizes - the axis that separates correct merging from merging things that differ. */
async function loadCopies(page, packageId, n, varyKey = null) {
  await page.evaluate(([pkgId, count, vary]) => {
    const { store, getPackage } = window.__oip
    const pkg = getPackage(pkgId)
    const params = {}
    for (const [k, s] of Object.entries(pkg?.params ?? {})) if (s && typeof s === 'object' && 'default' in s) params[k] = s.default
    store.loadScene({
      version: 4,
      parts: Array.from({ length: count }, (_, i) => ({
        id: `c${i}`, type: 'part', packageId: pkgId,
        position: [(i % 6) * 7 - 16, 0, Math.floor(i / 6) * 7], rotationY: 0, name: `${pkgId} ${i}`,
        params: vary ? { ...params, [vary]: +(params[vary] * (1 + i * 0.35)).toFixed(3) } : { ...params },
      })),
      packages: [],
    })
  }, [packageId, n, varyKey])
  await pin(page)
  return settled(page)
}

/** load N roller beds, each with a diffuse eye seated on its +Z guard (where its conveyorGuard mount snaps: lens
 *  0.02 proud of the bed edge, origin 0.037 behind it, 0.02 below the deck) and ranged to cross the bed, so its
 *  beam cuts both guards; returns the settled drawable count and how many guard holes the scene derived. */
async function loadEyedCopies(page, n) {
  await page.evaluate((count) => {
    const { store, getPackage } = window.__oip
    const defaults = (id) => {
      const params = {}
      for (const [k, s] of Object.entries(getPackage(id)?.params ?? {})) if (s && typeof s === 'object' && 'default' in s) params[k] = s.default
      return params
    }
    const bed = defaults('oip.roller-conveyor'), eye = defaults('oip.diffuse-sensor')
    const hw = bed.width / 2
    const parts = []
    for (let i = 0; i < count; i++) {
      const x = (i % 6) * 7 - 16, z = Math.floor(i / 6) * 7
      parts.push({ id: `b${i}`, type: 'part', packageId: 'oip.roller-conveyor', position: [x, 0, z], rotationY: 0, name: `bed ${i}`, params: { ...bed } })
      parts.push({ id: `e${i}`, type: 'part', packageId: 'oip.diffuse-sensor', position: [x, -0.02, z + hw + 0.057], rotationY: Math.PI, name: `eye ${i}`, params: { ...eye, maxRange: bed.width + 0.04 } })
    }
    store.loadScene({ version: 4, parts, packages: [] })
  }, n)
  await pin(page)
  const draws = await settled(page)
  const holes = await page.evaluate(() => {
    const cut = new Set()
    for (const { owner, batch } of window.__oip.view.session.table.visible()) {
      if (!/^b[0-9]+$/.test(owner.partId) || !/^guard[LR]$/.test(owner.link)) continue
      // A perforated insert has a ring of vertices inside all four panel edges.
      const { min, max, vertices } = batch.mesh
      const ring = new Set()
      for (let i = 0; i < vertices.length; i += 11) {
        const x = vertices[i], y = vertices[i + 1]
        if (x > min[0] && x < max[0] && y > min[1] && y < max[1]) ring.add(x + ',' + y)
      }
      if (ring.size >= 16) cut.add(owner.partId + '/' + owner.link)
    }
    return cut.size
  })
  return { draws, holes }
}

async function main() {
  // headless is the CI arm (no adapter -> WebGL). `--headed` runs the shipping WebGPU config for
  // a local A/B; the count is scene-graph, so the two agree once the camera/roof are pinned.
  const headed = process.argv.includes('--headed')
  const browser = headed ? await launchWebGpu() : await chromium.launch()
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  await page.addInitScript(() => { try { localStorage.setItem('oip-web/tutorial-done', '1') } catch { /* */ } })
  try {
    // ---- 1. the shipped reference scene ----
    // `nowallhide` pins the shell's perimeter walls on. The near-wall auto-hide drops the runs the
    // camera is behind (wallAutoHide.ts) and pin()'s camera sits 8 m outside the demo shell's +Z
    // wall, so without this the budget would quietly measure a scene with a wall run missing and
    // stop guarding whatever that run costs.
    await boot(page, `http://localhost:${PORT}/app/?scene=demo&hook&nowallhide${EXTRA_Q}`)
    const demo = await drawables(page)
    const parts = await page.evaluate(() => window.__oip.store.getState().scene.parts.length)
    const backend = await page.evaluate(() => window.__oip.view.getStats().backend)
    console.log(`backend: ${backend}`)
    console.log(`\ndemo scene: ${demo.total} main pass draws over ${parts} parts`)
    check(`demo scene within its draw budget`, demo.total <= BUDGET_DEMO_DRAWS, `${demo.total} / ${BUDGET_DEMO_DRAWS}`)
    if (demo.total <= BUDGET_DEMO_DRAWS - SLACK_WARN) {
      console.log(`  NOTE  ${BUDGET_DEMO_DRAWS - demo.total} under budget - tighten BUDGET_DEMO_DRAWS in this file`)
    }

    // ---- 2. the scaling invariant, per part kind ----
    // A rack/platform is repeated structure (should merge to ~nothing extra); a roller conveyor is
    // the instanced-bank case; a push-button is the GLB-dressing case. All three must be flat.
    console.log('\nmarginal drawables per extra copy (identical parts must merge):')
    for (const pkgId of ['oip.rack', 'oip.platform', 'oip.roller-conveyor', 'oip.push-button']) {
      const has = await page.evaluate((id) => !!window.__oip.getPackage(id), pkgId)
      if (!has) { console.log(`  SKIP ${pkgId} - not registered`); continue }
      const base = await loadCopies(page, pkgId, 2)
      const many = await loadCopies(page, pkgId, 6)
      const marginal = (many - base) / 4
      console.log(`  ${pkgId.padEnd(24)} 2 copies=${String(base).padStart(4)}   6 copies=${String(many).padStart(4)}   marginal=${marginal.toFixed(2)}/copy`)
      check(`${pkgId}: duplicating it stays flat`, marginal <= BUDGET_MARGINAL_PER_COPY, `${marginal.toFixed(2)} drawables per extra copy, budget ${BUDGET_MARGINAL_PER_COPY}`)
    }

    // ---- 3. the variety axis ----
    // Same parts, one size param different on every copy. The invariant is not flatness - a size
    // change is a real geometry change - but that a part's size-independent hardware keeps merging
    // across the variants, so the cost stays bounded instead of scaling with everything the part
    // draws. Only parts with a numeric size param take part; a push-button has none.
    console.log('\nmarginal drawables per extra copy at a DIFFERENT size (only size-dependent meshes may split):')
    for (const [pkgId, varyKey] of [['oip.rack', 'length'], ['oip.platform', 'length'], ['oip.roller-conveyor', 'length']]) {
      const has = await page.evaluate((id) => !!window.__oip.getPackage(id), pkgId)
      if (!has) { console.log(`  SKIP ${pkgId} - not registered`); continue }
      const base = await loadCopies(page, pkgId, 2, varyKey)
      const many = await loadCopies(page, pkgId, 6, varyKey)
      const marginal = (many - base) / 4
      console.log(`  ${pkgId.padEnd(24)} 2 copies=${String(base).padStart(4)}   6 copies=${String(many).padStart(4)}   marginal=${marginal.toFixed(2)}/copy  (varying ${varyKey})`)
      check(`${pkgId}: varying ${varyKey} stays bounded`, marginal <= BUDGET_MARGINAL_VARIED, `${marginal.toFixed(2)} drawables per extra varied copy, budget ${BUDGET_MARGINAL_VARIED}`)
    }

    // ---- 4. a conveyor with an eye on it ----
    // A sensor's beam cuts a hole in each guard it crosses (core/guards/guardHoles.ts): the guard splits around it and a
    // holed panel fills the gap. Sections 2-3 duplicate bare conveyors, so they cannot see what a hole costs; on
    // the roller rig, unpooled split pieces and panels cost 2 draws per hole.
    // Holes must add no draws per copy: a bed-plus-eye pair may cost no more than a bed and an eye apart.
    console.log('\nmarginal drawables per extra roller bed WITH an eye cutting both its guards (holes must be free):')
    {
      const bed = (await loadCopies(page, 'oip.roller-conveyor', 6)) - (await loadCopies(page, 'oip.roller-conveyor', 2))
      const eye = (await loadCopies(page, 'oip.diffuse-sensor', 6)) - (await loadCopies(page, 'oip.diffuse-sensor', 2))
      const base = await loadEyedCopies(page, 2)
      const many = await loadEyedCopies(page, 6)
      const apart = (bed + eye) / 4
      const marginal = (many.draws - base.draws) / 4
      console.log(`  bed+eye                  2 pairs=${String(base.draws).padStart(4)}   6 pairs=${String(many.draws).padStart(4)}   marginal=${marginal.toFixed(2)}/pair  (bed + eye apart: ${apart.toFixed(2)})  holes ${many.holes}`)
      check('the eyes cut their holes (2 per pair; else this check proves nothing)', many.holes === 12, `${many.holes} holes for 6 pairs`)
      check('a hole costs no draw per copy', marginal <= apart, `${marginal.toFixed(2)} per pair vs ${apart.toFixed(2)} for a bed and an eye apart`)
    }
  } finally {
    await browser.close()
    vite.kill('SIGTERM')
  }
  console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILED`}`)
  process.exit(failures ? 1 : 0)
}

main().catch((err) => { console.error('verify crashed:', err); process.exit(2) })
