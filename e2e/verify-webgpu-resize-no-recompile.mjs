// A length edit within spare instance capacity keeps both draws and pipelines.
import assert from 'node:assert/strict'
import { startServer } from './_server.mjs'
import { gpuDemo, hardware, litScene, resize } from './_gpuDemo.mjs'

await gpuDemo(await startServer(), async page => {
  const beds = await page.evaluate(() => window.__oip.store.getState().scene.parts
    .filter(p => p.packageId === 'oip.roller-conveyor')
    .map(p => ({ id: p.id, length: p.params.length })))
  let selected
  for (const bed of beds) {
    const before = await hardware(page, bed.id)
    const banks = Object.values(before.batches).filter(b => b.count >= 4)
    if (!banks.length) continue
    const spare = Math.min(...banks.map(b => bed.length * b.spare / b.count))
    const extend = Math.min(2, spare / 2)
    if (!selected || extend > selected.extend) selected = { ...bed, before, extend }
  }
  assert.ok(selected && selected.extend >= 0.3, 'No roller bed with room for a modest extension')
  const { id, length, extend, before } = selected
  await page.evaluate(id => window.__oip.view.focusOn([id]), id)
  await resize(page, id, length + Math.round(extend * 10) / 10)
  const after = await hardware(page, id)
  assert.ok(after.count > before.count, 'No new rollers')
  for (const [key, batch] of Object.entries(before.batches)) {
    assert.ok(after.batches[key], 'The edit replaced draw ' + key)
    assert.equal(after.batches[key].capacity, batch.capacity, 'The edit grew a draw with spare rows')
  }
  const report = await litScene(page, 'e2e/shots/resize-small.png')
  console.log({ id, length, extend, before: before.count, after: after.count, report })
})
