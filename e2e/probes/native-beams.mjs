// Exercise native motion after the timed scenes in verify-native-editor.mjs.
import assert from 'node:assert/strict'
import { copyFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import sharp from 'sharp'
import { look, pose, settle } from './floor-scenes.mjs'

function sensorLine() {
  const { store, getPackage } = window.__oip
  const { scene, bundledPackages } = store.getState()
  const parts = [], packages = []
  function add(name, id, position, overrides) {
    const packageId = 'oip.' + name
    const pkg = bundledPackages?.find(p => p.id === packageId) ?? getPackage(packageId)
    const params = {}
    for (const [key, spec] of Object.entries(pkg.params)) if ('default' in spec) params[key] = spec.default
    packages.push(pkg)
    parts.push({ id, type: 'part', packageId, position, rotationY: 0, params: { ...params, ...overrides } })
  }
  add('roller-conveyor', 'bed', [0, 1, 0], { length: 6, width: 1.5, standHeight: 1,
    fpmUnits: false, speed: 1, leftGuard: false, rightGuard: false })
  add('color-sensor', 'eye', [0, 1, -.85], { maxRange: 1.6, showBeam: true })
  add('box', 'case', [-1.2, 1.2, 0], { length: .8, color: '#2255ff' })
  store.loadScene({ version: scene.version, parts, packages })
}

// Sample halfway between the sensor and the near side of the box. The box
// itself cannot supply the blue pixels in this patch.
async function sample(page, output, name, stalled = false) {
  const result = await page.evaluate(async stalled => {
    const { controller, view } = window.__oip
    const host = window.__oipNative
    await host.idle()
    const point = view.worldToScreen(0, 1.1, -.5)
    const bounds = view.session.canvas.getBoundingClientRect()
    if (stalled) {
      controller.setPaused(false)
      const deadline = performance.now() + 5000
      while (controller.lastFrame.simTime < .78 && performance.now() < deadline) {
        await new Promise(requestAnimationFrame)
      }
      await host.idle()
    }
    const before = controller.lastFrame
    const start = performance.now()
    if (stalled) while (performance.now() - start < 340) { /* let the worker advance the carton */ }
    const capture = fetch('/__native/' + host.token + '/capture', { method: 'POST' })
    if (stalled) while (performance.now() - start < 650) { /* keep the editor still through the readback */ }
    const until = Date.now()
    const response = await capture
    if (!response.ok) throw Error(await response.text())
    return { x: Math.round(point.x - bounds.x), y: Math.round(point.y - bounds.y),
      hit: before.beamHits.eye.lens.hit, simTime: before.simTime, until }
  }, stalled)
  const path = join(output, 'viewport.png')
  if (stalled) assert.ok(statSync(path).mtimeMs <= result.until + 1, 'Frame arrived after the editor resumed')
  copyFileSync(path, join(output, 'beam-' + name + '.png'))
  const bytes = await sharp(path).removeAlpha()
    .extract({ left: result.x - 4, top: result.y - 4, width: 9, height: 9 }).raw().toBuffer()
  let blue = 0, green = 0
  for (let i = 0; i < bytes.length; i += 3) {
    const r = bytes[i], g = bytes[i + 1], b = bytes[i + 2]
    if (b > 160 && b > g + 40 && b > r + 50) blue++
    if (g > 160 && g > b + 50 && g > r + 50) green++
  }
  return { green, blue, hit: result.hit, simTime: result.simTime }
}

export async function verifyNativeBeams(page, output) {
  await page.evaluate(sensorLine)
  await settle(page)
  await look(page, pose([.28, 2.05, -1.6, 0, 1.1, -.2]))
  await settle(page)
  const advance = until => page.evaluate(async until => {
    const c = window.__oip.controller
    c.setPaused(true)
    const step = await c.stepBy({ until })
    if (step?.interrupted || step?.breakpoint) throw Error('Sensor scene interrupted')
  }, until)
  try {
    await page.evaluate(() => {
      const c = window.__oip.controller
      c.run()
      c.setPaused(true)
    })
    await advance(.7)
    await settle(page)
    const clear = await sample(page, output, 'clear')
    const crossing = await sample(page, output, 'crossing', true)
    await advance(2)
    await settle(page)
    const passed = await sample(page, output, 'passed')
    for (const state of [clear, passed]) {
      assert.ok(!state.hit && state.green > 12 && !state.blue, 'Expected a clear green beam ' + JSON.stringify(state))
    }
    assert.ok(!crossing.hit && crossing.blue > 12 && !crossing.green,
      'Native beam did not change independently of the clear editor sample ' + JSON.stringify(crossing))
    console.log('PASS native sensor pixels during stalled Play and after handback', { clear, crossing, passed })
  } finally {
    await page.evaluate(() => window.__oip.controller.stop())
  }
}
