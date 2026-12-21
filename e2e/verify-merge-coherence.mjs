// Check live scene memberships after changes to ownership, visibility and the running world.
import { auditBeams, auditRows, rendered } from './_viewport.mjs'
import { launchWebGpu } from './_webgpuBrowser.mjs'
import { chromium } from 'playwright'
import { startServer } from './_server.mjs'

const HEADED = process.argv.includes('--headed')
const { port: PORT, vite } = await startServer()
const EXTRA_Q = process.env.OIP_EXTRA_Q ? `&${process.env.OIP_EXTRA_Q}` : ''

let failures = 0
const check = (name, ok, info = '') => {
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? `  (${info})` : ''}`)
}

async function boot(page, url) {
  await page.goto(url)
  await page.waitForFunction(() => window.__oip?.store?.getState().scene.parts.length > 1)
  await rendered(page)
}
async function audit(page) {
  await rendered(page)
  const counts = await page.evaluate(auditRows)
  const errors = counts.running ? [] : await page.evaluate(auditBeams)
  return { ok: counts.active > 0 && !errors.length, counts, reason: errors.join(', ') || JSON.stringify(counts) }
}

async function step(page, name, action, arg) {
  await page.evaluate(action, arg)
  const r = await audit(page)
  check(name, r.ok, r.reason)
}

async function main() {
  const browser = HEADED ? await launchWebGpu() : await chromium.launch({ headless: true })
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  const errors = []
  page.on('pageerror', e => errors.push(String(e)))
  try {
    await boot(page, `http://localhost:${PORT}/app/?hook&scene=demo${EXTRA_Q}`)

    // baseline: a freshly loaded, settled scene must already be coherent. If this fails, every
    // check below is meaningless - the audit is reporting on a scene that never converged.
    const base = await audit(page)
    check('freshly loaded demo is coherent', base.ok, base.reason)
    check('the audit checked visible rows', base.counts.visible > 0, base.reason)

    const someId = await page.evaluate(() => {
      const parts = window.__oip.store.getState().scene.parts
      return parts.find((p) => p.type === 'part' && p.packageId === 'oip.roller-conveyor')?.id
        ?? parts.find((p) => p.type === 'part')?.id
    })

    // Selection: parts stay pooled and outline from inside the merges (aSel + the mask merge),
    // so a select must leave every merged output matching its sources.
    await step(page, 'after selecting a part', (id) => window.__oip.store.select(id), someId)
    await step(page, 'after select-all', () => {
      const parts = window.__oip.store.getState().scene.parts.filter((p) => p.type === 'part')
      window.__oip.store.selectMany(parts.map((p) => p.id))
    })
    await step(page, 'after deselecting', () => window.__oip.store.select(null))

    // Building visibility: the staticFold's renderer-parity prune. Hiding a subtree must take its
    // leaves out of the merged copy. An earlier toggle bug failed exactly this.
    const hasBuilding = await page.evaluate(() => window.__oip.store.getState().scene.parts.some((p) => p.type === 'building'))
    if (hasBuilding) {
      for (const [label, param, value] of [
        ['roof hidden', 'roofVisible', false],
        ['roof shown', 'roofVisible', true],
        ['walls hidden', 'wallsVisible', false],
        ['walls shown', 'wallsVisible', true],
      ]) {
        await step(page, `after building ${label}`, ({ param, value }) => {
          const store = window.__oip.store
          const s = store.getState().scene
          store.loadScene({ ...s, parts: s.parts.map((p) => (p.type === 'building' ? { ...p, params: { ...p.params, [param]: value } } : p)) })
        }, { param, value })
      }
    } else {
      console.log('SKIP  building visibility (demo scene has no building)')
    }

    // Sim run/stop: the cargo batch repacks its rows every frame while running, and Stop resets
    // run poses; both must leave the aSel rows matching the tiers and the pool matching its sources.
    await step(page, 'after starting the sim', (id) => { window.__oip.store.select(id); window.__oip.controller.run() }, someId)
    await page.waitForFunction(() => window.__oip.controller.lastFrame?.simTime > 1)
    await page.evaluate(() => {
      const { view, store } = window.__oip
      const row = [...view.session.factory.cargo.bodies.values()].find(b => b.partId)
      if (!row) throw Error('No authored cargo in Play')
      store.select(row.partId)
    })
    const running = await audit(page)
    check('coherent with the sim RUNNING and cargo selected', running.ok && running.counts.running, running.reason)
    await step(page, 'after stopping the sim', () => window.__oip.controller.stop())

    // Structural edit: a duplicate adds parts (new pool members, new bundle structure); undo
    // removes them again. A missing invalidation on either side leaves merged copies behind.
    await step(page, 'after duplicating a part', (id) => { window.__oip.store.select(id); window.__oip.store.duplicateSelection() }, someId)
    await step(page, 'after undoing the duplicate', () => window.__oip.store.undo())

    const errs = errors
    check('no uncaught page errors', errs.length === 0, errs.slice(0, 3).join(' | '))
  } finally {
    await browser.close()
    vite.kill()
  }
  console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((e) => { console.error(e); process.exit(1) })
