// Verify the orbit gizmo's axis balls in the running editor:
//   - Numpad 1 gives the front view, and a click on the ball of the view the camera is in turns it to the rear
//   - the turn swings around the target at its distance instead of cutting through it
//   - a click on another ball eases to that side view, also at its distance
//   - the bottom ball (-Y) is not clickable and Ctrl+Numpad 7 has no view: the camera stays above the floor
// Run: node e2e/verify-orbit-gizmo.mjs [--headed]
/* global process, console, window, localStorage, requestAnimationFrame */
import { startServer } from './_server.mjs'
import { chromium } from 'playwright'

const { port: PORT, vite } = await startServer()
const URL = `http://localhost:${PORT}/app/`
const HEADED = process.argv.includes('--headed')

let failures = 0
function check(name, ok, info = '') {
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? `  (${info})` : ''}`)
}

const waitForApp = (page) =>
  page.waitForFunction(() => !!(window.__oip && window.__oip.store && window.__oip.view), { timeout: 20000 })

/** the camera's offset from its target as a unit direction, and its length */
const offset = (page) =>
  page.evaluate(() => {
    const v = window.__oip.view
    const p = v.camera.position
    const t = v.controls.target
    const d = [p.x - t.x, p.y - t.y, p.z - t.z]
    const len = Math.hypot(...d)
    return { dir: d.map((c) => c / len), len }
  })

/** every frame's camera distance from the target until the ease ends */
const easeDistances = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve) => {
        const v = window.__oip.view
        const out = []
        const t0 = performance.now()
        const tick = () => {
          out.push(v.camera.position.distanceTo(v.controls.target))
          if (!v.focusAnim || performance.now() - t0 > 5000) resolve(out)
          else requestAnimationFrame(tick)
        }
        tick()
      }),
  )

/** the page point of an axis ball (0-2 +X +Y +Z, 3-5 the negatives), from the gizmo's own layout */
const ballPoint = (page, axis) =>
  page.evaluate((axis) => {
    const g = window.__oip.view.orbitGizmo
    const r = g.canvas.getBoundingClientRect()
    const a = g.axes.find((b) => b.axis === axis)
    return { x: r.left + a.x, y: r.top + a.y }
  }, axis)

const settled = (page) => page.waitForFunction(() => !window.__oip.view.focusAnim, null, { timeout: 8000 })

async function main() {
  const browser = await chromium.launch({ headless: !HEADED })
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
  try {
    await page.goto(URL, { waitUntil: 'domcontentloaded' })
    await waitForApp(page)
    await page.evaluate(() => {
      localStorage.clear()
      localStorage.setItem('oip-web/tutorial-done', '1')
    })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await waitForApp(page)
    await page.waitForSelector('.viewport-cover.ready, .viewport-cover:not(*)', { timeout: 30000 }).catch(() => {})
    await page.waitForTimeout(500)

    // focus the viewport without selecting anything, so the numpad reaches the editor's keymap
    const canvas = page.locator('.viewport canvas').first()
    const box = await canvas.boundingBox()
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)

    await page.keyboard.press('Numpad1')
    await settled(page)
    const front = await offset(page)
    check('Numpad 1 gives the front view, just above the horizon', front.dir[2] > 0.99 && front.dir[1] > 0 && front.dir[1] < 0.06, front.dir.map((c) => c.toFixed(3)).join(','))

    // in the front view the +Z ball sits on top at the center; a click on it turns to the rear
    const z = await ballPoint(page, 2)
    await page.mouse.click(z.x, z.y)
    const flip = await easeDistances(page)
    await settled(page)
    const rear = await offset(page)
    check('a click on the ball of the current view turns to the opposite side', rear.dir[2] < -0.99, rear.dir.map((c) => c.toFixed(3)).join(','))
    const flipMin = Math.min(...flip)
    check('the turn keeps the camera at its distance from the target', flip.length > 3 && flipMin > front.len * 0.98, `min ${flipMin.toFixed(2)} of ${front.len.toFixed(2)} over ${flip.length} frames`)

    const x = await ballPoint(page, 0)
    await page.mouse.click(x.x, x.y)
    const side = await easeDistances(page)
    await settled(page)
    const right = await offset(page)
    check('a click on +X eases to the right view', right.dir[0] > 0.99, right.dir.map((c) => c.toFixed(3)).join(','))
    const sideMin = Math.min(...side)
    check('a 90° snap keeps the camera at its distance', sideMin > rear.len * 0.98, `min ${sideMin.toFixed(2)} of ${rear.len.toFixed(2)}`)

    const before = await offset(page)
    const down = await ballPoint(page, 4)
    await page.mouse.move(down.x, down.y)
    const cursor = await page.evaluate(() => window.__oip.view.orbitGizmo.canvas.style.cursor)
    check('the bottom ball does not offer a click', cursor !== 'pointer', `cursor ${cursor}`)
    await page.mouse.click(down.x, down.y)
    await page.waitForTimeout(300)
    const afterBall = await offset(page)
    check('a click on the bottom ball leaves the camera where it was', Math.abs(afterBall.dir[0] - before.dir[0]) < 1e-3 && Math.abs(afterBall.dir[1] - before.dir[1]) < 1e-3)

    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.keyboard.press('Control+Numpad7')
    await page.waitForTimeout(300)
    const afterKey = await offset(page)
    check('Ctrl+Numpad 7 has no view', Math.abs(afterKey.dir[1] - before.dir[1]) < 1e-3)
  } finally {
    await browser.close()
    vite.kill()
  }
  console.log(failures ? `\n${failures} FAILED` : '\nALL PASS')
  process.exit(failures ? 1 : 0)
}

main().catch(async (e) => {
  console.error(e)
  vite.kill()
  process.exit(1)
})
