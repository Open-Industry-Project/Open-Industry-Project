import { afterEach, expect, it, vi } from 'vitest'
import { CARGO_BOX_TEXTURES } from '../scene/cargoTextures'
import { finish, physical } from '../scene/surface'
import { Atlas } from './atlas'

afterEach(() => vi.unstubAllGlobals())

it('shares one prepared image across atlas sizes and cancels an abandoned decode', async () => {
  let next = 0
  const send = vi.fn(async () => ({ status: 200, text: async () => String(++next) }))
  const { bitmap } = setup(true)
  vi.stubGlobal('window', { __oipNative: { token: 'atlas' } })
  vi.stubGlobal('fetch', send)
  const abort = new AbortController()
  const atlas = new Atlas(abort.signal, () => {}, true)
  const rough = atlas.map(CARGO_BOX_TEXTURES.roughness, 'roughness')
  const material = physical(finish(0xffffff), 0, 1, 0, rough)
  atlas.pages.bind(material)
  atlas.pages.bind(physical(material, 0, 1, atlas.paint('small', {} as HTMLCanvasElement), rough))
  const image = vi.fn()
  const flush = () => atlas.flush({ texture_layer() {}, texture_white() {}, texture_image: image })
  await atlas.settled()
  expect(send).toHaveBeenCalledWith('/__native/atlas/texture/512/r' + CARGO_BOX_TEXTURES.roughness,
    expect.objectContaining({ method: 'POST' }))
  const before = bitmap.mock.calls.length
  flush()
  expect(image).toHaveBeenCalledExactlyOnceWith(1, new Uint32Array([512, 1, 256, 258]))
  atlas.restore()
  await atlas.settled()
  flush()
  expect(image).toHaveBeenLastCalledWith(2, new Uint32Array([512, 1, 256, 258]))
  expect(bitmap.mock.calls.length).toBe(before)
  atlas.map(CARGO_BOX_TEXTURES.color)
  await atlas.settled()
  abort.abort()
  expect(send).toHaveBeenLastCalledWith('/__native/atlas/texture/cancel/3', expect.anything())
})

it('uses the browser decoder if the packaged file is unsupported', async () => {
  const { atlas, bitmap, flush, uploads } = setup(true)
  vi.stubGlobal('window', { __oipNative: { token: 'atlas' } })
  vi.stubGlobal('fetch', vi.fn(async () => ({ status: 204, ok: true, arrayBuffer: async () => new ArrayBuffer(1) })))
  atlas.pages.bind(finish(0xffffff, undefined, 1, atlas.map(CARGO_BOX_TEXTURES.color)))
  await atlas.settled()
  flush()
  expect(bitmap).toHaveBeenCalledTimes(2)
  expect(uploads.get(1)?.[0]).toBe(17)
})

it('requests a wall sheet once and submits only the cells still bound', async () => {
  const { atlas } = setup(true)
  vi.stubGlobal('window', { __oipNative: { token: 'atlas' } })
  const send = vi.fn(async () => ({ status: 200, text: async () => '14' }))
  vi.stubGlobal('fetch', send)
  const path = '/models/building/lightmaps/walls-nz.webp'
  const a = atlas.map(path, { column: 3, row: 1 })
  atlas.map(path, { column: 0, row: 0 })
  const b = atlas.map(path, { column: 1, row: 2 })
  atlas.pages.bind(finish(0xffffff, undefined, 1, b))
  atlas.pages.bind(finish(0xffffff, undefined, 1, a))
  await atlas.settled()
  expect(send).toHaveBeenCalledExactlyOnceWith('/__native/atlas/texture/256/t' + path,
    expect.objectContaining({ body: new Uint8Array([3, 1, 0, 0, 1, 2]) }))
  const image = vi.fn()
  atlas.flush({ texture_layer() {}, texture_image: image })
  expect(image).toHaveBeenCalledWith(14, new Uint32Array([256, 2]))
  expect(image).toHaveBeenCalledWith(15, new Uint32Array())
  expect(image).toHaveBeenCalledWith(16, new Uint32Array([256, 1]))
})

function setup(native: boolean, varied = false) {
  const bitmap = vi.fn(async () => ({ close() {} }))
  vi.stubGlobal('createImageBitmap', bitmap)
  const ctx = {
    clearRect() {},
    drawImage() {},
    getImageData(_x: number, _y: number, width: number, height: number) {
      const data = new Uint8Array(width * height * 4).fill(17)
      if (varied) {
        for (let i = 0; i < data.length; i += 4) {
          data[i + 1] = (i >>> 2) + width
          data[i + 3] = (i >>> 3) + height * 2
        }
      }
      return { data }
    },
  }
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => ctx }) })
  const atlas = new Atlas(new AbortController().signal, () => {}, native)
  const uploads = new Map<number, Uint8Array>()
  const flush = () => atlas.flush({
    texture_layer(_size, layer, pixels) { uploads.set(layer, pixels) },
  })
  const image = atlas.embedded('fixture', { mime: 'image/png', bytes: Uint8Array.of(1) })
  const texture = finish(0xffffff, undefined, 1, image)
  return { atlas, bitmap, flush, uploads, texture }
}

it.each([true, false])('keeps a live layer and rebinds evicted material with its full mip chain (native %s)', async native => {
  const { atlas, bitmap, flush, uploads, texture } = setup(native)
  const first = atlas.pages.bind(texture)
  await atlas.settled()
  flush()
  const expected = uploads.get(1)!
  expect(expected[0]).toBe(17)
  expect(expected.at(-1)).toBe(17)
  expect(expected.length).toBe((256 * 256 * 4 - 1) / 3 * 4)
  uploads.clear()
  atlas.pages.release(first)
  const revived = atlas.pages.bind(texture)
  flush()
  expect(uploads.size).toBe(0)
  expect(bitmap).toHaveBeenCalledOnce()
  atlas.pages.release(revived)
  atlas.pages.trim(0)
  atlas.pages.bind(texture)
  atlas.pages.bind(texture)
  await atlas.settled()
  flush()
  expect(bitmap).toHaveBeenCalledTimes(native ? 2 : 1)
  expect(uploads.get(1)!.every((b, i) => b === expected[i])).toBe(true)
  expect(uploads.get(1)!.length).toBe(expected.length)
  uploads.clear()
  atlas.restore()
  await atlas.settled()
  flush()
  expect(bitmap).toHaveBeenCalledTimes(native ? 3 : 1)
  expect(uploads.get(0)![0]).toBe(255)
  expect(uploads.get(1)![0]).toBe(17)
})

it('sends white layers by size and preserves roughness and alpha through the common mip tail', async () => {
  vi.stubGlobal('fetch', async () => new Response(Uint8Array.of(0)))
  const material = (atlas: Atlas) => physical(finish(0xffffff), 0, 1, 0, atlas.map(CARGO_BOX_TEXTURES.roughness, 'roughness'))
  const web = setup(false, true)
  web.atlas.pages.bind(material(web.atlas))
  await web.atlas.settled()
  web.flush()
  const expected = web.uploads.get(1)!
  const { atlas, texture } = setup(true, true)
  const full = material(atlas)
  atlas.pages.bind(full)
  atlas.pages.bind(physical(full, 0, 1, texture.map, full.ormMap))
  const white = vi.fn()
  const samples = new Map<number, Uint16Array>()
  const flush = () => atlas.flush({
    texture_layer() {},
    texture_white: white,
    texture_roughness(_size, layer, pixels) { samples.set(layer, pixels) },
  })
  flush()
  expect(white).toHaveBeenCalledWith(512, 0)
  expect(white).toHaveBeenCalledWith(512, 1)
  expect(white).toHaveBeenCalledWith(256, 256)
  await atlas.settled()
  flush()
  const pairs = samples.get(1)!
  expect(pairs.byteLength).toBe(expected.byteLength / 2)
  expect(pairs.every((p, i) => (p & 255) === expected[i * 4 + 1] && (p >>> 8) === expected[i * 4 + 3])).toBe(true)
  const tail = samples.get(258)!
  expect(tail.length).toBe((256 * 256 * 4 - 1) / 3)
  expect(tail.every((p, i) => p === pairs[pairs.length - tail.length + i])).toBe(true)
  samples.clear()
  atlas.restore()
  await atlas.settled()
  flush()
  expect(samples.get(1)?.every((p, i) => p === pairs[i])).toBe(true)
})

it('preserves dynamic glyphs through native layer eviction', () => {
  const { atlas, bitmap, flush, uploads } = setup(true)
  const surface = finish(0xffffff, undefined, 1, atlas.paint('label', {} as HTMLCanvasElement))
  const first = atlas.pages.bind(surface)
  flush()
  const original = uploads.get(1)
  expect(original?.[0]).toBe(17)
  atlas.pages.release(first)
  atlas.pages.trim(0)
  uploads.clear()
  atlas.pages.bind(surface)
  flush()
  expect(uploads.get(1)).toBe(original)
  expect(bitmap).not.toHaveBeenCalled()
})

it('rebuilds the same mip tail for a smaller page without clearing the live full-size layer', async () => {
  const { atlas, bitmap, flush, uploads, texture } = setup(true)
  const detail = atlas.embedded(CARGO_BOX_TEXTURES.color, { mime: 'image/webp', bytes: Uint8Array.of(2) })
  const paint = finish(0xffffff, undefined, 1, detail)
  atlas.pages.bind(paint)
  await atlas.settled()
  flush()
  const original = uploads.get(1)!
  expect(original.length).toBe((512 * 512 * 4 - 1) / 3 * 4)
  uploads.clear()
  const mixed = physical(paint, 0, 1, texture.map)
  atlas.pages.bind(mixed)
  atlas.pages.bind(mixed)
  flush()
  expect(uploads.has(1)).toBe(false)
  await atlas.settled()
  flush()
  expect(bitmap).toHaveBeenCalledTimes(3)
  const tail = uploads.get(257)!
  expect(tail.length).toBe((256 * 256 * 4 - 1) / 3 * 4)
  expect(tail.byteOffset).toBe(original.length - tail.length)
  expect(tail.every((b, i) => b === original[tail.byteOffset + i])).toBe(true)
})
