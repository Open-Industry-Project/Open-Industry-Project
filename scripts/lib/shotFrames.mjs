import { chromium } from 'playwright'
import { launchWebGpu } from '../../e2e/_webgpuBrowser.mjs'
import { frames } from '../../e2e/_viewport.mjs'

export async function launchShots(headed) {
  if (!headed) return chromium.launch()
  process.env.OIP_E2E_SHOW = '1'
  return launchWebGpu()
}

export async function waitForShot(page, ids, timeout) {
  await page.waitForFunction(ids => {
    if (!window.__shotScene) throw Error('navigation: the page reloaded while the scene loaded')
    const { view, assetsBusy } = window.__oip
    const session = view.session
    return !assetsBusy() && !view.heldParts() && !session.warehouse.loading && !session.atlas.busy &&
      ids.every(id => session.factory.parts.has(id))
  }, ids, { timeout })
  await frames(page, 2)
}

// Playwright serializes these functions into the editor tab.
export function boundsForShot(ids) {
  const { factory, table, queries } = window.__oip.view.session
  const parts = factory.members(ids)
  let meshes = 0
  for (const { owner } of table.visible()) {
    if (owner.overlay) continue
    const id = owner.partId ?? factory.cargo.bodies.get(owner.frameId)?.partId
    if (parts.has(id)) meshes++
  }
  return { meshes, box: meshes ? queries.bounds(ids) : null }
}

export function aimShot([box, { az, el }, ids]) {
  const { view } = window.__oip
  const a = az * Math.PI / 180, e = el * Math.PI / 180
  const dir = [Math.cos(e) * Math.sin(a), Math.sin(e), Math.cos(e) * Math.cos(a)]
  // The editor keeps oblique views inside the building so trusses don't hide the subject.
  if (ids && el < 80) return view.focusOn(ids, { instant: true, from: dir })
  const { tan, rect } = view.session.navigation.camera
  const halfAngle = Math.atan(tan * Math.min(1, rect.width / rect.height))
  const c = box.min.map((m, k) => (m + box.max[k]) / 2)
  const r = Math.max(0.05, Math.hypot(...box.max.map((m, k) => (m - box.min[k]) / 2)))
  const d = 1.08 * r / Math.sin(halfAngle)
  view.setCameraPose({ px: c[0] + d * dir[0], py: c[1] + d * dir[1], pz: c[2] + d * dir[2],
    tx: c[0], ty: c[1], tz: c[2] }, { instant: true })
}
