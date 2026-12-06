/* global console, process, window */
// A drawn belt's fabric scrolls at the belt's speed, whatever the length of the deck it is drawn on.
//
// Every finish that samples uv tiles per metre of surface, and the belt's scroll advances its texture offset by
// the speed over one BELT_TEX_PERIOD, so the geometry has to bake u in metres (core/geometry/meshDescription.ts;
// the straight belt's own bed bakes the same metres by hand). The loft normalized u to 0..1 over the whole path
// instead, which stretched the weave by the path length AND scrolled it that many times too fast: a 15 m spiral
// ran its fabric at 15x its own belt speed, which is what you see rather than measure.
//
// Two decks of the same package, one 2 m and one 12 m, both commanded 0.8 m/s. It reads each one's own fabric
// offset over a known stretch of sim time and asserts:
//   1. the short deck's fabric moves at the commanded speed,
//   2. so does the long one, and
//   3. the two rates match, which is the length-independence the normalized u broke (it would read 6x apart).
//   Run: node e2e/verify-belt-scroll-rate.mjs [--headed]
import { chromium } from 'playwright'
import { startServer } from './_server.mjs'

const HEADED = process.argv.includes('--headed')
const SPEED = 0.8
const PERIOD = 1.0 // render/parts/common.ts BELT_TEX_PERIOD
const TOL = 0.1 // m/s
let failures = 0
const check = (n, ok, info = '') => { if (!ok) failures++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${info ? `  (${info})` : ''}`) }

async function launch() {
  for (const opts of [
    { channel: 'msedge', headless: !HEADED, args: ['--disable-features=CalculateNativeWinOcclusion'] },
    { headless: !HEADED },
  ]) { try { return await chromium.launch(opts) } catch {} }
  return null
}

async function main() {
  const browser = await launch()
  if (!browser) { console.log('SKIP: no chromium available'); return }
  const { url, vite } = await startServer()
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  await page.addInitScript(() => { try { localStorage.clear(); localStorage.setItem('oip-web/tutorial-done', '1') } catch {} })
  const errors = []
  const benign = (s) => /GLTFLoader: Couldn't load texture|WebGPU/.test(s)
  page.on('pageerror', (e) => !benign(String(e)) && errors.push(String(e)))
  page.on('console', (m) => { if (m.type() === 'error' && !benign(m.text())) errors.push(m.text()) })
  try {
    await page.goto(url)
    await page.waitForFunction(() => !!(window.__oip?.store && window.__oip.view && window.__oip.controller), { timeout: 30000 })
    await page.waitForTimeout(1000)

    const loaded = await page.evaluate((SPEED) => {
      const { store } = window.__oip
      const behavior = [
        'definePart({',
        '  geometry(g, p) {',
        '    var hw = p.width / 2',
        '    var path = g.sweptPath(p.rows)',
        '    if (path.length < 2) return g.box([0.1, 0.1, 0.1], [0, 0, 0])',
        '    return [{ desc: g.sweep([[-0.08, -hw], [-0.08, hw], [0, hw], [0, -hw]], path, { caps: true }), finish: "belt" }]',
        '  },',
        '  step(ctx) { ctx.setSurfaceSpeed(ctx.params.speed) },',
        '})',
      ].join('\n')
      const pkg = {
        format: 6,
        id: 'test.scroll-deck',
        name: 'scroll deck',
        conveyor: { bed: 'sweep', surface: 'belt', speedParam: 'speed' },
        params: {
          rows: { type: 'numberList', arity: 4, default: [[2, 0, 0, 0]], handle: { kind: 'sweep', widthParam: 'width' } },
          width: { type: 'number', default: 0.8, min: 0.2, max: 2 },
          speed: { type: 'number', default: SPEED, min: -4, max: 4 },
        },
        behavior,
        geometry: { kind: 'drawn', bounds: { length: 12, width: 1, top: 0.1 }, conveys: true },
      }
      const deck = (id, len, z) => ({
        id, type: 'part', packageId: pkg.id, position: [0, 0.9, z], rotationY: 0,
        params: { rows: [[len, 0, 0, 0]], width: 0.8, speed: SPEED },
      })
      store.loadScene({ parts: [deck('short', 2, 0), deck('long', 12, 3)], packages: [pkg] })
      store.setState({ selectedIds: [] })
      return { ok: true }
    }, SPEED)
    check('scene loaded (a 2 m deck and a 12 m deck, same package, same speed)', !loaded.error, loaded.error || '')
    if (loaded.error) return

    await page.evaluate(() => window.__oip.controller.run())
    await page.waitForFunction(() => (window.__oip?.controller?.lastFrame?.simTime ?? 0) > 0.2, { timeout: 15000 })

    // Each part's own fabric. The view keeps a visual per part id (view.entries, viewport/viewTypes.ts Entry),
    // and a drawn belt's material is that part's own, scrolled in place by its texture offset every running
    // frame (render/parts/sdk/functionMesh.ts). Also read the u the geometry baked, which is the half of this
    // the renderer cannot get wrong: u spans the deck's own length in metres, so one constant repeat tiles
    // every deck at the same density.
    const sample = () => page.evaluate(() => {
      const { view, controller } = window.__oip
      const out = { t: controller.lastFrame?.simTime ?? 0, off: {}, repeat: {}, uMax: {} }
      for (const [id, entry] of view.entries) {
        entry.visual?.object?.traverse?.((m) => {
          const mat = m.material
          for (const mm of Array.isArray(mat) ? mat : [mat]) {
            // the documented seam: the weave textures are app-wide singletons, so a belt's live tiling and
            // scroll live on its own material, not on a texture (render/parts/common.ts createBeltSurface)
            const uvt = mm?.userData?.beltUv
            if (uvt && out.off[id] === undefined) {
              out.off[id] = uvt.offset.x
              out.repeat[id] = uvt.repeat.x
            }
          }
          const uv = m.geometry?.attributes?.uv
          if (uv) {
            let u = out.uMax[id] ?? 0
            for (let i = 0; i < uv.count; i++) u = Math.max(u, uv.getX(i))
            out.uMax[id] = u
          }
        })
      }
      return out
    })

    const a = await sample()
    check('both decks have a fabric with a texture offset to read',
      a.off.short !== undefined && a.off.long !== undefined, `read ${JSON.stringify(a.off)}`)
    // The geometry's own half of it: u is metres, so one constant repeat tiles both decks at one density.
    // Under a u normalized to 0..1 both of these read 1, and the long deck's weave was stretched 12x.
    check("the 2 m deck's u spans its own 2 m", Math.abs((a.uMax.short ?? 0) - 2) < 0.05, `u max ${a.uMax.short}`)
    check("the 12 m deck's u spans its own 12 m", Math.abs((a.uMax.long ?? 0) - 12) < 0.05, `u max ${a.uMax.long}`)
    check('and the fabric tiles once per period, the same on both', a.repeat.short === a.repeat.long && Math.abs((a.repeat.short ?? 0) - 1 / PERIOD) < 1e-9,
      `repeat.x ${a.repeat.short} and ${a.repeat.long}, one per ${PERIOD} m`)
    if (a.off.short === undefined || a.off.long === undefined) return
    await page.waitForTimeout(600)
    const b = await sample()
    const dt = b.t - a.t
    check('the sim clock advanced between the two samples', dt > 0.05, `${dt.toFixed(3)} s`)

    // the offset walks backwards at speed/PERIOD and wraps at -1, so unwrap the step into (-1, 0]
    const rateOf = (id) => {
      let d = b.off[id] - a.off[id]
      while (d > 0) d -= 1
      while (d <= -1) d += 1
      return (-d / dt) * PERIOD
    }
    const short = rateOf('short')
    const long = rateOf('long')
    for (const [id, r, len] of [['short', short, 2], ['long', long, 12]]) {
      check(`the ${len} m deck's fabric moves at the commanded speed`, Math.abs(r - SPEED) < TOL,
        `${r.toFixed(3)} m/s against a commanded ${SPEED}`)
    }
    check('and the two agree, so the rate does not ride on the deck length',
      Math.abs(short - long) < TOL, `${short.toFixed(3)} vs ${long.toFixed(3)} m/s, decks of 2 m and 12 m`)

    check('no console / page errors', errors.length === 0, errors.slice(0, 2).join(' | '))
  } finally {
    await browser.close()
    await vite?.close?.()
  }
  console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((e) => { console.error(e); process.exit(1) })
