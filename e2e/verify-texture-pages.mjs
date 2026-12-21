// Force multiple material arrays with the same mesh and verify real preview pixels.
import { chromium } from 'playwright'
import { strict as assert } from 'node:assert'
import { startServer } from './_server.mjs'
import { launchWebGpu } from './_webgpuBrowser.mjs'
import { rendered } from './_viewport.mjs'

async function swatches() {
  const view = window.__oip.view
  const { table, atlas, viewer } = view.session
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
  const vertices = new Float32Array(4 * 11)
  for (let i = 0; i < 4; i++) {
    vertices.set([i & 1 ? 1 : -1, i & 2 ? 1 : -1, 0, 0, 0, 1, 0.5, 0.5], i * 11)
    new Uint32Array(vertices.buffer)[11 * i + 10] = 0xffffffff
  }
  const mesh = { vertices, indices: new Uint32Array([0, 1, 2, 2, 1, 3]), sphere: [0, 0, 0, 1.5],
    min: [-1, -1, 0], max: [1, 1, 0] }
  const colors = ['#ff0000', '#00ff00', '#0000ff'].map(fill => {
    const c = document.createElement('canvas')
    c.width = c.height = 4
    const ctx = c.getContext('2d')
    ctx.fillStyle = fill
    ctx.fillRect(0, 0, 4, 4)
    return c
  })
  const nx = 20, ny = 15, cell = 12, w = nx * cell, h = ny * cell
  const original = []
  const control = colors.map((c, i) => atlas.paint('control-' + i, c))
  const expected = []
  async function read(iteration) {
    const slots = []
    const pages = new Set()
    let result
    try {
      for (let i = 0; i < nx * ny; i++) {
        const model = [...identity]
        model[0] = 0.9 / nx
        model[5] = 0.9 / ny
        model[12] = (2 * (i % nx) + 1) / nx - 1
        model[13] = 1 - (2 * Math.floor(i / nx) + 1) / ny
        model[14] = 0.5
        const map = iteration < 0 ? control[i % 3] : iteration === 2 ? original[i] :
          atlas.paint('array-' + iteration + '-' + i, colors[(i + iteration) % 3])
        if (!iteration) original.push(map)
        const slot = table.add({ overlay: true }, mesh, { map, color: [1, 1, 1, 1], flags: 4, light: 0, lightMap: 0 }, model)
        pages.add(slot.surface.page)
        slots.push(slot)
      }
      atlas.flush(viewer)
      table.flush(viewer)
      result = viewer.preview(new Float32Array(identity), w, h, Uint32Array.from(slots, s => s.batch.first + s.index).sort())
    } finally {
      for (const slot of slots) table.remove(slot)
    }
    const bytes = await result
    const errors = []
    for (let i = 0; i < nx * ny; i++) {
      const x = cell * (i % nx) + cell / 2
      const y = cell * Math.floor(i / nx) + cell / 2
      const offset = 4 * (y * w + x)
      const rgb = [...bytes.slice(offset, offset + 3)]
      const channel = (i + (iteration === 1 ? 1 : 0)) % 3
      if (iteration < 0 && i < 3) {
        if (rgb[channel] < 150 || rgb.some((v, j) => j !== channel && rgb[channel] - v < 50)) throw Error('Incorrect control ' + rgb)
        expected.push(rgb)
      }
      if (rgb.some((v, j) => Math.abs(v - expected[channel][j]) > 2)) errors.push({ i, rgb })
    }
    return { pages: [...pages], count: errors.length, errors: errors.slice(0, 3), textures: atlas.size, audit: table.audit() }
  }
  if ((await read(-1)).count) throw Error('Nonuniform control')
  const results = [await read(0), await read(1), await read(2)]
  const before = viewer.texture_bytes()
  table.releaseUnused()
  table.flush(viewer)
  const saved = before - viewer.texture_bytes()
  if ([...atlas.resident.keys()].some(i => i >= 256)) throw Error('Retained unused texture page')
  // A single layer and multiples of six must stay 2D arrays without spare layers.
  const white = new Uint8Array(4 * (16 + 4 + 1)).fill(255)
  const base = viewer.texture_bytes()
  for (const layers of [1, 6, 12]) {
    viewer.texture_layer(4, 256 + layers - 1, white)
    if (viewer.texture_bytes() - base !== layers * white.byteLength) throw Error('Unexpected storage for ' + layers + ' layers')
  }
  viewer.release_texture_pages()
  if (viewer.texture_bytes() !== base) throw Error('Retained test page')
  results.push(await read(2))
  return { backend: view.getStats().backend, results, saved }
}

const { port, vite } = await startServer()
try {
  for (const gpu of [false, true]) {
    const browser = gpu ? await launchWebGpu() : await chromium.launch()
    try {
      const page = await browser.newPage()
      page.on('pageerror', error => console.error(error.message))
      await page.goto('http://localhost:' + port + '/app/?hook&' + (gpu ? 'webgpu' : 'webgl'))
      await rendered(page)
      const report = await page.evaluate(swatches)
      console.log(JSON.stringify(report))
      assert.equal(report.backend, gpu ? 'WebGPU' : 'WebGL')
      assert.ok(report.saved > 10 * 1024 * 1024)
      for (const r of report.results) {
        assert.ok(r.pages.length >= 2)
        assert.equal(r.count, 0)
        assert.equal(r.audit, undefined)
        assert.equal(r.textures, report.results[0].textures)
      }
    } finally {
      await browser.close()
    }
  }
} finally {
  vite.kill('SIGTERM')
}
