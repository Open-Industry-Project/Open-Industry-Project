// Check the live GPU device during a real pointer drag in the editor.
import { launchWebGpu } from './_webgpuBrowser.mjs'
import { auditRows, rendered } from './_viewport.mjs'
import { appReady, coverLifted } from './_settle.mjs'
import { startServer } from './_server.mjs'

const STEPS = 14 // small steps, like a real drag: one geometry re-emit per move
const METRES = 4 // total extend distance

let failures = 0
const check = (n, ok, info = '') => { if (!ok) failures++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${info ? `  (${info})` : ''}`) }


const drawsOf = (page) => page.evaluate(() => {
  return window.__oip.view.getStats().drawCalls
})

// `installed: false` matters as much as the count: a watch that never attached would make every
// "no GPU errors" assertion below vacuously true, and the gate would check nothing
const gpuErrors = (page) => page.evaluate(() => {
  const r = globalThis.__oipGpuErrors
  if (!r) return { installed: false, count: 0, distinct: [] }
  return { installed: true, count: r.count, distinct: r.distinct.map((d) => `${d.message} (x${d.count})`) }
})

async function main() {
  const { port, vite } = await startServer()
  const browser = await launchWebGpu()
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  try {
    await page.addInitScript(() => { try { localStorage.setItem('oip-web/tutorial-done', '1') } catch { /* private mode */ } })
    await page.goto(`http://localhost:${port}/app/?hook&webgpu&scene=demo`)
    await appReady(page)
    check('WebGPU is active', await page.evaluate(() => window.__oip.view.getStats().backend === 'WebGPU'))
    await coverLifted(page)
    await rendered(page)

    // A fence: procedural geometry() that re-emits every post and wire for every length value, so a
    // drag guarantees a geometry swap per pointer-move, the maximum-churn case for this hazard.
    const target = await page.evaluate(() => {
      const st = window.__oip.store
      const f = st.getState().scene.parts
        .filter((p) => p.packageId === 'oip.fence')
        .sort((a, b) => b.params.length - a.params.length)[0]
      if (!f) return null
      st.select(f.id)
      return { id: f.id, length: f.params.length, rotationY: f.rotationY, position: f.position }
    })
    check('a fence is present in the demo scene', !!target)
    if (!target) return
    await page.waitForTimeout(1200)

    const drawsBefore = await drawsOf(page)
    const before = await gpuErrors(page)
    check('the uncaptured-error watch is installed on the device', before.installed,
      before.installed ? '' : 'globalThis.__oipGpuErrors missing - gpuErrorWatch never attached, so every check below would be vacuous')
    check('no GPU errors before the resize', before.count === 0, before.distinct.join(' | '))

    // The transform gizmo keeps a constant screen size and is picked before the resize dots, so a press on a dot
    // that lands on one of its rings moves or rotates the part and the drag tests nothing. Where the dot falls
    // relative to the rings depends on the camera distance, so try a few side-on distances (the fence's
    // perpendicular, whatever its yaw) and take the first that leaves the dot clear.
    let from = null
    let picked = []
    for (const dist of [22, 14, 10, 30]) {
      const r = await page.evaluate(async ({ f, dist }) => {
        const view = window.__oip.view
        const nx = Math.sin(f.rotationY), nz = Math.cos(f.rotationY) // local +Z in world: the fence's side normal
        view.setCameraPose({ px: f.position[0] + nx * dist, py: 10, pz: f.position[2] + nz * dist,
          tx: f.position[0], ty: 1, tz: f.position[2] }, { instant: true })
        // the gizmo and the dots rescale to the new distance in the render loop
        for (let i = 0; i < 3; i++) await new Promise((res) => requestAnimationFrame(res))
        const dot = view.session.tools.resize.dots.find((c) => 'axis' in c.handle && c.handle.axis === 'x' && c.handle.sign === 1)
        if (!dot) return { dist, why: 'no visible +X dot' }
        const p = dot.at
        const s = view.worldToScreen(...p)
        const gizmo = view.pickGizmoHandle(s.x, s.y)
        if (gizmo) return { dist, why: `gizmo ${gizmo} picked first` }
        if (!view.pickResizeHandle(s.x, s.y)) return { dist, why: 'dot not picked' }
        return { dist, s }
      }, { f: target, dist })
      picked.push(r.s ? `${r.dist} m: ok` : `${r.dist} m: ${r.why}`)
      if (r.s) { from = r.s; break }
      await page.waitForTimeout(300)
    }
    check('the +X length dot is pickable', !!from, picked.join(', '))
    if (!from) throw Error("Could not start fence drag")

    // where the dot starts: each step is measured from here, since the dot itself follows the drag
    const origin = await page.evaluate(() => {
      const dot = window.__oip.view.session.tools.resize.dots.find((c) => 'axis' in c.handle && c.handle.axis === 'x' && c.handle.sign === 1)
      return dot.at
    })
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    check('pointer-down began a RESIZE (not a move)', await page.evaluate(() => window.__oip.controller?.drag?.kind === 'resize'))
    for (let i = 1; i <= STEPS; i++) {
      const to = await page.evaluate(({ q, yaw, d }) => {
        // walk along the part's local +X so the run extends whatever its yaw
        return window.__oip.view.worldToScreen(q[0] + Math.cos(yaw) * d, q[1], q[2] - Math.sin(yaw) * d)
      }, { q: origin, yaw: target.rotationY, d: (METRES / STEPS) * i })
      await page.mouse.move(to.x, to.y, { steps: 2 })
      await page.waitForTimeout(80)
    }
    await page.mouse.up()
    await page.waitForTimeout(1500)

    const grew = await page.evaluate((id) => window.__oip.store.getState().scene.parts.find((x) => x.id === id).params.length, target.id)
    check('the drag actually resized the fence', grew > target.length + 1, `${target.length} -> ${grew}`)

    // Keep errors during the drag separate from errors during startup.
    const after = await gpuErrors(page)
    const added = after.count - before.count
    check('the resize drag raised no new uncaptured GPU errors', added === 0,
      `+${added} during the drag: ${after.distinct.join(' | ')}`)

    // ...and the symptom it produces, in case a future failure mode blanks the pass without a
    // validation error: the main pass must still be drawing roughly what it drew before.
    const drawsAfter = await drawsOf(page)
    check('the main pass still draws (scene did not go black)', drawsAfter >= drawsBefore * 0.5,
      `draws ${drawsBefore} -> ${drawsAfter}`)

    // the merges must also still agree with their sources after all that churn
    const audit = await page.evaluate(auditRows)
    check('rows coherent after the drag', audit.visible > 0, JSON.stringify(audit))
  } finally {
    await browser.close()
    vite.kill()
  }
  process.exit(failures ? 1 : 0)
}
main()
