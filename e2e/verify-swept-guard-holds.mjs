/* global console, process, window */
// A swept deck's side guards hold cargo on the turn, in the real engine.
//
// The swept bed had no guard enumeration of its own, so it fell to the generic authored-box channel: one
// axis-aligned box per submesh (core/guards/functionGuards.ts), which for a rail drawn along a spiral is a solid
// block around the whole helix. core/guards/sweptGuards.ts cuts the rail into one box per deck wedge instead,
// following the same centreline the facets do. Unit tests pin that arithmetic; only cargo in the browser
// worker's SIMD build can show the rail does the job a rail is for.
//
// The deck is a gravity spiral chute: unpowered, so gravity sets the speed and no belt ceiling caps it. A
// powered spiral is no test, because a slipping box drifts outward only until the radius it reaches matches the
// grip it has, and settles inside the deck (measured: 0.125 m out of a 0.300 m half width). Dropping 4 m over
// three turns of a 0.5 m radius at 0.25 friction throws it clean off instead.
//
// Three chutes run side by side, all drawing the same rails, so the meshes are identical and only the collision
// differs. It asserts:
//   1. the guarded box stays on the deck, within its own width of the centreline,
//   2. and still slides to the bottom, so the rail held it rather than wedging it still,
//   3. CONTROL: the same deck with its toggles off throws its box clean off the outside of the turn,
//   4. CONTROL: so does a deck that declares no guard params at all, which is the swept bed's default-off rule
//      (the path and arc beds read a missing param as guarded; this one does not).
// Both controls matter. Without the first a passing guarded box proves only that the deck is survivable; without
// the second, nothing checks that a deck gets no rail until its author asks for one.
//   Run: node e2e/verify-swept-guard-holds.mjs [--headed]
import { chromium } from 'playwright'
import { startServer } from './_server.mjs'

const HEADED = process.argv.includes('--headed')
const RADIUS = 0.5
const TURNS = 3
const DROP = 4 // m, down over the three turns
const WIDTH = 0.6
const FRICTION = 0.25
const TOP = 6 // the chute's infeed height, so a departing box has clear air below it
// the drawn rail, matching core/types GUARD_HEIGHT / FRAME_WALL_THICKNESS so the mesh sits where the collider does
const GUARD_H = 0.15
const SHEET = 0.01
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

    const loaded = await page.evaluate(({ RADIUS, TURNS, DROP, WIDTH, FRICTION, TOP, GUARD_H, SHEET }) => {
      const { store } = window.__oip
      const box = window.__oip.getPackage('oip.box')
      if (!box) return { error: 'missing package: oip.box' }

      // The section's width axis is cross(tangent, up), so +across is the OUTSIDE of a positive-radius turn
      // (geometry/meshDescription.ts sectionWidthAxes) and each rail stands just past its own deck edge.
      const behavior = [
        'definePart({',
        '  geometry(g, p) {',
        `    var hw = ${WIDTH / 2}`,
        '    var path = g.sweptPath(p.rows)',
        '    if (path.length < 2) return g.box([0.1, 0.1, 0.1], [0, 0, 0])',
        '    var deck = g.sweep([[-0.08, -hw], [-0.08, hw], [0, hw], [0, -hw]], path, { caps: true })',
        `    var railIn = g.sweep([[0, -hw - ${SHEET}], [0, -hw], [${GUARD_H}, -hw], [${GUARD_H}, -hw - ${SHEET}]], path, { caps: true })`,
        `    var railOut = g.sweep([[0, hw], [0, hw + ${SHEET}], [${GUARD_H}, hw + ${SHEET}], [${GUARD_H}, hw]], path, { caps: true })`,
        '    return [{ desc: deck, finish: "belt" }, { desc: railIn, finish: "guard" }, { desc: railOut, finish: "guard" }]',
        '  },',
        '  step(ctx) { ctx.setSurfaceSpeed(ctx.params.speed) },',
        '})',
      ].join('\n')
      const rows = [[TURNS * 360, RADIUS, -DROP, 0]]
      // One part authored twice: `withToggles` declares the two booleans and names them on the handle, `plain`
      // declares neither. Note the handle's keys DEFAULT to 'leftGuard'/'rightGuard' when it names none, so a
      // package that declares those params is guarded whether or not its handle points at them - which is why
      // the off control has to switch them off by value rather than by leaving the handle bare.
      const mk = (id, withToggles) => ({
        format: 6,
        id,
        name: id,
        conveyor: { bed: 'sweep', surface: 'belt', speedParam: 'speed', frictionParam: 'friction' },
        params: {
          rows: {
            type: 'numberList', arity: 4, default: rows,
            handle: withToggles
              ? { kind: 'sweep', widthParam: 'width', leftGuardParam: 'leftGuard', rightGuardParam: 'rightGuard' }
              : { kind: 'sweep', widthParam: 'width' },
          },
          width: { type: 'number', default: WIDTH },
          speed: { type: 'number', default: 0, min: -4, max: 4 },
          friction: { type: 'number', default: FRICTION },
          ...(withToggles
            ? { leftGuard: { type: 'boolean', default: true }, rightGuard: { type: 'boolean', default: true } }
            : {}),
        },
        behavior,
        geometry: { kind: 'drawn', bounds: { length: 2 * (RADIUS + WIDTH), width: 2 * (RADIUS + WIDTH), top: DROP }, conveys: true },
      })
      const togglePkg = mk('test.swept-toggles', true)
      const plainPkg = mk('test.swept-plain', false)
      const base = { rows, width: WIDTH, speed: 0, friction: FRICTION }
      const deck = (id, pkgId, x, extra) => ({ id, type: 'part', packageId: pkgId, position: [x, TOP, 0], rotationY: 0, params: { ...base, ...extra } })
      // a quarter turn in, the deck is at local (R, -R), a quarter of the drop down
      const at = (id, x) => ({ id, type: 'part', packageId: box.id, position: [x + RADIUS, TOP - DROP / (TURNS * 4) + 0.25, -RADIUS], rotationY: 0, params: { color: '#00ff00', length: 0.3, height: 0.3, width: 0.3 } })
      store.loadScene({
        parts: [
          deck('guarded', togglePkg.id, 0, { leftGuard: true, rightGuard: true }),
          deck('off', togglePkg.id, 6, { leftGuard: false, rightGuard: false }),
          deck('plain', plainPkg.id, 12, {}),
          at('boxGuarded', 0),
          at('boxOff', 6),
          at('boxPlain', 12),
        ],
        packages: [togglePkg, plainPkg, box],
      })
      store.setState({ selectedIds: [] })
      return { ok: true }
    }, { RADIUS, TURNS, DROP, WIDTH, FRICTION, TOP, GUARD_H, SHEET })
    check('scene loaded (one guarded chute and two controls)', !loaded.error, loaded.error || '')
    if (loaded.error) return

    await page.evaluate(() => window.__oip.controller.run())
    await page.waitForFunction(() => (window.__oip?.controller?.lastFrame?.simTime ?? 0) > 0, { timeout: 15000 })

    const sample = () => page.evaluate(() => {
      const f = window.__oip.controller.lastFrame
      const out = { t: f.simTime, pos: {} }
      for (let j = 0; j < f.count; j++) {
        const pid = f.partIds[j]
        if (pid) out.pos[pid] = [f.positions[j * 3], f.positions[j * 3 + 1], f.positions[j * 3 + 2]]
      }
      return out
    })

    const start = await sample()
    const ids = ['boxGuarded', 'boxOff', 'boxPlain']
    check('all three boxes have live bodies', ids.every((i) => start.pos[i]), `bodies=${Object.keys(start.pos).join(',') || 'none'}`)
    if (!ids.every((i) => start.pos[i])) return

    // long enough for a held box to reach the bottom of three turns, and for a departing one to land
    await page.waitForTimeout(6000)
    const end = await sample()

    // each chute's column is one radius across the travel from its own infeed: world (deckX, -RADIUS)
    const offOf = (id, deckX) => Math.hypot(end.pos[id][0] - deckX, end.pos[id][2] + RADIUS) - RADIUS
    const halfW = WIDTH / 2
    const floor = TOP - DROP
    const guarded = offOf('boxGuarded', 0)

    check('the rail holds the guarded box on the deck', Math.abs(guarded) <= halfW,
      `${guarded.toFixed(3)} m off the centreline, half width ${halfW.toFixed(3)}`)

    for (const [id, deckX, what] of [['boxOff', 6, 'the same deck with its toggles off'], ['boxPlain', 12, 'a deck that declares no guard params']]) {
      const off = offOf(id, deckX)
      check(`CONTROL: ${what} throws its box off the outside of the turn`,
        off > halfW && end.pos[id][1] < floor - 0.5,
        `${off.toFixed(3)} m past the centreline (half width ${halfW.toFixed(3)}), ended at y=${end.pos[id][1].toFixed(2)} below the chute's foot at ${floor.toFixed(2)}`)
    }

    // Held, not wedged. A rail is built frictionless, so what it must never do is stop the slide it contains -
    // but how FAST a contained box goes is not this gate's business: the rail is a chain of a wedge's worth of
    // separate static bodies, and a box riding hard along one crosses a seam every 10 degrees (see
    // core/guards/sweptGuards.ts). So measure travel, not speed: more than a full turn covered, and still moving
    // at the end rather than parked against the steel.
    const turned = Math.abs(Math.atan2(end.pos.boxGuarded[0], end.pos.boxGuarded[2] + RADIUS) - Math.atan2(start.pos.boxGuarded[0], start.pos.boxGuarded[2] + RADIUS))
    const fell = start.pos.boxGuarded[1] - end.pos.boxGuarded[1]
    // a turn of this chute is DROP/TURNS of descent, so the drop reads back as turns without unwrapping the angle
    check('and still travels down the chute, not pinned against the rail', fell > DROP / TURNS,
      `dropped ${fell.toFixed(2)} m, over one of the chute's ${TURNS} turns (${(DROP / TURNS).toFixed(2)} m each), and ${turned.toFixed(2)} rad round`)
    await page.waitForTimeout(700)
    const later = await sample()
    check('and is still moving when the clock stops', later.pos.boxGuarded[1] < end.pos.boxGuarded[1] - 0.02,
      `another ${(end.pos.boxGuarded[1] - later.pos.boxGuarded[1]).toFixed(3)} m down in ${(later.t - end.t).toFixed(2)} s`)
    check('and is still on the chute, not past its foot', end.pos.boxGuarded[1] > floor - 0.5,
      `y=${end.pos.boxGuarded[1].toFixed(2)}, chute foot ${floor.toFixed(2)}`)

    check('no console / page errors', errors.length === 0, errors.slice(0, 2).join(' | '))
  } finally {
    await browser.close()
    await vite?.close?.()
  }
  console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((e) => { console.error(e); process.exit(1) })
