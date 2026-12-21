// Run the editor's palletizer through the shared Rust worker with live inputs.
import assert from 'node:assert/strict'
import { createServer } from '../scripts/lib/cliVite.mjs'
import { startServer } from './_server.mjs'
import { launchWebGpu } from './_webgpuBrowser.mjs'

const { url, vite } = await startServer()
const browser = await launchWebGpu()
const cli = await createServer()
try {
  const { placement } = await cli.ssrLoadModule('/scripts/lib/palletMeasurement.ts')
  const { CELL } = await cli.ssrLoadModule('/src/editor/demo/demoScenes.ts')
  const { CARGO_KIND_PALLET } = await cli.ssrLoadModule('/src/core/frame.ts')
  const page = await browser.newPage({ viewport: {width: 1200, height: 780} })
  const errors = [], wasm = [], planners = []
  page.on('pageerror', e => errors.push(String(e)))
  page.on('request', r => {
    if (/\.wasm(?:\?|$)/i.test(r.url())) wasm.push(r.url())
    if (/\/nativePlan\.worker(?:[.-])/.test(r.url())) planners.push(r.url())
    if (/jolt[-.]/i.test(r.url())) errors.push(r.url())
  })
  page.on('console', m => { if (m.type() === 'error') console.error(m.text()) })
  await page.addInitScript(() => localStorage.setItem('oip-web/tutorial-done','1'))
  await page.goto(url + '?scene=demo&hook')
  await page.waitForFunction(() => window.__oip?.controller && !window.__oip.assetsBusy() &&
    window.__oip.store.getState().scene.parts.length > 100 && window.__oip.view.getStats().frames > 2, null, { timeout: 90000 })
  await page.evaluate(() => {
    const {controller:c,view} = window.__oip
    if (view.getStats().drawPath !== 'wgpu' || window.__THREE__) throw Error('Unexpected renderer')
    c.recording.enable(true)
    c.run()
  })
  await page.waitForFunction(() => window.__oip.controller.lastFrame?.simTime >= 1)
  const first = await page.evaluate(() => {
    const {controller:c,sim,store} = window.__oip
    c.setPaused(true)
    const scene = store.getState().scene
    const box = scene.parts.find(p => p.packageId === 'oip.box')
    const robot = scene.parts.find(p => p.packageId?.includes('six-axis-robot')).id
    const part = { ...box, parent: undefined, id: 'interaction_probe', name: 'Handling test', position:[-24, 1.5, 12] }
    store.commit('Add case', { ...scene, parts: [...scene.parts, part] })
    return { physics: sim.physicsInfo?.variant, compiled: sim.stepStats.nativeSceneCompiled, linked: sim.stepStats.rustSteps, scans: sim.stepStats.nativePlcScans, robot, joints: c.lastFrame.joints?.[robot] }
  })
  console.log('Play', first)
  assert.equal(first.physics, 'rust-wasm')
  assert.equal(first.compiled, true, 'expected Rust to compile the authored scene directly')
  assert.deepEqual(planners, [], 'the editor should not build a second static layout for this demo')
  const waitPart = visible => page.waitForFunction(visible => {
    const {controller:c,assetsBusy} = window.__oip
    return !assetsBusy() && c.lastFrame.partIds.includes('interaction_probe') === visible
  },visible,{timeout:20000})
  await waitPart(true)
  const held = await page.evaluate(async () => {
    const {controller:c,sim} = window.__oip
    const f = c.lastFrame, id = f.ids[f.partIds.indexOf('interaction_probe')]
    sim.grabBody(id)
    sim.setGrabbedPose(id, [-23, 2, 12], [0,0,0,1])
    await c.stepBy({steps:3})
    const after = c.lastFrame, i = after.ids.indexOf(id)
    return {id, pose:Array.from(after.positions.slice(i*3, i*3+3))}
  })
  console.log('Held', held)
  assert.ok(Math.hypot(held.pose[0]+23,held.pose[1]-2,held.pose[2]-12) < 0.001)
  const dropped = await page.evaluate(async id => {
    const {controller:c,sim} = window.__oip
    sim.releaseBody(id)
    await c.stepBy({until:4})
    const f = c.lastFrame
    return f.positions[f.ids.indexOf(id)*3+1]
  },held.id)
  console.log('Released', dropped)
  assert.ok(dropped > 0 && dropped < 0.6)
  await page.evaluate(() => {
    const { store } = window.__oip
    const scene = store.getState().scene
    store.commit('Remove case', { ...scene, parts: scene.parts.filter(p => p.id !== 'interaction_probe') })
  })
  await waitPart(false)
  const advance = until => page.evaluate(until => window.__oip.controller.stepBy({until}),until)
  await advance(24)
  const pallet = await page.evaluate(({x,z,kind}) => {
    const f = window.__oip.controller.lastFrame
    for (let i = 0; i < f.count; i++) if (f.kinds[i] === kind && Math.hypot(f.positions[3*i]-x,f.positions[3*i+2]-z) < 0.1)
      return f.ids[i]
  },{x:CELL.loadX,z:CELL.palletZ,kind:CARGO_KIND_PALLET})
  assert.ok(Number.isInteger(pallet),'no pallet at the load station')
  let swing = 0
  for (const until of [27,30,45,60,75,90]) {
    await advance(until)
    const joints = await page.evaluate(id => window.__oip.controller.lastFrame.joints[id],first.robot)
    for (const name of Object.keys(first.joints)) swing = Math.max(swing,Math.abs(first.joints[name]-joints[name]))
  }
  const end = await page.evaluate(async () => {
    const {controller:c,sim} = window.__oip, f = c.lastFrame
    const log = await sim.readRun()
    return { time:f.simTime, ids:Array.from(f.ids.slice(0,f.count)), positions:Array.from(f.positions),
      quats:Array.from(f.quats), physics:log?.physics, cutoff:log?.cutoff, events:log?.inputs.map(i=>i.input.type),
      ms:sim.stepStats.totalMs/sim.stepStats.steps, steps:sim.stepStats.steps }
  })
  const i = end.ids.indexOf(pallet)
  assert.ok(i >= 0)
  const poses = end.ids.flatMap((_, j) => [...end.positions.slice(3*j,3*j+3), ...end.quats.slice(4*j,4*j+4)])
  const { stacked, maxOffset, aligned } = placement({ ids: end.ids, poses }, pallet)
  console.log('Palletizer', {time:end.time,steps:end.steps,ms:end.ms,swing,pallet,stacked,maxOffset,events:end.events,wasm})
  assert.ok(swing>0.1)
  assert.equal(end.time,90)
  assert.equal(stacked,15)
  assert.equal(aligned,15)
  assert.ok(maxOffset < 0.08)
  assert.equal(end.physics,'rust')
  assert.equal(end.cutoff, undefined)
  for (const event of ['grabBody','setGrabbedPose','releaseBody']) assert.ok(end.events.includes(event),event)
  assert.ok(end.events.some(e=>e==='update' || e==='updatePatch'))
  await page.evaluate(() => window.__oip.controller.stop())
  assert.ok(first.linked > 0 && first.scans > 0, 'expected linked Rust physics steps and PLC scans')
  assert.ok(wasm.some(s=>s.includes('oipWorld')))
  assert.deepEqual(errors,[])
} finally {
  await cli.close()
  await browser.close()
  vite.kill('SIGTERM')
}
