// Capture in the editor with a separate PLC worker. Replay in locked-down Node with inline scans.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { startServer } from './_server.mjs'

function fakeAgentBridge() {
  const bridge = { tools: null, onCall: null, replies: new Map(), next: 1 }
  window.__agentBridge = bridge
  window.oipAgent = {
    serve: (tools) => (bridge.tools = tools),
    onCall: (cb) => ((bridge.onCall = cb), () => (bridge.onCall = null)),
    reply: (id, r) => bridge.replies.get(id)?.(r),
  }
  window.__agentCall = (name, args) =>
    new Promise((resolve) => {
      const id = bridge.next++
      bridge.replies.set(id, (r) => resolve(r.ok ? { ok: true, value: JSON.parse(r.text) } : r))
      bridge.onCall({ id, name, args })
    })
}

const { port, vite } = await startServer()
const browser = await chromium.launch({ headless: true })
try {
  const page = await browser.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.addInitScript(fakeAgentBridge)
  await page.addInitScript(() => localStorage.setItem('oip-web/tutorial-done', '1'))
  await page.goto(`http://localhost:${port}/app/?scene=demo&plcthread&hook`)
  await page.waitForFunction(() => window.__agentBridge?.tools && window.__oip?.controller && !window.__oip.assetsBusy(), null, { timeout: 120000 })
  await page.evaluate(() => window.__oip.controller.run())
  await page.waitForFunction(() => window.__oip.controller.lastFrame?.simTime > 2, null, { timeout: 60000 })
  const start = await page.evaluate(() => {
    const { controller: c, store } = window.__oip
    const parts = store.getState().scene.parts
    const stop = parts.find(p => p.name === 'Dock E-stop')
    const box = parts.filter(p => p.packageId === 'oip.box')[1]
    if (!stop || !box) throw Error('Missing demo fixtures')
    c.sim.usePart(stop.id)
    c.sim.freezeBody(box.id, true)
    c.setTimeScale(2)
    return { time: c.lastFrame.simTime, threaded: c.stepStats.plcThread, box: box.id, stop: stop.id }
  })
  assert.ok(start.threaded)
  await page.waitForFunction(t => window.__oip.controller.lastFrame.simTime > t + 1, start.time)
  const paused = await page.evaluate(async ({ box, stop }) => {
    const c = window.__oip.controller
    c.setPaused(true)
    await c.sim.stepBy({ steps: 7 })
    c.sim.freezeBody(box, false)
    c.sim.usePart(stop)
    c.sim.setForces({ EStopDock: true })
    await c.sim.stepBy({ steps: 13 })
    c.sim.setForces({})
    c.setTimeScale(1)
    c.setPaused(false)
    return c.lastFrame.simTime
  }, start)
  await page.waitForFunction(t => window.__oip.controller.lastFrame.simTime > t + 2, paused)
  const log = await page.evaluate(async () => {
    const c = window.__oip.controller
    c.setPaused(true)
    await c.sim.stepBy({ until: 60 })
    c.recording.enable(false)
    await c.sim.stepBy({ steps: 2 })
    return c.sim.readRun()
  })
  assert.deepEqual(errors, [])
  assert.equal(log?.cutoff, 'disabled')
  assert.equal(log.end, log.hz * 60)
  assert.ok(log.checks.length === 60 && log.checks.every(c => c.plc !== null))
  assert.equal(log.inputs.filter(i => i.input.type === 'freezeBody').length, 2)
  assert.equal(log.inputs.filter(i => i.input.type === 'usePart').length, 2)
  assert.equal(log.inputs.filter(i => i.input.type === 'setForces').length, 2)
  console.log('Captured', log.end, 'steps', log.inputs.map(i => [i.step, i.input.type]))
  const call = (name, args = {}) => page.evaluate(([n, a]) => window.__agentCall(n, a), [name, args])
  const live = await call('inspect_recording', { includeInputs: true })
  assert.equal(live.value?.total, log.inputs.length, live.error)
  await page.evaluate(() => window.__oip.controller.stop())
  const stopped = await call('inspect_recording', { includeInputs: true })
  assert.deepEqual(stopped, live)
  assert.ok(!JSON.stringify(stopped).includes('PROGRAM '))
  const result = await call('retest_run', { baselineOnly: true })
  console.log('Reproduction', result.error ?? result.value.checked)
  assert.equal(result.value?.verified, true, result.error)
  assert.equal(result.value.checked, 60)
  assert.equal(result.value.cutoff, 'disabled')
  await page.evaluate(() => {
    const { store } = window.__oip
    const source = store.getState().stProgram
    const changed = source.replaceAll('T#600ms', 'T#100ms')
    if (changed === source) throw Error('Demo timer missing')
    store.setStProgram(changed)
  })
  const changed = await call('retest_run')
  console.log('Retest', changed.error ?? changed.value.retest?.firstPlcDifference)
  assert.equal(changed.value?.verified, true, changed.error)
  assert.equal(changed.value.programChanged, true)
  assert.ok(changed.value.retest.firstPlcDifference > 0)
  assert.deepEqual(await call('inspect_recording', { includeInputs: true }), live)
  const pressed = log.inputs.find(i => i.input.type === 'usePart').step / log.hz
  const scenario = { name: 'Dock stop recorded', duration: 6, checks: [{ at: pressed + 0.5, tag: 'EStopDock', equals: false }] }
  const failing = await call('manage_test', { action: 'from_run', ...scenario, checks: [{ ...scenario.checks[0], equals: true }] })
  assert.equal(failing.value?.saved, false, failing.error)
  assert.equal((await call('run_test', { listOnly: true })).value.some(t => t.name === scenario.name), false)
  const saved = await call('manage_test', { action: 'from_run', ...scenario })
  console.log('Saved regression', saved)
  assert.equal(saved.value?.saved, true, saved.error)
  const spec = (await call('run_test', { listOnly: true })).value.find(t => t.name === scenario.name)
  assert.equal(spec.uses.length, 2)
  assert.deepEqual(spec.actions.map(a => a.type), ['freezeBody', 'freezeBody', 'setForces', 'setForces'])
  assert.equal((await call('run_test', { spec })).value.ok, true)
  assert.equal((await call('manage_test', { action: 'from_run', ...scenario })).ok, false)
  await page.evaluate(() => {
    const { controller: c } = window.__oip
    c.run()
    c.setPaused(true)
  })
  assert.equal((await call('inspect_recording', { includeInputs: true })).ok, false)
  await page.evaluate(() => window.__oip.controller.stop())
  await page.evaluate(async () => {
    const { controller: c } = window.__oip
    c.recording.enable(true)
    c.run()
    c.setPaused(true)
    await c.stepBy({ steps: 65 })
    c.stop()
  })
  const fresh = await call('inspect_recording', { includeInputs: true })
  assert.equal(fresh.ok, true, fresh.error)
  assert.ok(fresh.value.endStep >= 65 && fresh.value.endStep < log.end && !fresh.value.cutoff)
  await page.evaluate(() => window.__oip.store.loadScene({ version: 4, parts: [] }))
  assert.equal((await call('inspect_recording', { includeInputs: true })).ok, false)
  assert.deepEqual(errors, [])
  const dir = mkdtempSync(join(tmpdir(), 'oip-reproduction-'))
  const path = join(dir, 'demo.json')
  try {
    writeFileSync(path, JSON.stringify(log))
    execFileSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', 'src/sim/replayRun.test.ts', '-t', 'reproduces the editor demo', '--silent=false'], {
      stdio: 'inherit', env: { ...process.env, OIP_DEMO_RUN: path, OIP_REPLAY_BENCH: process.argv.includes('--bench') ? '1' : '' },
    })
  } finally {
    unlinkSync(path)
    rmdirSync(dir)
  }
} finally {
  await browser.close()
  vite.kill()
}
