// Isolate the native port's synchronous packing time. Match the geometry and
// mip byte counts from monitorUploads without simulating transport or a GPU.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from './lib/cliVite.mjs'
import { lockDownForParts } from './lib/cliLockdown.mjs'

const collect = globalThis.gc
const vite = await createServer()
try {
  await lockDownForParts(vite)
  const { NativeViewer } = await vite.ssrLoadModule('/src/render/wgpu/native.ts')
  let body
  globalThis.window = { __oipNative: { token: 'test' } }
  globalThis.fetch = async (_url, options) => {
    body = options.body
    return { ok: true, arrayBuffer: async () => new ArrayBuffer(11 * 8) }
  }
  const viewer = await NativeViewer.create({ width: 1120, height: 752 }, new Uint8Array(), undefined, undefined, 2048, true, false)
  const camera = new Float32Array(16).fill(0.21)
  for (const [scene, size, tiles] of [['factory', 8305680, 7], ['dense', 9058380, 12]]) {
    const geometry = new Uint8Array(size).fill(7)
    const pixels = new Uint8Array(349524).fill(27)
    const samples = []
    let sha256
    for (let i = 0; i < 25; i++) {
      collect?.()
      const before = process.memoryUsage().arrayBuffers
      const start = performance.now()
      viewer.geometry(geometry, true)
      for (let layer = 1; layer <= tiles; layer++) viewer.texture_layer(256, layer, pixels)
      viewer.draw(camera, true, false)
      const ms = performance.now() - start
      const allocated = process.memoryUsage().arrayBuffers - before
      await new Promise(done => viewer.afterPresent(done))
      assert.ok(body instanceof Blob)
      if (!i) sha256 = createHash('sha256').update(new Uint8Array(await body.arrayBuffer())).digest('hex')
      if (i >= 5) samples.push({ ms, allocated, bytes: body.size })
      body = undefined
    }
    console.log(JSON.stringify({ scene, sha256, samples }))
  }
} finally {
  await vite.close()
}
