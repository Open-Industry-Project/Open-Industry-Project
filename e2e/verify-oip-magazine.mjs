// A passive OIP Script part owns a real stock queue with no callback.
import assert from 'node:assert/strict'
import { startServer } from './_server.mjs'
import { launchWebGpu } from './_webgpuBrowser.mjs'

const { url, vite } = await startServer({ production: process.argv.includes('--production') })
const browser = await launchWebGpu()
try {
  const page = await browser.newPage({ viewport: { width: 980, height: 660 } })
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  page.setDefaultTimeout(60000)
  await page.addInitScript(() => localStorage.setItem('oip-web/tutorial-done', '1'))
  await page.goto(url + '?hook', { waitUntil: 'domcontentloaded', timeout: 120000 })
  await page.waitForFunction(() => window.__oip?.controller && !window.__oip.assetsBusy())
  await page.evaluate(() => {
    const { store, controller } = window.__oip
    const pkg = {
      id: 'acme.magazine', name: 'Shaft', format: 7, geometry: { kind: 'rig', joints: [], links: [
        { name: 'mag', shape: { kind: 'frame' }, offset: [0, 0.22, 0],
          grip: { zone: { size: [0.18, 0.09, 0.12] } }, array: { count: 'capacity', step: [0, 0.42, 0], posable: true },
          magazine: { part: 'oip.box', out: 'down', travel: 0.44, startsFull: true } },
      ] },
      params: { capacity: { type: 'number', default: 3, min: 1, max: 6, step: 1 } },
      behavior: 'oip Magazine { param capacity: number = 3 { min: 1, max: 6, step: 1 }; passive; }',
    }
    const part = { id: 'm', type: 'part', packageId: pkg.id, position: [0, 1, 0], rotationY: 0, params: {} }
    // The part's magazine declares its dependency on the stock box.
    store.loadScene({ version: store.getState().scene.version, packages: [pkg], parts: [part] })
    store.setStProgram('')
    controller.recording.enable(true)
    controller.run()
    controller.setPaused(true)
  })
  await page.waitForFunction(() => window.__oip.sim.physicsInfo?.variant && !window.__oip.assetsBusy())
  const run = await page.evaluate(async () => {
    const { controller, sim } = window.__oip
    const sample = async until => {
      await controller.stepBy({ until })
      const frame = controller.lastFrame
      return { variant: sim.physicsInfo.variant, compiled: sim.stepStats.nativeSceneCompiled,
        steps: sim.stepStats.rustSteps, count: frame.count, y: [1, 4, 7].map(i => frame.positions[i]),
        copies: frame.subPoses.m.mag.instances.map(pose => pose.position[1]) }
    }
    const full = await sample(1.5)
    sim.dispense('m', 'mag')
    const moving = await sample(2)
    const released = await sample(4)
    const log = await sim.readRun()
    controller.stop()
    return { full, moving, released, requests: log.inputs.filter(e => e.input.type === 'dispense') }
  })
  assert.deepEqual(errors, [])
  for (const frame of [run.full, run.moving, run.released]) {
    assert.equal(frame.variant, 'rust-wasm')
    assert.equal(frame.compiled, true)
    assert.equal(frame.count, 3)
    assert.equal(frame.copies.length, 3)
  }
  assert.equal(run.released.steps, 240)
  assert.deepEqual(run.requests, [{ step: 90, input: { type: 'dispense', partId: 'm', link: 'mag' } }])
  assert.ok(Math.abs(run.full.y[0] - 1.22) < 0.001)
  assert.ok(run.moving.y[0] < run.full.y[0] && Math.abs(run.moving.y[0] - 1 - run.moving.copies[0]) < 0.001)
  assert.ok(Math.abs(run.released.y[0] - 0.2) < 0.001)
  for (const row of [1, 2]) {
    assert.ok(run.released.y[row] < run.full.y[row])
    assert.ok(Math.abs(run.released.y[row] - 1 - run.released.copies[row]) < 0.001)
  }
  console.log('Linked OIP magazine filled three positions, released one box and advanced the queue in 240 Rust steps')
} finally {
  await browser.close()
  vite.kill('SIGTERM')
}
