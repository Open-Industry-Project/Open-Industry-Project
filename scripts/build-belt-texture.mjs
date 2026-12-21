// node scripts/build-belt-texture.mjs
// A metre of charcoal woven belting. Use whole yarn counts for a continuous
// loop. The fine twist averages out before the raised ribs at a distance.
import sharp from 'sharp'
import { fileURLToPath } from 'node:url'

const size = 1024
const pixels = Buffer.alloc(size * size * 3)
const tau = 2 * Math.PI
const rib = t => Math.cos(tau * t)
const yarn = t => Math.sqrt(0.5 - 0.5 * rib(t))

for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
  const u = (x + 0.5) / size, v = (y + 0.5) / size
  const warp = 96 * v + 0.055 * rib(2 * u + v)
  const weft = 72 * u + 0.04 * rib(3 * v - 2 * u)
  const over = (Math.floor(warp) + Math.floor(weft)) % 3 !== 0
  const thread = over ? warp : weft
  const twist = 3 * rib(5 * thread + warp - weft)
  const sheen = 3 * rib(23 * v) + 2 * rib(39 * u) + 2 * rib(11 * v + u)
  const light = 34 + 28 * yarn(thread) + twist + sheen + (over ? 0 : 12)
  const i = 3 * (y * size + x)
  pixels[i] = Math.round(light * 0.93)
  pixels[i + 1] = Math.round(light * 0.98)
  pixels[i + 2] = Math.round(light)
}

await sharp(pixels, { raw: { width: size, height: size, channels: 3 } })
  .jpeg({ quality: 84 }).toFile(fileURLToPath(new URL('../public/textures/BeltFabric.jpg', import.meta.url)))
