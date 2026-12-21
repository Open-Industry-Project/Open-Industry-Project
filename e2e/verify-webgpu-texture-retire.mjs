// Stress selection uploads and texture releases on the live WebGPU device.
import { launchWebGpu } from './_webgpuBrowser.mjs'
import { startServer } from './_server.mjs'
import { auditRows, rendered, observeSelection } from './_viewport.mjs'
import { appReady, coverLifted } from './_settle.mjs'

if (process.argv.includes('--headed')) process.env.OIP_E2E_SHOW = '1'

let failures = 0
const check = (n, ok, info = '') => { if (!ok) failures++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${info ? `  (${info})` : ''}`) }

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
    if (!(await page.evaluate(() => window.__oip.view.getStats().backend === 'WebGPU'))) {
      throw Error('Expected the WebGPU renderer')
    }
    await coverLifted(page)
    await rendered(page)

    const before = await gpuErrors(page)
    check('the uncaptured-error watch is installed on the device', before.installed,
      'globalThis.__oipGpuErrors missing - gpuErrorWatch never attached, so every check below would be vacuous')
    check('no GPU errors before selection', before.count === 0, before.distinct.join(' | '))

    // ---- 1. select all: the mask-merge palette re-mints (and retires) once past its capacity ----
    await page.evaluate(observeSelection)
    const selected = await page.evaluate(() => {
      const st = window.__oip.store
      const ids = st.getState().scene.parts.map((p) => p.id)
      st.selectMany(ids)
      return ids.length
    })
    await rendered(page)
    const afterSelect = await gpuErrors(page)
    const selectAudit = await page.evaluate(auditRows)
    const slots = await page.evaluate(() => window.outlined?.size ?? 0)
    console.log('selected', selected, 'parts with', slots, 'outlined instances')
    check('select-all raised no new uncaptured GPU errors', afterSelect.count === before.count,
      `+${afterSelect.count - before.count}: ${afterSelect.distinct.join(' | ')}`)
    check('a large outline set reached the device', slots > 1024 && slots <= selectAudit.active, String(slots))

    // ---- 2. delete a belt conveyor and a deck part: their textures free while the scene runs ----
    // The belt is added first rather than found: createBeltSurface's textures are the known
    // black-screen case, and the demo scene may or may not contain a belt. A
    // "found nothing, deleted nothing" run would pass this section vacuously.
    const added = await page.evaluate(() => {
      const { store: st, getPackage } = window.__oip
      st.clearSelection()
      const pkg = getPackage('oip.belt-conveyor')
      if (!pkg) return null
      const params = {}
      for (const [k, spec] of Object.entries(pkg.params ?? {})) if (spec && 'default' in spec) params[k] = spec.default
      const scene = st.getState().scene
      const belt = { id: 'texretire-belt', type: 'part', packageId: 'oip.belt-conveyor', position: [0, 0.5, -14], rotationY: 0, name: 'RetireBelt', params }
      st.commit('add belt (texture-retire gate)', {
        ...scene,
        parts: [...scene.parts, belt],
        packages: [...(scene.packages ?? []), ...(scene.packages?.some((p) => p.id === pkg.id) ? [] : [pkg])],
      })
      return belt.id
    })
    check('a belt conveyor could be added (its weave textures are the historic black-screen case)', !!added)
    await rendered(page)
    await page.evaluate(auditRows)

    const deleted = await page.evaluate((beltId) => {
      const st = window.__oip.store
      const scene = st.getState().scene
      const deck = scene.parts.find((p) => /platform|stair|deck/i.test(p.packageId))
      const drop = new Set([beltId, deck?.id].filter(Boolean))
      st.commit('delete (texture-retire gate)', { ...scene, parts: scene.parts.filter((p) => !drop.has(p.id)) })
      return { deck: deck?.packageId ?? null, count: drop.size }
    }, added)
    check('both a belt AND a deck part were deleted', deleted.count === 2,
      `dropped ${deleted.count}: belt + ${deleted.deck ?? 'NO DECK PART FOUND'}`)
    await rendered(page)
    const afterDelete = await gpuErrors(page)
    check('deleting textured parts raised no new uncaptured GPU errors', afterDelete.count === afterSelect.count,
      `+${afterDelete.count - afterSelect.count}: ${afterDelete.distinct.join(' | ')}`)

    // Shadow-map resolution is resolved once at boot (src/render/quality.ts), so no live path resizes it here.
    const finalAudit = await page.evaluate(auditRows)
    check('the removed deck released its draw rows', finalAudit.active < selectAudit.active)
    check('cleared selection left no outline slots', await page.evaluate(() => window.outlined?.size === 0))
  } finally {
    await page.close().catch(() => {})
    await browser.close().catch(() => {})
    vite.kill()
  }
}

main().then(() => {
  console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`)
  process.exit(failures === 0 ? 0 : 1)
}, (e) => { console.error(e); process.exit(1) })
