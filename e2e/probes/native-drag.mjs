// node e2e/probes/native-drag.mjs after npm run native:build
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { nativeExe as exe } from '../../scripts/lib/nativePaths.mjs'
import { openNative } from '../_native-window.mjs'
import { spawnedPids } from '../_procs.mjs'
import { loadReference } from '../_reference.mjs'
import { startServer } from '../_server.mjs'
import { look, pose, settle, watchFloorPage } from './floor-scenes.mjs'

async function snapshot(page, ids, original) {
  return page.evaluate(async ({ ids, original }) => {
    const { store, view } = window.__oip
    const host = window.__oipNative
    await host.idle()
    const positions = ids.map(id => store.getState().scene.parts.find(p => p.id === id).position)
    // Test the renderer's resident rows while the pointer is still down.
    const hit = ([x, y, z], i) => {
      // The belt starts at its part origin and extends along positive X.
      const pixel = view.worldToScreen(x + .6, y, z)
      return pixel.visible && view.pickPartsAt(pixel.x, pixel.y).includes(ids[i])
    }
    return { positions, hits: positions.map(hit), oldHits: original?.map(hit), drag: { ...host.drag } }
  }, { ids, original })
}

async function exercise(page, ids, cancel) {
  await page.evaluate(ids => window.__oip.store.selectMany(ids), ids)
  await page.keyboard.press('w')
  const start = await snapshot(page, ids)
  const handle = await page.evaluate(() => {
    const { view } = window.__oip
    const [x, y, z] = view.session.tools.transform.state.center
    const a = view.worldToScreen(x, y, z), b = view.worldToScreen(x + 1, y, z)
    const d = Math.hypot(b.x - a.x, b.y - a.y)
    const dx = (b.x - a.x) / d, dy = (b.y - a.y) / d
    for (let r = 60; r <= 110; r += 3) {
      const x = a.x + dx * r, y = a.y + dy * r
      if (view.pickGizmoHandle(x, y) === 'x' && document.elementFromPoint(x, y) === view.session.canvas) {
        return { x, y, dx, dy }
      }
    }
  })
  assert.ok(handle, 'No X translation handle')
  await page.mouse.move(handle.x, handle.y)
  await page.mouse.down()
  const previews = []
  for (let r = 24; r <= 192; r += 24) {
    await page.mouse.move(handle.x + handle.dx * r, handle.y + handle.dy * r)
    previews.push(await snapshot(page, ids, r === 192 ? start.positions : undefined))
  }
  if (cancel) await page.keyboard.press('Escape')
  await page.mouse.up()
  const end = await snapshot(page, ids)
  if (!cancel) await page.keyboard.press('Control+z')
  const restored = await snapshot(page, ids)
  const last = previews.at(-1)
  const counts = Object.fromEntries(Object.entries(last.drag).map(([key, n]) => [key, n - start.drag[key]]))
  return { ids, cancel, start, previews, end, restored, counts }
}

const dir = resolve('e2e/out/native-drag', String(Date.now()))
const size = { width: 1712, height: 1006 }
const { vite } = await startServer({ production: true, distDir: join(dirname(exe), 'dist') })
let browser, child, page
try {
  mkdirSync(dir, { recursive: true })
  ;({ browser, child, page } = await openNative({ dir, size, exe }))
  const errors = []
  watchFloorPage(page, errors)
  await settle(page)
  await loadReference(page, { stations: 4 })
  await settle(page)
  await look(page, pose([6.2, 5, 8, 3.2, .5, 1.2]))
  const results = [
    await exercise(page, ['belt1'], true),
    await exercise(page, ['belt1', 'belt3'], false),
  ]
  const path = join(dir, 'drag.json')
  writeFileSync(path, JSON.stringify({ size, results, errors }, null, 2) + '\n')
  console.log(path)
  console.table(results.map(({ ids, counts }) => ({ parts: ids.length, ...counts })))
  assert.deepEqual(errors, [])
  for (const { ids, start, previews, end, restored, cancel, counts } of results) {
    assert.ok(counts.binds > 0 && counts.rows > ids.length, 'No rigid pieces bound')
    assert.ok(counts.moves >= 3 && counts.binds < counts.moves, 'Repeated translations did not reuse anchors')
    let previous = start.drag, compact = 0
    for (const { drag } of previews) {
      if (previous.binds === drag.binds && previous.roots === drag.roots && previous.moves < drag.moves) {
        const moves = drag.moves - previous.moves
        assert.equal(drag.bytes - previous.bytes, moves * 32, 'Expected just one f64 displacement and header per move')
        compact += moves
      }
      previous = drag
    }
    assert.ok(compact > 0, 'No independently measured translation')
    const last = previews.at(-1)
    assert.ok(last.positions[0][0] - start.positions[0][0] > 1, 'Part did not move')
    assert.ok(!last.oldHits.some(Boolean), 'The original belt location was still pickable during the drag')
    for (const sample of [start, ...previews, end, restored]) {
      assert.ok(sample.hits.every(Boolean), 'Native picks must track the preview and restored parts')
      for (let i = 1; i < ids.length; i++) {
        const dx = sample.positions[i][0] - start.positions[i][0]
        assert.equal(dx, sample.positions[0][0] - start.positions[0][0], 'Group members separated')
      }
    }
    assert.deepEqual(end.positions, cancel ? start.positions : last.positions)
    assert.deepEqual(restored.positions, start.positions, 'One undo must restore the entire drag')
  }
  console.log('PASS native drag previews, picks, cancellation, group commit and undo')
} finally {
  await browser?.close()
  if (child?.pid && spawnedPids.has(child.pid)) child.kill()
  vite.kill()
}
