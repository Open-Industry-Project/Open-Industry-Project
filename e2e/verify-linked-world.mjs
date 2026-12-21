// Exercise the linked browser Wasm world through the editor's real command queue.
// A separate PLC, worker or the compatibility host would not exercise this path.
import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import { startServer } from './_server.mjs'
import { verifyWorldBus } from './probes/world-bus.mjs'
import { verifyWorldHandoff } from './probes/world-handoff.mjs'

const { port, vite } = await startServer({ readyTimeoutMs: 90000, production: process.argv.includes('--production') })
const browser = await chromium.launch({ headless: true, args: ['--enable-unsafe-webgpu', '--disable-features=CalculateNativeWinOcclusion'] })
const errors = []
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  await page.routeWebSocket(url => url.hostname === 'localhost' && url.port === String(port) && url.searchParams.has('token'), () => {})
  page.on('pageerror', error => { errors.push(error.message); console.error(error) })
  page.on('console', line => {
    if (line.type() === 'error' || line.text().includes('[sim]')) console.log(line.text())
  })
  await page.addInitScript(() => localStorage.setItem('oip-web/tutorial-done', '1'))
  await page.goto(`http://localhost:${port}/app/?hook&world=wasm`)
  await page.waitForFunction(() => window.__oip?.controller && window.__oip.getPackage?.('oip.belt-conveyor'), null,
    { timeout: 120000 })
  await page.evaluate(() => {
    const { store, controller } = window.__oip
    store.loadScene({ version: 4, parts: [
      { id: 'line', type: 'part', packageId: 'oip.belt-conveyor', position: [0, 0.8, 0], rotationY: 0,
        params: { runTag: 'RunBelt', runningTag: 'Moving', speed: 1, enableComms: true } },
      { id: 'feed', type: 'part', packageId: 'oip.box-spawner', position: [0.4, 1.3, 0], rotationY: 0,
        params: { boxesPerMinute: 30 } },
    ] })
    store.loadStProgram(`VAR_INPUT Moving : BOOL; END_VAR
VAR_OUTPUT RunBelt : BOOL; END_VAR
VAR Count : DINT; Slots : ARRAY[0..4999] OF DINT; Echo : BOOL; END_VAR
RunBelt := TRUE;
Count := Count + 1;
Slots[4999] := Count;
Echo := Moving;`)
    controller.run()
  })
  await page.waitForFunction(() => (window.__oip.sim.plcState?.watch?.Count ?? 0) >= 10, null, { timeout: 90000 })
  const result = await page.evaluate(async () => {
    const { sim, controller } = window.__oip
    sim.setPaused(true)
    await sim.stepBy({ steps: 1 })
    const before = sim.plcState.watch.Count
    const high = sim.plcState.watch['Slots[4999]']
    sim.setForces({ Count: 71 })
    const stepped = await sim.stepBy({ steps: 60 })
    const held = sim.plcState.watch.Count
    sim.setForces({})
    // Clearing a force first completes the PLC releases due at this boundary.
    // Only subsequent releases increment Count without the hold.
    await sim.stepBy({ steps: 0 })
    const resumed = sim.plcState.watchScans
    await sim.stepBy({ steps: 60 })
    const releasedScans = sim.plcState.watchScans - resumed
    const { Count, Echo } = sim.plcState.watch
    const { rustSteps, nativeSceneCompiled, nativePlcScans, nativeWorld } = sim.stepStats
    const variant = sim.physicsInfo.variant
    controller.stop()
    return { before, high, held, Count, Echo, releasedScans, rustSteps, nativeSceneCompiled, nativePlcScans, nativeWorld, variant, stepped }
  })
  console.log('Linked world', result)
  assert.equal(result.variant, 'rust-wasm')
  assert.equal(result.nativeWorld, undefined)
  assert.equal(result.nativeSceneCompiled, true)
  assert.ok(result.rustSteps > 120 && result.nativePlcScans > 200)
  assert.equal(result.stepped.steps, 60)
  assert.equal(result.before, result.high)
  assert.equal(result.held, 71)
  assert.ok(result.releasedScans >= 98 && result.releasedScans <= 100)
  assert.equal(result.Count, result.held + result.releasedScans)
  assert.equal(result.Echo, true)
  assert.deepEqual(errors, [])
  console.log('PASS linked browser simulation, indexed watch, force, clear and fixed steps')

  await page.goto(`http://localhost:${port}/app/?hook`)
  await page.waitForFunction(() => window.__oip?.controller && window.__oip.getPackage?.('oip.belt-conveyor'), null,
    { timeout: 120000 })
  await page.evaluate(() => {
    const { store, controller } = window.__oip
    store.loadStProgram('')
    store.loadScene({ version: 4, parts: [
      { id: 'line', type: 'part', packageId: 'oip.belt-conveyor', position: [0, 0.8, 0], rotationY: 0, params: {} },
      { id: 'feed', type: 'part', packageId: 'oip.box-spawner', position: [0, 1.3, 0], rotationY: 0, params: {} },
    ] })
    controller.run()
  })
  await page.waitForFunction(() => window.__oip.controller.lastFrame?.simTime > 0.25, null, { timeout: 90000 })
  const auto = await page.evaluate(() => {
    const { sim, controller, store } = window.__oip
    const { rustSteps, nativeSceneCompiled } = sim.stepStats
    const linked = sim.linkedReplay
    controller.stop()
    store.loadStProgram('VAR Count : DINT; END_VAR Count := Count + 1;')
    controller.run()
    return { rustSteps, nativeSceneCompiled, linked }
  })
  assert.equal(auto.linked, true)
  assert.equal(auto.nativeSceneCompiled, true)
  assert.ok(auto.rustSteps > 0)
  await page.waitForFunction(() => (window.__oip.sim.plcState?.watch?.Count ?? 0) >= 10, null, { timeout: 90000 })
  const attached = await page.evaluate(() => {
    const { sim, controller } = window.__oip
    const state = { scanned: sim.stepStats.nativePlcScans > 0, linked: sim.linkedReplay }
    controller.stop()
    return state
  })
  assert.deepEqual(attached, { scanned: true, linked: true })
  assert.deepEqual(errors, [])
  console.log('PASS automatic Rust world with and without an attached PLC')

  await page.evaluate(() => {
    const { controller, store } = window.__oip
    store.loadScene({ version: 4, parts: [] })
    store.loadStProgram('VAR_OUTPUT Counter : DINT; END_VAR Counter := Counter + 1;')
    controller.run()
  })
  await page.waitForFunction(() => (window.__oip.sim.plcState?.watch?.Counter ?? 0) >= 10, null, { timeout: 90000 })
  const empty = await page.evaluate(() => {
    const { sim, controller } = window.__oip
    const state = { compiled: sim.stepStats.nativeSceneCompiled, linked: sim.linkedReplay }
    controller.stop()
    return state
  })
  assert.deepEqual(empty, { compiled: true, linked: true })
  console.log('PASS controller-only program on the automatic linked Rust world')

  await verifyWorldBus(page, { native: false })
  assert.deepEqual(errors, [])

  await page.goto(`http://localhost:${port}/app/?hook&scene=demo`)
  await page.waitForFunction(() => window.__oip?.getPackage?.('oip.push-button') &&
    window.__oip.store.getState().scene.parts.length > 300 && window.__oip.assetsBusy?.() === false,
  null, { timeout: 120000 })
  const baseline = await page.evaluate(async () => {
    const { controller, sim } = window.__oip
    controller.recording.enable(true)
    controller.run()
    controller.setPaused(true)
    const reply = await controller.stepBy({ until: 90 })
    if (reply?.simTime !== 90 || reply.interrupted || !sim.stepStats.nativeSceneCompiled)
      throw Error('Expected a 90-second palletizer run from the linked Rust scene compiler')
    const { end, checks, hz } = await sim.readRun()
    return { end, checks, hz }
  })
  assert.equal(baseline.checks.length, 90)
  const transfer = await page.evaluate(verifyWorldHandoff, { ...baseline, native: false })
  await page.evaluate(() => window.__oip.controller.stop())
  assert.deepEqual(errors, [])
  console.log('PASS Rust breakpoint and script hot reload with verified history', transfer)
} finally {
  await browser.close()
  vite.kill()
}
