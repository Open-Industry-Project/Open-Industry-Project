// Windows. Run with node e2e/probes/recording-cpu.mjs [demo|2400] [--fill].
// Trace only to identify threads. Windows reports CPU time in coarse ticks, so compare long windows.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chromium } from 'playwright'
import { startServer } from '../_server.mjs'

const demo = process.argv[2] === 'demo'
const count = demo ? 0 : Number(process.argv[2] ?? 2400)
const { port, vite } = await startServer()
const browser = await chromium.launch({ headless: true })
try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
  page.on('pageerror', err => console.error(err))
  await page.addInitScript(() => localStorage.setItem('oip-web/tutorial-done', '1'))
  await page.goto('http://localhost:' + port + '/app/' + (demo ? '?scene=demo' : ''))
  await page.waitForFunction(() => window.__oip?.controller && window.__oip.getPackage?.('oip.box')
    && window.__oip.getPackage('oip.roller-conveyor') && !window.__oip.assetsBusy(), null, { timeout: 120000 })
  if (!demo) {
    await page.evaluate(n => {
      const { store, getPackage } = window.__oip
      const parts = []
      for (let i = 0; i < n; i++) {
        const row = Math.floor(i / 24), col = i % 24
        const x = row % 3 * 44, z = Math.floor(row / 3) * 3
        if (!col) parts.push({ id: 'conv' + row, type: 'part', packageId: 'oip.roller-conveyor',
          position: [x, 1, z], rotationY: 0, params: { length: 40, width: 1.524, speed: 0.15, standHeight: 1 } })
        parts.push({ id: 'box' + i, type: 'part', packageId: 'oip.box',
          position: [x - 10 + (col - 11.5) * 0.5, 1.35, z], rotationY: 0,
          params: { length: 0.4, height: 0.4, width: 0.4, mass: 5 } })
      }
      store.loadScene({ version: 4, parts, packages: [getPackage('oip.box'), getPackage('oip.roller-conveyor')] })
    }, count)
    await page.waitForFunction(() => !window.__oip.assetsBusy(), null, { timeout: 120000 })
  }
  await page.evaluate(() => window.__oip.controller.run())
  await page.waitForFunction(() => window.__oip.controller.recording.history.end > 2, null, { timeout: 90000 })
  const worker = page.workers().find(w => w.url().includes('recording.worker'))
  assert.ok(worker, page.workers().map(w => w.url()).join(','))
  const session = await browser.newBrowserCDPSession()
  const events = []
  session.on('Tracing.dataCollected', e => events.push(...e.value))
  await session.send('Tracing.start', { categories: 'blink.user_timing' })
  await worker.evaluate(() => performance.mark('recorder-thread'))
  await page.evaluate(() => performance.mark('editor-thread'))
  const done = new Promise(resolve => session.once('Tracing.tracingComplete', resolve))
  await session.send('Tracing.end')
  await done
  const ids = ['recorder-thread', 'editor-thread'].map(name => events.find(e => e.name === name))
  assert.ok(ids.every(e => Number.isInteger(e?.tid) && Number.isInteger(e?.pid)))
  const [rec, main] = ids
  assert.equal(rec.pid, main.pid)
  assert.notEqual(rec.tid, main.tid)
  console.log({ count, renderer: rec.pid, recording: rec.tid, editor: main.tid })
  function cpu() {
    const script = '$p = Get-Process -Id ' + rec.pid + '; $t = $p.Threads; ' +
      '$a = ($t | Where-Object Id -eq ' + rec.tid + ').TotalProcessorTime.Ticks; ' +
      '$b = ($t | Where-Object Id -eq ' + main.tid + ').TotalProcessorTime.Ticks; ' +
      '@([DateTime]::UtcNow.Ticks, $a, $b, $p.TotalProcessorTime.Ticks) | ConvertTo-Json -Compress'
    const data = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' }))
    assert.ok(data.every(Number.isFinite))
    return data
  }
  for (const on of [false, true, true, false]) {
    await page.evaluate(enabled => window.__oip.controller.recording.enable(enabled), on)
    const a = cpu()
    const stats = await page.evaluate(async () => {
      const c = window.__oip.controller, r = c.recording, h = r.history
      const start = performance.now(), sim = c.lastFrame.simTime, bytes = h.bytes, samples = h.count
      const before = r.info()
      let last = start, prev = c.lastFrame, checks = 0, moving = 0, min = Infinity
      const frames = []
      while (last - start < 6000) {
        await new Promise(requestAnimationFrame)
        const now = performance.now()
        frames.push(now - last)
        last = now
        const f = c.lastFrame
        if (f.simTime - prev.simTime < 0.2) continue
        let changed = 0
        for (let i = 0; i < f.count; i++) {
          if (f.ids[i] === prev.ids[i] && Math.hypot(...[0,1,2].map(j => f.positions[i*3+j] - prev.positions[i*3+j])) > 0.001) changed++
        }
        min = Math.min(min, changed)
        moving += changed
        checks++
        prev = f
      }
      const wall = (last - start) / 1000, elapsed = c.lastFrame.simTime - sim
      const n = h.count - samples, after = r.info()
      frames.sort((a,b) => a-b)
      return { bodies: c.lastFrame.count, moving: moving/checks, min, fps: frames.length/wall,
        p95FrameMs: frames[Math.floor(frames.length*0.95)], rate: elapsed/wall, wall, elapsed, n,
        hz: n/wall, bytes: h.bytes-bytes, postMs: n ? (after.meanPostMs*h.count-before.meanPostMs*samples)/n : 0, failed: after.failed }
    })
    const b = cpu()
    const [seconds, workerSec, mainSec, rendererSec] = b.map((v,i) => (v-a[i])/1e7)
    console.log(JSON.stringify({ on, ...stats, seconds, workerSec, workerPct: 100*workerSec/seconds,
      mainPct: 100*mainSec/seconds, rendererPct: 100*rendererSec/seconds }))
    assert.ok(!stats.failed && (!on || stats.n > 0))
  }
  if (process.argv.includes('--fill')) {
    assert.ok(!demo)
    await page.evaluate(() => {
      const c = window.__oip.controller
      c.recording.reset()
      c.recording.enable(true)
    })
    await page.waitForFunction(() => window.__oip.controller.recording.history.count >= 2)
    const start = await page.evaluate(() => window.__oip.controller.recording.history.start)
    await page.waitForFunction(t => {
      const r = window.__oip.controller.recording
      return r.failed || r.history.start > t
    }, start, { timeout: 185000, polling: 200 })
    const retained = await page.evaluate(() => {
      const c = window.__oip.controller, r = c.recording, h = r.history
      const first = h.sample(h.start).frame
      const last = h.sample(h.end).frame
      const x = new Map(Array.from(first.ids, (id, i) => [id, first.positions[3*i]]))
      const moved = last.ids.filter((id, i) => Math.abs(last.positions[3*i] - x.get(id)) > 1).length
      return { ...r.info(), moved, retainedSeconds: h.end - h.start }
    })
    console.log({ start, retained })
    assert.ok(!retained.failed && retained.bytes <= retained.budget && retained.moved === count)
  }
  console.log(await page.evaluate(() => {
    const c = window.__oip.controller
    c.setPaused(true)
    const h = c.recording.history, end = h.end
    const start = performance.now()
    h.sample(end - 0.1)
    const seekMs = performance.now() - start
    c.stop()
    return { seekMs, bytes: h.bytes, samples: h.count }
  }))
} finally {
  await browser.close()
  vite.kill()
}
