// Budget actual texture allocations on the production build. Hash each
// complete mip chain to find duplicate images even under different URLs.
import { chromium } from 'playwright'
import { launchWebGpu } from './_webgpuBrowser.mjs'
import { startServer } from './_server.mjs'
import { rendered } from './_viewport.mjs'

const BUDGET_DEMO_MB = 200
const BUDGET_DUPLICATE_MB = 2
const BUDGET_MARGINAL_MB = 0.5
const { port: PORT, vite } = await startServer({ production: true })
let failures = 0
function check(name, ok, info = '') {
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? `  (${info})` : ''}`)
}

async function settled(page) {
  await rendered(page)
  await page.evaluate(() => window.__oip.view.whenPartsRevealed())
  return page.evaluate(async () => {
    const v = window.__oip.view
    const { atlas, table } = v.session
    const stats = v.getStats()
    const images = new Map()
    let bytes = 0
    // A texture referenced on two different pages occupies two allocations.
    for (const [{ key }, layer] of atlas.pages.entries()) {
      const levels = atlas.resident.get(layer)
      if (!levels || levels === atlas.resident.get(layer & ~255)) throw Error('Unresolved map ' + key.slice(0, 100))
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', levels)).join(',')
      const entry = images.get(hash) ?? { n: 0, bytes: levels.byteLength, label: key.slice(-64) }
      entry.n++
      images.set(hash, entry)
      bytes += levels.byteLength
    }
    const dupes = [...images.values()].filter(d => d.n > 1)
    const wasted = dupes.reduce((total, d) => total + d.bytes * (d.n - 1), 0)
    return {
      backend: stats.backend, draws: table.stats.draws, parts: v.session.factory.machines.size,
      textures: atlas.size, images: images.size, dupes, wasted: wasted / 1048576,
      residentMB: stats.gpuTextureBytes / 1048576, imageMB: bytes / 1048576,
    }
  })
}
async function loadCopies(page, packageId, n) {
  await page.evaluate(([pkgId, count]) => {
    const { store, getPackage } = window.__oip
    const pkg = getPackage(pkgId)
    const params = {}
    for (const [k, s] of Object.entries(pkg?.params ?? {})) if (s && typeof s === 'object' && 'default' in s) params[k] = s.default
    store.loadScene({
      version: 4,
      parts: Array.from({ length: count }, (_, i) => ({
        id: `c${i}`, type: 'part', packageId: pkgId,
        position: [(i % 6) * 5 - 12, 0, Math.floor(i / 6) * 5], rotationY: 0, name: `${pkgId} ${i}`, params: { ...params },
      })),
      packages: [],
    })
  }, [packageId, n])
  return settled(page)
}

async function main() {
  const headed = process.argv.includes('--headed')
  const browser = headed ? await launchWebGpu() : await chromium.launch({ headless: true })
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  await page.addInitScript(() => { try { localStorage.setItem('oip-web/tutorial-done', '1') } catch { /* */ } })
  try {
    // ---- 1. the shipped reference scene ----
    await page.goto(`http://localhost:${PORT}/app/?scene=demo&hook`)
    await page.waitForFunction(() => window.__oip?.store?.getState().scene.parts.length > 1)
    const demo = await settled(page)
    console.log('demo', demo)
    check('demo actually loaded', demo.parts > 0 && demo.images > 5 && demo.draws > 1 && demo.residentMB >= demo.imageMB)
    check('total texture memory within budget', demo.residentMB <= BUDGET_DEMO_MB, `${demo.residentMB.toFixed(1)} / ${BUDGET_DEMO_MB} MiB`)
    check('no duplicate uploads above budget', demo.wasted <= BUDGET_DUPLICATE_MB, `${demo.wasted.toFixed(2)} MiB`)
    console.log('\nmarginal residency per extra copy (identical parts must share their textures):')
    // The four the shared-deck surface covers, plus two that take a per-part path: the curved conveyor, whose
    // swept ribbon can't join the instanced fabric bank and so takes the per-belt path, and the
    // chain transfer, same pattern at 1/12th the size. A part whose per-instance texture is
    // genuinely per-instance pixels (a push-button's CanvasTexture label) is not on this list and
    // should not be.
    for (const pkgId of ['oip.platform', 'oip.stairs', 'oip.belt-conveyor', 'oip.roller-conveyor', 'oip.curved-conveyor', 'oip.chain-transfer']) {
      const base = await loadCopies(page, pkgId, 2)
      const many = await loadCopies(page, pkgId, 8)
      check(pkgId + ' loaded both scenes', base.parts === 2 && many.parts === 8)
      const marginal = Math.max(many.residentMB - base.residentMB, many.imageMB - base.imageMB) / 6
      check(pkgId + ' shared its layers', base.textures === many.textures && base.wasted === many.wasted)
      console.log(`  ${pkgId.padEnd(22)} 2 copies=${String(base.residentMB).padStart(7)} MB   8 copies=${String(many.residentMB).padStart(7)} MB   marginal=${marginal.toFixed(2)} MB/copy`)
      check(`${pkgId}: duplicating it does not multiply texture VRAM`, marginal <= BUDGET_MARGINAL_MB, `${marginal.toFixed(2)} MB per extra copy, budget ${BUDGET_MARGINAL_MB} MB`)
    }
  } finally {
    await browser.close()
    vite.kill('SIGTERM')
  }
  console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILED`}`)
  process.exit(failures ? 1 : 0)
}

main().catch((err) => { console.error('verify crashed:', err); process.exit(2) })
