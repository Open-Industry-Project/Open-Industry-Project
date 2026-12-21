// node e2e/probes/native-coordination.mjs [start second] [seconds]
// With no interval, start at the first second with robot motion from 30 s.
// Use --check-poses for a matched pair of arm captures instead.
// Use --production for the 1,000-part line with 200 moving loads and PLC scans.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { nativeExe as exe } from '../../scripts/lib/nativePaths.mjs'
import { factory, kinds } from '../../scripts/bench-factory/line.mjs'
import { startServer } from '../_server.mjs'
import { openNative } from '../_native-window.mjs'
import { spawnedPids } from '../_procs.mjs'
import { cpuBusyPct, cpuTimes, sampleProcs } from '../_load.mjs'
import { settle, watchFloorPage } from './floor-scenes.mjs'
import { readTimings, frameTiming } from './native-timing.mjs'

const dir = resolve('e2e/out/native-coordination', String(Date.now()))
const size = { width: 1712, height: 1006 }
const checkPoses = process.argv.includes('--check-poses')
const production = process.argv.includes('--production')
const times = process.argv.slice(2).filter(arg => arg !== '--check-poses' && arg !== '--production')
const from = Number(times[0] ?? (production ? 2 : 30)), seconds = Number(times[1] ?? 10)
if (production) assert.ok(!checkPoses && from + seconds <= 15, 'Keep loads on the line throughout the sample')
assert.ok(Number.isInteger(from) && from > 1 && Number.isInteger(seconds) && seconds > 0)

async function measure({ from, seconds }) {
  const { controller, view, sim, store } = window.__oip
  const host = window.__oipNative
  const { viewer } = view.session
  const robot = store.getState().scene.parts.find(p => p.packageId?.includes('six-axis-robot'))?.id
  const samples = {}, ops = {}, packets = []
  let active = false, lastFrame, previous, moving = 0
  const now = () => performance.now()
  const record = (key, ms) => (samples[key] ??= []).push(ms)
  const wrap = (object, name, make) => {
    if (typeof object[name] !== 'function') throw Error('Missing native hook ' + name)
    Object.defineProperty(object, name, { configurable: true, value: make(object[name].bind(object)) })
  }
  // Timers nest. The worker handler includes the controller, which includes
  // applyBoxFrame. The session's editor CPU includes flush and draw.
  for (const [object, name] of [[sim, 'onFrame'], [view, 'applyBoxFrame'], [view.session, 'flush'], [viewer, 'draw']]) {
    wrap(object, name, original => (...args) => {
      if (!active) return original(...args)
      const start = now()
      const result = original(...args)
      record(name, now() - start)
      return result
    })
  }
  const worker = sim.worker, handle = worker.onmessage.bind(worker)
  worker.onmessage = event => {
    if (!active || event.data.type !== 'frame') return handle(event)
    const t = lastFrame = now()
    handle(event)
    record('workerMessage', now() - t)
    const joints = controller.lastFrame?.joints?.[robot]
    if (joints && previous && Object.keys(joints).some(k => joints[k] !== previous[k])) moving++
    previous = joints && { ...joints }
  }
  // Record the actual byte increment. This includes length words and padding
  // for new commands too, without parsing or copying the transmitted buffers.
  wrap(viewer.batch, 'add', original => (op, ...args) => {
    const before = viewer.batch.bytes
    original(op, ...args)
    if (!active) return
    const name = op === 19 ? (args[0] ? 'bindRig' : 'bindCargo') : op
    const row = ops[name] ??= { count: 0, bytes: 0 }
    row.bytes += viewer.batch.bytes - before
    row.count++
  })
  // Pair a draw with the latest worker message available to the editor.
  // Acknowledgement ends at the reply, before any display scanout is known.
  wrap(viewer, 'send', original => (...args) => {
    if (!active) return original(...args)
    const [body, reference] = args
    const t = now()
    const bytes = body.byteLength ?? body.size
    const row = { bytes, simTime: controller.lastFrame.simTime,
      stats: bytes === 4, shared: !!reference }
    // Compare the exact same submissions. An inline rig has three lengths
    // and an opcode. Cargo can already have paid for the slot reservation.
    const r = reference?.rigs
    if (r) row.rigSavings = 16 + r.rows.byteLength + r.poses.byteLength + r.adjustments.byteLength
      - (r.end - r.offset) - (reference.bodies ? 0 : 8)
    packets.push(row)
    if (!row.stats && lastFrame != null) {
      row.arrivalToSendMs = t - lastFrame
      lastFrame = null
    }
    const reply = original(...args)
    row.submitMs = now() - t
    reply.then(() => { row.ackMs = now() - t }, () => {})
    return reply
  })
  const advance = async until => {
    const deadline = now() + 60000
    while (controller.lastFrame.simTime < until) {
      if (now() > deadline) throw Error('Live factory stopped advancing')
      await new Promise(requestAnimationFrame)
    }
  }
  const snapshot = () => {
    const { frames, cpuTotalMs, submittedFrames, gpuTotalMs, gpuFrames } = view.getStats()
    const { nativeSteps, nativePhysicsMs, nativePublications, nativePlcBodies, nativePlcScans, plcTotalMs } = sim.stepStats
    return { frames, cpuTotalMs, submittedFrames, gpuTotalMs, gpuFrames, nativeSteps, nativePhysicsMs, nativePublications,
      nativePlcBodies, nativePlcScans, plcTotalMs,
      presented: host.metrics[3], autonomous: host.motion?.frames ?? 0, direct: host.motion?.direct ?? 0,
      autonomousCargo: host.motion?.cargo ?? 0, autonomousRigs: host.motion?.rigs ?? 0,
      savedBytes: host.bytesSaved, forwarded: host.forwarded, sim: controller.lastFrame.simTime, wall: now() }
  }
  controller.setPaused(false)
  await advance(from)
  const a = snapshot()
  const positions = controller.lastFrame.positions.slice()
  active = true
  await advance(from + seconds)
  active = false
  const b = snapshot()
  const { count, positions: end } = controller.lastFrame
  let travelled = 0
  for (let i = 0; i < count; i++) if (end[3 * i] - positions[3 * i] > seconds * 0.4) travelled++
  controller.setPaused(true)
  await host.idle()
  const delta = Object.fromEntries(Object.keys(a).map(k => [k, b[k] - a[k]]))
  return { delta, from: a.sim, until: b.sim, moving, count, travelled, samples, packets, ops }
}

function summarize(data) {
  const { delta: d, samples, packets, ops, moving } = data
  const round = n => +n.toFixed(3)
  function distribution(list) {
    const values = list.filter(Number.isFinite).sort((a,b) => a-b)
    const n = values.length
    if (!n) return null
    return { n, mean: round(values.reduce((sum, v) => sum+v, 0) / n),
      p50: round(values[Math.floor(n*.5)]), p95: round(values[Math.floor(n*.95)]) }
  }
  const draws = packets.filter(p => !p.stats)
  // The publication reservation is prepended by take(), outside Batch.add().
  const reservations = draws.filter(p => p.shared).length
  if (reservations) ops[28] = { count: reservations, bytes: reservations * 8 }
  const names = { 4: 'pose', 5: 'materials', 12: 'motionTime', 13: 'overlay', 14: 'highlight', 15: 'shells',
    16: 'deform', 17: 'rollers', 18: 'fabric', 20: 'rig', 21: 'cargo', 23: 'draw', 27: 'mappedCargo',
    28: 'reserve', 30: 'follow', 31: 'bindSharedRig', 32: 'mappedRig', 33: 'drives', 34: 'direct', 35: 'sensors',
    36: 'bindOffsetCargo' }
  const bytes = draws.reduce((n, p) => n + p.bytes, 0)
  const inlineRigBytes = bytes + draws.reduce((n, p) => n + (p.rigSavings ?? 0), 0)
    - (ops[30]?.bytes ?? 0) - (ops[31]?.bytes ?? 0) - (ops[34]?.bytes ?? 0)
  return {
    ticks: d.frames, draws: d.submittedFrames, moving, drawsPerSecond: round(1000*d.presented/d.wall),
    presented: d.presented, autonomous: d.autonomous, direct: d.direct, autonomousRigs: d.autonomousRigs, autonomousCargo: d.autonomousCargo,
    packetBytes: bytes, unclassifiedBytes: bytes - Object.values(ops).reduce((sum,x) => sum + x.bytes, 0),
    inlineRigBytes, savedPct: round(100 * (inlineRigBytes - bytes) / inlineRigBytes),
    bytesPerTick: round(bytes / d.frames), bytesPerDraw: distribution(draws.map(p => p.bytes)),
    editorMsPerTick: round(d.cpuTotalMs/d.frames), gpuMs: d.gpuFrames ? round(d.gpuTotalMs/d.gpuFrames) : null,
    times: { ...Object.fromEntries(Object.entries(samples).map(([k,list]) => [k, distribution(list)])),
      submit: distribution(draws.map(p => p.submitMs)), ack: distribution(draws.map(p => p.ackMs)),
      arrivalToSend: distribution(draws.map(p => p.arrivalToSendMs)),
      arrivalToAck: distribution(draws.map(p => p.arrivalToSendMs + p.ackMs)) },
    commands: Object.fromEntries(Object.entries(ops).map(([op, row]) => [names[op] ?? op, {
      calls: row.count, bytes: row.bytes, callsPerTick: round(row.count/d.frames), bytesPerTick: round(row.bytes/d.frames),
    }])),
  }
}

// Hold one live submission, then replay its inline fallback with exactly the
// same camera, materials, overlays and cargo. This is outside the timing run.
async function comparePoses(page, dir) {
  await page.exposeFunction('saveMotionCapture', shared => {
    writeFileSync(join(dir, shared ? 'shared.png' : 'inline.png'), readFileSync(join(dir, 'viewport.png')))
  })
  const result = await page.evaluate(async () => {
    const { controller, view, store } = window.__oip
    const { viewer } = view.session
    const host = window.__oipNative
    const arm = store.getState().scene.parts.find(p => p.packageId?.includes('six-axis-robot')).id
    const draw = viewer.draw.bind(viewer)
    let held
    Object.defineProperty(viewer, 'draw', { configurable: true, value: (...args) => {
      const rigs = viewer.batch.reference?.rigs
      const use = rigs && viewer.bound.some(link => link.source.part?.id === arm && viewer.mapped[link.row] &&
        (!rigs.rows.length || rigs.rows.includes(link.row)))
      if (!use) return draw(...args)
      // Suppress newer live poses while both versions of this draw are captured.
      viewer.liveId = 0
      const before = host.motion.sharedRigs
      const submitted = draw(...args)
      if (submitted) {
        held = { ...rigs, before, camera: viewer.camera.slice(), time: controller.lastFrame.simTime }
        Object.defineProperty(viewer, 'busy', { configurable: true, value: true })
      }
      return submitted
    } })
    const capture = async shared => {
      await host.idle()
      const response = await fetch('/__native/' + host.token + '/capture', { method: 'POST' })
      if (!response.ok) throw Error(await response.text())
      await window.saveMotionCapture(shared)
    }
    try {
      controller.setPaused(false)
      const deadline = performance.now() + 20000
      while (!held) {
        if (performance.now() > deadline) throw Error('No mapped arm draw')
        await new Promise(requestAnimationFrame)
      }
      controller.setPaused(true)
      await capture(true)
      if (host.motion.sharedRigs !== held.before + 1) throw Error('The live submission fell back to inline poses')
      if (viewer.batch.bytes) throw Error('Pending edits before pose replay')
      viewer.link_poses(held.rows, held.poses, held.adjustments)
      draw(held.camera, true, false)
      await capture(false)
      return { time: held.time, rows: held.poses.length / 7 }
    } finally {
      delete viewer.busy
      delete viewer.draw
      controller.stop()
    }
  })
  const shared = readFileSync(join(dir, 'shared.png'))
  const inline = readFileSync(join(dir, 'inline.png'))
  console.log('Shared and inline arm captures', result, dir)
  assert.ok(shared.equals(inline), 'Shared rig pose capture differs from inline fallback')
}

const { vite } = await startServer({ production: true, distDir: join(dirname(exe), 'dist') })
let browser, child, page
try {
  mkdirSync(dir, { recursive: true })
  const build = statSync(exe).mtime.toISOString()
  ;({ browser, child, page } = await openNative({ dir, size, exe }))
  const errors = []
  watchFloorPage(page, errors)
  await settle(page)
  let loadMs
  if (production) {
    const line = factory({ parts: 1000, cargo: 200, mode: 'production' })
    await page.waitForFunction(ids => ids.every(id => window.__oip.getPackage(id)), kinds)
    const start = performance.now()
    await page.evaluate(({ parts, program, kinds }) => {
      const { store, getPackage } = window.__oip
      store.loadScene({ version: store.getState().scene.version, parts, packages: kinds.map(id => getPackage(id)) })
      store.setSimHz(60)
      store.loadStProgram(program, { scanMs: 10 })
    }, { ...line, kinds })
    await page.waitForFunction(n => window.__oip.store.getState().scene.parts.length === n &&
      !window.__oip.assetsBusy() && !window.__oip.view.heldParts(), line.parts.length)
    await page.evaluate(() => {
      const { view, store } = window.__oip
      view.focusOn(store.getState().scene.parts.map(p => p.id), { instant: true })
    })
    await settle(page)
    await page.evaluate(() => window.__oipNative.idle())
    loadMs = performance.now() - start
  }
  const startSecond = await page.evaluate(async ({ until, seek }) => {
    const { controller, store } = window.__oip
    controller.run()
    controller.setPaused(true)
    const step = async t => {
      const reply = await controller.stepBy({ until: t })
      if (reply?.simTime !== t) throw Error('Failed to reach ' + t + ' s')
    }
    await step(until)
    if (seek) {
      const robot = store.getState().scene.parts.find(p => p.packageId?.includes('six-axis-robot')).id
      const initial = { ...controller.lastFrame.joints[robot] }
      if (!Object.keys(initial).length) throw Error('Missing robot joints')
      do {
        await step(++until)
        const current = controller.lastFrame.joints[robot]
        if (Object.keys(initial).some(k => Math.abs(initial[k] - current[k]) > .001)) break
        if (until >= 80) throw Error('Robot stayed at the initial pose')
      } while (true)
    }
    await window.__oipNative.idle()
    return until + 1
  }, { until: from - 1, seek: !production && !times.length })
  await settle(page)
  if (checkPoses) {
    await comparePoses(page, dir)
  } else {
    const scene = production ? 'production' : 'palletizer'
    console.log('Measuring live', scene, 'at', startSecond, 's')
    const procs = sampleProcs()
    const start = cpuTimes()
    await page.evaluate(readTimings)
    const data = await page.evaluate(measure, { from: startSecond, seconds })
    const trace = await page.evaluate(readTimings)
    data.trace = { ...trace, frames: trace.frames.filter(f => f.sim >= data.from && f.sim < data.until) }
    const load = { ...procs, cpuPct: cpuBusyPct(start, cpuTimes()), leased: !!process.env.OIP_E2E_LEASE }
    const device = readFileSync(join(dir, 'device.txt'), 'utf8').trim()
    const summary = summarize(data)
    summary.rust = frameTiming(data.trace)
    const path = join(dir, 'coordination.json')
    writeFileSync(path, JSON.stringify({ build, device, load, scene, loadMs, summary, ...data }, null, 2) + '\n')
    console.log(path, { build, device, load, delta: data.delta })
    console.dir(summary, { depth: null })
    assert.ok(data.delta.nativeSteps > 0 && summary.draws > 0 && summary.times.workerMessage)
    assert.equal(summary.rust.visualRegressions, 0, 'Expected monotonic visual time during live motion')
    if (production) {
      assert.equal(data.count, 200)
      assert.equal(data.travelled, 200)
      assert.ok(data.delta.nativePlcScans > 0)
      assert.equal(data.delta.nativePlcBodies, data.delta.nativePlcScans)
    } else if (!times.length) assert.ok(data.moving > 0, 'Robot did not move during measurement')
  }
  assert.deepEqual(errors, [])
} finally {
  await browser?.close()
  if (child?.pid && spawnedPids.has(child.pid)) child.kill()
  vite.kill()
}
