// The 3D mouse drives the viewport camera. No device is needed: window.__oip.spaceMouse.feedReport hands raw HID
// reports to the same path a WebHID device uses (editor/spaceMouse/device.ts), which acts only while the page is
// visible and focused. The directions asserted are the ones the code defines: in the default 'object' mode every
// axis is negated against camera mode (core/spaceMouse.ts toMotion), so raw rz > 0 yaws the orbit by +theta and raw
// y < 0 is camera tz < 0 in object mode, a dolly out. Buttons come as report 28 (held codes): top (3) snaps to a
// plan view, view1 (103) saves on a hold of 800 ms or more and restores on a short press.
//
// The Gamepad API path (editor/spaceMouse/gamepad.ts) is checked with a stand-in pad: navigator.getGamepads is
// replaced before the app loads, and a gamepadconnected event carrying the pad lists it. Its axes are the HID raw
// values / 350, and gamepad button i is button code i + 1.
//
// The device code loads only when a 3D mouse shows up (editor/spaceMouse/lazyStart.ts) or the hook feeds its first
// report. A second page checks the watcher alone: a 3D mouse gamepad connecting loads it, and it then reads that pad.
//
// Run: node e2e/verify-spacemouse.mjs [--headed]
/* global process, console, window, document, performance, localStorage, navigator, Event */
import { startServer } from './_server.mjs'
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'

const { url: BASE, vite } = await startServer()
const HEADED = process.argv.includes('--headed')

let failures = 0
const check = (name, ok, info = '') => {
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? `  (${info})` : ''}`)
}

const pose = (page) => page.evaluate(() => window.__oip.view.cameraPose())
const dist = (p) => Math.hypot(p.px - p.tx, p.py - p.ty, p.pz - p.tz)
const azimuth = (p) => Math.atan2(p.px - p.tx, p.pz - p.tz)
const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a))
const fmt = (p) => `${p.px.toFixed(2)},${p.py.toFixed(2)},${p.pz.toFixed(2)} -> ${p.tx.toFixed(2)},${p.ty.toFixed(2)},${p.tz.toFixed(2)}`
const near = (a, b, tol) => ['px', 'py', 'pz', 'tx', 'ty', 'tz'].every((k) => Math.abs(a[k] - b[k]) < tol)

/** hold a report 1 (raw x y z rx ry rz, int16 LE) for `ms`, one report every 16 ms, then let go with a zero report */
const push = (page, axes, ms = 600) =>
  page.evaluate(
    async ({ axes, ms }) => {
      const bytes = (a) => {
        const b = new Uint8Array(12)
        a.forEach((v, i) => {
          b[i * 2] = v & 0xff
          b[i * 2 + 1] = (v >> 8) & 0xff
        })
        return b
      }
      const end = performance.now() + ms
      while (performance.now() < end) {
        window.__oip.spaceMouse.feedReport(1, bytes(axes))
        await new Promise((r) => setTimeout(r, 16))
      }
      window.__oip.spaceMouse.feedReport(1, bytes([0, 0, 0, 0, 0, 0]))
    },
    { axes, ms },
  )
/**
 * Feed `axes` (when off zero) for about 320 ms while five wheel events go to the canvas, as the vendor's driver sends
 * them, then let go. Resolves to how many wheel events reached the canvas's own listeners.
 */
const wheelRun = (page, axes) =>
  page.evaluate(async (axes) => {
    const bytes = (a) => {
      const b = new Uint8Array(12)
      a.forEach((v, i) => {
        b[i * 2] = v & 0xff
        b[i * 2 + 1] = (v >> 8) & 0xff
      })
      return b
    }
    const canvas = window.__oip.view.renderer?.domElement ?? document.querySelector('canvas')
    const r = canvas.getBoundingClientRect()
    let reached = 0
    const count = () => reached++
    canvas.addEventListener('wheel', count)
    const moving = axes.some((v) => v !== 0)
    for (let i = 0; i < 20; i++) {
      if (moving) window.__oip.spaceMouse.feedReport(1, bytes(axes))
      if (i % 4 === 2) {
        const at = { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }
        canvas.dispatchEvent(new WheelEvent('wheel', { ...at, deltaY: -100, deltaMode: 0, bubbles: true, cancelable: true }))
      }
      await new Promise((res) => setTimeout(res, 16))
    }
    if (moving) window.__oip.spaceMouse.feedReport(1, bytes([0, 0, 0, 0, 0, 0]))
    canvas.removeEventListener('wheel', count)
    return reached
  }, axes)
/** report 28: the button codes now held, up to six */
const buttons = (page, codes) =>
  page.evaluate((codes) => {
    const b = new Uint8Array(12)
    codes.forEach((c, i) => {
      b[i * 2] = c & 0xff
      b[i * 2 + 1] = (c >> 8) & 0xff
    })
    window.__oip.spaceMouse.feedReport(28, b)
  }, codes)

const browser = await chromium.launch({ headless: !HEADED })
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
await ctx.addInitScript(() => {
  try {
    localStorage.setItem('oip-web/tutorial-done', '1')
  } catch { /* storage disabled */ }
  // the stand-in gamepad: none listed until the test sets window.__fakePad
  Object.defineProperty(navigator, 'getGamepads', { configurable: true, value: () => [window.__fakePad ?? null] })
})
const page = await ctx.newPage()
const pageErrors = []
page.on('pageerror', (e) => pageErrors.push(String(e)))

try {
  await page.goto(`${BASE}?scene=demo`, { timeout: 60_000 })
  await page.waitForFunction(() => !!window.__oip?.view && !!window.__oip?.controller && !!window.__oip?.spaceMouse, null, { timeout: 90_000 })
  await page.waitForFunction(() => window.__oip.assetsBusy?.() === false, null, { timeout: 120_000 }).catch(() => {})
  await page.bringToFront()
  const gate = await page.evaluate(() => ({ hidden: document.hidden, focus: document.hasFocus() }))
  check('page is visible and focused, so reports act', !gate.hidden && gate.focus, JSON.stringify(gate))
  await page.evaluate(() => localStorage.removeItem('oip-web/space-mouse-views'))
  // with no 3D mouse listed the device code is not loaded (spaceMouse/lazyStart.ts); the hook's first report loads it
  check('no device code runs without a 3D mouse', !(await page.evaluate(() => window.__oip.spaceMouse.loaded())))
  await page.evaluate(() => window.__oip.spaceMouse.feedReport(1, new Uint8Array(12)))
  check('...and the first fed report starts it', await page.evaluate(() => window.__oip.spaceMouse.loaded()))
  await page.waitForTimeout(500)

  // twist: raw rz > 0 in object mode is +theta about the target, distance kept
  const a0 = await pose(page)
  await push(page, [0, 0, 0, 0, 0, 300])
  const a1 = await pose(page)
  const dTheta = wrap(azimuth(a1) - azimuth(a0))
  check('twist (raw rz > 0) turns the azimuth about the target', dTheta > 0.1, `d=${dTheta.toFixed(3)} rad`)
  check('...and keeps the distance within 2%', Math.abs(dist(a1) / dist(a0) - 1) < 0.02, `${dist(a0).toFixed(2)} -> ${dist(a1).toFixed(2)}`)
  check('...and leaves the target', Math.hypot(a1.tx - a0.tx, a1.ty - a0.ty, a1.tz - a0.tz) < 0.01)

  // push away: raw y < 0 is tz < 0 in object mode, a dolly out
  const b0 = await pose(page)
  await push(page, [0, -300, 0, 0, 0, 0])
  const b1 = await pose(page)
  check('push away (raw y < 0) dollies out in object mode', dist(b1) > dist(b0) * 1.05, `${dist(b0).toFixed(2)} -> ${dist(b1).toFixed(2)}`)
  await push(page, [0, 300, 0, 0, 0, 0])
  const b2 = await pose(page)
  check('pull toward (raw y > 0) dollies back in', dist(b2) < dist(b1) * 0.95, `${dist(b1).toFixed(2)} -> ${dist(b2).toFixed(2)}`)

  // slide: the target and the camera move together
  const c0 = await pose(page)
  await push(page, [300, 0, 0, 0, 0, 0])
  const c1 = await pose(page)
  const tMoved = Math.hypot(c1.tx - c0.tx, c1.ty - c0.ty, c1.tz - c0.tz)
  const pMoved = Math.hypot(c1.px - c0.px, c1.py - c0.py, c1.pz - c0.pz)
  check('slide (raw x) moves the target', tMoved > 0.1, `${tMoved.toFixed(3)}`)
  check('...with the camera, distance unchanged', Math.abs(tMoved - pMoved) < 0.01 && Math.abs(dist(c1) - dist(c0)) < 0.01, `t ${tMoved.toFixed(3)} p ${pMoved.toFixed(3)}`)

  // the vendor driver sends wheel events while the cap moves (docs/space-mouse.md): they are swallowed, so the view
  // moves only by the 3D mouse; a wheel with the cap at rest still zooms
  const h0 = await pose(page)
  const reachedMoving = await wheelRun(page, [0, 0, 0, 0, 0, 300])
  const h1 = await pose(page)
  check('a wheel while the cap moves never reaches the view', reachedMoving === 0, `${reachedMoving} reached`)
  check('...and the twist keeps its distance (no wheel zoom)', Math.abs(dist(h1) / dist(h0) - 1) < 0.02, `${dist(h0).toFixed(2)} -> ${dist(h1).toFixed(2)}`)
  await page.waitForTimeout(400)
  const reachedResting = await wheelRun(page, [0, 0, 0, 0, 0, 0])
  await page.waitForTimeout(800)
  const h2 = await pose(page)
  check('a wheel with the cap at rest reaches the view', reachedResting === 5, `${reachedResting} reached`)
  check('...and zooms it', Math.abs(dist(h2) / dist(h1) - 1) > 0.02, `${dist(h1).toFixed(2)} -> ${dist(h2).toFixed(2)}`)

  // zero report: the camera rests
  const d0 = await pose(page)
  await page.waitForTimeout(300)
  const d1 = await pose(page)
  check('a zero report stops the camera', near(d0, d1, 1e-4), fmt(d1))
  // a report never followed by a zero one goes stale and stops by itself
  await page.evaluate(() => window.__oip.spaceMouse.feedReport(1, new Uint8Array([0x2c, 0x01, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])))
  await page.waitForTimeout(600)
  const e0 = await pose(page)
  await page.waitForTimeout(300)
  const e1 = await pose(page)
  check('a report left to go stale (over 250 ms) stops the camera', near(e0, e1, 1e-4))
  await page.evaluate(() => window.__oip.spaceMouse.feedReport(1, new Uint8Array(12)))
  check('no page error through the gestures', pageErrors.length === 0, pageErrors.join(' | '))

  // top button (code 3), then released: the camera ends looking down
  await buttons(page, [3])
  await buttons(page, [])
  await page.waitForTimeout(1500)
  const t = await pose(page)
  check('top button ends in a plan view', t.py - t.ty > 0 && Math.hypot(t.px - t.tx, t.pz - t.tz) < 0.2 * (t.py - t.ty), fmt(t))

  // view1: hold >= 0.8 s saves, a short press restores
  const base = await pose(page)
  await buttons(page, [103])
  await page.waitForTimeout(900)
  await buttons(page, [])
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('oip-web/space-mouse-views') ?? '{}'))
  check('holding view1 for 0.9 s saves a view', Object.values(saved).some((s) => s?.['1']))
  await page.evaluate(() => window.__oip.view.setCameraPose({ px: -12, py: 6, pz: 5, tx: 1, ty: 0, tz: 1 }, { instant: true }))
  await page.waitForTimeout(300)
  const away = await pose(page)
  check('the camera moved away from the saved pose', !near(away, base, 0.5), fmt(away))
  await buttons(page, [103])
  await page.waitForTimeout(100)
  await buttons(page, [])
  const back = await page
    .waitForFunction(
      (b) => {
        const p = window.__oip.view.cameraPose()
        return ['px', 'py', 'pz', 'tx', 'ty', 'tz'].every((k) => Math.abs(p[k] - b[k]) < 0.1)
      },
      base,
      { timeout: 8000 },
    )
    .then(
      () => true,
      () => false,
    )
  check('a short press of view1 restores the saved pose', back, fmt(await pose(page)))

  // Gamepad path: a stand-in SpaceMouse moves the view through the same pipeline, and offers WebHID's full access
  const hasHid = await page.evaluate(() => {
    const buttons = Array.from({ length: 31 }, () => ({ pressed: false, value: 0 }))
    const pad = { id: 'SpaceMouse Enterprise (Vendor: 256f Product: c633)', index: 0, connected: true, axes: [0, 0, 0, 0, 0, 0], buttons }
    window.__fakePad = pad
    window.dispatchEvent(Object.assign(new Event('gamepadconnected'), { gamepad: pad }))
    return 'hid' in navigator
  })
  if (hasHid) {
    const notice = await page.getByTestId('space-mouse-notice').waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)
    check('a 3D mouse found as a gamepad offers full access', notice)
    if (notice) check('...with an Allow button', await page.getByTestId('space-mouse-notice').getByRole('button', { name: 'Allow' }).isVisible())
  } else console.log('SKIP  full-access notice (no WebHID in this browser)')
  const g0 = await pose(page)
  await page.evaluate(() => (window.__fakePad.axes = [0, 0, 0, 0, 0, 300 / 350]))
  await page.waitForTimeout(600)
  await page.evaluate(() => (window.__fakePad.axes = [0, 0, 0, 0, 0, 0]))
  await page.waitForTimeout(100)
  const g1 = await pose(page)
  const gTheta = wrap(azimuth(g1) - azimuth(g0))
  check('a gamepad twist held still keeps turning (no stale stop)', gTheta > 0.1, `d=${gTheta.toFixed(3)} rad`)
  if (hasHid) {
    await page.getByTestId('space-mouse-notice').getByTitle('Dismiss').click()
    const asked = await page.evaluate(() => localStorage.getItem('oip-web/space-mouse-full-access-asked'))
    check('dismissing the notice is remembered', asked === '1', String(asked))
  }

  // Settings: the menu button (code 1) opens it on the 3D mouse section
  await buttons(page, [1])
  await buttons(page, [])
  await page.getByTestId('settings-space-mouse').waitFor({ state: 'visible', timeout: 10_000 }).catch(() => {})
  const shown = await page.getByTestId('settings-space-mouse').isVisible()
  check('the menu button opens Settings at the 3D mouse section', shown)
  if (shown) {
    const status = await page.getByTestId('settings-space-mouse').innerText()
    check('Settings reads the gamepad as the basic connection', status.includes('SpaceMouse Enterprise: working.'), status.split('\n').slice(0, 3).join(' | '))
    if (hasHid) check('...and offers full access', status.includes('Allow full access'))
    // the Gamepad API reports codes 1..31, so the saved views (103..105) and keys 11 and 12 (77, 78) are not offered
    const offered = await page.evaluate(() => ['top', 'view1', 'key10', 'key11'].map((n) => !!document.querySelector(`[data-testid="setting-space-mouse-button-${n}"]`)))
    check('...and lists only the buttons the basic path reports', offered.join() === 'true,false,true,false', offered.join())
    await page.getByTestId('settings-space-mouse').scrollIntoViewIfNeeded()
    await page.waitForTimeout(400)
    mkdirSync(resolve('e2e/out'), { recursive: true })
    const out = resolve('e2e/out/spacemouse-settings.png')
    await page.screenshot({ path: out })
    console.log(`screenshot: ${out}`)
  }
  // the gamepad's own menu button (index 0, code 1) still opens Settings: shut it first, then press it
  await page.keyboard.press('Escape')
  await page.getByTestId('settings-space-mouse').waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
  await page.evaluate(() => (window.__fakePad.buttons[0].pressed = true))
  await page.waitForTimeout(100)
  await page.evaluate(() => (window.__fakePad.buttons[0].pressed = false))
  const padMenu = await page.getByTestId('settings-space-mouse').waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)
  check('a gamepad button runs its command (menu opens Settings)', padMenu)

  // A fresh page: the watcher alone (no hook report) loads the device code when a 3D mouse gamepad connects, and the
  // device code still sees that pad, though its connect event fired before the code ran.
  const fresh = await ctx.newPage()
  fresh.on('pageerror', (e) => pageErrors.push(String(e)))
  await fresh.goto(`${BASE}?scene=demo`, { timeout: 60_000 })
  await fresh.waitForFunction(() => !!window.__oip?.view && !!window.__oip?.spaceMouse, null, { timeout: 90_000 })
  await fresh.bringToFront()
  check('watcher: nothing loads before a 3D mouse shows up', !(await fresh.evaluate(() => window.__oip.spaceMouse.loaded())))
  await fresh.evaluate(() => {
    const buttons = Array.from({ length: 31 }, () => ({ pressed: false, value: 0 }))
    const pad = { id: 'SpaceMouse Enterprise (Vendor: 256f Product: c633)', index: 0, connected: true, axes: [0, 0, 0, 0, 0, 0], buttons }
    window.__fakePad = pad
    window.dispatchEvent(Object.assign(new Event('gamepadconnected'), { gamepad: pad }))
  })
  const started = await fresh.waitForFunction(() => window.__oip.spaceMouse.loaded(), null, { timeout: 10_000 }).then(() => true, () => false)
  check('watcher: a 3D mouse gamepad connecting loads and starts the device code', started)
  const w0 = await pose(fresh)
  await fresh.evaluate(() => (window.__fakePad.axes = [0, 0, 0, 0, 0, 300 / 350]))
  await fresh.waitForTimeout(600)
  await fresh.evaluate(() => (window.__fakePad.axes = [0, 0, 0, 0, 0, 0]))
  const w1 = await pose(fresh)
  const wTheta = wrap(azimuth(w1) - azimuth(w0))
  check('watcher: ...which moves the view with that pad', wTheta > 0.1, `d=${wTheta.toFixed(3)} rad`)
  await fresh.close()

  // With the vendor's driver running, the Gamepad API lists its virtual pad instead of the device: never read, but
  // a sign a 3D mouse is there (docs/space-mouse.md, "With the vendor's driver running")
  const drv = await ctx.newPage()
  drv.on('pageerror', (e) => pageErrors.push(String(e)))
  await drv.goto(`${BASE}?scene=demo`, { timeout: 60_000 })
  await drv.waitForFunction(() => !!window.__oip?.view && !!window.__oip?.spaceMouse, null, { timeout: 90_000 })
  await drv.waitForFunction(() => window.__oip.assetsBusy?.() === false, null, { timeout: 120_000 }).catch(() => {})
  await drv.bringToFront()
  await drv.evaluate(() => {
    // the first page dismissed the notice, which this browser remembers
    localStorage.removeItem('oip-web/space-mouse-full-access-asked')
    const buttons = Array.from({ length: 16 }, () => ({ pressed: false, value: 0 }))
    const pad = { id: 'Unknown Gamepad (Vendor: beef Product: 046d)', index: 0, connected: true, axes: [0, 0, 0, 0, 0, 0], buttons }
    window.__fakePad = pad
    window.dispatchEvent(Object.assign(new Event('gamepadconnected'), { gamepad: pad }))
  })
  const drvStarted = await drv.waitForFunction(() => window.__oip.spaceMouse.loaded(), null, { timeout: 10_000 }).then(() => true, () => false)
  check("driver pad: the watcher loads the device code on the driver's pad", drvStarted)
  if (hasHid) {
    const notice = await drv.getByTestId('space-mouse-notice').waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)
    check('driver pad: the notice offers access', notice)
    if (notice) await drv.getByTestId('space-mouse-notice').getByTitle('Dismiss').click()
  }
  const v0 = await pose(drv)
  await drv.evaluate(() => {
    window.__fakePad.axes = [0, 0, 0, 0, 0, 3.3]
    window.__fakePad.buttons[0].pressed = true
  })
  await drv.waitForTimeout(600)
  await drv.evaluate(() => {
    window.__fakePad.axes = [0, 0, 0, 0, 0, 0]
    window.__fakePad.buttons[0].pressed = false
  })
  const v1 = await pose(drv)
  check("driver pad: its axes and buttons are never read", near(v0, v1, 1e-4) && !(await drv.getByTestId('settings-space-mouse').isVisible()), fmt(v1))
  // the hook's menu button (code 1) opens Settings on the 3D mouse section
  await drv.bringToFront()
  await drv.waitForFunction(() => document.hasFocus(), null, { timeout: 5000 }).catch(() => {})
  await buttons(drv, [1])
  await buttons(drv, [])
  const drvSettings = await drv.getByTestId('settings-space-mouse').waitFor({ state: 'visible', timeout: 10_000 }).then(() => true, () => false)
  check('driver pad: the menu button opens Settings', drvSettings)
  if (drvSettings) {
    const text = await drv.getByTestId('settings-space-mouse').innerText()
    check('driver pad: Settings reads the driver status', text.includes('3D mouse found through its driver.'), text.split('\n').slice(0, 3).join(' | '))
    if (hasHid) check('...with Connect', await drv.getByTestId('setting-space-mouse-connect').isVisible())
    check('...and the note about keys under the buttons', await drv.getByTestId('setting-space-mouse-driver-keys').count() === 1)
  }
  check('the note about keys is not shown without the driver', (await page.getByTestId('setting-space-mouse-driver-keys').count()) === 0)
  await drv.close()
  check('no page error at all', pageErrors.length === 0, pageErrors.join(' | '))
} finally {
  await browser.close()
  vite.kill()
}

console.log(failures === 0 ? '\nAll 3D mouse checks passed' : `\n${failures} check(s) failed`)
process.exit(failures === 0 ? 0 : 1)
