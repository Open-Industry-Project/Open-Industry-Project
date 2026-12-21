// Stable sensor hits retain their transforms. Compare their length, colour
// and position to a fresh sensor built from the same published physics frame.
import { auditBeams, rendered } from './_viewport.mjs'
import { launchWebGpu } from './_webgpuBrowser.mjs'
import { startServer } from './_server.mjs'

const { port, vite } = await startServer()
const log = (...a) => console.log(...a)
let failed = false
const check = (ok, msg) => {
  log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`)
  if (!ok) failed = true
}

const browser = await launchWebGpu()
try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 850 } })
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  await page.addInitScript(() => localStorage.setItem('oip-web/tutorial-done', '1'))
  await page.goto(`http://localhost:${port}/app/?hook&webgpu&scene=demo`)
  await rendered(page)
  await page.evaluate(() => window.__oip.controller.run())
  await page.waitForFunction(() => window.__oip.view.lastFrameSimTime > 1, null, { timeout: 60000 })

  const samples = []
  const start = Date.now()
  while (Date.now() - start < 15000) {
    const sample = await page.evaluate(async () => {
      const { factory } = window.__oip.view.session
      const start = factory.frame.simTime
      const sensors = [...factory.machines.values()].filter(m => m.beams?.rays.length)
      const before = new Map()
      for (const m of sensors) for (const r of m.beams.rays) before.set(r, [r.slot.model, r.slot.color])
      for (let i = 0; i < 6 || factory.frame.simTime === start; i++) await new Promise(requestAnimationFrame)
      const held = sensors.filter(m => m.beams.rays.every(r =>
        r.slot.model === before.get(r)[0] && r.slot.color === before.get(r)[1])).length
      const beams = sensors.flatMap(m => m.beams.rays.filter(r => r.slot.visible).map(r => +r.length.toFixed(3)))
      return { held, sensors: sensors.length, beams }
    })
    const issues = await page.evaluate(auditBeams)
    samples.push({ ...sample, ok: issues.length === 0, reason: issues.join(', ') })
  }
  await page.evaluate(() => window.__oip.controller.stop())

  const bad = samples.filter((s) => s.ok !== true)
  const heldSamples = samples.filter((s) => s.held > 0)
  let changes = 0
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1].beams
    const b = samples[i].beams
    if (a.length !== b.length || a.some((x, j) => x !== b[j])) changes++
  }
  const maxHeld = Math.max(...samples.map((s) => s.held))
  check(samples.length >= 50, `sampled ${samples.length} times over 15 s of running`)
  check(bad.length === 0, `every held beam matched a fresh probe${bad.length ? `: ${bad.length} failed, first: ${bad[0].reason}` : ''}`)
  check(heldSamples.length > samples.length / 2 && maxHeld > 0, `sensors were held (up to ${maxHeld} of ${samples[0]?.sensors} at once, in ${heldSamples.length} samples)`)
  check(changes >= 3, `beams changed as cargo passed (${changes} samples differed from the one before)`)
  check(errors.length === 0, `no page errors${errors.length ? ': ' + errors.slice(0, 3).join(' | ') : ''}`)
} finally {
  await browser.close()
  vite?.kill?.()
}
log(failed ? 'FAILED' : 'ALL PASS')
process.exit(failed ? 1 : 0)
