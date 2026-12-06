// Carving (ctx.cut, cargo.carve): a cargo part that declares `cargo.carve` is drawn as stock, a heightfield over its
// collider box, and a cutting tool lowers that heightfield wherever its tip passes. The sim keeps a cut log per body
// (segments in the body's own frame), the frame carries it (BoxFrame.cuts) and the view replays it into a
// CarveField. Once a body's cuts settle, the sim rebuilds its collider from the same field (sim/carvedColliders.ts,
// core/carveCollider.ts), and the view draws it in its stock's own material (render/viewport/carveLook.ts).
//
// The body's frame is the cargo row's frame (the part's origin, core/cargoBody.ts). The stock is the bounds of the
// part's colliding links in that frame. A height is measured up from the stock's bottom face, so 0 is cut through.

import { cargoPieces, cargoPiecesBounds } from './cargoBody'
import type { CargoShapeRef } from './frame'
import { getPackage, registryRevision } from './parts/partRegistry'
import type { RigParams, Vec3 } from './rig/rigPose'

/** the cell size (m) a `cargo.carve` without one gets */
export const CARVE_DEFAULT_CELL = 0.0015
/** the smallest cell size `cargo.carve.cell` may name (m) */
export const CARVE_MIN_CELL = 0.0005
/** a field has at most this many cells; a finer cell over a big stock is coarsened to fit */
export const CARVE_MAX_CELLS = 160_000
/** numbers per segment in a cut log: p0 (x, y, z), p1 (x, y, z), radius, all body-local metres */
export const CUT_STRIDE = 7

/** One body's cuts: every segment the tools swept over it this run, in order. */
export interface FrameCut {
  /** the body's id in BoxFrame.ids */
  body: number
  /** this log's own id, unique in the run: a new log for the same body (after a rewind) is a fresh stock */
  log: number
  /** {@link CUT_STRIDE} numbers per segment. Append-only: a later frame's log is the same array, longer. */
  segs: readonly number[]
}

/** The stock a carvable body is drawn as: its box in the body's frame, and the cell size. */
export interface CarveStock {
  min: Vec3
  max: Vec3
  cell: number
}

const stockCache = new WeakMap<CargoShapeRef, { rev: number; stock: CarveStock | null }>()

/** The stock of the cargo shape `ref`, or null when its package does not declare `cargo.carve`. Cached per ref. */
export function carveStockOf(ref: CargoShapeRef): CarveStock | null {
  const rev = registryRevision()
  const hit = stockCache.get(ref)
  if (hit && hit.rev === rev) return hit.stock
  const stock = computeStock(ref)
  stockCache.set(ref, { rev, stock })
  return stock
}

function computeStock(ref: CargoShapeRef): CarveStock | null {
  const pkg = getPackage(ref.packageId)
  const carve = pkg?.cargo?.carve
  if (!pkg || !carve || pkg.geometry.kind !== 'rig') return null
  const params = ref.params as Record<string, unknown>
  const bounds = cargoPiecesBounds(cargoPieces(pkg.geometry, params as RigParams, params))
  if (!bounds) return null
  const c = carve.cell
  const cell = typeof c === 'number' && Number.isFinite(c) && c >= CARVE_MIN_CELL ? c : CARVE_DEFAULT_CELL
  return { min: [...bounds.min], max: [...bounds.max], cell }
}

/**
 * Whether a segment's swept circle reaches the stock: its plan footprint overlaps the box and its low end is below
 * the top. A cut log keeps only these.
 */
export function cutReaches(stock: CarveStock, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, r: number): boolean {
  if (Math.min(y0, y1) >= stock.max[1]) return false
  if (Math.max(x0, x1) + r <= stock.min[0] || Math.min(x0, x1) - r >= stock.max[0]) return false
  if (Math.max(z0, z1) + r <= stock.min[2] || Math.min(z0, z1) - r >= stock.max[2]) return false
  return true
}

/**
 * The drawn stock of one carvable body: a height per cell over the box's plan, from 0 (cut through) to the box's
 * full height. Cells are row-major, x fastest: cell (i, k) is `h[k * nx + i]`.
 */
export class CarveField {
  readonly nx: number
  readonly nz: number
  /** cell size along x and z (m): the stock's size over the cell count, so the cells tile it exactly */
  readonly cx: number
  readonly cz: number
  /** the stock's corner (min x, min z) and bottom (min y), body-local */
  readonly x0: number
  readonly z0: number
  readonly y0: number
  /** the stock's full height (m) */
  readonly top: number
  readonly h: Float32Array
  /**
   * Sub-cell outline data, so the view can place a wall where the tool's edge ran instead of on a cell edge.
   * `inside[c]`: how far the cell centre sits inside the tool's plan circle (r - distance, m) for the pass that set
   * its height (the largest such margin among passes at that height). `outside[c]`: for a cell left standing, how far
   * it sits outside the nearest pass that went deeper than it (r - distance, so negative), or -Infinity when no such
   * pass came within {@link OUTLINE_MARGIN_CELLS} cells.
   */
  readonly inside: Float32Array
  readonly outside: Float32Array

  constructor(readonly stock: CarveStock) {
    const w = stock.max[0] - stock.min[0]
    const d = stock.max[2] - stock.min[2]
    let cell = stock.cell
    if ((w / cell) * (d / cell) > CARVE_MAX_CELLS) cell = Math.sqrt((w * d) / CARVE_MAX_CELLS)
    this.nx = Math.max(1, Math.round(w / cell))
    this.nz = Math.max(1, Math.round(d / cell))
    this.cx = w / this.nx
    this.cz = d / this.nz
    this.x0 = stock.min[0]
    this.z0 = stock.min[2]
    this.y0 = stock.min[1]
    this.top = stock.max[1] - stock.min[1]
    this.h = new Float32Array(this.nx * this.nz).fill(this.top)
    this.inside = new Float32Array(this.nx * this.nz)
    this.outside = new Float32Array(this.nx * this.nz).fill(-Infinity)
  }

  /** back to fresh stock */
  reset(): void {
    this.h.fill(this.top)
    this.inside.fill(0)
    this.outside.fill(-Infinity)
  }

  /**
   * Stamp one segment of a cut log (`segs[o..o+6]`): a capsule of `radius` round the tip's path in plan, each cell
   * centre within it lowered to the tip's height at the nearest point of the path. Grows `rect` ([i0, k0, i1, k1],
   * inclusive) over the cells it lowered, and over the cells at its depth whose {@link inside} distance grew by more
   * than a small share of a cell. A reader redrawing the rect reaches {@link OUTLINE_MARGIN_CELLS} beyond it for the
   * {@link outside} distances. Returns whether any cell's height changed.
   */
  stamp(segs: ArrayLike<number>, o: number, rect: Int32Array): boolean {
    const ax = segs[o]!, ay = segs[o + 1]! - this.y0, az = segs[o + 2]!
    const bx = segs[o + 3]!, by = segs[o + 4]! - this.y0, bz = segs[o + 5]!
    const r = segs[o + 6]!
    if (!(r > 0)) return false
    const { nx, nz, cx, cz, x0, z0, h, inside, outside } = this
    // the cells just outside the circle are visited too, for their outline distance
    const reach = r + OUTLINE_MARGIN_CELLS * Math.max(cx, cz)
    const moved = OUTLINE_MOVE * Math.min(cx, cz)
    const i0 = Math.max(0, Math.floor((Math.min(ax, bx) - reach - x0) / cx))
    const i1 = Math.min(nx - 1, Math.floor((Math.max(ax, bx) + reach - x0) / cx))
    const k0 = Math.max(0, Math.floor((Math.min(az, bz) - reach - z0) / cz))
    const k1 = Math.min(nz - 1, Math.floor((Math.max(az, bz) + reach - z0) / cz))
    if (i0 > i1 || k0 > k1) return false
    const dx = bx - ax, dz = bz - az, dy = by - ay
    const len2 = dx * dx + dz * dz
    const r2 = r * r
    const reach2 = reach * reach
    let changed = false
    for (let k = k0; k <= k1; k++) {
      const pz = z0 + (k + 0.5) * cz
      const row = k * nx
      for (let i = i0; i <= i1; i++) {
        const px = x0 + (i + 0.5) * cx
        let t = len2 > 0 ? ((px - ax) * dx + (pz - az) * dz) / len2 : 0
        t = t < 0 ? 0 : t > 1 ? 1 : t
        const ex = ax + t * dx - px, ez = az + t * dz - pz
        const e2 = ex * ex + ez * ez
        if (e2 > reach2) continue
        const c = row + i
        // r - distance: positive inside the tool's circle
        const e = r - Math.sqrt(e2)
        if (e2 > r2) {
          // outside the circle: only its outline distance, and only against a pass deeper than the cell
          const yo = Math.max(0, ay + t * dy)
          // not marked touched: such a cell is within OUTLINE_MARGIN_CELLS of one this pass lowered or widened
          if (yo < h[c]! - 1e-7 && e > outside[c]!) outside[c] = e
          continue
        }
        // the lowest the tip gets while the cell is under the tool: a plunge (no plan travel) or a ramp reaches its
        // low end over this cell, not only the height at the nearest point of the path
        let y: number
        if (len2 <= 1e-12) y = Math.min(ay, by)
        else {
          const tn = ((px - ax) * dx + (pz - az) * dz) / len2
          const perp2 = Math.max(0, (px - ax - tn * dx) ** 2 + (pz - az - tn * dz) ** 2)
          const half = Math.sqrt(Math.max(0, r2 - perp2) / len2)
          const ta = Math.max(0, tn - half), tb = Math.min(1, tn + half)
          y = Math.min(ay + ta * dy, ay + tb * dy)
        }
        if (y < 0) y = 0
        if (y > h[c]! + 1e-7) continue
        if (y >= h[c]! - 1e-7) {
          // another pass at the cell's depth: its outline may widen
          if (e > inside[c]!) {
            if (e - inside[c]! > moved) grow(rect, i, k)
            inside[c] = e
          }
          continue
        }
        // a ramp lowers a cell by hair-widths pass after pass: that keeps the outline it had
        if (h[c]! - y > SAME_DEPTH || e > inside[c]!) inside[c] = e
        if (h[c]! - y > SAME_DEPTH) outside[c] = -Infinity
        h[c] = y
        changed = true
        grow(rect, i, k)
      }
    }
    return changed
  }

  /** Stamp segments `from..to` (segment indices) of a cut log; `rect` grows as in {@link stamp}. */
  stampLog(segs: ArrayLike<number>, from: number, to: number, rect: Int32Array): boolean {
    let changed = false
    for (let s = from; s < to; s++) if (this.stamp(segs, s * CUT_STRIDE, rect)) changed = true
    return changed
  }
}

/** cells beyond a tool's circle whose outline distance a stamp records */
export const OUTLINE_MARGIN_CELLS = 2
/** an outline distance that moves by less than this share of a cell does not mark its cell touched */
const OUTLINE_MOVE = 0.02
/** a cell lowered by less than this (m) keeps its outline distances */
const SAME_DEPTH = 2e-5

function grow(rect: Int32Array, i: number, k: number): void {
  if (i < rect[0]!) rect[0] = i
  if (k < rect[1]!) rect[1] = k
  if (i > rect[2]!) rect[2] = i
  if (k > rect[3]!) rect[3] = k
}

/** an empty touched rect for {@link CarveField.stamp} to grow */
export function emptyCarveRect(out: Int32Array = new Int32Array(4)): Int32Array {
  out[0] = 0x7fffffff
  out[1] = 0x7fffffff
  out[2] = -1
  out[3] = -1
  return out
}
