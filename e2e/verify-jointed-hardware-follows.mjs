// Every turntable component must follow the deck, including hardware shared with static conveyors.
import { auditRows, rendered, frames } from './_viewport.mjs'
import { launchWebGpu } from './_webgpuBrowser.mjs'
import { startServer } from './_server.mjs'
import { chromium } from 'playwright'
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { cleanShot } from './_shot.mjs'

const { port: PORT, vite } = await startServer()
const OUT = join(import.meta.dirname, 'shots')
const HEADED = process.argv.includes('--headed')
const URL = `http://localhost:${PORT}/app/?hook&scene=demo`
const DECK_DEG = 40 // the angle the joint is driven to, well clear of the 0 rest pose

let failures = 0
const check = (name, ok, info = '') => {
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? `  (${info})` : ''}`)
}

const waitForApp = (page) => page.waitForFunction(() => !!(window.__oip?.store && window.__oip.view), { timeout: 20000 })

// every pool-hidden (merged) source sitting inside a runtime-mobile subtree - must be empty
const hardware = (partId) => {
  const { factory, table } = window.__oip.view.session
  const m = factory.machines.get(partId)
  const moving = new Set(['deck'])
  for (const l of m.template.rig.links) if (moving.has(l.parent)) moving.add(l.name)
  const rows = [], banks = new Map()
  for (const { slot } of m.slots) {
    if (!moving.has(slot.owner.link) || slot.owner.volume) continue
    const index = slot.batch.first + slot.index
    rows.push({ index, visible: slot.visible && table.instance(index) === slot, model: slot.model, link: slot.owner.link })
    banks.set(slot.batch, (banks.get(slot.batch) ?? 0) + 1)
  }
  return { rows, repeated: [...banks.values()].filter(n => n > 1) }
}

async function main() {
  mkdirSync(OUT, { recursive: true })
  const browser = HEADED ? await launchWebGpu() : await chromium.launch({ headless: true })
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } })
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e).split('\n')[0]))
  try {
    await page.goto(URL); await waitForApp(page)
    await page.waitForFunction(() => window.__oip.store.getState().scene.parts.length > 1)
    await rendered(page)
    await page.evaluate(auditRows)
    const mobile = await page.evaluate(() => {
      const { factory, table } = window.__oip.view.session
      const rows = new Set()
      for (const m of factory.machines.values()) {
        if (!m.template.rig?.joints?.length) continue
        for (const { slot } of m.slots) {
          if (slot.owner.volume || !slot.owner.link) continue
          const r = slot.batch.first + slot.index
          if (table.instance(r) !== slot || rows.has(r)) throw Error('Missing or shared pose row ' + r)
          rows.add(r)
        }
      }
      return rows.size
    })
    check('jointed demo hardware retains separate pose rows', mobile > 0, String(mobile))
    const placed = await page.evaluate(() => {
      const st = window.__oip.store
      const pkgs = st.getState().bundledPackages ?? []
      const tt = pkgs.find((p) => p.id === 'oip.turntable-conveyor')
      const rc = pkgs.find((p) => p.id === 'oip.roller-conveyor')
      if (!tt || !rc) return false
      const s = st.getState().scene
      const conv = (id, x) => ({ id, type: 'part', packageId: rc.id, position: [x, 0.95, 0], rotationY: 0, params: { length: 2, width: 1.524, standHeight: 0.95 } })
      st.loadScene({
        ...s,
        parts: [
          ...s.parts.filter((q) => q.type !== 'part'),
          { id: 'tt_1', type: 'part', packageId: tt.id, position: [0, 0.95, 0], rotationY: 0, params: { deckAngleDeg: 0 } },
          conv('rc_1', -2.2), conv('rc_2', 2.2),
        ],
      })
      return true
    })
    check('turntable + conveyor packages available', placed)
    if (!placed) throw new Error('missing packages')
    await rendered(page)
    await page.evaluate(() => window.__oip.view.setCameraPose({ px: 1.8, py: 2.8, pz: 1.8, tx: 0, ty: 0.9, tz: 0 }, { instant: true }))
    await cleanShot(page, join(OUT, 'jointed-hardware-rest.png'))

    const atRest = await page.evaluate(hardware, 'tt_1')
    check('the turntable draws its repeated banks', atRest.repeated.length >= 3, atRest.repeated.join(', '))
    check('the rollers have visible rows', atRest.rows.some(r => r.link === 'roller') && atRest.rows.every(r => r.visible))
    const angle = DECK_DEG * Math.PI / 180
    await page.evaluate(rotate => window.__oip.view.applyIdlePose('tt_1', { joints: { rotate } }), angle)
    await frames(page, 3)
    await cleanShot(page, join(OUT, 'jointed-hardware-turned.png'))
    const turned = await page.evaluate(hardware, 'tt_1')
    const c = Math.cos(angle), s = Math.sin(angle)
    const errorsByLink = new Set()
    for (let i = 0; i < atRest.rows.length; i++) {
      const a = atRest.rows[i], b = turned.rows[i]
      if (!b?.visible || a.index !== b.index) { errorsByLink.add(a.link); continue }
      for (const j of [0, 4, 8, 12]) {
        const x = a.model[j], z = a.model[j + 2]
        const d = Math.hypot(b.model[j] - (c*x + s*z), b.model[j + 1] - a.model[j + 1], b.model[j + 2] - (c*z - s*x))
        if (d > 0.0002) errorsByLink.add(a.link)
      }
    }
    check('every hardware row follows the deck rotation', turned.rows.length === atRest.rows.length && !errorsByLink.size,
      errorsByLink.size ? [...errorsByLink].join(', ') : turned.rows.length + ' rows')
    check('no page errors', !errors.length, errors.join(', '))
    console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`)
    process.exitCode = failures === 0 ? 0 : 1
  } finally {
    await browser.close()
    vite.kill()
  }
}
main().catch((e) => { console.error('crashed:', e); process.exitCode = 2 })
