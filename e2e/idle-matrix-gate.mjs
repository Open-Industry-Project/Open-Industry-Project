// The duplicated demo should upload no idle transforms and draw every authored body.
// Follow jointed rigs through Play to detect a stationary view of an active machine.
import assert from 'node:assert/strict'
import { rendered, auditRows } from './_viewport.mjs'
import { startServer } from './_server.mjs'
import { chromium } from 'playwright'

const { url, vite } = await startServer()

async function main() {
  const browser = await chromium.launch({ headless: true })
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.addInitScript(() => { try { localStorage.setItem('oip-web/tutorial-done', '1') } catch {} })
  try {
    await page.goto(`${url}?scene=demo&hook`)
    await rendered(page)
    // duplicate the demo's largest top-level group ×4 (the duplicate-line idle-CPU scenario). Found by
    // subtree size, not name, so a demo edit that renames groups doesn't break it. The biggest subtree
    // also carries the cargo the >200 fixture check below needs.
    for (let i = 0; i < 4; i++) {
      await page.evaluate(() => {
        const store = window.__oip.store
        const parts = store.getState().scene.parts
        const kids = new Map()
        for (const p of parts) if (p.parent) kids.set(p.parent, [...(kids.get(p.parent) ?? []), p.id])
        const size = (id) => (kids.get(id) ?? []).reduce((n, c) => n + 1 + size(c), 0)
        const g = parts.filter((p) => p.type === 'group' && !p.parent).sort((a, b) => size(b.id) - size(a.id))[0]
        if (!g) throw new Error('demo scene has no top-level group')
        store.select(g.id)
        store.duplicateSelection()
        store.clearSelection()
      })
      await rendered(page)
    }
    await page.evaluate(auditRows)
    const idle = await page.evaluate(async () => {
      const { view, store } = window.__oip
      const { factory, table } = view.session
      const frame = factory.cargo.current
      const renderedIds = new Set()
      for (const { owner } of table.visible()) if (owner.frameId != null) renderedIds.add(owner.frameId)
      let maximum = 0
      for (let i = 0; i < 12; i++) {
        await new Promise(requestAnimationFrame)
        maximum = Math.max(maximum, view.getStats().matrixLiveParts)
      }
      return {
        parts: store.getState().scene.parts.length, maximum, cargo: frame.count, rendered: renderedIds.size,
        missing: [...frame.ids.subarray(0, frame.count)].filter(id => !renderedIds.has(id)),
      }
    })
    console.log('idle', idle)
    assert.equal(idle.maximum, 0, 'A stationary machine rewrote a transform')
    assert.ok(idle.cargo > 200, 'The fixture must exceed the initial cargo capacity')
    assert.equal(idle.rendered, idle.cargo)
    assert.deepEqual(idle.missing, [])
    await page.evaluate(() => window.__oip.controller.run())
    await page.waitForFunction(() => window.__oip.view.session.factory.frame?.simTime > 3, null, { timeout: 60000 })
    const moved = await page.evaluate(async () => {
      const { view } = window.__oip
      const { factory } = view.session
      const rigs = [...factory.machines.values()].filter(m => m.template.rig?.joints.length)
      const sample = m => m.slots.filter(s => s.piece.link && s.slot.visible && !s.piece.volume)
        .map(s => s.slot.model.join(',')).join('|')
      const initial = rigs.map(sample)
      const changed = new Set()
      const until = factory.frame.simTime + 6
      const deadline = performance.now() + 60000
      let peak = 0
      do {
        await new Promise(requestAnimationFrame)
        rigs.forEach((m, i) => { if (sample(m) !== initial[i]) changed.add(m.part.id) })
        peak = Math.max(peak, view.getStats().matrixLiveParts)
      } while (!changed.size && factory.frame.simTime < until && performance.now() < deadline)
      return { rigs: rigs.length, changed: changed.size, peak }
    })
    console.log('running', moved)
    assert.ok(moved.rigs > 0 && moved.changed > 0, 'No jointed rig moved on screen')
    assert.ok(moved.peak > 0, 'The frame meter missed the movement')
    await page.evaluate(() => window.__oip.controller.stop())
    await rendered(page)
    await page.evaluate(auditRows)
    assert.deepEqual(errors, [])
    console.log('idle-matrix-gate PASS')
  } finally {
    await browser.close()
    vite.kill()
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
