// Count the actual WebGPU commands so this check notices an unintended
// colour pass or a first-interaction pipeline compile on the mobile preset.
/* global process, console, window, document, localStorage, GPUDevice, GPUCommandEncoder */
import { launchWebGpu } from './_webgpuBrowser.mjs'
import { startServer } from './_server.mjs'
import { frames, cameraFrames, rendered, wallCounts, countPipelines } from './_viewport.mjs'

const { port, vite } = await startServer()
async function probe(browser, tier) {
  const page = await browser.newPage({ viewport: { width: 900, height: 700 } })
  const errors = []
  page.on('pageerror', e => errors.push(String(e)))
  await page.addInitScript(countPipelines)
  await page.addInitScript(() => {
    localStorage.setItem('oip-web/tutorial-done', '1')
    window.coverCommands = null
    const observer = new MutationObserver(() => {
      if (document.querySelector('.viewport-cover.ready')) {
        window.coverCommands = window.viewportCommands.pipelines.slice()
        observer.disconnect()
      }
    })
    observer.observe(document, { subtree: true, attributes: true, childList: true })
  })
  await page.goto(`http://localhost:${port}/app/?scene=demo&hook&webgpu&gfx=${tier}`)
  await rendered(page)
  await page.waitForFunction(() => window.coverCommands !== null)
  const walls = await page.evaluate(wallCounts)
  const snapshot = () => page.evaluate(() => {
    const s = window.__oip.view.getStats()
    return { ...window.viewportCommands, atReveal: window.coverCommands, frames: s.submittedFrames, backend: s.backend, parts: window.__oip.store.getState().scene.parts.length }
  })
  const ready = await snapshot()
  await frames(page, 40)
  const still = await snapshot()
  await frames(page, 20)
  const idle = await snapshot()
  await page.evaluate(() => window.__oip.store.setShowGrid(true))
  await frames(page, 10)
  const start = await snapshot()
  await page.evaluate(cameraFrames, { count: 20 })
  const end = await snapshot()
  await page.evaluate(() => {
    const { view, store } = window.__oip
    view.setSelection([store.getState().scene.parts.find(p => p.type === 'part').id])
  })
  await frames(page, 5)
  const after = await snapshot()
  const passes = name => (end.colourByPass[name] ?? 0) - (start.colourByPass[name] ?? 0)
  const data = {
    ...walls, errors, parts: end.parts, backend: end.backend,
    frames: end.frames - start.frames, idlePasses: idle.colour - still.colour,
    colour: end.colour - start.colour, shadows: end.depth - start.depth,
    factory: passes('Factory'), mirrors: passes('Reflected equipment'), filters: passes('Filter reflections'),
    atReveal: ready.atReveal, compiled: after.pipelines.slice(ready.pipelines.length),
  }
  await page.close()
  console.log(tier, data)
  return data
}

let browser
try {
  browser = await launchWebGpu()
  const mobile = await probe(browser, 'low')
  const desktop = await probe(browser, 'high')
  const checks = [
    ['both arms are on WebGPU', mobile.backend === 'WebGPU' && desktop.backend === 'WebGPU'],
    ['the demo rendered on both', [mobile, desktop].every(r => r.parts > 1 && r.frames >= 15)],
    ['both tiers retain the settled view', desktop.idlePasses === 0 && mobile.idlePasses === 0],
    ['both tiers draw the factory once per frame', [mobile, desktop].every(r => r.factory === r.frames)],
    // The final camera restore can reuse its mirror. Each refresh builds four smaller mip levels.
    ['desktop refreshes the mirror on camera movement', desktop.mirrors >= desktop.frames - 1 && desktop.mirrors <= desktop.frames],
    ['each mirror builds four filtered levels', desktop.filters === 4 * desktop.mirrors],
    ['desktop has no extra colour passes', desktop.colour === desktop.factory + desktop.mirrors + desktop.filters],
    ['mobile draws the scene and grid in one colour pass', mobile.colour === mobile.frames],
    ['walls draw baked light on both tiers', mobile.bakedWalls > 0 && desktop.bakedWalls > 0],
    ['no wall casts into the sun', mobile.wallCasters === 0 && desktop.wallCasters === 0],
    ['the cover waits for mobile selection and markers', ['selected', 'screen', 'mark'].every(name => mobile.atReveal.includes(name))],
    ['pipeline creation is visible in both arms', desktop.atReveal.length > 0 && mobile.atReveal.length > 0],
    ['mobile compiles nothing after settling, including the first selection', mobile.compiled.length === 0],
    ['no page errors', mobile.errors.length === 0 && desktop.errors.length === 0],
  ]
  for (const [msg, ok] of checks) {
    console.log(ok ? 'PASS' : 'FAIL', msg)
    if (!ok) process.exitCode = 1
  }
} finally {
  await browser?.close()
  vite.kill()
}
