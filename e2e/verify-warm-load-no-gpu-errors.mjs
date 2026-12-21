// A cold load and a repeat visit share a browser cache. Capture the cover
// transition and require the Rust device to report every validation error.
import { launchWebGpu } from './_webgpuBrowser.mjs'
import { startServer } from './_server.mjs'
const { port: PORT, vite } = await startServer()
const URL = `http://localhost:${PORT}/app/?hook&scene=demo`
/** how long past the cover lift to keep watching: the black window opens ~100-900ms after it */
const WATCH_MS = 2500
/** canvas pixels below this are "dark"; the demo's own shadows sit around 11% and never move */
const DARK = 24
/** a black main pass reads ~73%; a healthy frame ~11%. Anything past this is not lighting. */
const DARK_LIMIT = 0.4

function probeInit() {
  const P = (window.__warmProbe = { marks: {}, backend: null, done: false })
  const mark = (k) => { if (P.marks[k] == null) P.marks[k] = performance.now() }
  let liftAt = null
  const poll = () => {
    try {
      const v = window.__oip && window.__oip.view
      if (v) {
        mark('viewUp')
        P.backend = v.getStats().backend
        if (v.getStats().frames > 0 && !window.__oip.assetsBusy()) mark('warmDone')
      }
      const cover = document.querySelector('.viewport-cover')
      if (cover && cover.classList.contains('ready')) { mark('coverLift'); if (liftAt == null) liftAt = performance.now() }
    } catch { /* app not up yet */ }
    if (liftAt != null && performance.now() - liftAt > 2500) { P.done = true; return }
    requestAnimationFrame(poll)
  }
  requestAnimationFrame(poll)
}

const fails = []
const browser = await launchWebGpu()
const ctx = await browser.newContext({ viewport: { width: 1600, height: 950 } })
try {
  for (const load of [1, 2]) {
    const page = await ctx.newPage()
    const frames = []
    try {
      await page.addInitScript(() => { try { localStorage.setItem('oip-web/tutorial-done', '1') } catch { /* harmless */ } })
      await page.addInitScript(probeInit)
      // The compositor's own frames are the only faithful capture of a WebGPU canvas: drawImage of a
      // live one returns a fully transparent bitmap, so an in-page pixel read would be vacuous.
      const client = await ctx.newCDPSession(page)
      client.on('Page.screencastFrame', async (f) => {
        frames.push({ wall: f.metadata.timestamp * 1000, data: f.data })
        await client.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {})
      })
      await client.send('Page.startScreencast', { format: 'png', everyNthFrame: 1, maxWidth: 900, maxHeight: 560 })
      await page.goto(URL)
      await page.waitForFunction(() => window.__warmProbe?.done === true, null, { timeout: 120000 })
      await client.send('Page.stopScreencast').catch(() => {})

      const { marks, backend } = await page.evaluate(() => ({
        marks: window.__warmProbe.marks, backend: window.__warmProbe.backend,
      }))
      const tag = `load ${load} (${load === 1 ? 'cold' : 'WARM'})`
      if (backend !== 'WebGPU') fails.push(tag + ': WebGPU device unavailable')
      if (!frames.length) fails.push(tag + ': no frames recorded')
      if (marks.coverLift == null) { fails.push(`${tag}: the loading cover never lifted`); continue }

      const gpu = await page.evaluate(() => {
        const g = globalThis.__oipGpuErrors
        return g ? { count: g.count, distinct: g.distinct.map((d) => d.message.split('\n')[0]) } : null
      })
      if (!gpu) { fails.push(`${tag}: gpuErrorWatch never attached - every check here would be vacuous`); continue }
      if (gpu.count > 0) {
        fails.push(`${tag}: ${gpu.count} uncaptured GPU errors - something freed a resource a recording still ` +
          `draws (check the renderer resource lifetimes):\n        ${gpu.distinct.join('\n        ')}`)
      } else {
        console.log(`PASS  ${tag}: zero uncaptured GPU errors  [${backend}]`)
      }

      // Pixels: decode the captured frames back in the browser and measure the canvas rect only,
      // so the surrounding UI can't dilute a black viewport.
      const rect = await page.evaluate(() => {
        const c = window.__oip.view.session.canvas
        const r = c.getBoundingClientRect()
        return { x: r.x, y: r.y, w: r.width, h: r.height, innerW: window.innerWidth }
      })
      // The probe stops WATCH_MS after the lift and the screencast stops with it, so the tail of
      // the capture is the post-lift window, with no wall-clock/performance.now correlation needed.
      // A few pre-lift frames in the sample are harmless: the cover is opaque and reads ~11% dark,
      // the same as the healthy scene behind it.
      const near = frames.slice(-Math.min(frames.length, Math.ceil(WATCH_MS / 12)))
      let worst = 0
      for (let i = 0; i < near.length; i += 20) {
        const batch = near.slice(i, i + 20)
        const out = await page.evaluate(async ({ datas, rect, DARK }) => {
          const small = document.createElement('canvas')
          const cx = small.getContext('2d', { willReadFrequently: true })
          const res = []
          for (const d of datas) {
            const bmp = await createImageBitmap(await (await fetch(`data:image/png;base64,${d}`)).blob())
            const s = bmp.width / rect.innerW
            small.width = Math.max(1, Math.round(rect.w * s))
            small.height = Math.max(1, Math.round(rect.h * s))
            cx.drawImage(bmp, Math.round(rect.x * s), Math.round(rect.y * s), small.width, small.height, 0, 0, small.width, small.height)
            const im = cx.getImageData(0, 0, small.width, small.height).data
            let dark = 0
            for (let k = 0; k < im.length; k += 4) if (Math.max(im[k], im[k + 1], im[k + 2]) < DARK) dark++
            res.push(dark / (im.length / 4))
            bmp.close()
          }
          return res
        }, { datas: batch.map((f) => f.data), rect, DARK })
        for (const d of out) if (d > worst) worst = d
      }
      if (worst > DARK_LIMIT) {
        fails.push(`${tag}: the viewport went ${(worst * 100).toFixed(0)}% BLACK around the cover lift ` +
          `(limit ${(DARK_LIMIT * 100).toFixed(0)}%) - the bundled main pass dropped`)
      } else {
        console.log(`PASS  ${tag}: viewport never darkened past ${(worst * 100).toFixed(0)}% across the cover lift`)
      }
    } finally {
      await page.close().catch(() => {})
    }
  }
} finally {
  await ctx.close().catch(() => {})
  vite.kill()
  await browser.close()
}

if (fails.length) {
  console.error(`\nFAIL [WebGPU] a warm reload is not clean:`)
  for (const f of fails) console.error(`  - ${f}`)
  process.exitCode = 1
} else {
  console.log(`\nOVERALL: PASS [WebGPU] cold and warm loads both raise no GPU errors and never blank the viewport`)
}
