// Warming detached catalog parts must leave the live table and recorded draws intact.
import assert from 'node:assert/strict'
import { startServer } from './_server.mjs'
import { gpuDemo, roller } from './_gpuDemo.mjs'
import { auditRows, frames, rendered } from './_viewport.mjs'

const state = page => page.evaluate(() => ({
  bundles: window.viewportCommands.bundles,
  revision: window.__oip.view.session.table.revision,
  instances: window.__oip.view.session.table.stats.instances,
}))

await gpuDemo(await startServer(), async page => {
  const { id } = await roller(page)
  await frames(page, 20)
  const idle = await state(page)
  assert.ok(idle.bundles > 0, 'No recorded WebGPU draws observed')
  await frames(page, 20)
  assert.deepEqual(await state(page), idle)
  const warmed = await page.evaluate(async () => {
    const { controller, store } = window.__oip
    const s = store.getState()
    const ids = new Set([...s.bundledPackages, ...s.userPackages].map(p => p.id))
    for (const id of ids) {
      controller.warmCatalogPart('part', id)
      await new Promise(r => setTimeout(r, 0))
    }
    return ids.size
  })
  assert.ok(warmed >= 5)
  await rendered(page)
  await frames(page, 30)
  assert.deepEqual(await state(page), idle, 'Catalog warm-up changed the active scene')

  // A duplicate can reuse spare rows. Grow the real table far enough to
  // replace a device buffer and require a new set of recorded commands.
  for (let step = 0; step < 8 && (await state(page)).bundles === idle.bundles; step++) {
    await page.evaluate(id => {
      const { store } = window.__oip
      store.select(id)
      store.duplicateSelection()
      store.select(null)
    }, id)
    await rendered(page)
  }
  const after = await state(page)
  assert.ok(after.instances > idle.instances && after.revision > idle.revision, 'Missing new geometry')
  assert.ok(after.bundles > idle.bundles, 'No bundle recording after real scene growth')
  await page.evaluate(auditRows)
  console.log({ warmed, idle, after })
})
