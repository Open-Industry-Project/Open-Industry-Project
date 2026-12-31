// Settings > Navigation > Pilot Mode. By default the person pushes a box out of the way, blocks a sensor and lifts
// the box with E. Each switch turns its own half off: "Collide with products" the pushing and the sensor, "Pick up
// products" the lifting. Switched off in the beam, the person clears it at once.
// Run: node e2e/verify-pilot-products.mjs
/* global process, console, window, localStorage, setTimeout */
import { startServer } from './_server.mjs'
import { chromium } from 'playwright'

const { port: PORT, vite } = await startServer()
let failures = 0
const check = (name, ok, info = '') => { if (!ok) failures++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? `  (${info})` : ''}`) }
const browser = await chromium.launch({ headless: true })
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  await page.addInitScript(() => localStorage.setItem('oip-web/tutorial-done', '1'))
  await page.goto(`http://localhost:${PORT}/app/?hook&scene=demo`)
  await page.waitForFunction(() => !!(window.__oip?.store && window.__oip.view && window.__oip.controller), undefined, { timeout: 60000 })

  /** through a box on the floor, then through a beam above it: how far the box went, and what the sensor and E did */
  const walk = (set) => page.evaluate(async (set) => {
    const { controller, store, view, getPackage } = window.__oip
    const wait = (ms) => new Promise(done => setTimeout(done, ms))
    const until = async (ok, ms = 20000) => { for (let t = 0; t < ms && !ok(); t += 50) await wait(50); return ok() }
    controller.stop()
    const part = (id, packageId, position, params) => ({ id, type: 'part', packageId, position, rotationY: 0, params })
    const parts = [
      part('box', 'oip.box', [0, 0.2, 0], { length: 0.4, width: 0.4, height: 0.4 }),
      part('eye', 'oip.diffuse-sensor', [1, 0.9, -1], { maxRange: 3 }),
    ]
    store.loadScene({ version: store.getState().scene.version, parts, packages: [getPackage('oip.box'), getPackage('oip.diffuse-sensor')] })
    if (set) { store.setPilotPickUp(set.pickUp); store.setPilotPush(set.push) }
    const { pilotPickUp, pilotPush } = store.getState()
    controller.run()
    const blocked = () => controller.lastFrame.beamHits.eye.lens.hit
    await until(() => controller.lastFrame?.count === 1 && controller.lastFrame.simTime > 0.5 && controller.lastFrame.beamHits?.eye)
    const at = () => Array.from(controller.lastFrame.positions.slice(0, 3))
    const start = at()
    const before = blocked()
    // 1 m/s in simulation time, so a slow renderer does not change the walk
    const t0 = controller.lastFrame.simTime
    const x = () => Math.min(1, controller.lastFrame.simTime - t0 - 1.5)
    view.pilotBodyPosition = () => [x(), 0, 0]
    store.enterPilot()
    await until(() => x() === 1)
    const inBeam = await until(blocked, 3000)
    const moved = Math.hypot(at()[0] - start[0], at()[2] - start[2])
    const held = []
    const holdBody = controller.sim.holdBody
    controller.sim.holdBody = (id, take) => { held.push(take); holdBody.call(controller.sim, id, take) }
    view.pilotLookBox = () => ({ partId: 'box', frameId: controller.lastFrame.ids[0], size: [0.4, 0.4, 0.4] })
    controller.pilotInteract()
    controller.sim.holdBody = holdBody
    let cleared = null
    if (inBeam) { store.setPilotPush(false); cleared = await until(() => !blocked()) }
    delete view.pilotBodyPosition
    delete view.pilotLookBox
    store.exitPilot()
    return { moved, before, inBeam, cleared, picked: held.includes(true), pilotPickUp, pilotPush }
  }, set)

  const m = (r) => `${r.moved.toFixed(3)} m`
  const normal = await walk(null)
  check('both are on by default', normal.pilotPickUp && normal.pilotPush)
  check('the sensor is clear before the walk', !normal.before)
  check('by default the person pushes the box', normal.moved > 0.3, m(normal))
  check('by default the person blocks the sensor', normal.inBeam)
  check('by default E lifts the box', normal.picked)
  check('switched off in the beam, the sensor clears', normal.cleared === true)
  const noPush = await walk({ pickUp: true, push: false })
  check('without collision the box stays where it is', noPush.moved < 0.005, m(noPush))
  check('without collision the sensor stays clear', !noPush.inBeam)
  check('without collision E still lifts the box', noPush.picked)
  const noPick = await walk({ pickUp: false, push: true })
  check('without picking up E does not lift the box', !noPick.picked)
  check('without picking up the person still pushes and blocks', noPick.moved > 0.3 && noPick.inBeam, m(noPick))
} finally {
  await browser.close()
  await vite?.close?.()
}
process.exit(failures ? 1 : 0)
