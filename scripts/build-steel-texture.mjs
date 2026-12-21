// Run with node scripts/build-steel-texture.mjs. Each strip repeats along X.
// The gutters keep the rolled edges clear of the next strip in lower mips.
import sharp from 'sharp'
import { fileURLToPath } from 'node:url'

const size = 256
const pixels = Buffer.alloc(size * size * 3)
let seed = 0x9153
function noise() {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
  return seed / 4294967296 - 0.5
}
const line = (d, radius) => Math.exp(-((d / radius) ** 2))
const clamp = x => Math.max(0, Math.min(1, x))

// Folded lip, shadow under the return and a shallow rolled rib.
function channel(x, y) {
  const edge = Math.min(y, 80 - y)
  const rib = 23 * line(edge - 6, 1.4) - 42 * line(edge - 8, 1.25)
  const paint = 143 + rib + 34 * line(edge - 1, 1) - 42 * line(edge - 3, 1.2)
    - 15 * line(edge - 10, 5)
  const slot = Math.hypot(Math.max(0, Math.abs(x - 128) - 6), y - 20)
  return 37 + clamp(slot - 2.6) * (paint - 37 + 63 * line(slot - 4, 0.8) * (20 - y) / 4)
}

function zinc(y) {
  const edge = Math.min(y, 72 - y)
  return 147 + 36 * line(edge - 1.2, 1.1) - 34 * line(edge - 3.2, 1.4)
    - 15 * line(edge - 6, 5) + 16 * line(edge - 7, 1.4)
}

function fastener(x, y) {
  const flat = Math.max(Math.abs(x), Math.abs(x * 0.5) + Math.abs(y) * Math.sqrt(0.75))
  const seat = Math.hypot(x, y)
  const bright = 184 + Math.sin(seat * 4) * 6 + 45 * line(seat - 19, 1.2)
    - 65 * line(seat - 20.5, 1.25) - 68 * line(flat - 10, 1.1) * y / 10
  return 36 + clamp(flat - 8) * (bright - 36)
}

for (let y = 0; y < size; y++) {
  const brush = noise() * 6
  for (let x = 0; x < size; x++) {
    let value = y < 96 ? channel(x + 0.5, y - 7.5) :
      y < 192 ? zinc(y - 103.5) :
      x < 64 ? fastener(x - 31.5, y - 223.5) : 155 + 22 * line(y - 224, 17)
    value += brush + noise() * (y < 96 ? 11 : 26)
    const i = 3 * (y * size + x)
    for (let c = 0; c < 3; c++) pixels[i + c] = Math.round(clamp((value + (c - 1) * 3) / 255) * 255)
  }
}

await sharp(pixels, { raw: { width: size, height: size, channels: 3 } })
  .webp({ quality: 94 }).toFile(fileURLToPath(new URL('../public/textures/FormedSteel.webp', import.meta.url)))

// A tube rotates its object-space projection while its axle remains fixed.
// Blend long brushing strokes with a weaker cross-grain and short draw marks.
const strokes = Array.from({ length: size }, () => noise() * 38)
const patch = Array.from({ length: size * 16 }, () => noise() * 32)
function brush(x, y) {
  const row = y >> 4, t = (y % 16) / 16
  return strokes[x] + patch[row * size + x] * (1 - t) + patch[((row + 1) % 16) * size + x] * t
}
for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
  const grain = brush(x, y) + 0.32 * brush(y, x) + 8 * noise()
  const value = Math.round(183 + grain)
  const i = 3 * (y * size + x)
  pixels[i] = value - 3
  pixels[i + 1] = value
  pixels[i + 2] = value + 3
}
await sharp(pixels, { raw: { width: size, height: size, channels: 3 } })
  .webp({ quality: 86 }).toFile(fileURLToPath(new URL('../public/textures/RollerMetal.webp', import.meta.url)))
