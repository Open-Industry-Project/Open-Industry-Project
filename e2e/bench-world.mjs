// Measure the editor and worker on real projects. The GPU queue reports bytes
// submitted by the page. GPU timestamps describe the draws, not PCIe latency.
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync } from 'node:fs'
import { chromium } from 'playwright'
import { cases, distribution, factory, requiredBodies } from '../scripts/bench-factory/line.mjs'
import { cpuTimes, cpuBusyPct, hostCpuLimit, waitForHostCpu } from './_load.mjs'
import { startServer } from './_server.mjs'
import { launchWebGpu } from './_webgpuBrowser.mjs'

function scenario(name) {
  if (name === 'pallet') return { name, hz: 120, speed: 4, warm: 16 }
  if (name === 'dense') {
    const parts = []
    const add = (packageId, position, params) => parts.push({
      type: 'part', id: 'p' + parts.length, packageId, position, rotationY: 0, params,
    })
    for (let lane = 0; lane < 100; lane++) {
      const z = (lane - 49.5) * 1.4
      add('oip.belt-conveyor', [-20, 1, z], { segments: [[40, 0]], width: 1, speed: .6,
        runTag: 'Run', fpmUnits: false, leftGuard: false, rightGuard: false, legs: false })
      for (let i = 0; i < 25; i++) add('oip.box', [(i - 12) * .65, 1.21, z],
        { length: .4, width: .4, height: .4, mass: 5 })
    }
    return { name, hz: 60, warm: 1, project: { parts, program: 'VAR_OUTPUT Run : BOOL; END_VAR Run := TRUE;' } }
  }
  if (name === 'arms' || name === 'grippers') {
    const grip = name === 'grippers'
    const outputs = []
    const statements = ['tick := (tick + 1) MOD 360;']
    const parts = Array.from({ length: 64 }, (_, i) => {
      const phase = '(tick + ' + (i * 5) + ')'
      const commandTag = 'Target' + i
      const executeTag = 'Move' + i
      outputs.push(commandTag + ' : INT;', executeTag + ' : BOOL;')
      statements.push(
        'IF ' + phase + ' MOD 360 < 180 THEN ' + commandTag + ' := 1; ELSE ' + commandTag + ' := 2; END_IF;',
        executeTag + ' := ' + phase + ' MOD 180 < 10;',
      )
      const gripperTag = 'Grip' + i
      if (grip) {
        outputs.push(gripperTag + ' : BOOL;')
        statements.push(gripperTag + ' := ' + commandTag + ' = 2;')
      }
      return {
        type: 'part', id: 'arm' + i, packageId: 'oip.six-axis-robot', position: [(i % 8) * 5, 0, (i >> 3) * 5],
        rotationY: (i % 4) * Math.PI / 2, params: { commandTag, executeTag, ...(grip ? { gripperTag } : {}) },
      }
    })
    const program = ['VAR_OUTPUT', ...outputs, 'END_VAR', 'VAR tick : INT; END_VAR', ...statements].join('\n')
    return { name, hz: 60, warm: 4, project: { parts, program } }
  }
  if (name === 'blades') {
    const parts = Array.from({ length: 256 }, (_, i) => ({
      type: 'part', id: 'b' + i, packageId: 'oip.blade-stop', position: [(i % 16) * .55, 1, (i >> 4) * 1.4],
      rotationY: i % 2 * Math.PI, params: { tag: 'Raise', enableComms: true },
    }))
    const program = 'VAR_OUTPUT Raise : BOOL; END_VAR\nVAR t : INT; END_VAR\nt := (t + 1) MOD 40; Raise := t >= 20;'
    return { name, hz: 60, warm: 1, project: { parts, program } }
  }
  const soft = name === 'parcels'
  const [spec] = cases({ FACTORY_PARTS: soft ? '500' : process.env.FACTORY_PARTS ?? '2000',
    FACTORY_MODE: soft ? 'production' : name })
  const project = factory(spec)
  if (soft) {
    // Eight independent moving parcels sharing the scene with 92 rigid cases.
    let count = 0
    for (const p of project.parts) if (p.packageId === 'oip.box' && count++ % 13 === 0) {
      p.params.cargoModel = 'softParcel'
    }
  }
  return { name, hz: 60, warm: 1, project, spec }
}

function install() {
  localStorage.setItem('oip-web/tutorial-done', '1')
  window.Worker = class extends Worker {
    constructor(url, options) {
      super(url, options)
      if (options?.name?.startsWith('oip')) this.addEventListener('message', ({ data }) => {
        if (data.publishedAt) {
          const clock = window.frameClock
          if (clock) {
            // Shared columns count when first published. Reused columns are absent.
            const poses = data.shared ? data.poses : data
            clock.cargoBytes += (poses?.positions?.byteLength ?? 0) + (poses?.quats?.byteLength ?? 0)
            clock.rigBytes += data.rigs?.poses.byteLength ?? 0
            clock.rowBytes += data.poseRows?.byteLength ?? 0
            if (data.deformations) for (const d of data.deformations) clock.shellBytes += d.positions.byteLength
            if (clock.delivered.length) clock.send.push(data.previousSendMs)
            clock.last = data.publishedAt
            clock.delivered.push(performance.timeOrigin + performance.now() - clock.last)
          }
        }
      })
    }
  }
  const q = globalThis.GPUQueue?.prototype
  if (q) {
    const texture = q.writeTexture
    Object.defineProperty(q, 'writeTexture', { value(destination, data, layout, size) {
      const counts = window.uploads
      if (!counts) return texture.call(this, destination, data, layout, size)
      counts.bytes += data.byteLength
      counts.calls++
      const at = performance.now()
      const result = texture.call(this, destination, data, layout, size)
      counts.ms += performance.now() - at
      return result
    } })
    const write = q.writeBuffer
    Object.defineProperty(q, 'writeBuffer', { value(buffer, offset, data, start, size) {
      const tracking = window.uploads
      if (!tracking) return write.call(this, buffer, offset, data, start, size)
      const width = data.BYTES_PER_ELEMENT ?? 1
      tracking.bytes += size === undefined ? data.byteLength - (start ?? 0) * width : size * width
      tracking.calls++
      const at = performance.now()
      const result = write.call(this, buffer, offset, data, start, size)
      tracking.ms += performance.now() - at
      return result
    } })
  }
  const gl = globalThis.WebGL2RenderingContext?.prototype
  if (!gl) return
  for (const name of ['bufferData', 'bufferSubData', 'texSubImage2D']) {
    const write = gl[name]
    Object.defineProperty(gl, name, { value(...args) {
      const counts = window.uploads
      if (!counts) return write.apply(this, args)
      const data = name === 'bufferData' ? args[1] : name === 'bufferSubData' ? args[2] : args[8] ?? args[6]
      if (!ArrayBuffer.isView(data)) return write.apply(this, args)
      const width = data.BYTES_PER_ELEMENT ?? 1
      counts.bytes += name !== 'bufferSubData' ? data.byteLength :
        args[4] ? args[4] * width : data.byteLength - (args[3] ?? 0) * width
      counts.calls++
      const at = performance.now()
      const result = write.apply(this, args)
      counts.ms += performance.now() - at
      return result
    } })
  }
}

async function prepare(page, url, cfg) {
  const timeout = 180000
  await page.addInitScript(install)
  await page.goto(url + (cfg.project ? '?hook' : '?scene=demo&hook'))
  await page.waitForFunction(() => window.__oip?.controller && window.__oip.view?.session &&
    window.__oip.store.getState().bundledPackages.length > 0 && !window.__oip.assetsBusy(), null, { timeout })
  await page.evaluate(({ project, hz }) => {
    const { store } = window.__oip
    if (project) {
      const packages = store.getState().bundledPackages
      const ids = new Set(project.parts.map(p => p.packageId))
      const used = packages.filter(p => ids.has(p.id))
      if (used.length !== ids.size) throw Error('Missing required package')
      store.loadScene({ version: store.getState().scene.version, parts: project.parts, packages: used })
      store.loadStProgram(project.program, { scanMs: 10 })
    }
    store.setSimHz(hz)
  }, cfg)
  await page.waitForFunction(n => {
    const { store, view, assetsBusy } = window.__oip
    const count = store.getState().scene.parts.length
    return (n ? count === n : count > 100) && !assetsBusy() && !view.heldParts() && view.getStats().frames > 1
  }, cfg.project?.parts.length, { timeout })
  console.log('Running', cfg.name)
  await page.evaluate(({ generated, speed }) => {
    const { store, controller, view } = window.__oip
    if (generated) view.focusOn(store.getState().scene.parts.map(p => p.id), { instant: true })
    controller.run()
    if (speed) controller.setTimeScale(speed)
  }, { generated: !!cfg.project, speed: cfg.speed })
  await page.waitForFunction(t => window.__oip.controller.lastFrame?.simTime >= t && !window.__oip.assetsBusy(), cfg.warm, { timeout })
  console.log('Warm', cfg.name)
  for (const worker of page.workers()) {
    // A dedicated PLC can wait on an atomic flag between scans. Only the
    // simulation worker publishes frames and can answer here while idle.
    if (!/\/sim\/worker\.ts|\/worker-[\w-]+\.js/.test(worker.url())) continue
    console.log('Timing', worker.url())
    await worker.evaluate(() => {
      const send = self.postMessage.bind(self)
      // A send can only report the completed call before it. Skip the
      // first reading on the page so the sample excludes warmup.
      let previousSendMs = 0
      Object.defineProperty(self, 'postMessage', { value(message, ...args) {
        if (message?.type !== 'frame') return send(message, ...args)
        message.previousSendMs = previousSendMs
        const start = performance.now()
        message.publishedAt = performance.timeOrigin + start
        send(message, ...args)
        previousSendMs = performance.now() - start
      } })
    })
  }
}

async function run(ms) {
  const { controller, sim, view } = window.__oip
  const { viewer, table, factory } = view.session
  const metrics = {}
  const clock = window.frameClock = {
    cargoBytes: 0, rigBytes: 0, rowBytes: 0, shellBytes: 0, last: 0, delivered: [], submitted: [], send: [],
  }
  const spans = [], draws = []
  let drawn
  const read = () => ({ now: performance.now(), sim: sim.stepStats, drawn: view.getStats(), t: controller.lastFrame.simTime })
  const original = controller.lastFrame
  const totals = { bytes: 0, calls: 0, ms: 0 }
  // Timings are nested. The factory includes cargo, the flush includes the
  // viewer methods. Count large argument views before the Wasm boundary.
  const measure = (owner, key, name, payload = false) => {
    const call = owner[key]
    if (!call) return
    const m = metrics[name] = { calls: 0, ms: 0, bytes: 0 }
    Object.defineProperty(owner, key, { configurable: true, value(...args) {
      const start = performance.now()
      const result = call.apply(this, args)
      const end = performance.now()
      m.ms += end - start
      if (key === 'draw' && result !== false) {
        if (drawn !== undefined) draws.push(end - drawn)
        drawn = end
        if (clock.last) {
          clock.submitted.push(performance.timeOrigin + end - clock.last)
          clock.last = 0
        }
      }
      m.calls++
      if (payload) for (const arg of args) m.bytes += arg?.byteLength ?? 0
      return result
    } })
  }
  measure(factory, 'apply', 'apply')
  measure(factory.cargo, 'apply', 'cargo')
  measure(table, 'flush', 'flush')
  for (const fn of ['update', 'bind_motion', 'body_poses', 'link_poses', 'shells', 'deform', 'materials', 'fabric', 'rollers', 'geometry', 'grow', 'draw']) measure(viewer, fn, fn, true)
  window.uploads = totals
  const a = read()
  let last = a.now
  do {
    await new Promise(resolve => requestAnimationFrame(resolve))
    const now = performance.now()
    spans.push(now - last)
    last = now
  } while (last - a.now < ms)
  const b = read()
  window.uploads = window.frameClock = null
  const frame = controller.lastFrame
  let distance = 0
  for (let i = 0; i < frame.count; i++) {
    if (frame.ids[i] !== original.ids[i]) continue
    distance += Math.abs(frame.positions[3*i] - original.positions[3*i])
  }
  return { a, b, spans, draws, metrics, totals, clock, distance, count: frame.count,
    soft: frame.deformations?.length ?? 0, joints: Object.keys(frame.joints ?? {}).length,
    shared: frame.ids.buffer instanceof SharedArrayBuffer, physics: sim.physicsInfo?.variant }
}

function inspect() {
  const { controller, view } = window.__oip
  const frame = controller.lastFrame
  const { factory, table } = view.session
  const jointCommands = new Set(Object.values(frame.joints ?? {})).size
  const templates = new Set(Array.from(factory.machines.values(), m => m.template)).size
  const groups = new Map()
  for (const { batch } of table.visible()) groups.set(batch, (groups.get(batch) ?? 0) + 1)
  const { canvas, navigation } = view.session
  const vp = navigation.camera.matrix
  const project = (m, x, y, z, i) => m[i]*x + m[4+i]*y + m[8+i]*z + m[12+i]
  const geometry = [...groups].sort(([a, i], [b, j]) => j * b.mesh.indices.length - i * a.mesh.indices.length)
    .slice(0, 8).map(([batch, rows]) => {
      const { vertices, indices, min, max } = batch.mesh
      const slot = batch.slots.find(s => s?.visible)
      const xs = [], ys = []
      for (const x of [min[0], max[0]]) for (const y of [min[1], max[1]]) for (const z of [min[2], max[2]]) {
        const world = [0, 1, 2].map(i => project(slot.model, x, y, z, i))
        const w = project(vp, ...world, 3)
        xs.push(project(vp, ...world, 0) / w * canvas.width * .5)
        ys.push(project(vp, ...world, 1) / w * canvas.height * .5)
      }
      return { rows, vertices: vertices.length / 11, triangles: rows * (indices.length / 3),
        draw: batch.draw, roller: slot.surface.roller !== undefined, min, max,
        pixelBounds: [Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)] }
    })
  const attachments = { meshes: 0, bound: 0, cups: 0, boundCups: 0 }
  for (const machine of factory.machines.values()) for (const mesh of machine.slots) {
    attachments.meshes++
    if (mesh.attached) attachments.bound++
    if (mesh.piece.squash) {
      attachments.cups++
      if (mesh.attached) attachments.boundCups++
    }
  }
  return { jointCommands, templates, geometry, attachments }
}

async function measure(page, url, cfg, ms) {
  const errors = []
  page.on('pageerror', error => errors.push(String(error)))
  page.on('console', m => { if (m.type() === 'error') console.error(m.text().slice(0, 250)) })
  await prepare(page, url, cfg)
  console.log('Sampling', cfg.name)
  const client = await page.context().newCDPSession(page)
  await client.send('Performance.enable')
  const counters = async () => Object.fromEntries((await client.send('Performance.getMetrics')).metrics.map(({ name, value }) => [name, value]))
  const allocations = process.env.WORLD_ALLOCATIONS === '1'
  if (allocations) await client.send('HeapProfiler.startSampling', {
    samplingInterval: 32768, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true,
  })
  const profile = process.env.WORLD_PROFILE === '1'
  if (profile) {
    await client.send('Profiler.enable')
    await client.send('Profiler.setSamplingInterval', { interval: 200 })
    await client.send('Profiler.start')
  }
  const first = await counters()
  const start = cpuTimes()
  const result = await page.evaluate(run, ms)
  const cpuBusy = cpuBusyPct(start, cpuTimes())
  const last = await counters()
  if (profile) {
    const cpu = await client.send('Profiler.stop')
    const { writeFileSync } = await import('node:fs')
    writeFileSync('.bench-sim/world-' + cfg.name + '.cpuprofile', JSON.stringify(cpu.profile))
  }
  const allocated = allocations ? (await client.send('HeapProfiler.stopSampling')).profile.samples.reduce((n, sample) => n + sample.size, 0) : undefined
  const { geometry, jointCommands, templates, attachments } = await page.evaluate(inspect)
  await page.evaluate(() => window.__oip.controller.stop())
  assert.deepEqual(errors, [])
  const { a, b, spans, metrics, totals, distance, count, soft, joints, shared, physics } = result
  const frames = b.drawn.frames - a.drawn.frames
  const submitted = b.drawn.submittedFrames - a.drawn.submittedFrames
  const published = b.sim.frames - a.sim.frames
  const steps = b.sim.steps - a.sim.steps
  const seconds = (b.now - a.now) / 1000
  const gpu = b.drawn.gpuFrames - a.drawn.gpuFrames
  assert.ok(frames && published && steps && metrics.apply.calls)
  assert.ok(!b.sim.physicsErrors?.steps)
  if (cfg.spec) {
    assert.equal(count, cfg.spec.cargo)
    if (!soft) assert.equal(b.sim.bodies, requiredBodies(cfg.spec))
    if (cfg.spec.mode === 'production' || cfg.spec.mode === 'ramp') assert.ok(distance / count > .008 * steps, 'Check conveyor speed')
    if (cfg.name === 'parcels') assert.equal(soft, 8)
  }
  if (cfg.name === 'dense') {
    assert.equal(count, 2500)
    assert.ok(distance / count > .008 * steps, 'Check belt motion')
  }
  if (cfg.name === 'blades' || cfg.name === 'arms' || cfg.name === 'grippers') {
    assert.equal(joints, cfg.project.parts.length)
    assert.ok(metrics.update.calls + metrics.link_poses.calls > 0, 'Expected PLC-driven motion')
    if (cfg.name !== 'blades') assert.ok(jointCommands >= 32 && metrics.link_poses.calls > frames / 2, 'Expected independent joint motion')
  }
  if (cfg.name === 'pallet') assert.ok(count > 100 && joints > 0)
  const messages = result.clock.delivered.length
  assert.ok(messages > 1 && result.clock.send.every(Number.isFinite), 'Missing worker publication timings')
  assert.ok(submitted >= 0 && submitted <= frames, 'Invalid presentation count')
  if (cfg.name !== 'idle' || submitted) assert.ok(submitted && totals.bytes, 'Expected new images and GPU writes')
  const perFrame = m => m / frames
  const detail = Object.fromEntries(Object.entries(metrics).filter(([, m]) => m.calls).map(([k, m]) => [k,
    { ms: perFrame(m.ms), calls: perFrame(m.calls), bytes: perFrame(m.bytes) }]))
  return {
    label: process.env.WORLD_LABEL, time: new Date(), production: !!distDir, cpuBusy,
    name: cfg.name, hz: cfg.hz, physics, backend: b.drawn.backend,
    ...cfg.spec, bodies: b.sim.bodies, rigCount: b.sim.rigCount, frames, submitted, seconds, steps, published, shared, boxes: count, soft, joints, distance,
    messages, sendMs: distribution(result.clock.send),
    cargoBytes: result.clock.cargoBytes / messages, rigBytes: result.clock.rigBytes / messages,
    rowBytes: result.clock.rowBytes / messages, shellBytes: result.clock.shellBytes / messages,
    deliveryMs: distribution(result.clock.delivered),
    submitMs: result.clock.submitted.length ? distribution(result.clock.submitted) : null,
    fps: frames / seconds, submittedHz: submitted / seconds, stepHz: steps / seconds, intervalMs: distribution(spans),
    drawIntervalMs: result.draws.length ? distribution(result.draws) : null,
    stepMs: (b.sim.totalMs - a.sim.totalMs) / steps,
    solverMs: (b.sim.phases.solver - a.sim.phases.solver) / steps,
    publicationMs: (b.sim.frameTotalMs - a.sim.frameTotalMs) / published,
    mainPercent: 100 * (last.TaskDuration - first.TaskDuration) / (last.Timestamp - first.Timestamp),
    drawCpuMs: perFrame(b.drawn.cpuTotalMs - a.drawn.cpuTotalMs),
    gpuMs: gpu ? (b.drawn.gpuTotalMs - a.drawn.gpuTotalMs) / gpu : null,
    triangles: b.drawn.triangles, batches: b.drawn.sceneDraws, geometry,
    callsPerDraw: b.drawn.drawCalls, gpuTextures: b.drawn.gpuTextureBytes, sampleCount: gpu,
    gpuBytes: b.drawn.gpuBufferBytes, heapBytes: last.JSHeapUsedSize,
    sampleAllocationsPerFrame: allocated === undefined ? undefined : perFrame(allocated),
    jointCommands, templates, attachments, uploadMs: perFrame(totals.ms),
    calls: perFrame(totals.calls), uploaded: perFrame(totals.bytes), detail,
  }
}

const names = (process.env.WORLD_CASES ?? 'pallet,production,congested,dense,blades,parcels').split(',')
const duration = Number(process.env.WORLD_MS ?? 3500)
const maxHostCpu = hostCpuLimit()
mkdirSync('.bench-sim', { recursive: true })
const distDir = process.env.WORLD_DIST
if (!distDir) process.env.OIP_DEV_PROD_ASSETS = '1'
const { url, vite } = await startServer({ isolated: true, production: !!distDir, distDir })
let browser
try {
  browser = process.env.WORLD_WEBGL === '1' ? await chromium.launch() : await launchWebGpu()
  for (const name of names) {
    console.log('Measuring', name)
    const deadline = Date.now() + 600_000
    for (;;) {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
      let r
      try {
        r = await measure(page, url, scenario(name), duration)
      } finally { await page.close() }
      assert.equal(r.backend, process.env.WORLD_WEBGL === '1' ? 'WebGL' : 'WebGPU',
        'The editor selected a different renderer during the benchmark')
      if (r.cpuBusy > maxHostCpu) {
        appendFileSync('.bench-sim/world-contended.jsonl', JSON.stringify(r) + '\n')
        console.log('Repeating', name, 'at', r.cpuBusy + '% host CPU')
        await waitForHostCpu(maxHostCpu, deadline, name)
        continue
      }
      appendFileSync('.bench-sim/world.jsonl', JSON.stringify(r) + '\n')
      console.log(name, r.backend, r.fps.toFixed(1), 'view Hz,', r.submittedHz.toFixed(1), 'draws/s,', r.stepHz.toFixed(1), 'steps/s,',
        (r.detail.apply.ms + r.detail.flush.ms).toFixed(3), 'ms applying and flushing,', Math.round(r.uploaded), 'queue bytes/frame')
      break
    }
  }
} finally {
  await browser?.close()
  vite.kill()
}
