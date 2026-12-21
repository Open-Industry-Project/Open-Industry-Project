// Duplicating a loaded machine should reuse its pipelines and meshes.
import assert from 'node:assert/strict'
import { startServer } from './_server.mjs'
import { gpuDemo, hardware, litScene, roller } from './_gpuDemo.mjs'
import { rendered } from './_viewport.mjs'

await gpuDemo(await startServer(), async page => {
  const source = await roller(page)
  const original = await hardware(page, source.id)
  assert.ok(original.count > 0)
  let id = source.id
  for (let i = 0; i < 2; i++) {
    const copy = await page.evaluate(id => {
      const { store } = window.__oip
      store.select(id)
      store.duplicateSelection()
      const next = store.getState().selectedIds[0]
      store.select(null)
      return next
    }, id)
    assert.ok(copy && copy !== id && copy !== source.id)
    await rendered(page)
    const duplicate = await hardware(page, copy)
    assert.equal(duplicate.count, original.count)
    assert.equal(duplicate.legs, original.legs)
    for (const [key, batch] of Object.entries(original.batches)) {
      if (batch.count > 1) assert.equal(duplicate.batches[key]?.count, batch.count, 'Repeated hardware lost instancing')
    }
    id = copy
  }
  console.log(await litScene(page, 'e2e/shots/duplicate.png'))
})
