// Verify actual Windows composition. Native target screenshots and CDP screenshots
// alone would both pass with an opaque page covering the native surface.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { nativeExe as exe } from '../scripts/lib/nativePaths.mjs'
import sharp from 'sharp'
import { clientShot, openNative } from './_native-window.mjs'
import { startServer } from './_server.mjs'
import { spawnedPids } from './_procs.mjs'
import { settle } from './probes/floor-scenes.mjs'

const dir = resolve(process.env.OIP_NATIVE_RESULTS ?? 'e2e/out/native-composition')
if (!existsSync(exe)) {
  if (!process.env.OIP_E2E_LEASE) throw Error('Build the Windows native editor with npm run native:build')
  console.log('SKIP Build the Windows native editor before checking composition')
  process.exit(0)
}
const size = { width: 1440, height: 900 }
mkdirSync(dir, { recursive: true })

async function matchSurface(page, child, name) {
  await settle(page)
  const area = await page.evaluate(async () => {
    const host = window.__oipNative
    await host.idle()
    const r = await fetch('/__native/' + host.token + '/capture', { method: 'POST' })
    if (!r.ok) throw Error(await r.text())
    const rect = window.__oip.view.session.canvas.getBoundingClientRect()
    const left = Math.round(rect.left * devicePixelRatio), top = Math.round(rect.top * devicePixelRatio)
    return { left, top, width: Math.round(rect.right * devicePixelRatio) - left,
      height: Math.round(rect.bottom * devicePixelRatio) - top }
  })
  const path = join(dir, name + '.png')
  clientShot(child, path)
  const [screen, target] = await Promise.all([
    sharp(path).extract(area).removeAlpha().raw().toBuffer(),
    sharp(join(dir, 'viewport.png')).removeAlpha().raw().toBuffer(),
  ])
  assert.equal(screen.length, target.length)
  // Leave room for the HUD, compass and toolbar painted over the native image.
  let same = 0
  for (let i = 0; i < target.length; i++) if (Math.abs(screen[i] - target[i]) < 5) same++
  console.log(name, area, 'fraction within 4 levels', same / target.length)
  assert.ok(same / target.length > .85, 'Native surface hidden or misaligned')
}

// The editor's panels reach the screen on a clock of their own. While a splitter is held the scene is drawn under the
// docks too, so a dock that gives way never uncovers an empty strip. The same goes for a dock that folds away. At rest
// only the viewport is drawn.
async function checkDocks(page, child, scale) {
  const showEditor = visible => page.evaluate(async visible => {
    document.querySelector('.app').style.visibility = visible ? '' : 'hidden'
    for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame)
    await window.__oipNative.idle()
  }, visible)
  // Only the native layer, without the panels, toolbars and labels above it.
  const scene = async name => {
    await showEditor(false)
    const path = join(dir, 'dock-' + name + '-' + scale + '.png')
    clientShot(child, path)
    await showEditor(true)
    const place = await page.evaluate(() => {
      const edges = el => {
        const r = el.getBoundingClientRect()
        return [r.left, r.top, r.right, r.bottom].map(n => Math.round(n * devicePixelRatio))
      }
      return { dock: edges(document.querySelector('.dock-column-left')), viewport: edges(window.__oip.view.session.canvas) }
    })
    const crop = ([left, top, right, bottom]) =>
      sharp(path).extract({ left, top, width: right - left, height: bottom - top }).removeAlpha().raw().toBuffer()
    return { place, crop, dock: await crop(place.dock), view: await crop(place.viewport) }
  }
  // The bare window has one colour. The way back to it waits until the layout has been still for a while.
  const rest = async name => {
    for (const end = performance.now() + 20000;;) {
      const picture = await scene(name)
      if (picture.dock.every((v, i) => Math.abs(v - picture.dock[i % 3]) < 3)) return picture
      assert.ok(performance.now() < end, 'The scene is still drawn under the docks at rest')
    }
  }

  // Its outline and handles are drawn in the viewport's own coordinates.
  const handles = await page.evaluate(async () => {
    const { store, view } = window.__oip
    for (const part of store.getState().scene.parts) {
      store.select(part.id)
      for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame)
      if (view.session.tools.ink.vertices.length) return part.id
    }
  })
  assert.ok(handles, 'No part shows its handles')
  const before = await rest('before')
  const grip = await page.evaluate(() => {
    const r = [...document.querySelectorAll('.gutter')].find(el => getComputedStyle(el).gridArea.startsWith('gutl')).getBoundingClientRect()
    return { x: r.x + r.width / 2, y: r.y + r.height / 3 }
  })
  await page.mouse.move(grip.x, grip.y)
  await page.mouse.down()
  const pressed = await scene('pressed')
  await page.mouse.move(grip.x + 70, grip.y + 5, { steps: 5 })
  const moved = await scene('moved')
  await page.mouse.up()
  const after = await rest('after')
  assert.deepEqual(pressed.place, before.place)
  assert.deepEqual(moved.place, after.place)
  assert.ok(after.place.viewport[0] - before.place.viewport[0] > 60 * scale, 'The splitter did not move')
  const empty = (name, pixels) => {
    let bare = 0
    for (let i = 0; i < pixels.length; i += 3) if ([0, 1, 2].every(j => Math.abs(pixels[i + j] - before.dock[j]) < 3)) bare += 3
    console.log('dock', scale, name, 'empty', bare / pixels.length)
    assert.ok(bare / pixels.length < .02, 'A dock can uncover an empty strip')
  }
  for (const [name, wide, own] of [['pressed', pressed, before], ['moved', moved, after]]) {
    const far = levels => wide.view.reduce((n, v, i) => n + (Math.abs(v - own.view[i]) > levels), 0) / own.view.length
    empty(name, wide.dock)
    console.log('dock', scale, name, 'changed by more than 4 and 48 levels', far(4), far(48))
    assert.ok(far(4) < .03 && far(48) < .0005, 'The scene or its handles moved')
  }
  await page.evaluate(() => window.__oip.store.select(null))

  // No frame is drawn after the click, so what the dock uncovers was there before the page painted the new layout.
  const tab = '.dock-column-left [data-dock-tab][aria-expanded]'
  const asked = await page.evaluate(async tab => {
    const { viewer } = window.__oip.view.session, { sync } = viewer
    const spread = new Uint8Array([46, 0, 0, 0])
    let asked = false
    viewer.draw = () => false
    viewer.sync = (bytes, ...rest) => {
      asked ||= bytes[0] === spread[0]
      return sync.call(viewer, bytes, ...rest)
    }
    document.querySelector(tab).click()
    await new Promise(painted => requestAnimationFrame(() => setTimeout(painted)))
    // The picture would shrink again before it is printed.
    window.wide = setInterval(() => sync.call(viewer, spread), 100)
    return asked
  }, tab)
  assert.ok(asked, 'The page painted a folded dock before the scene was there')
  const folded = await scene('folded')
  const [left, top, , bottom] = folded.place.viewport
  assert.ok(after.place.viewport[0] - left > 100 * scale, 'The dock did not fold')
  empty('folded', await folded.crop([left, top, after.place.viewport[0], bottom]))
  await page.evaluate(tab => {
    const { viewer } = window.__oip.view.session
    clearInterval(window.wide)
    delete viewer.draw
    delete viewer.sync
    document.querySelector(tab).click()
  }, tab)
  await rest('unfolded')
}

/** The window shows the page as Chromium draws it, wherever that is opaque. */
async function matchPage(page, child, name) {
  const path = join(dir, name + '-window.png')
  clientShot(child, path)
  const shot = await page.screenshot({ path: join(dir, name + '-page.png'), omitBackground: true })
  const { data, info } = await sharp(shot).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const own = await sharp(path).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  // The page also covers a pixel that a fractional scale leaves half inside the window, and
  // CDP's screenshot rounds a fractional visualViewport height up once more at 1.25x.
  const { width, height } = own.info
  assert.ok([info.width - width, info.height - height].every(n => n >= 0 && n <= 2), 'The page has another size than the window')
  let opaque = 0, same = 0
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = 4 * (y * info.width + x), j = 3 * (y * width + x)
    if (data[i + 3] < 255) continue
    opaque++
    same += [0, 1, 2].every(k => Math.abs(data[i + k] - own.data[j + k]) < 5)
  }
  console.log(name, 'opaque page', opaque / width / height, 'the same in the window', same / opaque)
  assert.ok(opaque > .2 * width * height && same > .995 * opaque, 'The window does not show the page')
}

/** Every paint of the page so far: whether it waited for the GPU to read a texture, and whether it was shown. */
const paints = child => readdirSync(dir).filter(name => name.startsWith('paints-' + child.pid))
  .flatMap(name => readFileSync(join(dir, name), 'utf8').trim().split('\n'))
  .map(line => line.split(',').map(Number)).map(p => ({ waited: p[3] > 0, shown: p[6] === 1 }))

// Chromium draws with the processor where it finds no usable GPU, and then lends pixels in place of textures.
async function checkSoftware() {
  process.env.OIP_CEF_SOFTWARE = '1'
  const { browser, child, page } = await openNative({ dir, size, exe, scale: 1.25 }).finally(() => { delete process.env.OIP_CEF_SOFTWARE })
  try {
    await matchSurface(page, child, 'software')
    await matchPage(page, child, 'software')
    clientShot(child, undefined, { width: 1333, height: 840 })
    await page.waitForFunction(() => Math.abs(innerWidth - 1333 / 1.25) < 20)
    await matchSurface(page, child, 'software-resized')
    await matchPage(page, child, 'software-resized')
    const all = paints(child)
    assert.ok(all.length > 5 && all.at(-1).shown && all.every(p => !p.waited), 'Chromium did not draw with the processor')
    // Chromium paints inside the call that asks for it here, so a lost GPU must not ask from within a paint.
    const devices = await page.evaluate(() => {
      const host = window.__oipNative, devices = host.devices
      void host.loseDevice()
      return devices
    })
    await page.waitForFunction(n => window.__oipNative.devices > n && typeof window.__oipNative.idle === 'function' &&
      !window.__oip.assetsBusy() && window.__oip.view.getStats().drawCalls > 0, devices, { timeout: 90000 })
    await matchSurface(page, child, 'software-recovered')
    await matchPage(page, child, 'software-recovered')
  } finally {
    await browser.close()
    if (spawnedPids.has(child.pid)) child.kill()
  }
}

async function check(scale) {
  const { browser, child, page } = await openNative({ dir, size, exe, scale })
  try {
    await matchSurface(page, child, 'editor-' + scale)
    await matchPage(page, child, 'editor-' + scale)
    assert.ok(paints(child).some(p => p.waited), 'Chromium did not draw with the GPU')
    assert.equal(await page.evaluate(() => devicePixelRatio), scale)
    await checkDocks(page, child, scale)
    await matchSurface(page, child, 'docks-' + scale)
    const project = page.locator('[data-testid="project-menu"]')
    assert.ok(await project.getAttribute('title'))
    await project.click()
    const menu = page.locator('.project-popover')
    await menu.waitFor()
    clientShot(child, join(dir, 'menu-' + scale + '.png'))
    await page.keyboard.press('Escape')
    await menu.waitFor({ state: 'hidden' })
    await page.keyboard.press('Control+Shift+P')
    const input = page.locator('.palette-input')
    await input.waitFor()
    assert.ok(await input.evaluate(el => document.activeElement === el))
    await input.fill('settings')
    await page.locator('.palette-item .palette-label').first().filter({ hasText: 'Settings' }).waitFor()
    clientShot(child, join(dir, 'palette-' + scale + '.png'))
    await page.keyboard.press('Enter')
    const dialog = page.locator('[data-shortcuts-overlay]')
    await dialog.waitFor()
    clientShot(child, join(dir, 'dialog-' + scale + '.png'))
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })

    const start = await page.evaluate(() => {
      const { view } = window.__oip
      const canvas = view.session.canvas
      const rect = canvas.getBoundingClientRect()
      canvas.addEventListener('gotpointercapture', e => { window.captured = e.pointerId }, { once: true })
      return { pose: view.cameraPose(), x: rect.left + 45, y: rect.top + rect.height / 2, width: innerWidth }
    })
    await page.mouse.move(start.x, start.y)
    await page.mouse.down({ button: 'middle' })
    await page.mouse.move(start.x - 120, start.y + 10, { steps: 8 })
    assert.ok(await page.evaluate(() => window.__oip.view.session.canvas.hasPointerCapture(window.captured)))
    await page.mouse.up({ button: 'middle' })
    await page.waitForFunction(() => !window.__oip.view.session.canvas.hasPointerCapture(window.captured))
    assert.notDeepEqual(await page.evaluate(() => window.__oip.view.cameraPose()), start.pose)

    clientShot(child, undefined, { width: 1320, height: 840 })
    await page.waitForFunction(w => innerWidth < w, start.width)
    await matchSurface(page, child, 'resized-' + scale)
  } finally {
    await browser.close()
    if (spawnedPids.has(child.pid)) child.kill()
  }
}

const { vite } = await startServer({ production: true, distDir: join(dirname(exe), 'dist') })
try {
  await check(1)
  await check(1.25)
  await checkSoftware()
} finally { vite.kill() }
