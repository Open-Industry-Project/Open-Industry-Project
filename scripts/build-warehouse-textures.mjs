// Run with node scripts/build-warehouse-textures.mjs. The roof and dock retain
// the UV islands of the supplied building kit. Only the wall coating repeats.
import { readFile, writeFile } from 'node:fs/promises'
import sharp from 'sharp'

const building = 'public/models/building/textures/BuildingPart_'
const ridge = (x, width) => Math.exp(-((x / width) ** 2))
const wrap = x => x - Math.round(x)

async function sheet(file, size, input, paint) {
  const rgb = input
    ? await sharp('assets/building-bake/' + input + '.webp').resize(size, size).removeAlpha().raw().toBuffer()
    : Buffer.alloc(size * size * 3)
  for (let j = 0, k = 0; j < size; j++) for (let i = 0; i < size; i++, k += 3) {
    const color = paint((i + .5) / size, (j + .5) / size, rgb[k], rgb[k + 1], rgb[k + 2])
    if (color) for (let c = 0; c < 3; c++) rgb[k + c] = Math.min(255, Math.max(0, Math.round(color[c])))
  }
  const data = await sharp(rgb, { raw: { width: size, height: size, channels: 3 } }).webp({ quality: 94 }).toBuffer()
  if (process.argv.includes('--check')) {
    if (!data.equals(await readFile(file))) throw Error('Rebuild ' + file)
  } else await writeFile(file, data)
}

await sheet(building + 'Panel_BaseColor.webp', 256, null, (u, v) => {
  const x = wrap(u), y = wrap(v)
  if (Math.abs(x) < .009 && Math.abs(y) < .009) return [51, 56, 64]
  // A recessed lap and a rolled bead have different highlight widths.
  const bead = wrap(v * 6)
  const ribs = 5 * ridge(bead + .046, .049) - 8 * ridge(bead - .034, .042)
  const gasket = -55 * ridge(y, .016) - 17 * ridge(y, .055) + 17 * ridge(y - .023, .011)
  const join = -17 * ridge(x, .005) + 6 * ridge(x - .008, .004)
  const dx = Math.abs(x) - .026, dy = Math.abs(y) - .054
  const head = Math.hypot(dx * 1.6, dy)
  const fastener = -62 * ridge(head, .013) + 61 * ridge(head, .008) + 20 * ridge(dy - .006, .004) * ridge(dx, .005)
  // The upper fold shades the face below it. Preserve the broad value
  // ramp of the source panels when fine ribs disappear into the mips.
  const s = 192 - 31 * v + ribs + gasket + join + fastener
  return [s - 1, s, s + 1]
})

await sheet(building + 'Roof_01_BaseColor.webp', 256, 'roof', (u, v, r, g, b) => {
  const x = wrap(u * 3), y = wrap(v * 2 - .035)
  const lap = -37 * ridge(y, .012) + 16 * ridge(y - .018, .009)
  const fix = ridge(wrap(u * 12), .074) * ridge(y + .026, .01)
  const d = lap - 29 * fix - 18 * ridge(x, .015) + 9 * ridge(x - .02, .015) + .22 * (g - 123)
  return [r + d, g + d + 3, b + d + 6]
})

await sheet('public/models/dockDoor/textures/DockDoor_Door_BaseColor.webp', 512, 'door', (u, v) => {
  const x = (u - (u < .335 ? .004 : .338)) / .328
  // The top half of the last section has a separate UV island.
  const y = v - (u < .335 ? .004 : 0)
  const t = y < .53 ? 4 - (y - .482) / .086 : (.998 - y) / .086
  if (x < 0 || x > 1 || t < 0 || t >= 4) return
  const h = t % 1
  const edge = Math.min(x, 1 - x)
  const flute = wrap(4 * h)
  const seal = -34 * ridge(wrap(h), .052) - 19 * ridge(edge, .03)
  const d = seal - 13 * ridge(flute, .08) + 9 * ridge(flute - .12, .09) + 9 * h
  if (t > .11 && t < .23 && edge > .018) return [226 + d, 169 + d, 48 + d]
  return [72 + d, 93 + d, 112 + d]
})
