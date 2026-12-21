// Extend a selected conveyor beyond the original leg count. Every live
// instance must fit the updated draw and remain addressable after growth.
import assert from 'node:assert/strict'
import { startServer } from './_server.mjs'
import { auditRows } from './_viewport.mjs'
import { gpuDemo, hardware, litScene, resize, roller } from './_gpuDemo.mjs'

await gpuDemo(await startServer(), async page => {
  const { id } = await roller(page)
  await page.evaluate(id => window.__oip.store.select(id), id)
  const counts = []
  for (const length of [6, 8, 10, 12, 14]) {
    await resize(page, id, length)
    const { legs } = await hardware(page, id)
    const { active, reserved } = await page.evaluate(auditRows)
    assert.ok(legs > 0 && reserved >= active)
    counts.push(legs)
  }
  assert.ok(counts.at(-1) > counts[0] && counts.at(-1) > 64, 'Leg count did not grow past the initial range')
  await litScene(page, 'e2e/shots/resize-legs.png')
  console.log({ id, counts })
})
