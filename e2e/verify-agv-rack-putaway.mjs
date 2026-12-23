// The demo's trucks put loads away on the rack; they don't drop them on the floor. That is a claim about
// physics, not about a waypoint table: the load has to come to rest on a shelf slab, centred in a free pallet position,
// with its stack still standing, and it has to stay there after the truck pulls its tines out.
//
// The pick that starts each delivery is checked on every frame of the same run: a truck must put its blades in the
// pallet, not through the conveyor the pallet stands on. If any part of a blade is over a staging lane's footprint, its
// underside must be at or above that lane's deck, and the blades must run right through the fork pockets, because a
// truck that stops short still lifts the load (its grab volume reaches).
//
// Watches the rack truck's first two deliveries off the staging lane: the load the scene opens with on the build
// deck, then the first one the cell builds. The truck fills a bay low then high, so they go into the same pallet position,
// one on the bottom shelf and one on the shelf above it - the second is the test of the first as well as of the
// upper level: a truck that sets a load down short, or swings its tines instead of backing straight out, takes the
// load below it down with it. (The demo's other truck keeps the pallet dispenser loaded.)
//   node e2e/verify-agv-rack-putaway.mjs
/* global process, console, window */
import { startServer } from './_server.mjs'
import { clickDemo } from './_demo.mjs'
import { rendered } from './_viewport.mjs'
import { chromium } from 'playwright'
import { cleanShot } from './_shot.mjs'

const { port: PORT, vite } = await startServer()

// Which pallet position each delivery goes to is read off the running scene, never typed here. Typed stock
// bays and targets, as absolute x/z, do not move with the rack line. The rack line is spaced off the palletizer
// cell's east fence, so widening that aisle slides every one of them 1.24 m, and the gate would look for loads on
// bare floor (eight of fifteen checks failing, none of them about a truck). So the grid of pallet positions comes
// from the oip.rack parts in the scene (a bay every poleInterval, two pallets to a bay), and the stock from
// whatever is standing on a shelf before the trucks start. The gate asserts that a delivery ends up centred in a
// free position of a real rack, and that everything already up there is still there afterwards, wherever the
// racks stand.
/** a load's width along the beams (core PALLET_SIZE[0]) and an upright's section: two loads share a bay's beam span
 *  in three equal gaps (src/editor/demo/demoScenes.ts RACK_SPOTS) */
const PALLET_W = 1.22
const UPRIGHT = 0.08
const SHELF_SPACING = 1.6 // oip.rack's default shelfSpacing
/** the top of shelf `level`'s load beams, which a pallet rests on (1 = the bottom shelf): level x spacing + 0.03 */
const beamTop = (level) => +(level * SHELF_SPACING + 0.03).toFixed(3)
// core/types AGV_TINE_* - the blade, in truck-local terms (x = forward, z = across, y from the lift datum)
const TINE = { heel: 0.82, length: 1.26, offset: 0.365, width: 0.11, thickness: 0.051, rise: 0.003 }
// ...and core PALLET_POCKET_HEIGHT: the opening the blade has to be inside once it is in a load
const POCKET = 0.0945

const results = []
const check = (name, ok, detail) => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`) }

async function waitForApp(page) {
  await page.waitForFunction(() => !!(window.__oip && window.__oip.store && window.__oip.sim), null, { timeout: 30000 })
}

/**
 * Down the lane at blade height, from the far side of the load looking back at the truck - so the two blade tips
 * standing proud of the pallet's far face are in shot. That is the thing being claimed, and the angle it is
 * visible from: side-on, the pallet's own blocks hide the blades inside it.
 */
async function shootLane(page, lane, truck) {
  await page.evaluate(([l, t]) => {
    const v = window.__oip.view
    const alongZ = Math.abs(l.rotY) > 0.1
    // unit vector from the truck back up the lane (the load, and then the lane's upstream end, lie this way)
    const ux = alongZ ? 0 : Math.sign(l.pos[0] - t[0])
    const uz = alongZ ? Math.sign(l.pos[2] - t[1]) : 0
    // level with the blade (deck + ~0.06) and close, so the tips standing out of the pallet's face fill the frame
    const eye = l.pos[1] + 0.07
    v.setCameraPose({ px: t[0] + ux * 3.3, py: eye, pz: t[1] + uz * 3.3, tx: t[0] + ux * 2.0, ty: eye, tz: t[1] + uz * 2.0 }, { instant: true })
  }, [lane, truck])
  await page.waitForTimeout(200)
  await cleanShot(page, 'e2e/shots/agv-lane-pick.png')
}

async function main() {
  const browser = await chromium.launch({ headless: true })
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e).split('\n')[0]))
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text().split('\n')[0]))
  page.on('dialog', (d) => d.accept())
  try {
    await page.goto(`http://localhost:${PORT}/app/?hook`); await waitForApp(page)
    await page.waitForTimeout(1500)
    await page.evaluate(() => localStorage.clear())
    await page.reload(); await waitForApp(page)
    await page.waitForTimeout(1000)
    const tut = page.locator('.tut-close')
    if (await tut.count()) await tut.first().click()
    await clickDemo(page)
    await rendered(page)
    const lanes = await page.evaluate(() => window.__oip.store.getState().scene.parts
      .filter((p) => p.name === 'Staging lane')
      .map((p) => ({ name: p.name, pos: p.position, len: p.params.length, w: p.params.width, rotY: p.rotationY })))
    console.log('lanes:', JSON.stringify(lanes))
    check('the demo has staging lanes to pick from', lanes.length > 0, `${lanes.length} lanes`)
    if (!lanes.length) throw new Error('no staging lane')

    await page.evaluate(() => window.__oip.controller.run())
    // Watch every frame: for each truck, put the two blades' plan corners into each lane's local frame and record
    // the worst case - how far a blade's underside ever sat below a lane deck while over that lane's footprint.
    await page.evaluate(([ls, tine, deckY]) => {
      const sim = window.__oip.sim, prior = sim.onFrame
      window.__worst = { depth: 0, at: null }
      window.__pocket = { best: null } // the deepest-in-the-pocket frame, for the shot
      window.__lastFrame = null
      // ...and hold the picture on the first frame with a blade in a pocket: the shot takes longer than the truck
      // stands there, so catching it means parking the render on that frame (the sim keeps stepping
      // underneath, and every frame is still measured).
      window.__freeze = { want: true, held: null } // fires on the frame the load is through-forked and off the lane
      sim.onFrame = (f) => {
        window.__lastFrame = f
        if (!window.__freeze.held) prior(f)
        for (const [id, bp] of Object.entries(f.basePoses ?? {})) {
          const lift = f.joints?.[id]?.lift
          if (lift == null) continue
          const fx = Math.cos(bp.yaw), fz = -Math.sin(bp.yaw)
          const lx = -fz, lz = fx
          const bottom = bp.pos[1] + lift + tine.rise
          for (const side of [-1, 1]) {
            // the blade's four plan corners
            const corners = []
            for (const a of [tine.heel, tine.heel + tine.length]) {
              for (const b of [side * tine.offset - tine.width / 2, side * tine.offset + tine.width / 2]) {
                corners.push([bp.pos[0] + a * fx + b * lx, bp.pos[2] + a * fz + b * lz])
              }
            }
            for (const L of ls) {
              const c = Math.cos(-L.rotY), s = Math.sin(-L.rotY)
              const inside = corners.some(([wx, wz]) => {
                const dx = wx - L.pos[0], dz = wz - L.pos[2]
                const u = dx * c - dz * s, v = dx * s + dz * c // lane-local: u along, v across
                return Math.abs(u) <= L.len / 2 && Math.abs(v) <= L.w / 2
              })
              if (!inside) continue
              const depth = L.pos[1] - bottom // how far the blade underside is below the lane deck
              if (depth > window.__worst.depth) window.__worst = { depth, at: { lane: L.name, lift, bottom, deck: L.pos[1], pos: [bp.pos[0], bp.pos[2]] } }
              // ...and remember a frame with the blade in, for the picture
              if (depth <= 0 && (!window.__pocket.best || -depth < -window.__pocket.best.depth)) {
                window.__pocket.best = { depth, lane: L.name, lift, pos: [bp.pos[0], bp.pos[2]], yaw: bp.yaw }
              }
            }
          }
          // How far in? Not the same question as "did it avoid the bed" - a truck that lines up a metre short
          // still clears the conveyor, and still gets the load, because the grab volume reaches. That is exactly
          // the failure this gate exists to stop, so measure the insertion itself: where the nearest pallet sits
          // along the blade, in truck-local terms. Full insertion = the blade runs right through the pocket.
          for (let i = 0; i < f.count; i++) {
            if (f.kinds[i] !== 1) continue // pallets only
            // only one standing over a lane: the other truck works a stack of pallets, whose upper ones are above deck
            // height beside its blades and would pass every check below without a load ever leaving a lane
            const overLane = ls.some((L) => {
              const dx = f.positions[i * 3] - L.pos[0], dz = f.positions[i * 3 + 2] - L.pos[2]
              const c = Math.cos(-L.rotY), s = Math.sin(-L.rotY)
              return Math.abs(dx * c - dz * s) <= L.len / 2 && Math.abs(dx * s + dz * c) <= L.w / 2
            })
            if (!overLane) continue
            const dx = f.positions[i * 3] - bp.pos[0], dz = f.positions[i * 3 + 2] - bp.pos[2]
            const fwd = dx * fx + dz * fz, lat = dx * lx + dz * lz
            if (fwd < 0 || fwd > 4 || Math.abs(lat) > 1) continue
            // the pallet's half-extent along the blade, from its own yaw
            const q = [f.quats[i * 4], f.quats[i * 4 + 1], f.quats[i * 4 + 2], f.quats[i * 4 + 3]]
            const py = Math.atan2(2 * (q[3] * q[1] + q[0] * q[2]), 1 - 2 * (q[1] * q[1] + q[2] * q[2]))
            const rel = Math.abs(py - bp.yaw) % Math.PI
            const half = Math.abs(Math.cos(rel)) > 0.707 ? f.halfExtents[i * 3] : f.halfExtents[i * 3 + 2]
            const past = tine.heel + tine.length - (fwd + half) // blade tip beyond the pallet's far face
            const before = (fwd - half) - tine.heel //              ...and heel before its near face
            const insertion = Math.min(past, before)
            if (!window.__insert || insertion > window.__insert.margin) {
              window.__insert = { margin: insertion, fwd, half, past, before, lift }
            }
            // The moment that matters: blades all the way through the pallet and the pallet up off the lane. Read off the sim
            // rather than off a dispatcher step - the step that means "standing still with the load up" lasts one
            // grip timer, which is shorter than a poll from out here, so watching for it out there misses it.
            const under = f.positions[i * 3 + 1] - f.halfExtents[i * 3 + 1]
            const lifted = insertion > 0 && under > deckY + 0.02
            // the pick happened - recorded from the sim, not by polling for a dispatcher step. The steps that
            // mean "blades in" and "grip closing" are each shorter than one poll from out there, so watching for
            // them misses the pick on most runs and reports it as a failure.
            if (lifted && !window.__liftedOff) window.__liftedOff = { lift, insertion, clearance: under - deckY }
            if (lifted && window.__freeze.want && !window.__freeze.held) {
              window.__freeze.held = { lift, insertion, clearance: under - deckY, pos: [bp.pos[0], bp.pos[2]] }
            }
          }
        }
      }
    }, [lanes, TINE, Math.max(...lanes.map((l) => l.pos[1]))])


    // every pallet position of every rack in the scene: the grid a delivery has to land on one of
    const BAYS = await page.evaluate(([w, post]) => window.__oip.store.getState().scene.parts
      .filter((p) => p.packageId === 'oip.rack')
      .flatMap((r) => {
        const pitch = r.params.poleInterval
        const n = Math.round(r.params.length / pitch) //   3 bays in an 8.4 m run
        const off = (pitch - post - 2 * w) / 6 + w / 2 //  half a gap and half a load off the bay centre
        return Array.from({ length: n }, (_, i) => r.position[0] + (i - (n - 1) / 2) * pitch)
          .flatMap((c) => [c - off, c + off].map((x) => ({ x: +x.toFixed(3), z: r.position[2] })))
      }), [PALLET_W, UPRIGHT])
    console.log(`rack pallet positions: ${BAYS.length} across ${new Set(BAYS.map((b) => b.z)).size} racks`)

    // census of one shelf of a bay: every body standing on it, and how low the lowest one sits
    await page.evaluate(() => {
      const sim = window.__oip.sim, prior = sim.onFrame
      window.__bay = (t) => {
        const f = window.__lastFrame
        if (!f) return null
        let n = 0, sx = 0, sz = 0, lo = 9, hi = -9
        for (let i = 0; i < f.count; i++) {
          const x = f.positions[i * 3], y = f.positions[i * 3 + 1], z = f.positions[i * 3 + 2]
          // ±0.6 in x is half a pallet position: wide enough for every body of a 1.22 m load, tight enough that the
          // neighbouring position's stock (1.31 m over, the other half of the bay) can't enter the count and
          // shift the centroid. ±0.8 in z is half the frame and the overhang with room to spare
          // and only bodies centred on this shelf: from its slab up to just under the next one. A full load is 1.34 m
          // tall, so the top course of the load below centres ~0.45 m under this slab and the next shelf's loads
          // centre above it - neither is counted
          const base = t.level * 1.6
          if (Math.abs(x - t.x) > 0.6 || Math.abs(z - t.z) > 0.8 || y < base || y > base + 1.5) continue
          n++; sx += x; sz += z
          lo = Math.min(lo, y - f.halfExtents[i * 3 + 1])
          hi = Math.max(hi, y + f.halfExtents[i * 3 + 1])
        }
        return n ? { n, x: +(sx / n).toFixed(3), z: +(sz / n).toFixed(3), bottom: +lo.toFixed(3), top: +hi.toFixed(3) } : { n: 0 }
      }
      sim.onFrame = (f) => { prior(f); window.__lastFrame = f }
    })
    // one frame of bodies, so the shelves can be read before anything moves
    await page.waitForFunction(() => window.__lastFrame?.count > 0, null, { timeout: 60000, polling: 100 })
    // ...and which of them the dressing stock is already standing in - the loads a truck must not clip
    // (the bottom two shelves: the ones the truck works)
    const census = async () => {
      const out = []
      for (const b of BAYS) for (const level of [1, 2]) {
        const s = { ...b, level }
        out.push({ ...s, ...(await page.evaluate((bb) => window.__bay(bb), s)) })
      }
      return out
    }
    const before = await census()
    const STOCK = before.filter((b) => b.n >= 1)
    console.log(`stock on the shelves at start: ${STOCK.map((s) => `${s.x},${s.z}@${s.level}`).join(' | ')}`)
    check('the demo starts with racked stock for a truck to miss', STOCK.length >= 3, `${STOCK.length} loads`)

    const tags = () => page.evaluate(() => {
      const c = window.__oip.controller
      const tag = name => c.plcWatch?.[c.plcAliases.get(name) ?? name]
      return { step: tag('TruckStep'), slot: tag('TruckSlot') }
    })
    // delivery n is done when the dispatcher has been round n times (its slot advanced past n - 1). A load leaves
    // the cell every ~78 s of sim time, so the second delivery lands ~4.5 minutes in.
    const delivered = { 1: false, 2: false }
    const DEADLINE = Date.now() + 360000
    let last = '', shot = false, firstPick = null
    while (Date.now() < DEADLINE && !(delivered[1] && delivered[2])) {
      await page.waitForTimeout(400)
      const t = await tags()
      if (t.slot >= 1 && !delivered[1]) {
        delivered[1] = true
        // what the first pick measured, before a later one can better it
        firstPick = await page.evaluate(() => ({ lifted: window.__liftedOff, pocket: window.__pocket.best, insert: window.__insert }))
      }
      if (t.slot >= 2) delivered[2] = true
      const line = JSON.stringify(t)
      if (line !== last) { console.log(`  ${line}`); last = line }
      // shoot the held frame the moment there is one, then let the render run on
      if (!shot) {
        const held = await page.evaluate(() => window.__freeze.held)
        if (held) {
          console.log(`  load up on the blades: ${JSON.stringify(held)}`)
          // whichever lane the truck is standing at - the held pose says where it is
          const near = lanes.reduce((best, l) => (Math.hypot(l.pos[0] - held.pos[0], l.pos[2] - held.pos[1]) <
            Math.hypot(best.pos[0] - held.pos[0], best.pos[2] - held.pos[1]) ? l : best), lanes[0])
          await shootLane(page, near, held.pos)
          await page.evaluate(() => { window.__freeze = { want: false, held: null } })
          shot = true
        }
      }
    }
    console.log(`deliveries: 1st=${delivered[1]} 2nd=${delivered[2]}`)
    await page.waitForTimeout(4000) // let anything that was going to topple, topple

    // ...and which bay each delivery was sent to, off the truck's own route. The row it stands on to reach into a
    // bay is the closest any of its waypoints gets to a bay centre (one carry length; its lineup is a standoff
    // further back and its lane rows are nowhere near a rack). The bays those rows reach, in route order, are the
    // order it fills them in. So the targets come from the waypoints without this script having to know the
    // route table's shape or how far ahead the truck carries a load.
    const nearestBay = (x, z) => BAYS
      .map((b) => ({ b, d: Math.hypot(b.x - x, b.z - z) }))
      .reduce((best, c) => (c.d < best.d ? c : best), { b: null, d: Infinity })
    const wp = await page.evaluate(() => window.__oip.store.getState().scene.parts
      .find((p) => p.packageId === 'oip.agv' && p.params.commandTag === 'RackCmd')?.params.waypoints ?? [])
    // Which shelf is the row's fork height: the tines stand within a few cm of the slab they set a load on.
    const reach = Math.min(...wp.map((w) => nearestBay(w[0], w[1]).d))
    const hits = wp.filter((w) => nearestBay(w[0], w[1]).d < reach + 0.05)
      .map((w) => ({ ...nearestBay(w[0], w[1]).b, level: Math.round(w[3] / SHELF_SPACING) }))
    const order = hits.filter((b, i) => hits.findIndex((c) => c.x === b.x && c.z === b.z && c.level === b.level) === i)
    const TARGET = { 1: order[0] ? { ...order[0], tag: '1st' } : null, 2: order[1] ? { ...order[1], tag: '2nd' } : null }
    for (const n of [1, 2]) console.log(`delivery ${n} is put away into bay ${TARGET[n] ? `${TARGET[n].x},${TARGET[n].z} level ${TARGET[n].level}` : '(none found)'}`)

    for (const n of [1, 2]) {
      const t = TARGET[n]
      if (!t) { check(`delivery ${n}: the route names a rack pallet position`, false, 'no waypoint reaches into a bay'); continue }
      check(`${t.tag} delivery: it was sent to a FREE bay`, !STOCK.some((s) => s.x === t.x && s.z === t.z && s.level === t.level),
        `bay ${t.x}, ${t.z} level ${t.level}`)
      if (!delivered[n]) { check(`${t.tag} delivery: the truck completed the put-away`, false, 'never finished within the window'); continue }
      const bay = await page.evaluate((tt) => window.__bay(tt), t)
      check(`${t.tag} delivery: the whole load is in the bay (pallet + 15 cases)`, bay.n === 16, `${bay.n} bodies`)
      check(`${t.tag} delivery: it is standing ON the level ${t.level} beams, not fallen through or dropped short`,
        Math.abs(bay.bottom - beamTop(t.level)) < 0.04, `underside y=${bay.bottom} vs beams ${beamTop(t.level)}`)
      // Two clearances, one per axis. X: a 2.8 m bay holds two 1.22 m loads with ~0.09 m between each and its
      // neighbour or upright. The bound is 0.04 because what is measured is the centroid of pallet + cases, and the
      // case pattern's centroid sits 13 mm off the pallet centre (which way round depends on how the load was laid),
      // well inside the gap either way. Z: the 1.02 m load overhangs the 0.9 m frame by 60 mm front and back; 0.15
      // keeps it on both beams.
      // X is tighter than Z because nothing resists a load set into an upright (the poles between bays are
      // decorative; only the four corner posts collide). A 1.5 deg heading dead-band times the ~1.25 m from the
      // truck's pivot out to the load puts a delivery ~50 mm off centre and 2.3 deg skewed, 30 mm inside an
      // upright. With ANGLE_TOL at 0.25 deg (engine/signals/src/builtin_agv.rs) a delivery ends up within 14 mm, unyawed,
      // 45 mm clear of the pole.
      // e2e/probes/rack-delivered-reach.mjs re-measures the lot, rotation-corrected.
      check(`${t.tag} delivery: centred in its pallet position`,
        Math.abs(bay.x - t.x) < 0.04 && Math.abs(bay.z - t.z) < 0.15, `at ${bay.x}, ${bay.z} vs bay ${t.x}, ${t.z}`)
      check(`${t.tag} delivery: the stack is still stacked`, bay.top - bay.bottom > 1.2, `load height ${(bay.top - bay.bottom).toFixed(2)} m`)

      await page.evaluate((tt) => {
        const v = window.__oip.view
        const y = tt.level * 1.6 + 0.6
        v.setCameraPose({ px: tt.x - 3.2, py: y + 2, pz: tt.z + (tt.z < -10 ? 6.5 : -6.5), tx: tt.x, ty: y, tz: tt.z }, { instant: true })
      }, t)
      await page.waitForTimeout(200)
      await cleanShot(page, `e2e/shots/agv-rack-putaway-${t.tag}.png`)
    }
    // every load that was already on a shelf when the run started is still on it (and the first delivery survived
    // the second, which the loop above has already checked, since it looked at both bays after both deliveries)
    for (const s of STOCK) {
      const bay = await page.evaluate((tt) => window.__bay(tt), s)
      check(`the racked stock at ${s.x}, ${s.z} level ${s.level} is untouched`,
        bay.n === s.n && Math.abs(bay.bottom - s.bottom) < 0.04, `${bay.n} bodies (was ${s.n}), underside y=${bay.bottom} (was ${s.bottom})`)
    }

    // one wide shot of the aisle the trucks work, for the eye - framed on the rack line's own centre, so it
    // stays pointed at the racks wherever they stand
    const rackMidX = (Math.min(...BAYS.map((b) => b.x)) + Math.max(...BAYS.map((b) => b.x))) / 2
    await page.evaluate((mid) => {
      const v = window.__oip.view
      v.setCameraPose({ px: mid - 10, py: 7.0, pz: -10.7, tx: mid, ty: 1.6, tz: -10.7 }, { instant: true })
    }, rackMidX)
    await page.waitForTimeout(200)
    await cleanShot(page, 'e2e/shots/agv-rack-putaway-aisle.png')
    const worst = await page.evaluate(() => window.__worst)
    const { lifted, pocket, insert } = firstPick ?? {}
    check('the load came up OFF the lane on the blades', !!lifted,
      lifted ? `lift ${lifted.lift.toFixed(3)}, ${(lifted.clearance * 1000).toFixed(0)} mm of daylight under it` : 'never left the rollers')
    // The main assertion. Anything above zero means a blade was under a lane's deck while inside its footprint -
    // i.e. in the roller bed. Without the fix this peaks at a full metre of deck height.
    check('no blade ever passes through a staging lane bed',
      worst.depth <= 0.001, `worst intrusion ${worst.depth.toFixed(4)} m${worst.at ? ` on ${worst.at.lane} (lift ${worst.at.lift.toFixed(3)}, blade ${worst.at.bottom.toFixed(3)} vs deck ${worst.at.deck})` : ''}`)
    // ...and it did go in, rather than the truck simply never reaching the lane
    check('a blade did enter a lane footprint at pocket height', !!pocket,
      pocket ? `lift ${pocket.lift.toFixed(3)}, ${(-pocket.depth).toFixed(3)} m above the deck (pocket is ${POCKET} m tall)` : 'never')
    if (pocket) {
      check('...inside the pocket, not above the load', -pocket.depth < POCKET - TINE.thickness,
        `${(-pocket.depth).toFixed(4)} m above the deck`)
    }
    // ...and the blade goes right through the pallet rather than poking at it. Without this the gate passes
    // with a truck that stops short and lets its grab volume do the lifting - which is the defect, not the fix.
    check('the blade is fully inserted - through the pallet, not reaching for it',
      !!insert && insert.margin > 0,
      insert ? `tip ${insert.past.toFixed(3)} m past the far face, heel ${insert.before.toFixed(3)} m before the near one (pallet ${insert.fwd.toFixed(3)} m ahead, half ${insert.half.toFixed(3)})` : 'no pallet ever came near a blade')

    check('the moment was photographed', shot, 'e2e/shots/agv-lane-pick.png')

    check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '))

    const pass = results.every((r) => r.ok)
    console.log(`\n=== ${pass ? 'PASS' : 'FAIL'} === (${results.filter((r) => r.ok).length}/${results.length})`)
    process.exitCode = pass ? 0 : 1
  } finally {
    await browser.close()
    vite.kill()
  }
}
main().catch((e) => { console.error(e); process.exit(1) })
