// Generates the two turning-deck belt surfaces (src/render/parts/common.ts):
//
//   public/textures/BeltModular.webp   side-flexing modular plastic belt, albedo
//   public/textures/BeltSlat.webp      slat belt, albedo
//
// Which of them a deck wants follows from how tight its turn is. A side-flexing modular belt collapses only so
// far: below about twice the belt width of inside radius the modules bind, so it suits horizontal curves and
// wide spirals. A spiral tower turns far tighter than that, and runs a slat belt instead - narrow slats, each
// one piece across the belt, overlapping their neighbours so they can close up at the inside edge and open out
// at the outside.
//
// Run: node scripts/build-belt-textures.mjs [--preview <dir>]
//
// Every texel is computed here, from the module lattice and seeded noise below, so this texture has no source but
// this script (THIRD_PARTY_NOTICES.md "3D models, textures and other media").
//
// What they are pictures of: modular belt is interlocking plastic modules laid in rows across the belt, each row
// hinged to the next, staggered like brickwork so no joint runs the length of the belt. A slat belt has no
// brickwork - a slat is one piece across - so all it shows is the slat edges, closer together than the modular
// belt's hinges. Either way the cross lines are the dominant rhythm and they are what shows the belt moving.
//
// One image tile is 1 m of belt, matching BELT_TEX_PERIOD, and u runs along travel while v runs across the width
// (core/geometry/meshDescription.ts bakes both in metres). So the hinge lines are lines of constant u, which is
// also what makes a turning deck look right for free: the loft gives a whole section ring one u, so the same u
// interval covers less real distance at the inner radius and the rows FAN, exactly as a radius belt's do.
//
// Everything is PERIODIC over the tile - the lattice divides 1 m a whole number of times and the noise wraps -
// so the seams never show.
import sharp from 'sharp'
import { mkdirSync } from 'node:fs'
import { basename, join } from 'node:path'

const OUT = join(import.meta.dirname, '..', 'public', 'textures')
const previewAt = process.argv.indexOf('--preview')
const PREVIEW = previewAt > 0 ? process.argv[previewAt + 1] : null

const SIZE = 1024
const TILE_M = 1.0 // metres of belt one image covers (= BELT_TEX_PERIOD)
const ROWS = 20 // module rows per tile: a 50 mm pitch, in the range real radius belts use
const BRICKS = 8 // modules across a metre of width: 125 mm, staggered half a module row to row
const HINGE_M = 0.005 // the hinge gap between rows, metres
const JOINT_M = 0.003 // the joint between modules within a row
const BEVEL_M = 0.0022 // the rounded-off edge each module carries, metres: a moulded break, not a tile's dome
// The hinge knuckles: the fingers each row reaches into the next, which the rod runs through. They alternate
// along the hinge and interleave with the next row's, so the gap is bridged for half its length and open for the
// other half. This is the detail that reads as belt rather than tile.
// A whole number per tile, like everything else here, or the dashes break phase where v wraps.
const KNUCKLES = 72 // fingers per metre of width: a 13.9 mm finger, 13.9 mm gap

// ---------------------------------------------------------------- seeded noise

let seed = 0x5be17c0d
function rand() {
  // mulberry32
  seed = (seed + 0x6d2b79f5) | 0
  let t = seed
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

/** Value noise on a lattice that wraps, sampled at u, v in 0..1, so it is periodic over the tile. */
function periodicNoise(cells) {
  const g = new Float32Array(cells * cells).map(() => rand() * 2 - 1)
  const at = (i, j) => g[(((j % cells) + cells) % cells) * cells + (((i % cells) + cells) % cells)]
  const fade = (t) => t * t * (3 - 2 * t)
  return (u, v) => {
    const x = u * cells
    const y = v * cells
    const i = Math.floor(x)
    const j = Math.floor(y)
    const fx = fade(x - i)
    const fy = fade(y - j)
    const a = at(i, j) + (at(i + 1, j) - at(i, j)) * fx
    const b = at(i, j + 1) + (at(i + 1, j + 1) - at(i, j + 1)) * fx
    return a + (b - a) * fy
  }
}

/** Fractal sum of periodic octaves, `base` cells at the coarsest; roughly -1..1. */
function fbm(base, octaves, gain = 0.5) {
  const layers = []
  for (let o = 0; o < octaves; o++) layers.push({ n: periodicNoise(base << o), amp: gain ** o })
  const norm = layers.reduce((s, l) => s + l.amp, 0)
  return (u, v) => layers.reduce((s, l) => s + l.n(u, v) * l.amp, 0) / norm
}

/** a stable per-module value in 0..1, so a module keeps its tint wherever the tile repeats */
function moduleTint(row, brick) {
  let h = Math.imul(row + 1, 0x27d4eb2d) ^ Math.imul(brick + 1, 0x165667b1)
  h = Math.imul(h ^ (h >>> 15), 0x2545f491)
  return ((h ^ (h >>> 13)) >>> 0) / 4294967296
}

// ---------------------------------------------------------------- the surface

// acetal plastic, the off-white grey these belts come in
const BASE = [186, 189, 184]
const HINGE_DARK = 0.42 // the open half of the hinge gap: a real gap with shadow in it
const KNUCKLE_DARK = 0.82 // the bridged half: plastic, just shaded by the gap either side of it
// The joints have to read, or the hinge lines are the only thing left and a turning deck looks pleated rather
// than laid in rows: the fan is only legible as a belt when the brickwork crossing it is.
const JOINT_DARK = 0.6
// Modules are injection-moulded from one resin, so they are not tonally varied the way brickwork or tile is.
// Enough to break a perfectly flat field under a light, and no more: at 0.05 it read as a tiled wall.
const TINT_SPREAD = 0.012
const GRAIN = 0.03

function modular() {
  const grain = fbm(8, 4)
  const raw = Buffer.alloc(SIZE * SIZE * 3)
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const u = (x + 0.5) / SIZE // along travel, 0..1 over TILE_M
      const v = (y + 0.5) / SIZE // across the width
      // the row this texel is in, and how far through it (a row is one hinge pitch)
      const ru = u * ROWS
      const row = Math.floor(ru)
      const fu = ru - row
      // modules within a row are staggered half a module every other row, so no joint runs along the belt
      const vb = v * BRICKS + (row % 2 === 0 ? 0 : 0.5)
      const brick = Math.floor(vb)
      const fv = vb - brick
      // distance to the nearest edge of this module, in metres, each way
      const dRow = (Math.min(fu, 1 - fu) * TILE_M) / ROWS
      const dBrick = (Math.min(fv, 1 - fv) * TILE_M) / BRICKS

      let shade = 1
      // The hinge between rows. Along it the knuckles alternate open and bridged, and a row's fingers sit in the
      // gaps of the row before it, so the phase flips every row: what is open here is a finger on the next hinge.
      const knuckle = Math.floor(v * KNUCKLES) % 2 === row % 2
      if (dRow < HINGE_M / 2) shade *= knuckle ? KNUCKLE_DARK : HINGE_DARK
      else shade *= 1 - (1 - 0.88) * Math.max(0, 1 - (dRow - HINGE_M / 2) / BEVEL_M)
      // the joint between modules in a row: pressed together, so only a line
      if (dBrick < JOINT_M / 2) shade *= JOINT_DARK
      else shade *= 1 - (1 - 0.9) * Math.max(0, 1 - (dBrick - JOINT_M / 2) / BEVEL_M)
      // each module its own shade, and a fine plastic grain over everything
      // brick wraps with v: on a staggered row the tile's first and last modules are halves of one module
      shade *= 1 + (moduleTint(row, brick % BRICKS) - 0.5) * 2 * TINT_SPREAD
      shade *= 1 + grain(u, v) * GRAIN

      const o = (y * SIZE + x) * 3
      for (let c = 0; c < 3; c++) raw[o + c] = Math.max(0, Math.min(255, Math.round(BASE[c] * shade)))
    }
  }
  return raw
}

// ---------------------------------------------------------------- write

async function write(name, raw, opts) {
  const img = sharp(raw, { raw: { width: SIZE, height: SIZE, channels: 3 } })
  await img.clone().webp(opts).toFile(join(OUT, name))
  if (PREVIEW) {
    mkdirSync(PREVIEW, { recursive: true })
    await img.clone().png().toFile(join(PREVIEW, basename(name).replace(/\.webp$/, '.png')))
  }
  console.log(`wrote ${name}`)
}

// ---------------------------------------------------------------- the slat surface

const SLATS = 32 // slats per metre of travel: a 31.25 mm pitch, the close pitch a tight spiral needs
const SLAT_EDGE_M = 0.0035 // the shadow where a slat laps over the one behind it
const SLAT_BASE = [178, 182, 179]
const SLAT_EDGE_DARK = 0.5
const SLAT_LIP = 0.09 // how much brighter the lapping lip is than the body, at the leading edge
const SLAT_TINT = 0.016

function slat() {
  const grain = fbm(8, 4)
  const raw = Buffer.alloc(SIZE * SIZE * 3)
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const u = (x + 0.5) / SIZE
      const v = (y + 0.5) / SIZE
      const su = u * SLATS
      const idx = Math.floor(su)
      const fu = su - idx // 0 at the lapped (trailing) edge, 1 at the lapping (leading) one

      let shade = 1
      // The lap: the slat ahead lies over this one's trailing edge, so the step is dark on one side only -
      // unlike the modular belt's hinge, which is a symmetric gap. That asymmetry is what makes a slat belt
      // read as having a direction even standing still.
      const dEdge = (fu * TILE_M) / SLATS
      if (dEdge < SLAT_EDGE_M) shade *= SLAT_EDGE_DARK + (1 - SLAT_EDGE_DARK) * (dEdge / SLAT_EDGE_M)
      // the body curves very slightly up to the lapping lip at the leading edge
      shade *= 1 + SLAT_LIP * fu * fu
      shade *= 1 + (moduleTint(idx, 0) - 0.5) * 2 * SLAT_TINT
      shade *= 1 + grain(u, v) * GRAIN

      const o = (y * SIZE + x) * 3
      for (let c = 0; c < 3; c++) raw[o + c] = Math.max(0, Math.min(255, Math.round(SLAT_BASE[c] * shade)))
    }
  }
  return raw
}

await write('BeltModular.webp', modular(), { quality: 92 })
await write('BeltSlat.webp', slat(), { quality: 92 })
