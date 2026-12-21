// A continuous resize must reuse hardware draws as new rollers are added.
import assert from 'node:assert/strict'
import { startServer } from './_server.mjs'
import { gpuDemo, hardware, litScene, resize, roller } from './_gpuDemo.mjs'

await gpuDemo(await startServer(), async page => {
  const { id, length } = await roller(page)
  let previous = await hardware(page, id)
  const initial = previous.count
  let replacements = 0, stepsGrown = 0
  for (let step = 1; step <= 15; step++) {
    await resize(page, id, length + step * 0.2, true)
    const current = await hardware(page, id)
    replacements += Object.keys(previous.batches).filter(key => !(key in current.batches)).length
    if (current.count > previous.count) stepsGrown++
    previous = current
  }
  console.log({ id, initial, final: previous.count, stepsGrown, replacements })
  assert.ok(previous.count > initial && stepsGrown >= 3, 'The drag must add hardware across several steps')
  assert.ok(replacements < stepsGrown && replacements <= 8, 'The drag replaced too many hardware draws')
  await litScene(page, 'e2e/shots/resize-drag.png')
})
