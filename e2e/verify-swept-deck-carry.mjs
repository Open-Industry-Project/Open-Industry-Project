/* global console, process, window */
// A swept conveying deck (core/conveyor/sweepPath.ts) carries cargo in the real engine.
//
// A swept deck is declared as rows of one curvature and one pitch, so a spiral is one row, and the host turns it
// into arc facets that both turn and climb (vendor/jolt-physics-src patch 0009: an arc facet adds its stored
// linear velocity to its turn). Unit tests pin the geometry and the drive; only cargo in the browser worker's
// SIMD build can show that a box rides up a spiral. This authors a swept part the way a user would (a `sweep`
// handle on its rows param, the deck lofted along `g.sweptPath` so the mesh and the collision come from one
// centreline) and asserts:
//   1. a stopped spiral holds its cargo (the climb is the facet's, not gravity getting a free ride),
//   2. a running one carries the box up at about the climbing share of the commanded belt speed,
//   3. the box stays on the deck rather than being thrown off the outside of the turn,
//   4. a straight row carries the box along its own direction and up its own slope, not the part's forward.
//   Run: node e2e/verify-swept-deck-carry.mjs [--headed]
import { chromium } from 'playwright'
import { startServer } from './_server.mjs'

const HEADED = process.argv.includes('--headed')
const SPEED = 1.2 // commanded belt speed (m/s) along the deck
const RADIUS = 0.8 // spiral centreline radius (m)
const TURNS = 3
const RISE = 3 // m over the three turns
const WIDTH = 0.7
const RAMP_GRADE = 0.25
const GRADE = RISE / (TURNS * Math.PI * 2 * RADIUS)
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
    await page.goto(`${url}`)
    await page.waitForFunction(() => !!(window.__oip?.store && window.__oip.view && window.__oip.controller), { timeout: 30000 })
    await page.waitForTimeout(1000)

    const loaded = await page.evaluate(({ RADIUS, TURNS, RISE, WIDTH, RAMP_GRADE }) => {
      const { store } = window.__oip
      const box = window.__oip.getPackage('oip.box')
      if (!box) return { error: 'missing package: oip.box' }

      // A swept deck as a part author writes one. geometry() lofts the deck along g.sweptPath(rows), the host's
      // own centreline, so the drawn deck and the collision facets cannot drift. step() commands only a belt
      // speed: the host works out each row's turn rate and climb from its radius and pitch.
      const behavior = [
        'definePart({',
        '  geometry(g, p) {',
        '    var hw = (typeof p.width === "number" ? p.width : 0.7) / 2',
        '    var path = g.sweptPath(p.rows)',
        '    if (path.length < 2) return g.box([0.1, 0.1, 0.1], [0, 0, 0])',
        '    var section = [[-0.08, -hw], [-0.08, hw], [0, hw], [0, -hw]]',
        '    return g.sweep(section, path, { caps: true })',
        '  },',
        '  step(ctx) { ctx.setSurfaceSpeed(ctx.params.speed) },',
        '})',
      ].join('\n')
      // the spiral is one row; the ramp is a quarter turn into a long straight climb, so its straight row runs
      // local -Z and not the part's forward. A curved row declares degrees of turn, a straight one metres.
      const spiralRows = [[TURNS * 360, RADIUS, RISE, 0]]
      const rampRows = [[90, 1, 0, 0], [6, 0, 6 * RAMP_GRADE, 0]]
      const pkg = {
        format: 6,
        id: 'test.swept-deck',
        name: 'Swept Deck',
        conveyor: { bed: 'sweep', surface: 'belt', speedParam: 'speed', frictionParam: 'friction' },
        params: {
          // [extent, radius, rise, bank]; extent is degrees of turn on a curved row, metres on a straight one
          rows: { type: 'numberList', arity: 4, default: spiralRows, handle: { kind: 'sweep', widthParam: 'width' } },
          width: { type: 'number', default: WIDTH },
          speed: { type: 'number', default: 0, min: -3, max: 3 },
          friction: { type: 'number', default: 0.9 },
        },
        behavior,
        geometry: { kind: 'drawn', bounds: { length: 2 * (RADIUS + WIDTH), width: 2 * (RADIUS + WIDTH), top: RISE }, conveys: true },
      }
      const deck = (id, pos, rows) => ({ id, type: 'part', packageId: pkg.id, position: pos, rotationY: 0, params: { rows, width: WIDTH, speed: 0, friction: 0.9 } })
      const mkBox = (id, pos) => ({ id, type: 'part', packageId: box.id, position: pos, rotationY: 0, params: { color: '#00ff00', length: 0.4, height: 0.4, width: 0.4 } })
      store.loadScene({
        parts: [
          deck('spiral', [0, 1, 0], spiralRows),
          deck('ramp', [8, 1, 0], rampRows),
          // a quarter turn into the spiral the deck is at local (0.8, -0.8), a quarter of a turn's rise up (0.25 m)
          mkBox('boxSpiral', [0.8, 1.5, -0.8]),
          // half a metre into the ramp's straight row, which starts at local (1, -1) heading -Z
          mkBox('boxRamp', [9, 1.4, -1.5]),
        ],
        packages: [pkg, box],
      })
      store.setState({ selectedIds: [] })
      return { ok: true }
    }, { RADIUS, TURNS, RISE, WIDTH, RAMP_GRADE })
    check('scene loaded (an authored swept part + boxes)', !loaded.error, loaded.error || '')
    if (loaded.error) return

    await page.evaluate(() => window.__oip.controller.run())
    await page.waitForFunction(() => (window.__oip.controller.lastFrame?.simTime ?? 0) > 0, { timeout: 15000 })

    const sample = () => page.evaluate(() => {
      const f = window.__oip.controller.lastFrame
      const out = { t: f.simTime, pos: {} }
      for (let j = 0; j < f.count; j++) {
        const pid = f.partIds[j]
        if (pid) out.pos[pid] = [f.positions[j * 3], f.positions[j * 3 + 1], f.positions[j * 3 + 2]]
      }
      return out
    })

    // settle onto the stopped decks
    await page.waitForTimeout(1500)
    const h0 = await sample()
    check('both boxes have live bodies', !!(h0.pos.boxSpiral && h0.pos.boxRamp), `bodies=${Object.keys(h0.pos).join(',') || 'none'}`)
    if (!h0.pos.boxSpiral || !h0.pos.boxRamp) return
    // the deck is a screw tilted about 11 degrees here, and the ramp a quarter of its own: both must hold
    await page.waitForTimeout(800)
    const h1 = await sample()
    const creep = (id) => Math.hypot(...[0, 1, 2].map((i) => h1.pos[id][i] - h0.pos[id][i]))
    check('a stopped swept deck holds its cargo (static friction on the screw)', creep('boxSpiral') < 0.05 && creep('boxRamp') < 0.05,
      `spiral ${creep('boxSpiral').toFixed(4)} m, ramp ${creep('boxRamp').toFixed(4)} m in 0.8 s`)

    // run both decks live (an ordinary running-scene param update) - carry starts here
    await page.evaluate((SPEED) => {
      const { store } = window.__oip
      const s = store.getState().scene
      const parts = s.parts.map((p) => (p.packageId === 'test.swept-deck' ? { ...p, params: { ...p.params, speed: SPEED } } : p))
      store.commit('start decks', { ...s, parts })
    }, SPEED)

    const start = await sample()
    await page.waitForTimeout(3000)
    const end = await sample()
    const dt = Math.max(end.t - start.t, 0.001)

    // the belt speed is spent along the ramp, so the climb is its vertical share
    const climbRate = (SPEED * GRADE) / Math.hypot(1, GRADE)
    const climbed = end.pos.boxSpiral[1] - start.pos.boxSpiral[1]
    check('the spiral carries the box up at about the climbing share of the belt speed',
      climbed > climbRate * dt * 0.6 && climbed < climbRate * dt * 1.4,
      `climbed ${climbed.toFixed(3)} m in ${dt.toFixed(2)} s, expected about ${(climbRate * dt).toFixed(3)}`)
    // the column is one radius off the infeed, across the travel: world (0, -RADIUS)
    const off = Math.abs(Math.hypot(end.pos.boxSpiral[0], end.pos.boxSpiral[2] + RADIUS) - RADIUS)
    check('the box stays on the deck, not thrown off the outside of the turn', off < WIDTH / 2,
      `${off.toFixed(3)} m off the centreline, half width ${(WIDTH / 2).toFixed(3)}`)

    // the ramp's straight row runs local -Z at its own grade: a climb here is the row's direction, not the part's
    const rampRate = (SPEED * RAMP_GRADE) / Math.hypot(1, RAMP_GRADE)
    const rampClimb = end.pos.boxRamp[1] - start.pos.boxRamp[1]
    check('a straight row carries the box up its own slope', rampClimb > rampRate * dt * 0.5 && rampClimb < rampRate * dt * 1.5,
      `climbed ${rampClimb.toFixed(3)} m, expected about ${(rampRate * dt).toFixed(3)}`)
    const dz = end.pos.boxRamp[2] - start.pos.boxRamp[2]
    const dx = Math.abs(end.pos.boxRamp[0] - start.pos.boxRamp[0])
    check('and along its own direction, which is -Z here and not the part forward', dz < -0.5 && dx < 0.3,
      `dx=${dx.toFixed(3)} dz=${dz.toFixed(3)}`)

    check('no console / page errors', errors.length === 0, errors.slice(0, 2).join(' | '))
  } finally {
    await browser.close()
    await vite?.close?.()
  }
  console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((e) => { console.error(e); process.exit(1) })
