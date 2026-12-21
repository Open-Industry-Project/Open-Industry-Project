// WebGPU checks share one startup path and observe the real browser device.
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { cleanShot } from './_shot.mjs'
import { launchWebGpu } from './_webgpuBrowser.mjs'
import { appReady, coverLifted } from './_settle.mjs'
import { auditRows, countPipelines, rendered } from './_viewport.mjs'

export async function gpuDemo({ url, vite }, check) {
  const errors = []
  let browser
  try {
    browser = await launchWebGpu()
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    page.on('pageerror', e => errors.push(String(e)))
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()) })
    await page.addInitScript(countPipelines)
    await page.addInitScript(() => localStorage.setItem('oip-web/tutorial-done', '1'))
    await page.goto(url + '?hook&webgpu&scene=demo')
    await appReady(page)
    await coverLifted(page)
    await rendered(page)
    assert.equal(await page.evaluate(() => window.__oip.view.getStats().backend), 'WebGPU')
    const programs = await page.evaluate(() => window.viewportCommands.pipelines)
    assert.ok(programs.length, 'Did not observe the WebGPU device')
    await check(page)
    await rendered(page)
    assert.deepEqual(await page.evaluate(() => window.viewportCommands.pipelines), programs, 'The edit compiled another pipeline')
    assert.deepEqual(errors, [])
  } finally {
    await browser?.close()
    vite.kill()
  }
}

export async function roller(page) {
  const bed = await page.evaluate(() => {
    const { store, view } = window.__oip
    const bed = store.getState().scene.parts.find(p => p.packageId === 'oip.roller-conveyor')
    if (!bed) return null
    view.focusOn([bed.id])
    return { id: bed.id, length: bed.params.length }
  })
  assert.ok(bed && bed.length > 0, 'Missing roller conveyor in demo')
  await rendered(page)
  return bed
}

export async function resize(page, id, length, transient = false) {
  await page.evaluate(({ id, length, transient }) => {
    const { store } = window.__oip
    const s = store.getState().scene
    const scene = { ...s, parts: s.parts.map(p => p.id === id ? { ...p, params: { ...p.params, length } } : p) }
    if (transient) store.setTransient(scene)
    else store.commit('resize', scene)
  }, { id, length, transient })
  await rendered(page)
}

export async function litScene(page, path) {
  const pixels = await sharp(await cleanShot(page, path)).removeAlpha().raw().toBuffer()
  let lit = 0
  for (let i = 0; i < pixels.length; i += 3) if (pixels[i] + pixels[i + 1] + pixels[i + 2] > 60) lit++
  assert.ok(lit * 3 / pixels.length >= 0.05, 'Canvas nearly blank after editing')
  const report = await page.evaluate(auditRows)
  assert.ok(report.visible >= 20, 'Lost scene geometry')
  return report
}

// Track a batch across reallocations by object identity. Hardware from several
// machines can share a batch, so spare rows belong to the whole batch.
export function hardware(page, id) {
  return page.evaluate(id => {
    const { factory, table } = window.__oip.view.session
    const keys = window.hardwareKeys ??= { map: new WeakMap(), next: 1 }
    const batches = {}
    let count = 0, legs = 0
    for (const { piece, slot } of factory.machines.get(id).slots) {
      if (!slot.visible || slot.owner.volume) continue
      const b = slot.batch
      if (slot.index >= b.capacity || table.instance(b.first + slot.index) !== slot) throw Error('Hardware outside the draw range')
      if (!keys.map.has(b)) keys.map.set(b, keys.next++)
      const k = keys.map.get(b)
      const record = batches[k] ??= { count: 0, capacity: b.capacity, spare: b.capacity - b.slots.length + b.free.length }
      record.count++
      if (piece.link === 'legs') legs++
      count++
    }
    return { count, legs, batches }
  }, id)
}
