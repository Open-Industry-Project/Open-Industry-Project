// node e2e/probes/native-picking.mjs after npm run native:build
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { nativeExe as exe } from '../../scripts/lib/nativePaths.mjs'
import { cpuBusyPct, cpuTimes } from '../_load.mjs'
import { openNative } from '../_native-window.mjs'
import { spawnedPids } from '../_procs.mjs'
import { startServer } from '../_server.mjs'
import { look, settle, watchFloorPage } from './floor-scenes.mjs'

// Keep the camera, resident geometry and page process fixed. Alternate
// which route goes first in each pair and leave the warm-up out of timings.
async function measure() {
  const { view, store } = window.__oip
  const host = window.__oipNative
  // Keep queued draws out of both samples.
  await host.idle()
  const query = host.query
  if (typeof query !== 'function' || !host.picks) throw Error('Missing native pick bridge or counters')
  // Only the benchmark sends synchronous HTTP. Keep the viewer's sequence
  // so both transports share one ordered render queue. Each code unit of the
  // reply carries one low byte.
  let posts = 0
  function http(sequence, buffer, offset, length) {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', '/__native/' + host.token + '/' + sequence, false)
    xhr.overrideMimeType('text/plain; charset=x-user-defined')
    xhr.send(new Uint8Array(buffer, offset, length))
    if (xhr.status !== 200) throw Error('Native HTTP query failed (' + xhr.status + '): ' + xhr.responseText)
    posts++
    return Uint8Array.from(xhr.responseText, c => c.charCodeAt(0)).buffer
  }
  const { parts } = store.getState().scene
  const visible = []
  for (const part of parts) {
    if (part.type !== 'part') continue
    const pos = view.partWorldPosition(part.id)
    if (!pos) continue
    const p = view.worldToScreen(...pos)
    const x = Math.round(p.x), y = Math.round(p.y)
    if (p.visible && !visible.some(q => q.x === x && q.y === y)) visible.push({ x, y })
  }
  const points = visible.length <= 64 ? visible :
    Array.from({ length: 64 }, (_, i) => visible[Math.floor(i * visible.length / 64)])
  // Include the cases on the flex conveyor and the second layer in the
  // trailer. Leave the bottom layer in place to support the upper cases.
  const loads = parts.filter(p => p.packageId === 'oip.box' && p.position[1] > .5).slice(0, 16)
  const exclude = new Set(loads.map(p => p.id))
  function pass(route) {
    host.query = route === 'http' || route === 'batchHttp' ? http : query
    const before = { ...host.picks, posts }
    const times = [], reuse = []
    let result
    if (route === 'single' || route === 'batch' || route === 'batchHttp') {
      const start = performance.now()
      const hits = route === 'single' ? loads.map(p => view.surfaceBelow(p, exclude)) : view.surfacesBelow(loads, exclude)
      times.push(performance.now() - start)
      result = hits.map(hit => hit && [hit.point, hit.normal])
    } else {
      result = points.map(({ x, y }) => {
        const start = performance.now()
        const hits = view.pickPartsAt(x, y)
        const end = performance.now()
        const first = view.pickPart(x, y)
        reuse.push(performance.now() - end)
        times.push(end - start)
        if (first !== (hits[0] ?? null)) throw Error('Inconsistent selection at the same point')
        return hits
      })
    }
    // The viewer counts reads and ordered edits independently of transport.
    const counts = { http: posts - before.posts }
    for (const key of ['ordered', 'reused']) counts[key] = host.picks[key] - before[key]
    counts.direct = host.picks.direct - before.direct + counts.ordered - counts.http
    return { route, times, reuse, counts, result }
  }
  try {
    const runs = []
    for (const [count, pair] of [[6, ['http', 'direct']], [24, ['single', 'batch']]]) {
      pair.forEach(pass)
      for (let i = 0; i < count; i++) {
        for (const route of pair) runs.push(pass(route))
        pair.reverse()
      }
    }
    return { points, ids: [...exclude], runs, batchHttp: pass('batchHttp') }
  } finally {
    host.query = query
  }
}

// Query the same pixel before another animation frame can submit the edit.
function edit(points) {
  const { view, store } = window.__oip
  const { scene } = store.getState()
  for (const { x, y } of points) {
    const before = view.pickPartsAt(x, y)
    const part = scene.parts.find(p => p.id === before[0])
    if (part?.type !== 'part' || part.locked || part.packageId === 'oip.box' || part.packageId === 'oip.unit-load') continue
    const [px, py, pz] = part.position
    const parts = scene.parts.map(p => p === part ? { ...p, position: [px, py + 40, pz] } : p)
    store.commit('Move part', { ...scene, parts })
    const moved = view.pickPartsAt(x, y)
    store.undo()
    return { before, moved, restored: view.pickPartsAt(x, y) }
  }
  throw Error('No visible editable part in the palletizer')
}

function distribution(values) {
  values.sort((a, b) => a - b)
  const at = fraction => +values[Math.floor(values.length * fraction)].toFixed(4)
  return { samples: values.length, p50: at(.5), p95: at(.95) }
}

// Several pointer events can arrive during a single native reply. The newest
// preview must win and a release must not wait for a pending preview.
async function placement(page) {
  const initial = await page.evaluate(async () => {
    const { store, view, controller } = window.__oip
    const host = window.__oipNative
    await host.idle()
    const box = view.session.canvas.getBoundingClientRect()
    const x = Math.round(box.left + box.width / 2), y = Math.round(box.top + box.height / 2)
    const parts = store.getState().scene.parts.length
    controller.beginCatalogPlace('part', 60, 60, 'oip.box')
    const counters = { ...host.picks }
    for (let i = 0; i < 20; i++) controller.catalogPlaceMove(x + i, y, false)
    const sent = host.picks.previews - counters.previews
    const blocked = host.picks.direct + host.picks.ordered - counters.direct - counters.ordered
    return { x, y, parts, counters, sent, blocked }
  })
  assert.equal(initial.sent, 1)
  assert.equal(initial.blocked, 0)
  await page.waitForFunction(x => window.__oip.controller.placingPreview?.clientX === x, initial.x + 19)
  const answer = await page.evaluate(async ({ x, y, counters }) => {
    const { store, view, controller } = window.__oip
    const host = window.__oipNative
    const prepared = host.picks.previews - counters.previews
    const staged = controller.placingPreview
    const hidden = view.pickPart(x + 19, y) !== staged.part.id
    controller.catalogPlaceMove(x + 40, y, false)
    controller.endCatalogPlace(x + 40, y, false)
    const placed = store.getState().scene
    const added = placed.parts.at(-1)
    await host.idle()
    const stable = placed === store.getState().scene && !controller.placingPreview
    store.undo()
    const restored = store.getState().scene.parts.length
    return { prepared, hidden, stable, added: placed.parts.length, restored,
      moved: added.position.some((v,i) => v !== staged.part.position[i]) }
  }, initial)
  assert.deepEqual(answer, { prepared: 2, hidden: true, stable: true, added: initial.parts + 1,
    restored: initial.parts, moved: true })
  console.log('PASS coalesced 20 pointer events into two asynchronous placement rays and dropped at the release position')
}

const dir = resolve('e2e/out/native-picking', String(Date.now()))
const size = { width: 1712, height: 1006 }
const { vite } = await startServer({ production: true, distDir: join(dirname(exe), 'dist') })
let browser, child, page
try {
  mkdirSync(dir, { recursive: true })
  ;({ browser, child, page } = await openNative({ dir, size, exe }))
  const errors = []
  watchFloorPage(page, errors)
  await settle(page)
  const camera = await page.evaluate(() => window.__oip.view.restingPose())
  await look(page, camera)
  await page.evaluate(() => window.__oipNative.idle())
  const cpu = cpuTimes()
  const { points, ids, runs, batchHttp } = await page.evaluate(measure)
  const load = { cpuPct: cpuBusyPct(cpu, cpuTimes()), leased: !!process.env.OIP_E2E_LEASE }
  const device = readFileSync(join(dir, 'device.txt'), 'utf8').trim()
  const rays = runs.find(r => r.route === 'http').result
  const surfaces = runs.find(r => r.route === 'single').result
  const hits = rays.filter(row => row.length).length
  const supported = surfaces.filter(Boolean).length
  const summary = {}
  for (const [route, passes] of Object.entries(Object.groupBy(runs, r => r.route))) {
    const counts = key => passes.reduce((sum, r) => sum + r.counts[key], 0)
    summary[route] = { ...distribution(passes.flatMap(r => r.times)),
      direct: counts('direct'), http: counts('http'), ordered: counts('ordered'), reused: counts('reused') }
  }
  summary.reuse = distribution(runs.flatMap(r => r.reuse))
  const path = join(dir, 'picking.json')
  writeFileSync(path, JSON.stringify({ device, load, size, camera, summary, points, ids, runs, batchHttp }, null, 2) + '\n')
  console.log(path, { device, load, hits, supported, loads: ids.length })
  console.table(summary)
  assert.ok(hits >= 16 && ids.length === 16 && supported > 0, 'Insufficient palletizer hits')
  assert.deepEqual(batchHttp.result, surfaces, 'HTTP changed a supporting surface')
  assert.equal(batchHttp.counts.http, 1)
  assert.equal(batchHttp.counts.direct, 0)
  for (const { route, counts, result } of runs) {
    if (route === 'http' || route === 'direct') {
      assert.deepEqual(result, rays, route + ' changed the hit order')
      assert.equal(counts.http, route === 'http' ? points.length : 0)
      assert.equal(counts.direct, route === 'direct' ? points.length : 0)
      assert.equal(counts.reused, points.length)
    } else {
      assert.deepEqual(result, surfaces, route + ' changed a supporting surface')
      assert.equal(counts.direct, route === 'single' ? ids.length : 1)
      assert.equal(counts.http, 0)
    }
  }
  const { before, moved, restored } = await page.evaluate(edit, points)
  assert.ok(!moved.includes(before[0]), 'Moved part remained under the pointer')
  assert.deepEqual(restored, before, 'Undo failed to restore the hit order')
  await page.evaluate(() => window.__oipNative.idle())
  await placement(page)
  assert.deepEqual(errors, [])
  console.log('PASS native picking, repeat queries, support batches, edit and undo')
} finally {
  await browser?.close()
  if (child?.pid && spawnedPids.has(child.pid)) child.kill()
  vite.kill()
}
