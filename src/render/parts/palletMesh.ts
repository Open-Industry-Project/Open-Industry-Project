// The wooden pallet cargo's mesh as plain arrays, so scripts/build-pallet-textures.mjs can load it in node and paint
// the textures onto exactly these UVs. A change to the pieces (core/pallet.ts) or the packing here needs a rerun of
// that script. The three.js side (geometry, material) is pallet.ts.
//
// Every footprint shares one texture: the atlas is packed for the default pallet. A pallet of the default's design
// lays each face of each piece onto that same rectangle (its pieces come in the same order), so its grain is
// stretched or squeezed by the ratio of the sizes, at most ~22% (800 against 1020 mm), and its contact shadows and
// nail heads sit within a centimetre or two of its own joints. A pallet of the other design (core/pallet.ts 'eur')
// takes each face from the default piece of the same kind, the face of the same proportion (its broad, long or end
// face), with the grain turned along the board.
import { PALLET_PIECES, PALLET_SIZE, palletDesign, palletPieces } from '../../core/pallet'
import type { PalletPiece } from '../../core/pallet'
import { BOX_FACES, appendRoundedBox, faceAxes, newMeshBuilder } from './roundedBoxMesh'
import type { FaceRect } from './roundedBoxMesh'
import type { CargoMesh } from './cargoBoxMesh'

export { PALLET_PIECES }

const EDGE_RADIUS = 0.003
const EDGE_STEPS = 1 // a chamfer

// ---- atlas: every face of every piece, packed at one texel density ----

const ATLAS_PX = 1024
const GUTTER = 4 / ATLAS_PX // each side of an island, so 8 texels between neighbours

interface Rect { piece: number; face: number; w: number; h: number; rotated: boolean }

/**
 * Lay rects (in metres, long side as width) into the unit square at `scale` UV per metre; null when they do not fit.
 * Columns of rows, first fit: almost every face is a long strip of one of two lengths (1.22 m stringers, 1.02 m deck
 * boards), so a column per length, stacked strips, packs them nearly solid, and the small end and block faces fill
 * rows beside each other in whatever is left.
 */
function columnPack(rects: readonly Rect[], scale: number): Map<Rect, FaceRect> | null {
  interface Row { y: number; h: number; used: number }
  interface Column { x: number; w: number; rows: Row[]; bottom: number }
  const columns: Column[] = []
  const out = new Map<Rect, FaceRect>()
  const place = (r: Rect, x: number, y: number, w: number, h: number): void => {
    out.set(r, r.rotated
      ? [x + GUTTER, y + GUTTER, w - 2 * GUTTER, h - 2 * GUTTER, 'rotated']
      : [x + GUTTER, y + GUTTER, w - 2 * GUTTER, h - 2 * GUTTER])
  }
  for (const r of rects) {
    const w = r.w * scale + 2 * GUTTER
    const h = r.h * scale + 2 * GUTTER
    let done = false
    for (const c of columns) {
      if (w > c.w) continue
      const row = c.rows.find((row) => h <= row.h && row.used + w <= c.w)
      if (row) {
        place(r, c.x + row.used, row.y, w, h)
        row.used += w
        done = true
        break
      }
      if (c.bottom + h <= 1) {
        c.rows.push({ y: c.bottom, h, used: w })
        place(r, c.x, c.bottom, w, h)
        c.bottom += h
        done = true
        break
      }
    }
    if (done) continue
    const x = columns.reduce((end, c) => Math.max(end, c.x + c.w), 0)
    if (x + w > 1 || h > 1) return null
    columns.push({ x, w, rows: [{ y: 0, h, used: w }], bottom: h })
    place(r, x, 0, w, h)
  }
  return out
}

let atlasMemo: FaceRect[][] | null = null
function packAtlas(): FaceRect[][] {
  if (atlasMemo) return atlasMemo
  const rects: Rect[] = []
  PALLET_PIECES.forEach((p, piece) => {
    for (let face = 0; face < 6; face++) {
      const [sa, ta] = faceAxes(face)
      const sLen = p.half[sa]! * 2
      const tLen = p.half[ta]! * 2
      // long side as width: the packer stacks strips
      const rotated = tLen > sLen
      rects.push({ piece, face, w: rotated ? tLen : sLen, h: rotated ? sLen : tLen, rotated })
    }
  })
  rects.sort((a, b) => b.w - a.w || b.h - a.h)
  // the largest density that fits, by bisection
  let lo = 0.1
  let hi = 2
  for (let i = 0; i < 30; i++) {
    const mid = (lo + hi) / 2
    if (columnPack(rects, mid)) lo = mid
    else hi = mid
  }
  const packed = columnPack(rects, lo)!
  const table: FaceRect[][] = PALLET_PIECES.map(() => [])
  for (const r of rects) table[r.piece]![r.face] = packed.get(r)!
  atlasMemo = table
  return table
}

// a face's normal axis and sign, from where its point (0, 0) sits
const faceNormal = (face: number): [number, number] => {
  const o = BOX_FACES[face]!.point(0, 0)
  const axis = o.findIndex((v) => v !== 0)
  return [axis, Math.sign(o[axis]!)]
}

/** The atlas rectangle for face `face` of `p`, the `nth` piece of its kind in a pallet of the other design: the face
 *  of the default's piece of that kind whose normal is the same rank of the piece's extents (thinnest, middle, longest)
 *  and points the same way, turned so the rectangle's long side runs along the face's longer side. */
function kindRect(atlas: FaceRect[][], p: PalletPiece, nth: number, face: number): FaceRect {
  const ofKind = PALLET_PIECES.map((q, i) => [q, i] as const).filter(([q]) => q.kind === p.kind)
  const [tpl, ti] = ofKind[nth % ofKind.length]!
  const rank = (half: readonly number[], axis: number): number => [0, 1, 2].sort((a, b) => half[a]! - half[b]! || a - b).indexOf(axis)
  const [axis, sign] = faceNormal(face)
  const want = rank(p.half, axis)
  const tplAxis = [0, 1, 2].find((a) => rank(tpl.half, a) === want)!
  const tplFace = BOX_FACES.findIndex((_, f) => {
    const [a, s] = faceNormal(f)
    return a === tplAxis && s === sign
  })
  const r = atlas[ti]![tplFace]!
  const [sa, ta] = faceAxes(face)
  const rotated = p.half[ta]! > p.half[sa]!
  return rotated ? [r[0], r[1], r[2], r[3], 'rotated'] : [r[0], r[1], r[2], r[3]]
}

/** the pallet at `length` x `width` x `height` as plain arrays in metres, plus each vertex's piece index (for the
 *  texture generator, which paints the default size). A taller pallet's blocks take their faces' texture stretched. */
export function palletMesh(length = PALLET_SIZE[0], width = PALLET_SIZE[2], height = PALLET_SIZE[1]): CargoMesh & { piece: Uint8Array } {
  const atlas = packAtlas()
  const b = newMeshBuilder()
  const piece: number[] = []
  const pieces = palletPieces(length, width, height)
  const sameDesign = palletDesign(length, width) === palletDesign(PALLET_SIZE[0], PALLET_SIZE[2])
  const seen = new Map<PalletPiece['kind'], number>()
  pieces.forEach((p, i) => {
    const before = b.positions.length / 3
    const nth = seen.get(p.kind) ?? 0
    seen.set(p.kind, nth + 1)
    appendRoundedBox(b, p.center, p.half, EDGE_RADIUS, EDGE_STEPS, sameDesign ? (f) => atlas[i]![f]! : (f) => kindRect(atlas, p, nth, f))
    for (let v = before; v < b.positions.length / 3; v++) piece.push(i)
  })
  return {
    positions: new Float32Array(b.positions),
    normals: new Float32Array(b.normals),
    uvs: new Float32Array(b.uvs),
    indices: new Uint16Array(b.indices),
    piece: new Uint8Array(piece),
  }
}
