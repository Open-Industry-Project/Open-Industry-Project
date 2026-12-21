// Pose and paint writes can be queued multiple times before drawing. Check
// both positions of every quad through table growth, compaction and reuse.
import { startServer } from './_server.mjs'
import { launchWebGpu } from './_webgpuBrowser.mjs'
import { rendered } from './_viewport.mjs'
import assert from 'node:assert/strict'

function track() {
  const proto = GPUDevice.prototype
  const create = proto.createComputePipeline
  window.sparsePipelines = 0
  Object.defineProperty(proto, 'createComputePipeline', { value(d) {
    if (d.compute.entryPoint === 'scatter') window.sparsePipelines++
    return create.call(this, d)
  } })
}

async function motion() {
  const { table, viewer } = window.__oip.view.session
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
  const vertices = new Float32Array(4 * 11)
  for (let i = 0; i < 4; i++) {
    vertices.set([i & 1 ? 1 : -1, i & 2 ? 1 : -1, 0, 0, 0, 1, 0.5, 0.5], i * 11)
    new Uint32Array(vertices.buffer)[11 * i + 10] = 0xffffffff
  }
  const mesh = { vertices, indices: new Uint32Array([0, 1, 2, 2, 1, 3]), sphere: [0, 0, 0, 1.5],
    min: [-1, -1, 0], max: [1, 1, 0] }
  const nx = 24, ny = 16, cell = 16, w = nx * cell, h = ny * cell
  const colors = [0, 1, 2].map(c => ({ map: 0, color: [+(c === 0), +(c === 1), +(c === 2), 1], flags: 4, light: 0, lightMap: 0 }))
  const side = new Uint8Array(nx * ny), channel = new Uint8Array(nx * ny)
  function pose(i) {
    const m = [...identity]
    m[0] = 0.4 / nx
    m[5] = 0.8 / ny
    m[12] = (2 * (i % nx) + 0.5 + side[i]) / nx - 1
    m[13] = 1 - (2 * Math.floor(i / nx) + 1) / ny
    m[14] = 0.5
    return m
  }
  const slots = Array.from(side, (_, i) => table.add({ overlay: true }, mesh, colors[0], pose(i)))
  table.flush(viewer)
  const results = []
  async function check() {
    table.flush(viewer)
    if (table.audit()) throw Error(table.audit())
    const rows = Uint32Array.from(slots.filter(Boolean), s => s.batch.first + s.index).sort()
    const pixels = await viewer.preview(new Float32Array(identity), w, h, rows)
    const errors = []
    for (let i = 0; i < slots.length; ++i) for (let s = 0; s < 2; s++) {
      const x = cell * (i % nx) + cell * (1 + s * 2) / 4
      const y = cell * Math.floor(i / nx) + cell / 2
      const off = 4 * (y * w + x)
      const rgb = [...pixels.slice(off, off + 3)]
      const c = slots[i] && s === side[i] ? channel[i] : -1
      const actual = rgb.findIndex((v, j) => v > 145 && rgb.every((u, k) => j === k || v - u > 60))
      if (actual !== c) errors.push({ i, s, rgb, c })
    }
    results.push({ count: errors.length, first: errors[0], rows: rows.length, pipelines: window.sparsePipelines })
  }
  function move(i) {
    side[i] ^= 1
    channel[i] = (channel[i] + 1) % colors.length
    table.move(slots[i], pose(i))
    table.paint(slots[i], colors[channel[i]])
  }
  try {
    await check()
    for (let k = 0; k < 7; k++) {
      for (let i = k; i < slots.length; i += 5) move(i)
      table.flush(viewer)
      move(k)
      await check()
      for (let i = k + 1; i < slots.length; i += 7) move(i)
      table.flush(viewer)
      if (k % 2) table.releaseUnused()
      else {
        const extra = table.add({ overlay: true }, { ...mesh, vertices: vertices.slice() }, colors[1])
        table.flush(viewer)
        table.remove(extra)
      }
      table.flush(viewer)
    }
    for (let i = 0; i < slots.length; i++) {
      if (i % 7 === 5) move(i)
      else {
        table.remove(slots[i])
        slots[i] = null
      }
    }
    table.flush(viewer)
    table.releaseUnused()
    await check()
  } finally {
    for (const slot of slots) if (slot) table.remove(slot)
    table.releaseUnused()
    table.flush(viewer)
  }
  return results
}

const { port, vite } = await startServer()
try {
  const browser = await launchWebGpu()
  try {
    const page = await browser.newPage()
    page.on('pageerror', e => console.error(e.message))
    await page.addInitScript(track)
    await page.goto('http://localhost:' + port + '/app/?hook&webgpu')
    await rendered(page)
    assert.equal(await page.evaluate(() => window.__oip.view.getStats().backend), 'WebGPU')
    const results = await page.evaluate(motion)
    console.log(JSON.stringify(results))
    assert.ok(results.every(r => !r.count))
    assert.equal(results.at(-1).rows, 55)
    assert.equal(results.at(-1).pipelines, 1)
  } finally {
    await browser.close()
  }
} finally {
  vite.kill('SIGTERM')
}
