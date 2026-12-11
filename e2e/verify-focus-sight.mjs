/* global console, process, window, localStorage, performance */
// Guard for how focusOn picks a view when it is given several directions and parts to keep in sight
// (render/viewport/viewSight.ts), and for the roof cap (shellFraming.ts). A walkthrough step and capture_view's iso
// with parts frame this way.
//
// The cases, each with its control:
//   1. a wall in front of the +z corners: the camera moves to a -z corner and reports nothing hidden. Control: with
//      no wall the first corner (+x+z) is kept.
//   2. walls on all four sides: no corner is clear, and the part comes back in `hidden` with its clear share.
//   3. a small part half sunk into the block it is mounted on is not hidden by that block (SIGHT_CONTACT). Control:
//      the same part with a block 0.3 m in front of it is hidden.
//   4. inside a building with its roof drawn the camera stays under the eave less the clearance. Control: with the
//      roof off the same frame goes above the eave.
//   5. the cost of the worst case: twelve parts from four corners on a 400-part scene. Printed, with a loose ceiling.
// Run: node e2e/verify-focus-sight.mjs [--headed]
import { chromium } from 'playwright'
import { startServer } from './_server.mjs'

const HEADED = process.argv.includes('--headed')
let failures = 0
const check = (n, ok, info = '') => { if (!ok) failures++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${info ? `  (${info})` : ''}`) }

// the four corners capture_view and a walkthrough step look from (render/api.ts ISO_CORNERS)
const CORNERS = [[1, 0.8, 1], [-1, 0.8, 1], [-1, 0.8, -1], [1, 0.8, -1]]
// building.ts: a 1-section-high building's eave is 12 m, and the camera stops 2 m under it (CEILING_CLEARANCE)
const EAVE = 12
const CEILING = EAVE - 2
// the worst case a frame tests (SIGHT_MAX_PARTS) and the ceiling for it on a 400-part scene
const MAX_PARTS = 12
const SIGHT_MS_CEILING = 150

async function launch() {
  for (const opts of [
    { channel: 'msedge', headless: !HEADED, args: ['--disable-features=CalculateNativeWinOcclusion'] },
    { headless: !HEADED },
  ]) {
    try {
      return await chromium.launch(opts)
    } catch {
      // that channel is not installed here; try the next one
    }
  }
  return null
}

async function main() {
  const browser = await launch()
  if (!browser) { console.log('SKIP: no chromium available'); return }
  const { url, vite } = await startServer()
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  await page.addInitScript(() => {
    try {
      localStorage.clear()
      localStorage.setItem('oip-web/tutorial-done', '1')
    } catch {
      // storage blocked: the tutorial may open, which the checks below do not depend on
    }
  })
  try {
    await page.goto(`${url}`)
    await page.waitForFunction(() => !!(window.__oip?.store && window.__oip.view && window.__oip.controller), { timeout: 30000 })

    // load boxes ({ id, at: [x,y,z], size: [l,h,w] }) and buildings, and wait until every part is drawn
    const load = async (boxes, buildings = []) => {
      const err = await page.evaluate(({ boxes, buildings }) => {
        const { store } = window.__oip
        const box = window.__oip.getPackage('oip.box')
        if (!box) return 'missing package oip.box'
        store.loadScene({
          parts: [
            ...buildings,
            ...boxes.map((b) => ({ id: b.id, type: 'part', packageId: box.id, position: b.at, rotationY: 0, params: { length: b.size[0], height: b.size[1], width: b.size[2] } })),
          ],
          packages: [box],
        })
        store.setState({ selectedIds: [] })
        return null
      }, { boxes, buildings })
      if (err) throw new Error(err)
      await page.waitForFunction(() => !window.__oip.assetsBusy?.(), { timeout: 30000 })
      await page.evaluate(() => window.__oip.view.whenPartsRevealed())
    }
    // frame `ids` at once; returns where the camera went and what focusOn reported of `see`
    const frame = (ids, opts) => page.evaluate(({ ids, opts }) => {
      const view = window.__oip.view
      const sight = view.focusOn(ids, { ...opts, instant: true })
      const p = view.cameraPose()
      return { sight, px: p.px, py: p.py, pz: p.pz, tx: p.tx, ty: p.ty, tz: p.tz }
    }, { ids, opts })
    const corner = (f) => `${f.px >= f.tx ? '+' : '-'}x${f.pz >= f.tz ? '+' : '-'}z`
    const hiddenOf = (f, id) => f.sight?.hidden.find((h) => h.id === id)

    // --- 1. a wall in front of the +z corners --------------------------------------
    // the walls stand 0.5 m off the part: the camera frames a part this small from 1.5 m (FOCUS_MIN_DISTANCE), and a
    // wall it stood inside would not block a ray that starts in it
    const target = { id: 'T', at: [0, 0.2, 0], size: [0.4, 0.4, 0.4] }
    await load([target])
    const open = await frame(['T'], { from: CORNERS, see: 'T' })
    check('control: with nothing in the way the first corner is kept', corner(open) === '+x+z', corner(open))
    check('control: nothing is reported hidden', open.sight !== null && open.sight.hidden.length === 0, JSON.stringify(open.sight))
    await load([target, { id: 'W', at: [0, 1, 0.5], size: [4, 2, 0.1] }])
    const walled = await frame(['T'], { from: CORNERS, see: 'T' })
    check('a wall in front of the +z corners moves the camera to a -z corner', walled.pz < walled.tz, corner(walled))
    check('from there the part is reported clear', walled.sight?.hidden.length === 0, JSON.stringify(walled.sight))
    const unasked = await frame(['T'], { from: CORNERS })
    check('control: without `see` the first corner is kept and nothing is reported', corner(unasked) === '+x+z' && unasked.sight === null, `${corner(unasked)} ${JSON.stringify(unasked.sight)}`)

    // --- 2. walls on all four sides -------------------------------------------------
    await load([
      target,
      { id: 'N', at: [0, 1, 0.5], size: [4, 2, 0.1] },
      { id: 'S', at: [0, 1, -0.5], size: [4, 2, 0.1] },
      { id: 'E', at: [0.5, 1, 0], size: [0.1, 2, 4] },
      { id: 'Wst', at: [-0.5, 1, 0], size: [0.1, 2, 4] },
    ])
    const boxed = await frame(['T'], { from: CORNERS, see: 'T' })
    const h = hiddenOf(boxed, 'T')
    check('walled in on every side, the part is reported hidden', h !== undefined && h.clear < 1, JSON.stringify(boxed.sight))

    // --- 3. what a part is mounted on does not hide it ------------------------------
    // S1, a 0.2 m cube (y 0.3 to 0.5, front face at z 0.35), has a 1 cm lip against its front up to y 0.42, as a sensor
    // has the edge of the conveyor frame it is bolted to. From the +x+z corner the rays to its two lower front test
    // points cross the lip about 8 cm before the point (inside SIGHT_CONTACT); every other ray meets the cube first.
    const mount = { id: 'M', at: [0, 0.21, 0.355], size: [0.8, 0.42, 0.01] }
    const sensor = { id: 'S1', at: [0, 0.4, 0.25], size: [0.2, 0.2, 0.2] }
    await load([mount, sensor])
    const mounted = await frame(['S1'], { from: [CORNERS[0]], see: 'S1' })
    check('the lip a part is mounted behind does not hide it', mounted.sight?.hidden.length === 0, JSON.stringify(mounted.sight))
    await load([mount, sensor, { id: 'G', at: [0, 0.4, 0.65], size: [0.8, 0.8, 0.05] }])
    const guarded = await frame(['S1'], { from: [CORNERS[0]], see: 'S1' })
    check('control: a block 0.3 m in front of it does hide it', hiddenOf(guarded, 'S1') !== undefined, JSON.stringify(guarded.sight))

    // --- 4. under the roof ----------------------------------------------------------
    const spread = [{ id: 'A', at: [-12, 0.2, -12], size: [0.4, 0.4, 0.4] }, { id: 'B', at: [12, 0.2, 12], size: [0.4, 0.4, 0.4] }]
    const building = (roofVisible) => ({ id: 'bld_1', type: 'building', position: [0, 0, 0], rotationY: 0, params: { lengthSections: 3, widthSections: 3, heightSections: 1, roofVisible } })
    await load(spread, [building(true)])
    const roofed = await frame(['A', 'B'], { from: CORNERS[0] })
    check('inside a roofed building the camera stays under the eave less the clearance', roofed.py <= CEILING + 0.05, `y ${roofed.py.toFixed(2)} m, ceiling ${CEILING} m`)
    await load(spread, [building(false)])
    const roofless = await frame(['A', 'B'], { from: CORNERS[0] })
    check('control: with the roof off the same frame goes above the eave', roofless.py > EAVE, `y ${roofless.py.toFixed(2)} m`)

    // --- 5. cost of the worst case --------------------------------------------------
    const grid = []
    for (let i = 0; i < 20; i++) for (let j = 0; j < 20; j++) grid.push({ id: `g${i}_${j}`, at: [i - 10, 0.2, j - 10], size: [0.4, 0.4, 0.4] })
    await load(grid)
    const ids = grid.slice(0, MAX_PARTS * 15).filter((_, k) => k % 15 === 0).map((b) => b.id)
    const ms = await page.evaluate(({ ids, from }) => {
      const view = window.__oip.view
      view.focusOn(ids, { instant: true, from, see: ids }) // warm
      const runs = []
      for (let k = 0; k < 5; k++) {
        const t0 = performance.now()
        view.focusOn(ids, { instant: true, from, see: ids })
        runs.push(performance.now() - t0)
      }
      runs.sort((a, b) => a - b)
      return runs[2]
    }, { ids, from: CORNERS })
    console.log(`INFO  ${ids.length} parts from ${CORNERS.length} corners on ${grid.length} parts: ${ms.toFixed(1)} ms (median of 5)`)
    check(`the worst case stays under ${SIGHT_MS_CEILING} ms`, ms < SIGHT_MS_CEILING, `${ms.toFixed(1)} ms`)

    console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`)
  } finally {
    await page.close().catch(() => {})
    await browser.close().catch(() => {})
    vite.kill()
  }
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((e) => { console.error(e); process.exit(1) })
