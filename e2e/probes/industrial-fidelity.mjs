// Run against production builds. Keep the stopped photographs separate from the orbit and Play timings.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { startServer } from '../_server.mjs'
import { serveDist } from '../_edge-server.mjs'
import { launchWebGpu } from '../_webgpuBrowser.mjs'
import { cpuTimes, cpuBusyPct } from '../_load.mjs'
import { loadReference } from '../_reference.mjs'
import { cleanShot } from '../_shot.mjs'
import { frames } from '../_viewport.mjs'
import { look, pose, settle } from './floor-scenes.mjs'
import { instrument, sample, timeGL } from './viewport-metrics.mjs'

const output = process.env.OIP_VIEW_SHOTS ?? 'e2e/out/fidelity'
const passes = Number(process.env.OIP_PASSES ?? 2)
const count = Number(process.env.OIP_FRAMES ?? 120)
const reference = process.env.OIP_BEFORE_DIST
const args = process.argv.slice(2)
const cameras = {
  shoulder: [4.58, 2.16, .28, 5.95, 1.62, -.91],
  elbow: [6.84, 4.02, .13, 6.17, 3.6, -.98],
  wrist: [3.3, 2.74, .16, 4.41, 2.38, -1],
  conveyor: [-1.72, 1.46, .5, -.6, .96, -.12],
  rail: [-1.71, .86, 1.3, -.94, .8, .29],
  cases: [-4.47, 1.63, .78, -3.82, 1.18, .04],
  pallet: [-2.08, 1.36, -8.03, -.65, .84, -8.94],
  truck: [-3.1, 1.55, -7.3, -.7, 1.04, -5.24],
  rack: [11.22, 2.05, -10.1, 15.7, 2.12, -6.7],
  docks: [-5.82, 1.64, -5, -11.9, 2.14, -7],
  interior: [8.6, 2.21, -12.2, -4, 4.9, 1.64],
  hall: [12, 2, 6, -5, 3.5, -6],
  walk: [1, 1.65, 4, 4, 1.25, .1],
}
// Inspect components after all timings, without stock or adjacent equipment
// hiding the ends. The rig, finishes and indoor lighting are the app's own.
const details = {
  guards: [-.57, 1.38, 1.06, .28, .93, .43],
  stand: [1.28, .58, 1.96, .33, .50, .28],
  bearing: [3.03, 1.16, 1.07, 3.62, .92, .5],
  bracket: [3.22, .96, 1.06, 3.45, .851, .52],
  underside: [3.04, .69, .70, 3.45, .83, .525],
  transfer: [6.71, .99, .82, 6.04, .83, .19],
}
const incline = [7.7, 2.4, 8.65, 4.63, .84, 0]
const junction = [6.31, 1.94, 1.58, 7.05, 1.41, .41]
const inBed = [4.92, 1.53, .84, 4.31, 1, .08]
const belowBed = [4.92, .46, .92, 4.31, .78, .18]
const stations = {
  dispenser: [-2.02, 2.54, 3.93, -5, 1.64, 0],
  forks: [-2.64, 1.88, 1.47, -4.12, 1.32, .26],
  hoist: [-3.02, 3.65, 1.34, -4.1, 2.93, .04],
  wrapper: [-2.38, 2.04, 3.77, .69, 1.62, 0],
  film: [.48, 1.57, 1.09, 1.24, 1.35, 0],
  drive: [-.58, 3.7, 1.24, .15, 2.96, 0],
  turntable: [7.06, 2.13, 2.3, 5, .75, 0],
  rim: [6.56, 1.23, 1.41, 5.63, .93, .8],
}

async function inspectEquipment(page, building, shot) {
  const palletStations = await page.evaluate(hall => {
    const { store, getPackage } = window.__oip
    function part(id, x, overrides) {
      const pkg = getPackage('oip.' + id)
      const params = {}
      for (const [k, spec] of Object.entries(pkg.params)) if ('default' in spec) params[k] = spec.default
      return { type: 'part', id, name: pkg.name, packageId: pkg.id, position: [x, 1, 0], rotationY: 0,
        params: { ...params, ...overrides } }
    }
    const parts = [hall,
      part('belt-conveyor', 0, { segments: [[2, 0]], width: 1, standHeight: 1 }),
      part('roller-conveyor', 4.3, { length: 2, width: 1, standHeight: 1 }),
      part('chain-transfer', 6, { chains: 1, laneLength: 1, raised: true }),
    ]
    store.commit('Inspect conveyor hardware', { ...store.getState().scene, parts })
    function lane(x, rotationY) {
      return { ...part('roller-conveyor', x, { width: 1.1, length: 3.3, leftGuard: false, rightGuard: false, standHeight: 1 }),
        id: 'lane' + x, rotationY }
    }
    return [
      part('pallet-dispenser', -5, { standHeight: 1 }), lane(-5, 0),
      part('stretch-wrapper', 0, { standHeight: 1 }), lane(0, Math.PI / 2),
      part('turntable-conveyor', 5, { standHeight: 1, width: 1.6 }),
    ]
  }, building)
  await settle(page)
  for (const [name, p] of Object.entries(details)) {
    await look(page, pose(p))
    await shot(name)
  }
  for (const raised of [false, true]) {
    await page.evaluate(up => {
      const { store } = window.__oip
      const scene = store.getState().scene
      const [hall, belt, bed, bank] = scene.parts
      // The roller grid is world-aligned. Centre each chain halfway between two 75 mm stations.
      store.commit('Inspect the transfer in a powered roller bed', { ...scene, parts: [hall, belt,
        { ...bed, params: { ...bed.params, leftGuard: false, rightGuard: false } },
        { ...bank, position: [57.5 * .075, .97, 0],
          params: { ...bank.params, chains: 5, distance: .15, raised: up } },
      ] })
    }, raised)
    await settle(page)
    await look(page, pose(inBed))
    await shot(raised ? 'raised' : 'recessed')
    if (raised) {
      await look(page, pose(belowBed))
      await shot('belowBed')
    }
  }
  await page.evaluate(() => {
    const { store } = window.__oip
    const scene = store.getState().scene
    const [hall, belt, bed] = scene.parts
    const angle = Math.PI / 9
    const y = .4 + 3.6 * Math.sin(angle)
    // Belt path ends at the drum centre. Allow its radius before the roller frame.
    const x = 1.6 + 3.6 * Math.cos(angle) + 2 + .085
    store.commit('Inspect supports on a rising line', { ...scene, parts: [hall,
      { ...belt, position: [0, .4, 0], params: { ...belt.params, height: .17, legSpacing: 1.5,
        standHeight: .4, segments: [[1.6, 0], [3.6, 20], [2, -20]] } },
      { ...bed, position: [x + 1, y, 0], params: { ...bed.params, frameHeight: .17, standHeight: y } },
    ] })
  })
  await settle(page)
  await look(page, pose(incline))
  await shot('incline')
  await look(page, pose(junction))
  await shot('junction')
  await page.evaluate(machines => {
    const { store } = window.__oip
    const scene = store.getState().scene
    store.commit('Inspect pallet handling equipment', { ...scene, parts: [scene.parts[0], ...machines] })
  }, palletStations)
  await settle(page)
  for (const [name, p] of Object.entries(stations)) {
    await look(page, pose(p))
    await shot(name)
  }
}

// Keep only weak handles. Observe the main page's Wasm, including the renderer.
function memoryProbe(gl) {
  performance.setResourceTimingBufferSize(4096)
  if (gl) localStorage.setItem('oip-web/renderer', 'webgl')
  const memories = new Set()
  for (const key of ['instantiate', 'instantiateStreaming']) {
    const fn = WebAssembly[key]
    WebAssembly[key] = async function (...args) {
      const result = await Reflect.apply(fn, this, args)
      const memory = (result.instance ?? result).exports.memory
      if (memory) memories.add(new WeakRef(memory))
      return result
    }
  }
  window.wasmSizes = () => [...new Set([...memories].map(r => r.deref()).filter(Boolean))].map(m => m.buffer.byteLength)
}

async function resources(page, cdp) {
  await cdp.send('HeapProfiler.collectGarbage')
  await frames(page, 3)
  const { metrics } = await cdp.send('Performance.getMetrics')
  const report = await page.evaluate(async () => {
    const { view, store } = window.__oip
    const { viewer, atlas, canvas, table } = view.session
    const { gpuTextureBytes, gpuBufferBytes, sceneDraws, drawCalls, textures, pixelRatio } = view.getStats()
    const [triangles] = await viewer.frame_stats()
    const layers = {}
    for (const [i, bytes] of atlas.resident) {
      const page = i >> 8
      const entry = layers[page] ??= { size: Math.sqrt((3 * bytes.length / 4 + 1) / 4), count: 0 }
      entry.count++
    }
    const meshes = [...new Set(table.batches.map(b => b.mesh))]
    const geometry = ['vertices', 'indices'].map(k => meshes.reduce((n, m) => n + m[k].byteLength, 0))
    return { parts: store.getState().scene.parts.length, width: canvas.width, height: canvas.height, pixelRatio, geometry,
      gpuTextureBytes, gpuBufferBytes, sceneDraws, drawCalls, triangles, textures, layers, wasm: window.wasmSizes() }
  })
  return { ...report, heap: metrics.find(m => m.name === 'JSHeapUsedSize').value }
}

async function run(browser, backend, label, url, iteration, loadOnly = false) {
  const page = await browser.newPage({ viewport: { width: 1712, height: 1006 }, deviceScaleFactor: 1, serviceWorkers: 'block' })
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', m => { if (/Texture load failed|model load failed|WebGL: INVALID/i.test(m.text())) errors.push(m.text()) })
  const cdp = await page.context().newCDPSession(page)
  const gl = backend === 'WebGL'
  const dir = join(output, backend, label)
  mkdirSync(dir, { recursive: true })
  const before = cpuTimes()
  const stats = { backend, label, iteration, browser: browser.version() }
  const shot = async name => {
    if (!iteration && !args.includes('--timing')) await cleanShot(page, join(dir, name + '.png'))
  }
  const timing = async (camera, orbit, sweep) => {
    const opts = { pose: camera, frames: count, orbit, sweep }
    await page.evaluate(sample, { ...opts, frames: 32 })
    const result = await page.evaluate(sample, opts)
    if (gl && await page.evaluate(timeGL)) {
      await page.evaluate(sample, opts)
      Object.assign(result, await page.evaluate(() => window.readGL()))
    }
    return result
  }
  const scene = async (name, camera) => {
    await look(page, camera)
    await settle(page)
    await shot(name)
    const result = stats[name] = { camera, ...await resources(page, cdp) }
    assert.ok(result.triangles > 0 && result.drawCalls > 0, 'Empty render for ' + name)
    if (args.includes('--shots')) return
    result.orbit = await timing(camera, true)
    await look(page, camera)
    await page.evaluate(() => window.__oip.controller.run())
    await page.waitForFunction(() => window.__oip.controller.lastFrame?.simTime > 1 && !window.__oip.assetsBusy())
    // The sensor grid is visually static during Play. Move the camera to keep rendering.
    result.play = await timing(camera, name === 'factory', .18)
    assert.ok(result.play.simRate > 0)
    await page.evaluate(() => window.__oip.controller.stop())
    await settle(page)
    assert.equal(await page.evaluate(() => window.__oip.view.getStats().pixelRatio), result.pixelRatio)
  }
  try {
    await cdp.send('Performance.enable')
    await page.addInitScript(instrument)
    await page.addInitScript(memoryProbe, gl)
    await page.goto(url + '?scene=demo&hook&' + (gl ? 'nowebgpu' : 'webgpu'), { waitUntil: 'domcontentloaded' })
    await settle(page)
    stats.start = await page.evaluate(() => {
      const entries = performance.getEntriesByType('resource')
      const bytes = list => list.reduce((s, e) => s + e.encodedBodySize, 0)
      const assets = entries.filter(e => /\/(models|textures|part-assets)\//.test(e.name))
      return { backend: window.__oip.view.getStats().backend, ms: performance.now(), bytes: bytes(entries),
        assets: bytes(assets), files: assets.length }
    })
    assert.equal(stats.start.backend, backend)
    console.log(label, iteration, stats.start)
    if (loadOnly) {
      stats.cpuBusy = cpuBusyPct(before, cpuTimes())
      assert.deepEqual(errors, [])
      writeFileSync(join(dir, 'load-' + iteration + '.json'), JSON.stringify(stats, null, 2) + '\n')
      return
    }
    stats.adapter = await page.evaluate(async gl => {
      if (!gl) {
        const { vendor, architecture, description } = (await navigator.gpu.requestAdapter()).info
        return { vendor, architecture, description }
      }
      const ctx = window.__oip.view.session.canvas.getContext('webgl2')
      const debug = ctx.getExtension('WEBGL_debug_renderer_info')
      return debug && ctx.getParameter(debug.UNMASKED_RENDERER_WEBGL)
    }, gl)
    await scene('overview', await page.evaluate(() => window.__oip.view.restingPose()))
    if (!iteration && !args.includes('--timing')) {
      for (const [name, p] of Object.entries(cameras)) {
        await look(page, pose(p))
        await shot(name)
      }
    }
    const building = await page.evaluate(() => window.__oip.store.getState().scene.parts.find(p => p.type === 'building'))
    const t = performance.now()
    await loadReference(page, { stations: 500 })
    await settle(page)
    stats.factoryLoadMs = performance.now() - t
    // Keep the reference workload intact. The editor's default building is
    // smaller than this grid, so frame the production line from its far end.
    await scene('factory', pose([74, 30, 64, 47, 0, 34]))
    if (!iteration && !args.includes('--timing')) {
      await page.evaluate(hall => {
        const { store } = window.__oip
        const scene = store.getState().scene
        const part = { ...hall, position: [35.2, 0, 26.4], rotationY: 0,
          params: { ...hall.params, lengthSections: 9, widthSections: 7, rules: [], columnSpacing: 0 } }
        store.commit('House the line', { ...scene, parts: [part, ...scene.parts] })
      }, building)
      await settle(page)
      stats.facility = pose([69, 8.6, 55, 35, .3, 24])
      await look(page, stats.facility)
      await shot('facility')
      await inspectEquipment(page, building, shot)
    }
    stats.cpuBusy = cpuBusyPct(before, cpuTimes())
    assert.deepEqual(errors, [])
    const views = { ...cameras, ...details, raised: inBed, recessed: inBed, belowBed, incline, junction, ...stations }
    writeFileSync(join(dir, 'run-' + iteration + '.json'), JSON.stringify({ ...stats, cameras: views }, null, 2) + '\n')
    for (const r of [stats.overview, stats.factory]) console.log(label, backend, r.parts, r.triangles,
      r.gpuTextureBytes + r.gpuBufferBytes, r.orbit?.cpuMean, r.orbit?.gpuMean, r.play?.gpuMean, stats.cpuBusy)
  } finally {
    await page.close()
  }
}

const { url, vite } = await startServer({ production: true })
let prior, current, browser
try {
  const targets = []
  if (reference) {
    prior = await serveDist(0, '127.0.0.1', resolve(reference))
    targets.push(['before', 'http://localhost:' + prior.port + '/app/'])
  }
  if (!args.includes('--before')) {
    if (process.env.OIP_AFTER_DIST) current = await serveDist(0, '127.0.0.1', resolve(process.env.OIP_AFTER_DIST))
    targets.push(['after', current ? 'http://localhost:' + current.port + '/app/' : url])
  }
  assert.ok(targets.length, 'Set OIP_BEFORE_DIST when using --before')
  browser = await launchWebGpu()
  const backends = args.includes('--gpu') ? ['WebGPU'] : args.includes('--gl') ? ['WebGL'] : ['WebGPU', 'WebGL']
  for (const backend of backends) {
    for (const loadOnly of args.includes('--with-loads') ? [false, true] : [args.includes('--load')]) {
      const runs = loadOnly && args.includes('--with-loads') ? 5 : args.includes('--shots') ? 1 : passes
      for (let i = 0; i < runs; i++) {
        for (const [label, origin] of targets) await run(browser, backend, label, origin, i, loadOnly)
        targets.reverse()
      }
    }
  }
} finally {
  await browser?.close()
  prior?.close()
  current?.close()
  vite.kill()
}
