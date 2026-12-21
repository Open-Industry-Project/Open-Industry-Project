// node scripts/bake-equipment.mjs [--check], then npm run parts:record.
// Immutable input hashes keep each bake independent of earlier output.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import sharp from 'sharp'
import { decorate, palette, unpack } from './lib/equipmentDetail.mjs'

const root = join(import.meta.dirname, '../public')
const read = file => readFileSync(join(root, file))
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
function original(hash, ext) {
  const bytes = read('part-assets/' + hash + '.' + ext)
  assert.equal(digest(bytes), hash)
  return bytes
}
function output(path, bytes) {
  if (process.argv.includes('--check')) assert.equal(digest(read(path)), digest(bytes), 'Stale finish on ' + path)
  else writeFileSync(join(root, path), bytes)
  console.log(path, bytes.length)
}

const size = 2048
const rgb = data => sharp(data, { raw: { width: size, height: size, channels: 3 } })
const pixels = bytes => sharp(bytes).removeAlpha().resize(size, size).raw().toBuffer()
const clamp = x => Math.round(Math.max(0, Math.min(255, x)))

// Powder coat is dielectric, with a wider highlight than the turned steel.
// Keep the original cavity bake. Its black gutters share mip texels with the
// surface, so limit how much indirect light they remove at a UV seam.
async function finish(maps) {
  const color = await pixels(maps.BaseColor), orm = await pixels(maps.ORM)
  for (let i = 0; i < color.length; i += 3) {
    const metal = orm[i + 2] / 255
    const orange = color[i] > color[i + 2] + 80 && color[i + 1] > 40
    const dark = color[i] < 85 && metal < .5
    orm[i] = clamp(48 + .81 * orm[i])
    orm[i + 1] = clamp((dark ? 121 : orange ? 92 : 83) * (1 - metal) + 47 * metal + .41 * orm[i + 1])
    if (orange) {
      color[i] = clamp(1.075 * color[i])
      color[i + 1] = clamp(1.045 * color[i + 1])
    } else if (metal > .65 && color[i] > 65) {
      for (let j = 0; j < 3; j++) color[i + j] = clamp(color[i + j] * 1.12 + j * 2)
    }
  }

  function rect(cx, cy, w, h, paint) {
    for (let y = Math.floor(cy - h / 2); y < cy + h / 2; y++) {
      for (let x = Math.floor(cx - w / 2); x < cx + w / 2; x++) {
        paint(3 * (x + size * y), x + .5 - cx, y + .5 - cy)
      }
    }
  }
  function put(i, r, g, b, rough = 117, metal = 0, ao = 248) {
    color[i] = r
    color[i + 1] = g
    color[i + 2] = b
    orm[i] = ao
    orm[i + 1] = rough
    orm[i + 2] = metal
  }
  function socket(cx, cy, radius) {
    rect(cx, cy, 2.6 * radius, 2.6 * radius, (i, x, y) => {
      const d = Math.hypot(x, y) / radius
      const hex = Math.max(Math.abs(x), .5 * Math.abs(x) + .866 * Math.abs(y))
      if (hex < .36 * radius) put(i, 46, 49, 55, 125, 90, 150)
      else if (d < .83) put(i, 166, 174, 179, 79, 229)
      else if (d < 1.05) put(i, 59, 63, 67, 108, 173, 170)
      else if (d < 1.26) orm[i] = Math.min(orm[i], 176)
    })
  }
  // Recessed seal, turned land and the existing socket head circle.
  function flange(cx, cy, radius, count, angle = 0) {
    rect(cx, cy, 2 * radius, 2 * radius, (i, x, y) => {
      const r = Math.hypot(x, y)
      const d = radius - r
      if (d < 0) return
      if (d < 2.4) put(i, 52, 52, 53, 155, 0, 119)
      else if (d < 7) {
        const c = Math.round(157 + 21 * Math.sin(4 * r))
        put(i, c, c + 4, c + 8, 78, 232)
      } else if (d < 9) orm[i] = Math.min(orm[i], 172)
    })
    for (let j = 0; j < count; j++) {
      const a = (j / count + angle / 360) * Math.PI * 2
      socket(cx + radius * Math.cos(a), cy + radius * Math.sin(a), count > 20 ? 4.5 : 5)
    }
  }
  // A generic caution plate. The pictogram and identification bars
  // are drawn without a system font to keep the bake reproducible.
  function plate(cx, cy, width) {
    const s = width / 100
    rect(cx, cy, width, 43 * s, (i, dx, dy) => {
      const x = dx / s + 50, y = dy / s + 21.5
      if (x < 2 || x > 98 || y < 2 || y > 41) return put(i, 53, 59, 61)
      if (x > 41) {
        if (x < 46 || x > 94 || y < 7 || y > 36 || y > 18 && y < 22 || y > 25 && y < 29)
          return put(i, 35, 39, 43)
        if (y < 18 && (Math.floor(x * .48) % 5 === 0 || Math.floor(x * .85) % 2))
          return put(i, 35, 39, 43)
        return put(i, 216, 220, 216)
      }
      const edge = Math.min(35 - y, y - 7 - 1.65 * Math.abs(x - 21))
      if (edge >= 0 && (edge < 3 || Math.abs(x - 21) < 2 && (y < 24 && y > 15 || y > 26 && y < 30)))
        return put(i, 23, 26, 28)
      put(i, 255, 199, 22)
    })
  }
  return { color, orm, rect, put, socket, flange, plate }
}

async function arm() {
  const p = await finish({
    BaseColor: original('8f2a6fcd746437eb44b66b25f91075c5e16b111ebecceac9f574cf6187d466d2', 'webp'),
    ORM: original('4ff77a29d38486a765fbbc993e8f959063db6b32d985650f5e423d68be343ab1', 'webp'),
  })
  p.flange(906.5, 851.5, 93, 24, 8)
  p.flange(644, 698, 69, 0)
  // Clear the painted screw heads under the new fittings. Their 2 px
  // footprints otherwise bleed across the machined face at 512.
  for (const [u, v, radius, color] of [
    [920, 563, 39, [70, 74, 79, 115, 138]],
    [1716, 511, 41, [207, 94, 23]],
    [1390.5, 1508, 54, [207, 94, 23]],
  ]) {
    p.rect(u, v, 2 * radius + 10, 2 * radius + 10, (i, x, y) => {
      if (Math.abs(Math.hypot(x, y) - radius) < 4.2) p.put(i, ...color)
    })
  }
  // The transverse wrist flange has an opening on the arm side.
  p.rect(1907.35, 271.7, 86, 86, (i, x, y) => {
    if (x > -30 && Math.abs(Math.hypot(x, y) - 36.5) < 5.3) p.put(i, 207, 94, 23)
  })
  p.flange(991, 1936, 77, 12, 15)
  p.flange(1240, 1386, 60, 12)
  p.flange(1347, 1853, 49, 8)
  p.flange(1565, 1990, 46, 8)
  p.plate(442, 479, 99)
  p.plate(496, 855, 106)
  p.plate(1998, 942, 48)
  // The forearm service cover is unwrapped along the V axis.
  for (const x of [1265, 1465]) for (const y of [1060, 1140]) p.socket(x, y, 5.5)
  const uv = palette(p, 1878, 102)
  const source = read('models/SixAxisRobot.glb')
  const model = await decorate(source, '0d6272f01aed1613996d8fadf3c6f7e0cdae58794b24af543de1d0ed7a6ca952', uv, face => {
    const x = [1, 0, 0], y = [0, 1, 0], z = [0, 0, 1]
    const cap = face('Six-Axis_Base', [0, 315, 0], z, x)
    for (const [u, v] of [[-281, 149], [-337, 147], [-251, 104], [-244, -116], [-285, -143], [-339, -144]]) cap.screw(u, v, 8)
    face('Six-Axis_Linkage_01', [-143, 0, 0], z, y).plate(16, 294, 173)
    const elbow = face('Six-Axis_Linkage_02', [-265.79, 0, 1350], z, y)
    elbow.ring(77, 16, 8.5)
    elbow.plate(-45, -18, 90)
    face('Six-Axis_Linkage_03', [95, 115, 846.61], x, y).ring(109, 24, 5)
    face('Six-Axis_Linkage_04', [0, 0, 24.68], x, y).ring(81, 20, 5.8)
    const wrist = face('Six-Axis_Linkage_04', [29.84, 0, 341.5], z, y)
    for (let i = -6; i <= 6; i++) {
      const a = i * Math.PI / 8
      wrist.screw(73 * Math.cos(a), 73 * Math.sin(a), 6.9)
    }
  })
  assert.deepEqual((await unpack(source)).nodes, (await unpack(model)).nodes)
  return {
    model,
    BaseColor: await rgb(p.color).webp({ quality: 90 }).toBuffer(),
    ORM: await rgb(p.orm).resize(1024).webp({ quality: 92 }).toBuffer(),
  }
}

async function vehicle() {
  const source = original('5dbaea4e60cb4eeea25616a4607c422d5cc8d639ffcefa36807909ae20045090', 'glb')
  const { images: maps } = await unpack(source)
  const p = await finish(maps)
  const heights = Buffer.alloc(size * size, 128)
  function panel(cx, cy, w, h) {
    p.rect(cx, cy, w, h, (i, x, y) => {
      const d = Math.min(w / 2 - Math.abs(x), h / 2 - Math.abs(y))
      if (d < 2.4) {
        heights[i / 3] = 28
        p.put(i, 62, 66, 68, 140, 0, 138)
      } else if (d < 4.6) {
        heights[i / 3] = 155
        p.put(i, 196, 200, 201)
      }
    })
    for (const sx of [-1, 1]) for (const sy of [-1, 1]) p.socket(cx + sx * (w / 2 - 10), cy + sy * (h / 2 - 10), 4.5)
  }
  for (const x of [225, 921]) {
    panel(x, 939, 145, 99)
    for (const y of [952, 963, 974]) p.rect(x, y, 86, 6, (i, u, v) => {
      heights[i / 3] = v < 1 ? 66 : 167
      if (v < 1) p.put(i, 55, 60, 61, 152, 0, 133)
      else p.put(i, 206, 207, 208)
    })
  }
  panel(573, 1035, 246, 152)
  const uv = palette(p, 458, 1918)
  // The four wheels share one narrow strip from shoulder to shoulder.
  p.rect(2017.5, 1935.5, 21, 221, (i, u, v) => {
    const groove = Math.abs((v + 122 - .47 * Math.abs(u)) % 13 - 6.5) < 1.65
    const value = groove ? 32 : 58
    p.put(i, value, value + 1, value + 2, 187)
    if (groove) heights[i / 3] = 65
  })
  // Differentiate at the shipped resolution so narrow seams retain a
  // consistent bevel on both edges even under mip filtering.
  const n = 512
  const height = await sharp(heights, { raw: { width: size, height: size, channels: 1 } }).resize(n).greyscale().raw().toBuffer()
  const normal = await sharp(maps.Normal).removeAlpha().raw().toBuffer()
  assert.equal(normal.length, 3 * n * n)
  for (let y = 1; y < n - 1; y++) for (let x = 1; x < n - 1; x++) {
    const i = x + n * y
    const du = height[i - 1] - height[i + 1], dv = height[i - n] - height[i + n]
    if (du === 0 && dv === 0) continue
    const k = 127 / Math.hypot(du, dv, 150)
    normal.set([clamp(128 + du * k), clamp(128 + dv * k), clamp(128 + 150 * k)], 3 * i)
  }
  const images = {
    Normal: await sharp(normal, { raw: { width: n, height: n, channels: 3 } }).png().toBuffer(),
    BaseColor: await rgb(p.color).png().toBuffer(),
    ORM: await rgb(p.orm).resize(1024).png().toBuffer(),
  }
  const raw = read('models/AGV.glb')
  const model = await decorate(raw, 'c1fa9abbea1c6f3b4fcf675b969a868c6106ada85281996dee1764c21fcfcf56', uv, face => {
    for (const side of [-1, 1]) {
      const door = face('AGV_Body', [side * 559, 1364, -37], [0, 0, -side], [0, 1, 0])
      door.plate(-116, 0, 232)
      for (const h of [-43, -82, -121]) {
        door.rect('seal', 1, -150, h - 10, 300, 18)
        door.rect('steel', 2, -150, h + 7, 300, 4)
      }
      const tag = face('AGV_Body', [side * 559, 709, 340], [0, 0, -side], [0, 1, 0])
      tag.rect('black', 1, -206, -32, 412, 64)
      for (let x = -198; x < 172; x += 102)
        tag.polygon('yellow', 1.6, [[x, -28], [x + 46, -28], [x + 90, 28], [x + 44, 28]])
    }
    face('AGV_Body', [0, 1150, 639], [1, 0, 0], [0, 1, 0]).plate(-310, -50, 233)
  }, images)
  const after = await unpack(model)
  assert.deepEqual((await unpack(raw)).nodes, after.nodes)
  assert.deepEqual(after.images, images)
  return model
}

const truck = await vehicle()
const robot = await arm()
output('models/AGV.glb', truck)
output('models/SixAxisRobot.glb', robot.model)
output('models/sixaxis/BaseColor.webp', robot.BaseColor)
output('models/sixaxis/ORM.webp', robot.ORM)
