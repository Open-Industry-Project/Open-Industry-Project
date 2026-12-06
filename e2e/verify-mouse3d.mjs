// The 3D mouse drives the viewport camera. No device is needed: window.__oip.mouse3d.feedReport hands raw HID
// reports to the same path a WebHID device uses (editor/mouse3d/device.ts), which acts only while the page is
// visible and focused. The directions asserted are the ones the code defines: in the default 'object' mode every
// axis is negated against camera mode (core/mouse3d.ts toMotion), so raw rz > 0 yaws the orbit by +theta and raw
// y < 0 is camera tz < 0 in object mode, a dolly out. Buttons come as report 28 (held codes): top (3) snaps to a
// plan view, view1 (103) saves on a hold of 800 ms or more and restores on a short press.
//
// The Gamepad API path (editor/mouse3d/gamepad.ts) is checked with a stand-in pad: navigator.getGamepads is
// replaced before the app loads, and a gamepadconnected event carrying the pad lists it. Its axes are the HID raw
// values / 350, and gamepad button i is button code i + 1.
//
// The device code loads only when a 3D mouse shows up (editor/mouse3d/lazyStart.ts) or the hook feeds its first
// report. A second page checks the watcher alone: a 3D mouse gamepad connecting loads it, and it then reads that pad.
//
// Run: node e2e/verify-mouse3d.mjs [--headed]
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
        window.__oip.mouse3d.feedReport(1, bytes(axes))
        await new Promise((r) => setTimeout(r, 16))
      }
      window.__oip.mouse3d.feedReport(1, bytes([0, 0, 0, 0, 0, 0]))
    },
    { axes, ms },
  )
/**
 * Feed `axes` for about 320 ms while five wheel events go to the canvas, then let go. Resolves to how many wheel
 * events reached the canvas's own listeners.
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
    for (let i = 0; i < 20; i++) {
      await window.__oip.mouse3d.feedReport(1, bytes(axes))
      if (i % 4 === 2) {
        const at = { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }
        canvas.dispatchEvent(new WheelEvent('wheel', { ...at, deltaY: -100, deltaMode: 0, bubbles: true, cancelable: true }))
      }
      await new Promise((res) => setTimeout(res, 16))
    }
    await window.__oip.mouse3d.feedReport(1, bytes([0, 0, 0, 0, 0, 0]))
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
    window.__oip.mouse3d.feedReport(28, b)
  }, codes)

const browser = await chromium.launch({ headless: !HEADED })
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
await ctx.addInitScript(() => {
  try {
    localStorage.setItem('oip-web/tutorial-done', '1')
  } catch { /* storage disabled */ }
  // the stand-in gamepad: none listed until the test sets window.__fakePad
  Object.defineProperty(navigator, 'getGamepads', { configurable: true, value: () => [window.__fakePad ?? null] })
  // a real 3D mouse on the test machine fires a trusted gamepadconnected when touched; only the stand-in may reach the app
  window.addEventListener('gamepadconnected', (e) => { if (e.isTrusted) e.stopImmediatePropagation() }, true)
})
const page = await ctx.newPage()
const pageErrors = []
page.on('pageerror', (e) => pageErrors.push(String(e)))

try {
  await page.goto(`${BASE}?scene=demo`, { timeout: 60_000 })
  await page.waitForFunction(() => !!window.__oip?.view && !!window.__oip?.controller && !!window.__oip?.mouse3d, null, { timeout: 90_000 })
  await page.waitForFunction(() => window.__oip.assetsBusy?.() === false, null, { timeout: 120_000 }).catch(() => {})
  await page.bringToFront()
  const gate = await page.evaluate(() => ({ hidden: document.hidden, focus: document.hasFocus() }))
  check('page is visible and focused, so reports act', !gate.hidden && gate.focus, JSON.stringify(gate))
  await page.evaluate(() => localStorage.removeItem('oip-web/mouse3d-views'))
  // with no 3D mouse listed the device code is not loaded (mouse3d/lazyStart.ts); the hook's first report loads it
  check('no device code runs without a 3D mouse', !(await page.evaluate(() => window.__oip.mouse3d.loaded())))
  await page.evaluate(() => window.__oip.mouse3d.feedReport(1, new Uint8Array(12)))
  check('...and the first fed report starts it', await page.evaluate(() => window.__oip.mouse3d.loaded()))
  await page.waitForTimeout(500)

  // twist: raw rz > 0 in object mode is +theta about the gesture pivot (the target moves with it), distance kept
  const a0 = await pose(page)
  await push(page, [0, 0, 0, 0, 0, 300])
  const a1 = await pose(page)
  const dTheta = wrap(azimuth(a1) - azimuth(a0))
  check('twist (raw rz > 0) turns the azimuth about the pivot', dTheta > 0.1, `d=${dTheta.toFixed(3)} rad`)
  check('...and keeps the distance within 2%', Math.abs(dist(a1) / dist(a0) - 1) < 0.02, `${dist(a0).toFixed(2)} -> ${dist(a1).toFixed(2)}`)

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

  // while the 3D mouse moves the view the wheel is ignored (mouse3d/wheelGuard.ts), so only one input zooms
  const h0 = await pose(page)
  const reachedMoving = await wheelRun(page, [0, 0, 0, 0, 0, 300])
  const h1 = await pose(page)
  check('a wheel while the cap moves never reaches the view', reachedMoving === 0, `${reachedMoving} reached`)
  check('...and the twist keeps its distance (no wheel zoom)', Math.abs(dist(h1) / dist(h0) - 1) < 0.02, `${dist(h0).toFixed(2)} -> ${dist(h1).toFixed(2)}`)
  await page.waitForTimeout(400)
  // a hand resting on the cap reads a few counts, inside the deadzone: that is no motion, so the wheel works
  const reachedResting = await wheelRun(page, [6, 0, -5, 0, 4, 0])
  await page.waitForTimeout(800)
  const h2 = await pose(page)
  check('a wheel with a hand resting inside the deadzone reaches the view', reachedResting === 5, `${reachedResting} reached`)
  check('...and zooms it', Math.abs(dist(h2) / dist(h1) - 1) > 0.02, `${dist(h1).toFixed(2)} -> ${dist(h2).toFixed(2)}`)

  // zero report: the camera rests
  const d0 = await pose(page)
  await page.waitForTimeout(300)
  const d1 = await pose(page)
  check('a zero report stops the camera', near(d0, d1, 1e-4), fmt(d1))
  // a report never followed by a zero one goes stale and stops by itself
  await page.evaluate(() => window.__oip.mouse3d.feedReport(1, new Uint8Array([0x2c, 0x01, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])))
  await page.waitForTimeout(600)
  const e0 = await pose(page)
  await page.waitForTimeout(300)
  const e1 = await pose(page)
  check('a report left to go stale (over 250 ms) stops the camera', near(e0, e1, 1e-4))
  await page.evaluate(() => window.__oip.mouse3d.feedReport(1, new Uint8Array(12)))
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
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('oip-web/mouse3d-views') ?? '{}'))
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

  // Gamepad path: a stand-in 3D mouse moves the view through the same pipeline, and offers WebHID's full access
  const hasHid = await page.evaluate(() => {
    const buttons = Array.from({ length: 31 }, () => ({ pressed: false, value: 0 }))
    const pad = { id: 'SpaceMouse Enterprise (Vendor: 256f Product: c633)', index: 0, connected: true, axes: [0, 0, 0, 0, 0, 0], buttons }
    window.__fakePad = pad
    window.dispatchEvent(Object.assign(new Event('gamepadconnected'), { gamepad: pad }))
    return 'hid' in navigator
  })
  if (hasHid) {
    const notice = await page.getByTestId('mouse3d-notice').waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)
    check('a 3D mouse found as a gamepad offers full access', notice)
    if (notice) check('...with an Allow button', await page.getByTestId('mouse3d-notice').getByRole('button', { name: 'Allow' }).isVisible())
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
    await page.getByTestId('mouse3d-notice').getByTitle('Dismiss').click()
    const asked = await page.evaluate(() => localStorage.getItem('oip-web/mouse3d-full-access-asked'))
    check('dismissing the notice is remembered', asked === '1', String(asked))
  }

  // Settings: the menu button (code 1) opens it on the 3D mouse section
  await buttons(page, [1])
  await buttons(page, [])
  await page.getByTestId('settings-mouse3d').waitFor({ state: 'visible', timeout: 10_000 }).catch(() => {})
  const shown = await page.getByTestId('settings-mouse3d').isVisible()
  check('the menu button opens Settings at the 3D mouse section', shown)
  if (shown) {
    const status = await page.getByTestId('settings-mouse3d').innerText()
    check('Settings reads the gamepad as the basic connection', status.includes('SpaceMouse Enterprise: working.'), status.split('\n').slice(0, 3).join(' | '))
    if (hasHid) check('...and offers full access', status.includes('Allow full access'))
    check('...and always shows the hint about a driver', (await page.getByTestId('setting-mouse3d-driver-hint').count()) === 1)
    // the Gamepad API reports codes 1..31, so the saved views (103..105) and keys 11 and 12 (77, 78) are not offered
    const offered = await page.evaluate(() => ['top', 'view1', 'key10', 'key11'].map((n) => !!document.querySelector(`[data-testid="setting-mouse3d-button-${n}"]`)))
    check('...and lists only the buttons the basic path reports', offered.join() === 'true,false,true,false', offered.join())
    await page.getByTestId('settings-mouse3d').scrollIntoViewIfNeeded()
    await page.waitForTimeout(400)
    mkdirSync(resolve('e2e/out'), { recursive: true })
    const out = resolve('e2e/out/mouse3d-settings.png')
    await page.screenshot({ path: out })
    console.log(`screenshot: ${out}`)
  }
  // the gamepad's own menu button (index 0, code 1) still opens Settings: shut it first, then press it
  await page.keyboard.press('Escape')
  await page.getByTestId('settings-mouse3d').waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
  await page.evaluate(() => (window.__fakePad.buttons[0].pressed = true))
  await page.waitForTimeout(100)
  await page.evaluate(() => (window.__fakePad.buttons[0].pressed = false))
  const padMenu = await page.getByTestId('settings-mouse3d').waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)
  check('a gamepad button runs its command (menu opens Settings)', padMenu)

  // Diagnostics: folded until opened, then shows what the pad sends (the pad is the source polled every frame)
  if (padMenu) {
    const diag = page.getByTestId('setting-mouse3d-diagnostics')
    await diag.scrollIntoViewIfNeeded()
    check('Diagnostics is folded at first, with nothing in it', (await page.getByTestId('setting-mouse3d-diag-axes').count()) === 0)
    await diag.locator('summary').click()
    await page.evaluate(() => {
      window.__fakePad.axes = [0, 0, 0, 0, 0, 300 / 350]
      window.__fakePad.buttons[1].pressed = true
    })
    const got = await page.getByTestId('setting-mouse3d-diag-axes').waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)
    check('open Diagnostics shows the axes the device sends', got && (await page.getByTestId('setting-mouse3d-diag-axes').innerText()).includes('rz 300'))
    check('...and the held button code with its name', (await page.getByTestId('setting-mouse3d-diag-held').innerText()).includes('2 fit'))
    check('...and the ids and the model table name', (await page.getByTestId('setting-mouse3d-diag-id').innerText()) === '256f:c633' && (await page.getByTestId('setting-mouse3d-diag-name').innerText()) === 'SpaceMouse Enterprise')
    if (process.env.DIAG_SHOT) {
      await page.getByTestId('setting-mouse3d-diag-held').scrollIntoViewIfNeeded()
      await page.screenshot({ path: process.env.DIAG_SHOT })
    }
    await page.evaluate(() => {
      window.__fakePad.axes = [0, 0, 0, 0, 0, 0]
      window.__fakePad.buttons[1].pressed = false
    })
    await page.keyboard.press('Escape')
  }

  // A fresh page: the watcher alone (no hook report) loads the device code when a 3D mouse gamepad connects, and the
  // device code still sees that pad, though its connect event fired before the code ran.
  const fresh = await ctx.newPage()
  fresh.on('pageerror', (e) => pageErrors.push(String(e)))
  await fresh.goto(`${BASE}?scene=demo`, { timeout: 60_000 })
  await fresh.waitForFunction(() => !!window.__oip?.view && !!window.__oip?.mouse3d, null, { timeout: 90_000 })
  await fresh.bringToFront()
  check('watcher: nothing loads before a 3D mouse shows up', !(await fresh.evaluate(() => window.__oip.mouse3d.loaded())))
  // a pad from another vendor (here 0xbeef) is not a 3D mouse
  await fresh.evaluate(() => {
    const buttons = Array.from({ length: 16 }, () => ({ pressed: false, value: 0 }))
    const other = { id: 'Unknown Gamepad (Vendor: beef Product: 046d)', index: 1, connected: true, axes: [0, 0, 0, 0, 0, 0], buttons }
    window.dispatchEvent(Object.assign(new Event('gamepadconnected'), { gamepad: other }))
  })
  await fresh.waitForTimeout(300)
  check('watcher: a pad from another vendor loads nothing', !(await fresh.evaluate(() => window.__oip.mouse3d.loaded())))
  await fresh.evaluate(() => {
    const buttons = Array.from({ length: 31 }, () => ({ pressed: false, value: 0 }))
    const pad = { id: 'SpaceMouse Enterprise (Vendor: 256f Product: c633)', index: 0, connected: true, axes: [0, 0, 0, 0, 0, 0], buttons }
    window.__fakePad = pad
    window.dispatchEvent(Object.assign(new Event('gamepadconnected'), { gamepad: pad }))
  })
  const started = await fresh.waitForFunction(() => window.__oip.mouse3d.loaded(), null, { timeout: 10_000 }).then(() => true, () => false)
  check('watcher: a 3D mouse gamepad connecting loads and starts the device code', started)
  const w0 = await pose(fresh)
  await fresh.evaluate(() => (window.__fakePad.axes = [0, 0, 0, 0, 0, 300 / 350]))
  await fresh.waitForTimeout(600)
  await fresh.evaluate(() => (window.__fakePad.axes = [0, 0, 0, 0, 0, 0]))
  const w1 = await pose(fresh)
  const wTheta = wrap(azimuth(w1) - azimuth(w0))
  check('watcher: ...which moves the view with that pad', wTheta > 0.1, `d=${wTheta.toFixed(3)} rad`)
  await fresh.close()

  check('no page error at all', pageErrors.length === 0, pageErrors.join(' | '))
} finally {
  await browser.close()
  vite.kill()
}

console.log(failures === 0 ? '\nAll 3D mouse checks passed' : `\n${failures} check(s) failed`)
process.exit(failures === 0 ? 0 : 1)
