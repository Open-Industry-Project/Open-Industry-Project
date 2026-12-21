// Run on production builds. OIP_REFERENCE_DIST and OIP_BEFORE_DIST are optional.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cpuTimes, cpuBusyPct, hostCpuLimit, waitForHostCpu } from '../_load.mjs'
import { startServer } from '../_server.mjs'
import { launchWebGpu } from '../_webgpuBrowser.mjs'
import { floorBuilds, watchFloorPage, views, rollerBank, pose, place, settle, look, operate, observe } from './floor-scenes.mjs'
import { instrument, sample, timeGL } from './viewport-metrics.mjs'

const gl = process.argv.includes('--webgl')
const backend = gl ? 'WebGL' : 'WebGPU'
const output = join(process.env.OIP_VIEW_SHOTS ?? 'e2e/shots/floor', backend)
const [width, height] = (process.env.OIP_VIEWPORT ?? '1712x1006').split('x').map(Number)
assert.ok(Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0)
const runs = Number(process.env.OIP_PASSES ?? 3)
const frames = Number(process.env.OIP_FRAMES ?? 120)
const names = new Set(process.env.OIP_CASES?.split(',') ?? ['scissors', 'grazing', 'roller', 'mesh', 'wall', 'ceiling', 'midCeiling', 'belt', 'facility', 'inside', 'top'])
const benchmarks = {
  ...views,
  large: { ...views.large, rollerBank },
  production: { production: [45, 5.85, 34.4, 41, .9, 23.4] },
}
for (const name of names) assert.ok(Object.values(benchmarks).some(group => Object.hasOwn(group, name)), 'Unknown case '+name)
assert.ok(Number.isInteger(runs) && runs > 0 && Number.isInteger(frames) && frames > 0)
const maxHostCpu = hostCpuLimit()
const results = [], contended = [], invalid = []

function save(file, rows) {
  writeFileSync(join(output, file), JSON.stringify(rows, null, 2)+'\n')
}

async function measure(label, url, iteration) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1, serviceWorkers: 'block' })
  const errors = []
  watchFloorPage(page, errors)
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Performance.enable')
  const performanceStats = async () => Object.fromEntries(
    (await cdp.send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]))
  try {
    await page.addInitScript(instrument)
    await page.addInitScript(observe, gl)
    await page.goto(url+'?scene=demo&hook'+(label === 'off' ? '&nofloorreflect' : ''), { waitUntil: 'domcontentloaded' })
    await settle(page)
    const stats = await page.evaluate(() => {
      const s = window.__oip.view.getStats()
      return [s.backend, s.drawPath === 'wgpu', !!window.__THREE__]
    })
    assert.deepEqual(stats, [backend, label !== 'three', label === 'three'])
    for (const [scene, group] of Object.entries(benchmarks)) {
      const cases = Object.keys(group).filter(key => names.has(key))
      if (!cases.length) continue
      await place(page, scene, label === 'three')
      const production = scene === 'production'
      const playing = scene === 'moving' || production
      // Keep the stationary sample beside its orbit, before a later view
      // can change the slab finish or the lighting.
      if (process.argv.includes('--static')) for (const key of ['scissors', 'facility']) {
        const i = cases.indexOf(key)
        if (i >= 0) cases.splice(i + 1, 0, key + '-static')
      }
      async function trial(name) {
        if (playing) {
          await page.evaluate(() => window.__oip.controller.run())
          await page.waitForFunction(t => window.__oip.controller.lastFrame?.simTime > t && !window.__oip.assetsBusy(), production ? 1 : .1)
        }
        const camera = pose(group[name.split('-')[0]])
        await look(page, camera)
        if (!playing && scene !== 'rollers') await operate(page, name)
        const opts = { pose: camera, sweep: .19, orbit: !playing && !name.endsWith('-static'), frames,
          trackMotion: playing, trackCarton: production }
        await page.evaluate(sample, { ...opts, frames: 30 })
        await cdp.send('HeapProfiler.collectGarbage')
        const memory = await page.evaluate(() => {
          const s = window.__oip.view.getStats()
          const view = window.__oip.view
          const canvas = view.session?.canvas ?? view.renderer.domElement
          const { brightness, floorRoughness } = window.__oip.store.getState().scene.parts.find(p => p.type === 'building').params
          const size = { width: canvas.width, height: canvas.height }
          const gpu = s.backend === 'WebGL' ? { buffers: s.gpuBufferBytes, textures: s.gpuTextureBytes } : window.viewportMetrics.memory()
          return { ...size, ...gpu, brightness, floorRoughness }
        })
        const ratio = () => page.evaluate(() => window.__oip.view.getStats().pixelRatio)
        const pre = await ratio()
        const load = cpuTimes()
        const start = await performanceStats()
        const row = await page.evaluate(sample, opts)
        const end = await performanceStats()
        const cpuBusy = cpuBusyPct(load, cpuTimes())
        assert.equal(pre, await ratio(), 'resolution changed while measuring '+name)
        if (row.submitted !== undefined) assert.ok(row.submitted >= 0 && row.submitted <= row.frames)
        if (!gl && label === 'rust') {
          assert.equal(row.shell, 0, 'static building recaptured during '+name)
          if (name.endsWith('-static')) assert.equal(row.mirror, 0)
          if (production) {
            assert.ok(row.shadows > 0 && row.mirror > 0, 'Missing moving shadows or floor reflections')
            assert.equal(row.copies, row.shadows, 'Stationary equipment redrawn during Play')
            assert.equal(row.fixed, 0, 'Stationary shadows recaptured during Play')
          }
        }
        if (playing) {
          assert.ok(row.simRate > 0)
          if (label === 'rust' || label === 'off') {
            assert.ok(row.motionUpdates > 0, 'No new poses during Play')
            assert.equal(row.missedMotion, 0, 'New poses without a submitted image')
          }
        }
        if (production) {
          assert.equal(row.cargo, 500)
          assert.ok(Math.abs(row.cartonSpeed - .6) < .12, 'Expected a moving carton, got '+row.cartonSpeed+' m/s')
        }
        if (gl && await page.evaluate(timeGL)) {
          const glLoad = cpuTimes()
          await page.evaluate(sample, { ...opts, frames: 48 })
          Object.assign(row, await page.evaluate(() => window.readGL()))
          row.queryCpuBusy = cpuBusyPct(glLoad, cpuTimes())
          row.gpuPassPercent = row.gpuMean && 100*row.gpuMean*(row.submitted ?? row.frames)/row.ms
        }
        if (row.submitted === 0) {
          // Timer results for a previous view can arrive after the editor has stopped drawing.
          row.gpuMean = null
          row.gpuFrames = 0
          row.gpuPassPercent = null
        }
        const task = (end.TaskDuration - start.TaskDuration)*1000/row.frames
        const heap = start.JSHeapUsedSize
        console.log(backend, label, iteration, name, row.cpuMean.toFixed(3), row.gpuMean?.toFixed(3), row.fps.toFixed(1), 'host', cpuBusy+'%',
          ...(row.poseHz == null ? [] : ['poses', row.motionUpdates+'/'+row.frames, 'p99', row.poseP99.toFixed(1)+'ms']),
          ...(row.queryCpuBusy == null ? [] : ['query host', row.queryCpuBusy+'%']))
        if (playing) await page.evaluate(() => window.__oip.controller.stop())
        return { label, iteration, name, ...row, task, heap, cpuBusy, maxHostCpu, ...memory, ratio: pre }
      }
      for (const name of cases) {
        const deadline = Date.now()+600_000
        let row = await trial(name)
        let timerFailures = 0
        while (row.timerError || Math.max(row.cpuBusy, row.queryCpuBusy ?? 0) > maxHostCpu) {
          if (row.timerError) {
            invalid.push(row)
            save('invalid-timers.json', invalid)
            console.log('Repeating', name, 'after WebGL timer error', row.timerError)
            assert.ok(++timerFailures <= 3, 'Unreliable WebGL timers during '+name)
          } else {
            contended.push(row)
            save('contended.json', contended)
            console.log('Repeating', name, 'above', maxHostCpu+'% host CPU')
          }
          // The reference viewport keeps drawing even when the camera stops.
          // Exclude that work while waiting for other processes to settle.
          await cdp.send('Page.setWebLifecycleState', { state: 'frozen' })
          try {
            await waitForHostCpu(maxHostCpu, deadline, name)
          } finally {
            await cdp.send('Page.setWebLifecycleState', { state: 'active' })
          }
          row = await trial(name)
        }
        results.push(row)
        save('performance.json', results)
      }
    }
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
}

mkdirSync(output, { recursive: true })
save('contended.json', contended)
save('invalid-timers.json', invalid)
const { url, vite } = await startServer({ production: true, distDir: process.env.OIP_AFTER_DIST })
const servers = []
let browser
try {
  const targets = (await floorBuilds(url, servers)).reverse()
  browser = await launchWebGpu()
  for (let i = 0; i < runs; i++) {
    for (const [label, url] of targets) await measure(label, url, i)
    targets.reverse()
  }
} finally {
  await browser?.close()
  vite.kill()
  for (const server of servers) server.close()
}
