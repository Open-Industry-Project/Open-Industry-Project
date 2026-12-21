// Replay the same wgpu draws directly on the control page. Compare the
// resulting pixels after edits, playback and a change of camera.
import assert from 'node:assert/strict'
import { launchWebGpu } from './_webgpuBrowser.mjs'
import { startServer } from './_server.mjs'
import { cleanShot } from './_shot.mjs'
import { auditRows, cameraFrames, changedPixels, observeBundles, rendered } from './_viewport.mjs'

async function measure(page) {
  const read = () => page.evaluate(() => {
    const { directCalls, bundledCalls } = window.backdropDraws
    return { directCalls, bundledCalls, frames: window.__oip.view.getStats().submittedFrames }
  })
  const start = await read()
  const times = await page.evaluate(cameraFrames, { duration: 3000 })
  const end = await read()
  const frames = end.frames - start.frames
  if (frames < 1) throw Error('No frames rendered')
  times.sort((a, b) => a - b)
  return {
    med: times[Math.floor(times.length / 2)], p95: times[Math.floor(times.length * 0.95)],
    direct: (end.directCalls - start.directCalls) / frames,
    bundled: (end.bundledCalls - start.bundledCalls) / frames,
  }
}

async function runMode(browser, direct) {
  const tag = direct ? 'nobundle' : 'bundle'
  const errors = []
  const page = await browser.newPage({ viewport: { width: 1600, height: 950 } })
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()) })
  page.on('pageerror', e => errors.push(String(e)))
  await page.addInitScript(observeBundles, direct)
  await page.addInitScript(() => localStorage.setItem('oip-web/tutorial-done', '1'))
  await page.goto('http://localhost:' + port + '/app/?hook&scene=demo&webgpu')
  await rendered(page)
  assert.equal(await page.evaluate(() => window.__oip.view.getStats().backend), 'WebGPU')
  const shot = async name => {
    await rendered(page)
    await page.evaluate(auditRows)
    return cleanShot(page, 'e2e/shots/rb-' + tag + '-' + name + '.png')
  }
  const idle = await shot('idle')
  await page.waitForTimeout(1000)
  const noise = await changedPixels(idle, await shot('idle2'))
  const deletedId = await page.evaluate(() => {
    const { store } = window.__oip
    const part = store.getState().scene.parts.find(p => p.packageId === 'oip.roller-conveyor')
    store.select(part.id)
    store.deleteSelection()
    if (store.getState().scene.parts.some(p => p.id === part.id)) throw Error('Delete did not remove part')
    return part.id
  })
  const removed = await shot('delete')
  assert.ok(await changedPixels(idle, removed) > noise, 'Deleted machine still visible')
  await page.keyboard.press('Control+z')
  await page.waitForFunction(id => window.__oip.store.getState().scene.parts.some(p => p.id === id), deletedId)
  const undo = await shot('undo')
  await page.evaluate(() => window.__oip.controller.run())
  await page.waitForFunction(() => window.__oip.controller.lastFrame?.simTime >= 3)
  const playing = await shot('running')
  await page.evaluate(() => window.__oip.controller.stop())
  const stopped = await shot('stopped')
  const normal = await measure(page)
  await page.evaluate(() => {
    const { view } = window.__oip
    const p = view.cameraPose()
    view.setCameraPose({ ...p,
      px: p.tx + (p.px - p.tx) * 1.25 ** 6,
      py: p.ty + (p.py - p.ty) * 1.25 ** 6,
      pz: p.tz + (p.pz - p.tz) * 1.25 ** 6,
    }, { instant: true })
  })
  const zoomed = await shot('zoomed')
  const far = await measure(page)
  await page.close()
  const drift = await changedPixels(stopped, idle)
  const ran = await changedPixels(playing, idle)
  console.log(tag, { noise, drift, ran, normal, far })
  assert.deepEqual(errors, [])
  assert.ok(ran > noise)
  return { noise, drift, idle, removed, undo, zoomed, stopped, normal, far, deletedId }
}

const { port, vite } = await startServer()
try {
  const browser = await launchWebGpu({ args: ['--disable-gpu-vsync', '--disable-frame-rate-limit'] })
  try {
    const base = await runMode(browser, true)
    const bundle = await runMode(browser, false)
    assert.equal(base.deletedId, bundle.deletedId)
    for (const k of ['normal', 'far']) {
      assert.equal(base[k].bundled, 0)
      assert.ok(bundle[k].bundled > 0 && bundle[k].direct < base[k].direct * 0.7)
    }
    const limit = Math.max(0.004, 3 * Math.max(base.noise, bundle.noise))
    for (const k of ['idle', 'removed', 'undo', 'zoomed', 'stopped']) {
      const ratio = await changedPixels(base[k], bundle[k])
      console.log(k, ratio, 'limit', limit)
      assert.ok(ratio <= limit, k)
    }
    assert.ok(Math.abs(base.drift - bundle.drift) <= limit)
  } finally {
    await browser.close()
  }
} finally {
  vite.kill()
}
