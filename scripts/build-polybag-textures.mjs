// Generates the polybag's textures (public/textures/Polybag*.webp) for the mesh in
// src/render/scene/bagMesh.ts, whose BAG_ATLAS gives the layout. Rerun it after changing that layout.
//
// Run: node scripts/build-polybag-textures.mjs [--preview <dir>]
//
// Every texel comes from seeded noise and SVG in this file (THIRD_PARTY_NOTICES.md "3D models, textures and
// other media"). The label is fictional: no real company, and its numbers follow no real carrier's format.
import sharp from 'sharp'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from './lib/cliVite.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const vite = await createServer({ root: repo, logLevel: 'error' })
const { BAG_ATLAS, BAG_SEAM_UV } = await vite.ssrLoadModule('/src/render/scene/bagMesh.ts')
await vite.close()
const at = process.argv.indexOf('--preview')
const out = at > 0 ? resolve(process.argv[at + 1]) : join(repo, 'public', 'textures')

// Draw at twice the shipped size to filter narrow lines.
const SIZE = 1024, SHIPPED = 512
let seed = 0x70b1ba6
function rand() {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), seed | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const between = (a, b) => a + (b - a) * rand()
const clamp = v => Math.min(1, Math.max(0, v))
const ease = (a, b, v) => { const t = clamp((v - a) / (b - a)); return t * t * (3 - 2 * t) }

const height = new Float32Array(SIZE * SIZE), shade = new Float32Array(SIZE * SIZE).fill(1), rough = new Float32Array(SIZE * SIZE).fill(0.3)

/** A crease: a ridge along a line that fades out toward its ends. */
function crease([x0, y0], [x1, y1], width, size) {
  const dx = x1 - x0, dy = y1 - y0, length = Math.hypot(dx, dy)
  return (x, y) => {
    const t = ((x - x0) * dx + (y - y0) * dy) / (length * length)
    if (t < -0.05 || t > 1) return 0
    const d = ((x - x0) * dy - (y - y0) * dx) / length / (width * (0.5 + t))
    return Math.abs(d) > 3 ? 0 : size * Math.exp(-d * d) * (1 - t) ** 1.5 * ease(-0.05, 0.05, t)
  }
}

// A sheet is measured in bag units: 4 along its length and 3 across, as the default bag is.
function sheet([u, v, w, h], flap) {
  const L = 4, B = 3, creases = []
  // Loose film gathers where it meets the seams.
  for (const [count, point] of [[46, p => [p * L, 0, 0, 1]], [46, p => [p * L, B, 0, -1]], [34, p => [0, p * B, 1, 0]], [34, p => [L, p * B, -1, 0]]]) {
    for (let i = 0; i < count; i++) {
      const [x, y, nx, ny] = point((i + rand()) / count), reach = between(0.25, 0.95), lean = between(-0.35, 0.35)
      creases.push(crease([x + nx * 0.1, y + ny * 0.1], [x + (nx - ny * lean) * reach, y + (ny + nx * lean) * reach], between(0.012, 0.035), between(-0.8, 1)))
    }
  }
  for (const [x, y] of [[0, 0], [L, 0], [0, B], [L, B]]) for (let i = 0; i < 7; i++) {
    const a = Math.atan2(B / 2 - y, L / 2 - x) + between(-0.5, 0.5), reach = between(0.8, 1.7)
    creases.push(crease([x, y], [x + Math.cos(a) * reach, y + Math.sin(a) * reach], between(0.02, 0.05), between(0.4, 1.2)))
  }
  for (let i = 0; i < 40; i++) {
    const x = between(0.4, L - 0.4), y = between(0.4, B - 0.4), a = between(0, Math.PI * 2), reach = between(0.3, 1.1)
    creases.push(crease([x, y], [x + Math.cos(a) * reach, y + Math.sin(a) * reach], between(0.015, 0.05), between(-0.7, 0.7)))
  }
  // Wide, soft folds in the slack between the contents and the film.
  for (let i = 0; i < 26; i++) {
    const x = between(0.3, L - 0.3), y = between(0.3, B - 0.3), a = between(0, Math.PI * 2), reach = between(0.8, 2)
    creases.push(crease([x, y], [x + Math.cos(a) * reach, y + Math.sin(a) * reach], between(0.07, 0.16), between(-2.4, 2.4)))
  }
  const x0 = Math.round(u * SIZE), y0 = Math.round(v * SIZE), nx = Math.round(w * SIZE), ny = Math.round(h * SIZE)
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const s = (i + 0.5) / nx, t = (j + 0.5) / ny, x = s * L, y = t * B, n = (y0 + j) * SIZE + x0 + i
    const edge = Math.min(s, 1 - s, t, 1 - t)
    const inside = ease(BAG_SEAM_UV * 0.8, BAG_SEAM_UV * 1.3, edge)
    let z = 0
    for (const c of creases) z += c(x, y)
    // The weld is flat, with fine ribs across it.
    const ribs = 0.12 * Math.sin((Math.min(s, 1 - s) < Math.min(t, 1 - t) ? y : x) * 210)
    z = inside * (z + 0.9) + (1 - inside) * ribs
    let light = 0.86 + 0.14 * inside
    light *= 1 - 0.07 * clamp(-z + 0.7)
    if (flap) {
      // The flap folds over from the far end and lies on top, stuck down along its edge.
      const line = 0.8 + 0.004 * Math.sin(y * 5) + 0.002 * Math.sin(y * 17)
      z += 1.1 * ease(line - 0.003, line + 0.003, s)
      light -= 0.3 * Math.exp(-(((s - line + 0.005) / 0.0045) ** 2))
      light -= 0.045 * ease(line + 0.018, line + 0.022, s) * (1 - ease(line + 0.058, line + 0.062, s))
    }
    height[n] = z
    shade[n] = light
    rough[n] = 0.34 + 0.14 * (1 - inside)
  }
}
sheet(BAG_ATLAS.front, true)
sheet(BAG_ATLAS.back, false)

// Read from the near end of the bag, so the picture is turned to put its top along +u.
const [lu, lv, lw, lh] = BAG_ATLAS.label.map(n => Math.round(n * SIZE))
const bars = (x, y, w, h) => {
  let svg = '', p = x
  while (p < x + w) {
    const a = 2 + Math.floor(rand() * 4) * 2
    if (p + a < x + w) svg += `<rect x="${p}" y="${y}" width="${a}" height="${h}"/>`
    p += a + 2 + Math.floor(rand() * 3) * 2
  }
  return svg
}
const text = (x, y, size, value, weight = 700) => `<text x="${x}" y="${y}" font-family="Arial, sans-serif" font-size="${size}" font-weight="${weight}">${value}</text>`
const LW = lw, LH = lh
const label = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${LW}" height="${LH}">
<rect width="${LW}" height="${LH}" fill="#fbfbf8"/><g fill="#161616">
<rect x="10" y="10" width="${LW - 20}" height="${LH - 20}" fill="none" stroke="#161616" stroke-width="4"/>
${text(24, 52, 30, 'OIP PARCEL')}${text(LW - 92, 62, 52, 'P1')}
<rect x="10" y="78" width="${LW - 20}" height="4"/>
${text(24, 112, 20, 'SHIP TO', 400)}${text(24, 146, 28, 'DOCK 4, LANE 12')}${text(24, 178, 24, 'OPEN INDUSTRY', 400)}${text(24, 208, 24, 'SAMPLE TOWN 00000', 400)}
<rect x="10" y="228" width="${LW - 20}" height="4"/>
${bars(30, 250, LW - 60, 130)}${text(74, 412, 24, 'SAMPLE 0000 1234')}
<rect x="10" y="430" width="${LW - 20}" height="4"/>
${text(24, 474, 34, 'SORT 104')}${bars(LW - 150, 446, 120, 78)}${text(24, 512, 20, '1 OF 1', 400)}
</g></svg>`)
const print = await sharp(label).removeAlpha().raw().toBuffer()

const color = Buffer.alloc(SIZE * SIZE * 3, 255), normal = Buffer.alloc(SIZE * SIZE * 3), roughness = Buffer.alloc(SIZE * SIZE * 3)
for (let n = 0; n < SIZE * SIZE; n++) color.fill(Math.round(255 * clamp(shade[n])), 3 * n, 3 * n + 3)
for (let j = 0; j < lh; j++) for (let i = 0; i < lw && lu + i < SIZE; i++) {
  const n = (lv + j) * SIZE + lu + i
  print.copy(color, 3 * n, 3 * (j * lw + i), 3 * (j * lw + i) + 3)
  rough[n] = 0.75
}
const STEEP = 9
for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) {
  const z = (dx, dy) => height[Math.min(SIZE - 1, Math.max(0, y + dy)) * SIZE + Math.min(SIZE - 1, Math.max(0, x + dx))]
  const a = (z(-1, 0) - z(1, 0)) * STEEP / 2, b = (z(0, -1) - z(0, 1)) * STEEP / 2, l = Math.hypot(a, b, 1), n = 3 * (y * SIZE + x)
  normal[n] = Math.round(127.5 * (a / l + 1))
  normal[n + 1] = Math.round(127.5 * (b / l + 1))
  normal[n + 2] = Math.round(127.5 * (1 / l + 1))
  roughness.fill(Math.round(255 * rough[y * SIZE + x]), n, n + 3)
}
for (const [name, pixels, quality] of [['Polybag', color, 90], ['PolybagNormal', normal, 88], ['PolybagRoughness', roughness, 80]]) {
  const file = join(out, name + '.webp')
  const { size } = await sharp(pixels, { raw: { width: SIZE, height: SIZE, channels: 3 } }).resize(SHIPPED, SHIPPED).webp({ quality }).toFile(file)
  console.log(name, size)
}
