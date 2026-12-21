import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import sharp from 'sharp'
import { startServer } from './_server.mjs'
import { launchWebGpu } from './_webgpuBrowser.mjs'
import { cleanShot } from './_shot.mjs'
import { floorBuilds, watchFloorPage, views, rollerBank, pose, place, settle, look, operate, observe } from './probes/floor-scenes.mjs'
import { checkFloor, panError, regions } from './probes/floor-metrics.mjs'

const gl = process.argv.includes('--webgl')
const backend = gl ? 'WebGL' : 'WebGPU'
const output = join(process.env.OIP_VIEW_SHOTS ?? 'e2e/shots/floor', backend)
const pans = [[.00072, .00032], [.00165, -.00053], [.0063, .0024], [.027, -.011]]
const results = {}
const errors = []

function inspect() {
  const { view, controller, store } = window.__oip
  const { brightness, floorRoughness } = store.getState().scene.parts.find(p => p.type === 'building').params
  const rect = [...document.querySelectorAll('canvas')].sort((a, b) =>
    b.clientWidth*b.clientHeight - a.clientWidth*a.clientHeight)[0].getBoundingClientRect()
  const screen = (x, y, z) => {
    const p = view.worldToScreen(x, y, z)
    return [p.x - rect.left, p.y - rect.top]
  }
  const f = controller.lastFrame
  const i = f?.partIds?.indexOf('unit_2') ?? -1
  const box = i >= 0 ? [...f.positions.slice(i*3, i*3+3)] : null
  return {
    pose: view.cameraPose(), brightness, floorRoughness, passes: window.floorPasses, probe: window.__oipFloorProbe?.captures,
    lampCells: window.__oipFloorLamps?.lampCells,
    behind: screen(-13, -.85, -20.8),
    marker: screen(-.2, -1.8, 0), bottom: screen(0, 1.5, 0),
    time: f?.simTime, box, carton: box && screen(box[0], -box[1], box[2]), swivel: f?.joints?.unit_4?.j1,
    roofHidden: view.session?.warehouse.roofHidden, sides: view.session?.warehouse.sides,
    width: rect.width, height: rect.height,
  }
}

const rgb = file => sharp(file).removeAlpha().raw().toBuffer()

// Keep the same pose and render all rows, including the reflection. A
// different matrix first invalidates the cached equipment image.
async function fullDraw(page, dir, name) {
  const file = join(dir, name + '-full.png')
  const counts = await page.evaluate(async () => {
    const { viewer, navigation } = window.__oip.view.session
    const [visible] = await viewer.frame_stats()
    const draw = viewer.draw
    const matrix = navigation.camera.matrix
    const shifted = new Float32Array(matrix)
    shifted[12] += .001
    if (!viewer.draw(shifted, false, false)) throw Error('Mirror refresh failed')
    if (!viewer.draw(matrix, false, false)) throw Error('Full draw failed')
    // The editor submits the current camera again on the next animation frame.
    Object.defineProperty(viewer, 'draw', {
      configurable: true,
      value(matrix, _, retain) { return draw.call(this, matrix, false, retain) },
    })
    const [full] = await viewer.frame_stats()
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
    return { visible, full }
  })
  try {
    await cleanShot(page, file, { deselect: false })
  } finally {
    await page.evaluate(() => { delete window.__oip.view.session.viewer.draw })
  }
  const [actual, expected] = await Promise.all([rgb(join(dir, name + '.png')), rgb(file)])
  assert.ok(actual.equals(expected), name + ' changed with WebGL clipping')
  assert.ok(counts.visible > 0 && counts.visible < counts.full, name + ' triangle counts ' + JSON.stringify(counts))
  return counts
}

// At this angle one distant roller covers about a pixel. Suppress the
// individual stripes before measuring the much wider bands from aliasing.
// The near patch must still resolve the highlight on each roller.
async function checkRollers(page, dir, label, save) {
  let first
  for (const [i, tilt] of [0, .00058, .0011].entries()) {
    await look(page, pose(rollerBank, 0, tilt))
    const name = 'roller-bank-' + i
    const shot = await save(name)
    const file = join(dir, name + '.png')
    const image = sharp(file).removeAlpha().greyscale()
    const { data, info } = await image.clone().blur(1.7).raw().toBuffer({ resolveWithObject: true })
    assert.deepEqual([info.width, info.height, info.channels], [1120, 752, 1])
    const patch = (pixels, left, top, right, bottom) => {
      let sum = 0, squares = 0
      const count = (right - left) * (bottom - top)
      for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
        const v = pixels[y * info.width + x]
        sum += v
        squares += v * v
      }
      const mean = sum / count
      assert.ok(mean > 120 && mean < 220, 'Missing roller surface in ' + file)
      return Math.sqrt(Math.max(0, squares / count - mean * mean))
    }
    const distant = Math.max(patch(data, 701, 180, 760, 206), patch(data, 833, 184, 876, 209))
    const raw = await image.raw().toBuffer()
    const nearby = patch(raw, 659, 494, 799, 657)
    const pan = {}
    shot.rollers = { distant, nearby, pan }
    if (label === 'rust') assert.ok(distant < 5 && nearby > 22, 'Roller contrast in ' + file)
    // Moire can move across an otherwise smooth bank. Compare the same
    // rays at several distances, clear of the rails and gaps between beds.
    const frame = { data: await rgb(file), width: info.width, height: info.height, pose: shot.pose }
    const rows = [
      [720, 65, 749, 71], [728, 114, 755, 124], [707, 146, 755, 155],
      [701, 180, 760, 206], [833, 184, 876, 209],
    ]
    for (const [x, y, r, b] of rows) {
      patch(raw, x, y, r, b)
      if (!first) continue
      const region = [x/info.width, y/info.height, r/info.width, b/info.height]
      const { rms } = panError(first, frame, first.pose, frame.pose, region, 500)
      pan[y] = rms
      if (label === 'rust') assert.ok(rms < 3.5, 'Moving bands at row ' + y + ' in ' + file)
    }
    console.log(backend, label, 'roller bands', i, shot.rollers)
    first ??= frame
  }
}

// Capture the editor's light matrix so the full draw and the cached
// shadow comparison use the same projection as the ordinary frame.
function observeLight() {
  const { viewer } = window.__oip.view.session
  const sunlight = viewer.sunlight
  Object.defineProperty(viewer, 'sunlight', {
    configurable: true,
    value(matrix) {
      window.bankLight = matrix.slice()
      delete this.sunlight
      return sunlight.call(this, matrix)
    },
  })
}

async function checkShadows(page, dir, name, actual) {
  // A normal redraw isolates depth ties in the scene from changes to the shadow map.
  for (const [step, expected] of [
    ['full', [1, 0, 0]],
    ['build', [1, 1, 1]],
    ['reuse', [1, 0, 1]],
    ['steady', [0, 0, 0]],
  ]) {
    const stats = await page.evaluate(step => {
      const { viewer, navigation } = window.__oip.view.session
      const { bankLight, floorPasses } = window
      const before = { ...floorPasses }
      if (step === 'full') {
        // Change the projection and immediately restore it. The first
        // frame with this light must redraw every casting triangle.
        const shifted = bankLight.slice()
        shifted[12] += .2
        viewer.sunlight(shifted)
      }
      if (step !== 'steady') viewer.sunlight(bankLight)
      if (!viewer.draw(navigation.camera.matrix, true, false)) throw Error('Shadow draw failed')
      if (floorPasses.factory !== before.factory + 1) throw Error('Missing factory redraw')
      return [floorPasses.shadows - before.shadows, floorPasses.fixed - before.fixed,
        floorPasses.copies - before.copies]
    }, step)
    assert.deepEqual(stats, expected, name + ' ' + step)
    await settle(page)
    const file = join(dir, name + '-' + step + '.png')
    await cleanShot(page, file, { deselect: false })
    assert.ok(actual.equals(await rgb(file)), name + ' changed during shadow ' + step)
  }
}

// A read of the cached camera must still see a conveyor moved in from
// behind the eye. Capture the edit before forcing any other projection.
async function checkEdit(page, dir) {
  const shot = async name => {
    await settle(page)
    const file = join(dir, name + '.png')
    await cleanShot(page, file, { deselect: false })
    const actual = await rgb(file)
    if (!gl) await checkShadows(page, dir, name, actual)
    return actual
  }
  await look(page, pose([-5, 2.9, 2.3, 0, 2, 1.7]))
  const initial = await shot('bank')
  const count = () => page.evaluate(async () => (await window.__oip.view.session.viewer.frame_stats())[0])
  const before = gl && await count()
  await page.evaluate(() => {
    const { store } = window.__oip
    const { scene } = store.getState()
    const parts = scene.parts.map(p => p.id === 'unit_381'
      ? { ...p, position: [0, 2, 1.7], rotationY: Math.PI / 4 } : p)
    store.commit('Move conveyor', { ...scene, parts })
  })
  assert.ok(!initial.equals(await shot('moved')), 'Moved conveyor did not appear')
  if (gl) {
    assert.ok(await count() > before, 'Moving the conveyor did not restore clipped triangles')
    await fullDraw(page, dir, 'moved')
  }
  await page.evaluate(() => window.__oip.store.undo())
  assert.ok(initial.equals(await shot('undone')), 'Undo changed the original view')
  if (gl) assert.equal(await count(), before)
}

async function capture(browser, url, label) {
  const dir = join(output, label)
  mkdirSync(dir, { recursive: true })
  const page = await browser.newPage({ viewport: { width: 1712, height: 1006 }, deviceScaleFactor: 1, serviceWorkers: 'block' })
  watchFloorPage(page, errors)
  const book = results[label] = {}
  const original = label === 'three'
  const off = label === 'off'
  try {
    await page.addInitScript(observe, gl)
    await page.goto(url+'?scene=demo&hook'+(off ? '&nofloorreflect' : ''), { waitUntil: 'domcontentloaded' })
    await settle(page)
    const stats = await page.evaluate(() => {
      const s = window.__oip.view.getStats()
      return [s.backend, s.drawPath === 'wgpu', !!window.__THREE__]
    })
    assert.deepEqual(stats, [backend, !original, original])
    const save = async name => {
      book[name] = await page.evaluate(inspect)
      await cleanShot(page, join(dir, name+'.png'), { deselect: false })
      return book[name]
    }
    for (const [scene, group] of Object.entries(views)) {
      const bank = label === 'rust' && scene === 'large'
      if (bank && !gl) await page.evaluate(observeLight)
      await place(page, scene, original)
      for (const [name, p] of Object.entries(group)) {
        await look(page, pose(p))
        await operate(page, name)
        // The reference samples a new shell signature once per second and
        // captures it on the next matching poll. Camera motion can reuse it.
        if (original && !gl && ['dim', 'bright', 'reset', 'open', 'closed', 'noRoof', 'bare', 'noWalls', 'isolated', 'column', 'deck', 'unlitDeck', 'exposed', 'rescreened'].includes(name)) {
          await page.waitForTimeout(2100)
        }
        await save(name)
        if (gl && bank && ['facility', 'top', 'polishedLow'].includes(name)) {
          book[name].coverage = await fullDraw(page, dir, name)
        }
        if (regions[name] && !off) {
          for (const [i, step] of pans.entries()) {
            await look(page, pose(p, ...step))
            await save(name+'-'+i)
          }
          await look(page, pose(p))
          await save(name+'-back')
          if (original) assert.equal(book[name].lampCells, book[name+'-back'].lampCells, name+' lamp map changed during pan')
        }
      }
      if (scene === 'large') await checkRollers(page, dir, label, save)
      if (bank) await checkEdit(page, dir)
      if (scene === 'moving' || scene === 'rollers') await page.evaluate(() => window.__oip.controller.stop())
      console.log(backend, label, scene, Object.keys(book).length)
    }
    writeFileSync(join(dir, 'frames.json'), JSON.stringify(book, null, 2)+'\n')
  } finally {
    await page.close()
  }
}

const { url, vite } = await startServer({ production: true, distDir: process.env.OIP_AFTER_DIST })
const servers = []
let browser
try {
  browser = await launchWebGpu()
  for (const [label, origin] of await floorBuilds(url, servers)) await capture(browser, origin, label)
  assert.deepEqual(errors, [])
  await checkFloor(results, output, gl)
} finally {
  await browser?.close()
  vite.kill()
  for (const server of servers) server.close()
}
