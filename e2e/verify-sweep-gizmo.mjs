/* global console, process, window */
// A swept deck is reshaped by its dots, in the real editor.
//
// The `sweep` handle was a marker for the bed to read: the rows were typed into the Inspector, four columns at a
// time, which is what stood between someone and a spiral. core/conveyor/sweepGizmo.ts puts a dot on the
// centreline at each row's end for its extent, one standing beside it for its rise, and one on the outer edge
// for the deck width. Unit tests pin that arithmetic (sweepGizmo.test.ts); only the browser can show that the
// dots are where the pointer finds them, that a press on one picks THAT dot, and that dragging it writes the row
// it belongs to.
//
// The deck is two rows: 2 m straight, then a quarter turn climbing 0.5 m. It asserts, for each of the four
// drags, that the pick found the right dot and that the drag moved the value the dot names:
//   1. the width dot widens the deck and leaves its rows alone,
//   2. the straight row's extent dot lengthens row 0 and leaves row 1 alone,
//   3. the curved row's extent dot turns row 1 further and leaves row 0 alone,
//   4. the curved row's rise dot lifts row 1.
// Each is its own check, so a sign error in one dot cannot hide behind another working.
//   Run: node e2e/verify-sweep-gizmo.mjs [--headed]
import { chromium } from 'playwright'
import { startServer } from './_server.mjs'

const HEADED = process.argv.includes('--headed')
const WIDTH = 0.8
const ROWS = [[2, 0, 0, 0], [90, 1, 0.5, 0]]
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
  const page = await browser.newPage({ viewport: { width: 1600, height: 950 } })
  await page.addInitScript(() => { try { localStorage.clear(); localStorage.setItem('oip-web/tutorial-done', '1') } catch {} })
  const errors = []
  const benign = (s) => /GLTFLoader: Couldn't load texture|WebGPU/.test(s)
  page.on('pageerror', (e) => !benign(String(e)) && errors.push(String(e)))
  page.on('console', (m) => { if (m.type() === 'error' && !benign(m.text())) errors.push(m.text()) })
  try {
    await page.goto(url)
    await page.waitForFunction(() => !!(window.__oip?.store && window.__oip.view && window.__oip.controller), { timeout: 30000 })
    await page.waitForTimeout(1000)

    const loaded = await page.evaluate(({ WIDTH, ROWS }) => {
      const { store } = window.__oip
      const behavior = [
        'definePart({',
        '  geometry(g, p) {',
        `    var hw = ${WIDTH / 2}`,
        '    var path = g.sweptPath(p.rows)',
        '    if (path.length < 2) return g.box([0.1, 0.1, 0.1], [0, 0, 0])',
        '    return g.sweep([[-0.08, -hw], [-0.08, hw], [0, hw], [0, -hw]], path, { caps: true })',
        '  },',
        '  step(ctx) { ctx.setSurfaceSpeed(ctx.params.speed) },',
        '})',
      ].join('\n')
      const pkg = {
        format: 6,
        id: 'test.sweep-gizmo',
        name: 'sweep gizmo deck',
        conveyor: { bed: 'sweep', surface: 'belt', speedParam: 'speed' },
        params: {
          rows: { type: 'numberList', arity: 4, default: ROWS, handle: { kind: 'sweep', widthParam: 'width' } },
          width: { type: 'number', default: WIDTH, min: 0.2, max: 2 },
          speed: { type: 'number', default: 0.5, min: -4, max: 4 },
        },
        behavior,
        geometry: { kind: 'drawn', bounds: { length: 4, width: 4, top: 1 }, conveys: true },
      }
      store.loadScene({
        parts: [{ id: 'deck', type: 'part', packageId: pkg.id, position: [0, 0, 0], rotationY: 0, params: { rows: ROWS, width: WIDTH, speed: 0.5 } }],
        packages: [pkg],
      })
      store.select('deck')
      return { ok: true }
    }, { WIDTH, ROWS })
    check('scene loaded and the deck is selected', !loaded.error, loaded.error || '')
    if (loaded.error) return

    // A camera high enough that both plan axes read on screen (the extent and width dots drag across the deck
    // plane) and tilted enough that the vertical line the rise dot drags is not end-on (handles.ts LINE_END_ON).
    await page.evaluate(() => {
      window.__oip.view.setCameraPose({ px: 1.2, py: 4.2, pz: 4.4, tx: 1.4, ty: 0.25, tz: -0.5 })
    })
    await page.waitForTimeout(800)

    const pickAt = (x, y) => page.evaluate(([x, y]) => JSON.stringify(window.__oip.view.pickResizeHandle(x, y) ?? null), [x, y])
    const rowsNow = () => page.evaluate(() => {
      const p = window.__oip.store.getState().scene.parts.find((q) => q.id === 'deck')
      return { rows: p.params.rows.map((r) => [...r]), width: p.params.width, pos: [...p.position] }
    })
    // Where each dot is, found the way a pointer finds it: sweep the viewport through the editor's own pick and
    // keep the middle of each dot's hits. Nothing here is told where the dots ought to be, so a dot the pick
    // cannot reach reads as missing rather than as a drag that did nothing.
    const dotMap = () => page.evaluate(() => {
      const v = window.__oip.view
      const hits = new Map()
      for (let y = 0; y < window.innerHeight; y += 6) {
        for (let x = 0; x < window.innerWidth; x += 6) {
          const h = v.pickResizeHandle(x, y)
          if (!h || !('sweep' in h)) continue
          const k = h.sweep === 'width' ? 'width' : `${h.sweep}:${h.row}`
          const e = hits.get(k) ?? { x: 0, y: 0, n: 0 }
          e.x += x
          e.y += y
          e.n++
          hits.set(k, e)
        }
      }
      const out = {}
      for (const [k, e] of hits) out[k] = { x: e.x / e.n, y: e.y / e.n, hits: e.n }
      return out
    })
    const keyOf = (handle) => (handle.sweep === 'width' ? 'width' : `${handle.sweep}:${handle.row}`)
    async function findDot(handle) {
      const map = await dotMap()
      const at = map[keyOf(handle)]
      if (!at) return null
      // the sweep's middle can land between two dots; confirm the pick there reports this one
      const h = JSON.parse(await pickAt(at.x, at.y))
      return h && h.sweep === handle.sweep && (handle.sweep === 'width' || h.row === handle.row) ? at : null
    }

    // a screen direction for one metre of a world axis at the deck, so a drag pushes the way it means to
    const screenDir = (ax) => page.evaluate((ax) => {
      const { view } = window.__oip
      const a = view.worldToScreen(1.5, 0.3, -0.5)
      const b = view.worldToScreen(1.5 + (ax === 'x' ? 1 : 0), 0.3 + (ax === 'y' ? 1 : 0), -0.5 + (ax === 'z' ? 1 : 0))
      const dx = b.x - a.x, dy = b.y - a.y, l = Math.hypot(dx, dy) || 1
      return { x: dx / l, y: dy / l }
    }, ax)

    async function drag(handle, delta, label) {
      const from = await findDot(handle)
      if (!from) { check(`${label}: the pointer finds the dot`, false, 'pickResizeHandle never reported it near its projection'); return false }
      check(`${label}: the pointer finds the dot`, true, `at ${Math.round(from.x)},${Math.round(from.y)}`)
      await page.mouse.move(from.x, from.y)
      await page.mouse.down()
      await page.mouse.move(from.x + delta.x / 2, from.y + delta.y / 2, { steps: 6 })
      await page.mouse.move(from.x + delta.x, from.y + delta.y, { steps: 6 })
      await page.mouse.up()
      await page.waitForTimeout(250)
      return true
    }

    // A dot press must reach the dot: the transform gizmo is picked first (controller/pointer.ts), so a dot
    // under one of its arms would be dragged as a move. Any drag that shifts the deck is reported as such,
    // since resizeSweepRow writes params and never a position.
    const moved = (a, b) => Math.hypot(b.pos[0] - a.pos[0], b.pos[1] - a.pos[1], b.pos[2] - a.pos[2])

    const dirX = await screenDir('x')
    const dirZ = await screenDir('z')
    const dirY = await screenDir('y')

    // 1) the width dot, pushed off the outer edge. It sits halfway along the whole deck, which on the deck as
    // declared is the straight row, so the deck's own +Z is across it. This goes first, while where the dot
    // stands is known: the extent drags below move it.
    let before = await rowsNow()
    if (await drag({ sweep: 'width', row: 0 }, { x: dirZ.x * 40, y: dirZ.y * 40 }, 'width out')) {
      const after = await rowsNow()
      // short of the param's own 2 m ceiling, so this reads the pointer rather than the clamp
      check('width: the deck widens, by what the pointer asked for', after.width > before.width + 0.05 && after.width < 1.9,
        `${before.width} -> ${after.width} m`)
      check('width: the rows are left alone', JSON.stringify(after.rows) === JSON.stringify(before.rows),
        `${JSON.stringify(before.rows)} -> ${JSON.stringify(after.rows)}`)
      check('width: the deck did not move', moved(before, after) < 1e-6, `moved ${moved(before, after).toFixed(3)} m`)
      // and back: the dot follows the pointer both ways, rather than growing on any drag
      if (await drag({ sweep: 'width', row: 0 }, { x: -dirZ.x * 40, y: -dirZ.y * 40 }, 'width back')) {
        const back = await rowsNow()
        check('width: pushed back, it narrows to where it started', Math.abs(back.width - before.width) < 0.08,
          `${after.width} -> ${back.width} m, started at ${before.width}`)
      }
    }

    // 2) the straight row's extent dot, pushed along +X (the row's own heading)
    before = await rowsNow()
    if (await drag({ sweep: 'extent', row: 0 }, { x: dirX.x * 120, y: dirX.y * 120 }, 'row 0 extent')) {
      const after = await rowsNow()
      check('row 0 extent: the straight row grows in metres', after.rows[0][0] > before.rows[0][0] + 0.2,
        `${before.rows[0][0]} -> ${after.rows[0][0]}`)
      check('row 0 extent: the curved row is left alone', Math.abs(after.rows[1][0] - before.rows[1][0]) < 1e-6,
        `${before.rows[1][0]} -> ${after.rows[1][0]}`)
      check('row 0 extent: the deck did not move', moved(before, after) < 1e-6, `moved ${moved(before, after).toFixed(3)} m`)
    }

    // 3) the curved row's extent dot, pushed on round the turn. The turn runs +X toward -Z, so at its end the
    // deck heads -Z: push that way and the row turns further.
    before = await rowsNow()
    if (await drag({ sweep: 'extent', row: 1 }, { x: -dirZ.x * 110, y: -dirZ.y * 110 }, 'row 1 extent')) {
      const after = await rowsNow()
      check('row 1 extent: the curved row turns further, in degrees', after.rows[1][0] > before.rows[1][0] + 5,
        `${before.rows[1][0]} -> ${after.rows[1][0]} deg`)
      check('row 1 extent: the straight row is left alone', Math.abs(after.rows[0][0] - before.rows[0][0]) < 1e-6,
        `${before.rows[0][0]} -> ${after.rows[0][0]}`)
    }

    // 4) the curved row's rise dot, dragged up its vertical line
    before = await rowsNow()
    if (await drag({ sweep: 'rise', row: 1 }, { x: dirY.x * 100, y: dirY.y * 100 }, 'row 1 rise')) {
      const after = await rowsNow()
      check('row 1 rise: the row climbs higher', after.rows[1][2] > before.rows[1][2] + 0.1,
        `${before.rows[1][2]} -> ${after.rows[1][2]} m`)
    }


    // The deck the four drags left still resolves: its dots only exist while the rows parse and the bed builds
    // (core sweepGizmoOf), so finding both rows' pairs again is the proof that no drag wrote a table the bed
    // then refused.
    const map = await dotMap()
    const final = await rowsNow()
    check('the deck the drags left still has every dot, so its rows still build',
      ['extent:0', 'rise:0', 'extent:1', 'rise:1', 'width'].every((k) => map[k]),
      `found ${Object.keys(map).sort().join(',') || 'none'}; rows ${JSON.stringify(final.rows)}`)

    check('no console / page errors', errors.length === 0, errors.slice(0, 2).join(' | '))
  } finally {
    await browser.close()
    await vite?.close?.()
  }
  console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((e) => { console.error(e); process.exit(1) })
