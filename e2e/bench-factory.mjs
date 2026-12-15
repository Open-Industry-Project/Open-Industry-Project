// Measure the running editor, including time in the main-thread message queue.
import { appendFileSync, mkdirSync } from 'node:fs'
import { chromium } from 'playwright'
import { cases, distribution, factory, kinds, requiredBodies } from '../scripts/bench-factory/line.mjs'
import { startServer } from './_server.mjs'

const variant = process.env.BENCH_JOLT ?? 'wasm'
if (variant !== 'wasm' && variant !== 'mt') throw new Error('BENCH_JOLT must be wasm or mt')

async function measure(page, port, spec) {
  await page.addInitScript(() => {
    localStorage.setItem('oip-web/tutorial-done', '1')
    window.Worker = class extends Worker {
      constructor(url, opts) {
        super(url, opts)
        if (opts?.name?.startsWith('jolt')) this.addEventListener('message', ({ data }) => {
          if (data.sentAt && window.factoryTimes) window.factoryTimes.push({
            sent: data.sentAt, steps: data.stepStats.steps,
            delay: performance.timeOrigin + performance.now() - data.sentAt,
          })
        })
      }
    }
  })
  const timeout = 120000
  await page.goto('http://localhost:' + port + '/app/?hook&joltthreads=' + (variant === 'mt' ? 1 : 0))
  await page.waitForFunction(ids => window.__oip?.assetsBusy && ids.every(id => window.__oip?.getPackage?.(id)) && !window.__oip.assetsBusy(), kinds, { timeout })
  await page.evaluate(({ parts, program, kinds }) => {
    const { store, getPackage } = window.__oip
    store.loadScene({ version: store.getState().scene.version, parts, packages: kinds.map(id => getPackage(id)) })
    store.setSimHz(60)
    store.loadStProgram(program, { scanMs: 10 })
  }, { ...factory(spec), kinds })
  await page.waitForFunction(n => window.__oip.store.getState().scene.parts.length === n
    && window.__oip.view.heldParts() === 0 && !window.__oip.assetsBusy(), spec.parts + spec.cargo, { timeout })
  await page.evaluate(() => {
    const { view, store, controller } = window.__oip
    view.focusOn(store.getState().scene.parts.map(p => p.id), { instant: true })
    controller.run()
  })
  await page.waitForFunction(() => window.__oip.sim.stepStats?.steps >= 30 && !window.__oip.assetsBusy(), null, { timeout })
  const worker = page.workers().find(w => w.url().includes('/sim/worker.ts'))
  if (!worker) throw new Error('Simulation worker missing')
  await worker.evaluate(() => {
    const send = self.postMessage.bind(self)
    Object.defineProperty(self, 'postMessage', { value(message, transfer) {
      if (message.type === 'frame') message.sentAt = performance.timeOrigin + performance.now()
      return send(message, transfer)
    } })
  })
  const result = await page.evaluate(async () => {
    const { sim, view, controller } = window.__oip
    const read = () => ({
      time: performance.now(), ...sim.stepStats, ...view.getStats(),
      framesPublished: sim.stepStats.frames, boxes: controller.lastFrame.count,
    })
    window.factoryTimes = []
    const a = read()
    const start = controller.lastFrame.positions.slice()
    const intervals = []
    let last = a.time
    do {
      await new Promise(resolve => requestAnimationFrame(resolve))
      const now = performance.now()
      intervals.push(now - last)
      last = now
    } while (last - a.time < 2000)
    const b = read()
    const positions = controller.lastFrame.positions
    let displacement = 0
    for (let i = 0; i < b.boxes; i++) displacement += Math.abs(positions[3 * i] - start[3 * i])
    b.displacementM = displacement / b.boxes
    controller.stop()
    return { a, b, intervals, stamps: window.factoryTimes, jolt: sim.joltInfo?.variant }
  })
  if (result.jolt !== (variant === 'mt' ? 'wasm-multithread' : 'wasm')) throw new Error('Wrong physics build: ' + result.jolt)
  const { a, b, intervals, stamps } = result
  const first = stamps[0]
  const last = stamps.at(-1)
  // A busy view can receive a backlog in one frame. Time steps at the sender.
  if (!first || last.sent <= first.sent || !(last.steps > first.steps)) throw new Error('Missing worker timestamps')
  const delays = stamps.map(s => s.delay)
  const seconds = (b.time - a.time) / 1000
  const frames = b.frames - a.frames
  const steps = b.steps - a.steps
  if (!delays.length || frames <= 0 || steps <= 0 || b.boxes !== spec.cargo || b.bodies !== requiredBodies(spec)
      || b.framesPublished <= a.framesPublished || !Number.isFinite(b.displacementM)
      || (spec.mode === 'production' && b.displacementM < steps * 0.008)
      || b.physicsErrors || !b.plcSplit || b.behaviorCount !== spec.parts) throw new Error('Incomplete factory: ' + JSON.stringify(b))
  return { layout: 1, variant, workerSeconds: (last.sent - first.sent) / 1000, ...spec, backend: b.backend, plcThread: !!b.plcThread, displacementM: b.displacementM,
    stepsPerSecond: 1000 * (last.steps - first.steps) / (last.sent - first.sent), workerStepMs: (b.totalMs - a.totalMs) / steps,
    fps: frames / seconds, frameIntervalMs: distribution(intervals),
    viewGpuMs: b.gpuFrames > a.gpuFrames ? (b.gpuTotalMs - a.gpuTotalMs) / (b.gpuFrames - a.gpuFrames) : null,
    viewCpuMs: (b.cpuTotalMs - a.cpuTotalMs) / frames, draws: b.drawCalls, triangles: b.triangles,
    publicationMs: (b.frameTotalMs - a.frameTotalMs) / (b.framesPublished - a.framesPublished),
    messageMs: distribution(delays), messages: delays.length }
}

mkdirSync('.bench-sim', { recursive: true })
process.env.OIP_DEV_PROD_ASSETS = '1'
const { port, vite } = await startServer()
let browser
try {
  browser = await chromium.launch({ headless: true })
  for (const spec of cases(process.env)) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    try {
      const result = await measure(page, port, spec)
      console.log(JSON.stringify(result))
      appendFileSync('.bench-sim/factory-browser.jsonl', JSON.stringify({ time: new Date(), ...result }) + '\n')
    } finally {
      await page.close()
    }
  }
} finally {
  await browser?.close()
  vite.kill()
}
