// Ray-vs-box intersection for sensor beams (C-sensing) - pure plain-number math, deterministic,
// headless-testable, shared by the sim (a sensor custom part's beam, in the worker) and reusable by render.
// A slab test on the same quaternion helpers as core/rig/rigPose, so a sensor rig's beam casts against cargo box
// OBBs without three.js.

import { geometry } from './cargoGeometry'
import type { CargoPiece } from './cargoBody'
import type { BoxFrame } from './frame'
import { CARGO_KIND_PALLET, CARGO_KIND_TOTE } from './frame'
import { palletCollider } from './pallet'
import type { Quat, Vec3 } from './rig/rigPose'
import { toteCollider } from './tote'

const IDENTITY: Quat = [0, 0, 0, 1]

/** Pack the sampled sRGB color for a beam tinted by its target. */
export function beamTint(r: number, g: number, b: number) {
  return Math.round(255 * r) << 16 | Math.round(255 * g) << 8 | Math.round(255 * b)
}

const distance = (t: number): number | null => t === Infinity ? null : t

/** Entry along a unit ray in box coordinates. An origin inside the box gives zero. */
export function rayAabb(o: Vec3, d: Vec3, h: Vec3): number | null {
  return rayObbRelative(o[0], o[1], o[2], d, 0, 0, 0, 1, h)
}

export function rayObb(origin: Vec3, dir: Vec3, boxPos: Vec3, boxQuat: Quat, half: Vec3): number | null {
  return rayObbRelative(origin[0] - boxPos[0], origin[1] - boxPos[1], origin[2] - boxPos[2],
    dir, boxQuat[0], boxQuat[1], boxQuat[2], boxQuat[3], half)
}

/** The caller already has the relative origin and a packed pose row. */
export function rayObbRelative(vx: number, vy: number, vz: number, dir: Vec3,
  x: number, y: number, z: number, qw: number, half: Vec3): number | null {
  return distance(geometry.wasm.ray_box(vx, vy, vz, dir[0], dir[1], dir[2], x, y, z, qw, half[0], half[1], half[2]))
}

/** Entry on a vertical capsule with a cylindrical section of length 2 × halfLen. */
export function rayCapsuleY(origin: Vec3, dir: Vec3, cx: number, cy: number, cz: number, halfLen: number, radius: number): number | null {
  return distance(geometry.wasm.ray_capsule(origin[0] - cx, origin[1] - cy, origin[2] - cz, dir[0], dir[1], dir[2], halfLen, radius))
}

/** Local pose and three shape words. A negative first word stores a cylinder radius. */
export function writePieces(d: Float64Array, at: number, pieces: readonly CargoPiece[]): number {
  for (const p of pieces) {
    d.set(p.pos, at)
    d.set(p.quat, at + 3)
    if (p.shape === 'box') d.set(p.half, at + 7)
    else {
      d[at + 7] = -p.radius
      d[at + 8] = p.halfHeight
      d[at + 9] = 0
    }
    at += 10
  }
  return at
}

/** Closest piece hit in world coordinates, including channels through a compound cargo body. */
export function rayPieces(origin: Vec3, dir: Vec3, bodyPos: Vec3, bodyQuat: Quat, pieces: readonly CargoPiece[]): number | null {
  const d = geometry.data(13 + 10 * pieces.length)
  d.set(origin)
  d.set(dir, 3)
  d.set(bodyPos, 6)
  d.set(bodyQuat, 9)
  writePieces(d, 13, pieces)
  return distance(geometry.wasm.ray_pieces())
}

const kindPieces = new Map<string, readonly CargoPiece[] | null>()

/**
 * The pieces a beam meets on a body of a built-in kind at these half extents, as its collider has them
 * (sim/bodyFactory.ts buildPalletShape, buildToteShape), or null for a body that is the box it looks like.
 */
export function cargoKindPieces(kind: number, hx: number, hy: number, hz: number): readonly CargoPiece[] | null {
  if (kind !== CARGO_KIND_PALLET && kind !== CARGO_KIND_TOTE) return null
  const key = `${kind}:${hx}:${hy}:${hz}`
  let pieces = kindPieces.get(key)
  if (pieces !== undefined) return pieces
  const box = (x: number, y: number, z: number, half: Vec3): CargoPiece => ({ shape: 'box', pos: [x, y, z], quat: IDENTITY, half })
  if (kind === CARGO_KIND_PALLET) {
    const c = palletCollider(hx * 2, hz * 2, hy * 2)
    const out: CargoPiece[] = [box(0, hy - c.deckThickness / 2, 0, [hx, c.deckThickness / 2, hz])]
    for (const b of c.blocks) out.push(box(b.x, 0, b.z, [b.hx, hy, b.hz]))
    for (const r of c.runners) {
      out.push(r.along === 'z' ? box(r.at, -hy + r.thickness / 2, 0, [r.halfWidth, r.thickness / 2, hz]) : box(0, -hy + r.thickness / 2, r.at, [hx, r.thickness / 2, r.halfWidth]))
    }
    pieces = out
  } else {
    pieces = toteCollider(hx * 2, hy * 2, hz * 2).map((p) => box(p.center[0], p.center[1], p.center[2], [p.half[0], p.half[1], p.half[2]]))
  }
  if (kindPieces.size > 256) kindPieces.clear() // sizes a run uses are few; never let a sweep of sizes grow it
  kindPieces.set(key, pieces)
  return pieces
}

/**
 * Nearest cargo OBB a beam hits in a {@link BoxFrame} (index into the frame's arrays + entry distance),
 * or null when clear within `range`. Batch-evaluated in Rust (`engine/cargo-geometry/src/sensing.rs`).
 */
export function castBeamFrame(origin: Vec3, dir: Vec3, range: number, frame: BoxFrame): { index: number; distance: number } | null {
  if (frame.count === 0) return null
  const { positions: p, quats: q, halfExtents: h, kinds } = frame
  const x = origin[0] + dir[0] * range, y = origin[1] + dir[1] * range, z = origin[2] + dir[2] * range
  const x0 = Math.min(origin[0], x), y0 = Math.min(origin[1], y), z0 = Math.min(origin[2], z)
  const x1 = Math.max(origin[0], x), y1 = Math.max(origin[1], y), z1 = Math.max(origin[2], z)
  const indices: number[] = []
  const pieceLists: (readonly CargoPiece[] | null)[] = []
  let words = 6
  for (let i = 0; i < frame.count; i++) {
    const p3 = i * 3
    const r = (h[p3]! + h[p3 + 1]! + h[p3 + 2]!) * 1.000001
    if (p[p3]! < x0 - r || p[p3]! > x1 + r || p[p3 + 2]! < z0 - r || p[p3 + 2]! > z1 + r ||
        p[p3 + 1]! < y0 - r || p[p3 + 1]! > y1 + r) continue
    const pieces = cargoKindPieces(kinds[i]!, h[p3]!, h[p3 + 1]!, h[p3 + 2]!)
    indices.push(i)
    pieceLists.push(pieces)
    words += 12 + (pieces ? pieces.length * 10 : 0)
  }
  if (indices.length === 0) return null
  const d = geometry.data(words)
  d[0] = origin[0]; d[1] = origin[1]; d[2] = origin[2]
  d[3] = dir[0]; d[4] = dir[1]; d[5] = dir[2]
  let at = 6
  for (let k = 0; k < indices.length; k++) {
    const i = indices[k]!
    const p3 = i * 3
    const p4 = i * 4
    const pieces = pieceLists[k]!
    d[at] = p[p3]!; d[at + 1] = p[p3 + 1]!; d[at + 2] = p[p3 + 2]!
    d[at + 3] = q[p4]!; d[at + 4] = q[p4 + 1]!; d[at + 5] = q[p4 + 2]!; d[at + 6] = q[p4 + 3]!
    d[at + 7] = h[p3]!; d[at + 8] = h[p3 + 1]!; d[at + 9] = h[p3 + 2]!
    d[at + 10] = i
    d[at + 11] = pieces ? pieces.length : 0
    at += 12
    if (pieces) at = writePieces(d, at, pieces)
  }
  const hit = geometry.wasm.cast(range)
  return hit < 0 ? null : { index: hit, distance: d[0]! }
}

const differs = (a: Float32Array, b: Float32Array, at: number, n: number): boolean => {
  for (let k = at; k < at + n; k++) if (a[k] !== b[k]) return true
  return false
}

/**
 * The rows whose beam-visible state (pose, size, tint) differs between two cargo frames, or null when the row count
 * differs: rows then shift, so there is no row-for-row answer. A beam cast against `b` can only answer differently
 * from the same cast against `a` if it enters one of these rows in `a` or in `b`.
 */
export function changedCargoRows(a: BoxFrame, b: BoxFrame): number[] | null {
  if (a.count !== b.count) return null
  const rows: number[] = []
  for (let i = 0; i < a.count; i++) {
    const p3 = i * 3
    if (
      a.kinds[i] !== b.kinds[i] ||
      differs(a.positions, b.positions, p3, 3) ||
      differs(a.quats, b.quats, i * 4, 4) ||
      differs(a.halfExtents, b.halfExtents, p3, 3) ||
      differs(a.colors, b.colors, p3, 3)
    ) {
      rows.push(i)
    }
  }
  return rows
}

/** values per cast in a {@link castsCrossRows} list: origin xyz, unit dir xyz, range */
export const BEAM_CAST_STRIDE = 7

/**
 * Whether any of `casts` (a flat list, {@link BEAM_CAST_STRIDE} values per cast) enters one of `rows` of `frame` within
 * its range, evaluated in Rust (`engine/cargo-geometry/src/sensing.rs`).
 */
export function castsCrossRows(casts: readonly number[], frame: BoxFrame, rows: readonly number[]): boolean {
  const castCount = Math.floor(casts.length / BEAM_CAST_STRIDE)
  if (castCount === 0 || rows.length === 0) return false
  const castLen = castCount * BEAM_CAST_STRIDE
  const d = geometry.data(castLen + rows.length * 10)
  for (let c = 0; c < castLen; c++) d[c] = casts[c]!
  let at = castLen
  for (const i of rows) {
    const p3 = i * 3
    const p4 = i * 4
    d[at] = frame.positions[p3]!; d[at + 1] = frame.positions[p3 + 1]!; d[at + 2] = frame.positions[p3 + 2]!
    d[at + 3] = frame.quats[p4]!; d[at + 4] = frame.quats[p4 + 1]!; d[at + 5] = frame.quats[p4 + 2]!; d[at + 6] = frame.quats[p4 + 3]!
    d[at + 7] = frame.halfExtents[p3]!; d[at + 8] = frame.halfExtents[p3 + 1]!; d[at + 9] = frame.halfExtents[p3 + 2]!
    at += 10
  }
  return geometry.wasm.casts_cross_boxes(castCount, rows.length) !== 0
}
