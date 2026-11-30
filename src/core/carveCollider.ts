// The collider of a carved body: the material its heightfield (core/carve.ts CarveField) still has, as a few boxes.
// The field is read on a coarse grid, each coarse cell standing at the median height of the fine cells under it, and
// runs of cells of about the same height are merged greedily into boxes that stand on the stock's bottom face, each
// shrunk to the tight bounds of the fine cells it covers. When that makes more boxes than the cap allows, the grid is
// coarsened and the merge runs again. The boxes are body-local, in the CargoPiece form the sim builds a cargo compound
// from (sim/bodyFactory.ts buildPartCargoShape).

import type { CargoPiece } from './cargoBody'
import type { CarveField } from './carve'

/** a carved collider has at most this many boxes: enough for a gear's disc and bore, cheap for the solver */
export const CARVE_COLLIDER_MAX_BOXES = 48
/** the first coarse grid has about this many cells along the field's longer side */
const START_CELLS = 32
/** a coarse cell is material when at least this share of its fine cells is */
const SOLID_SHARE = 0.4

/** the fields of a CarveField the decomposition reads */
export type CarveHeights = Pick<CarveField, 'nx' | 'nz' | 'cx' | 'cz' | 'x0' | 'z0' | 'y0' | 'top' | 'h'>

/**
 * The boxes of what is left of `f`, at most `maxBoxes`. A fine cell lower than a small share of the stock's height
 * counts as cut through. Two coarse cells merge when their heights differ by less than a sixteenth of the stock's
 * height, and the box takes the higher of them, so nothing standing on the part sinks into it. Empty when nothing is
 * left. When the cap cannot be met on any grid, or the coarse grid keeps no cell, the result is one box over the
 * tight bounds of the material.
 */
export function carveColliderBoxes(f: CarveHeights, maxBoxes = CARVE_COLLIDER_MAX_BOXES): CargoPiece[] {
  const gone = Math.min(0.0002, f.top * 0.05)
  const tol = f.top / 16
  let step = Math.max(1, Math.ceil(Math.max(f.nx, f.nz) / START_CELLS))
  for (;;) {
    const boxes = mergeAt(f, step, gone, tol, maxBoxes)
    // material too thin for any coarse cell to count still gets a collider
    if (boxes) return boxes.length > 0 ? boxes : wholeBox(f, gone)
    if (step >= Math.max(f.nx, f.nz)) return wholeBox(f, gone)
    step *= 2
  }
}

/** the greedy merge on a grid of `step` fine cells a side; null when it needs more than `maxBoxes` */
function mergeAt(f: CarveHeights, step: number, gone: number, tol: number, maxBoxes: number): CargoPiece[] | null {
  const gx = Math.ceil(f.nx / step)
  const gz = Math.ceil(f.nz / step)
  const height = coarseHeights(f, step, gx, gz, gone)
  const used = new Uint8Array(gx * gz)
  const out: CargoPiece[] = []
  for (let k = 0; k < gz; k++) {
    for (let i = 0; i < gx; i++) {
      const seed = height[k * gx + i]!
      if (seed <= 0 || used[k * gx + i]) continue
      let lo = seed, hi = seed
      // along x first, then whole rows of that span along z
      let i1 = i
      while (i1 + 1 < gx && fits(height, used, k * gx + i1 + 1, lo, hi, tol)) {
        i1++
        lo = Math.min(lo, height[k * gx + i1]!)
        hi = Math.max(hi, height[k * gx + i1]!)
      }
      let k1 = k
      for (;;) {
        if (k1 + 1 >= gz) break
        let rlo = lo, rhi = hi, ok = true
        for (let j = i; j <= i1 && ok; j++) {
          const c = (k1 + 1) * gx + j
          ok = fits(height, used, c, rlo, rhi, tol)
          if (ok) {
            rlo = Math.min(rlo, height[c]!)
            rhi = Math.max(rhi, height[c]!)
          }
        }
        if (!ok) break
        k1++
        lo = rlo
        hi = rhi
      }
      for (let kk = k; kk <= k1; kk++) used.fill(1, kk * gx + i, kk * gx + i1 + 1)
      if (out.length >= maxBoxes) return null
      const b = tightBox(f, gone, i * step, Math.min(f.nx, (i1 + 1) * step), k * step, Math.min(f.nz, (k1 + 1) * step), hi)
      if (b) out.push(b)
    }
  }
  return out
}

/** whether coarse cell `c` is free material that keeps the run's heights within `tol` */
function fits(height: Float32Array, used: Uint8Array, c: number, lo: number, hi: number, tol: number): boolean {
  const y = height[c]!
  return y > 0 && !used[c] && Math.max(hi, y) - Math.min(lo, y) <= tol
}

/** each coarse cell's height: the median of its fine cells that stand, or 0 when too few of them do */
function coarseHeights(f: CarveHeights, step: number, gx: number, gz: number, gone: number): Float32Array {
  const out = new Float32Array(gx * gz)
  const vals = new Float32Array(step * step)
  for (let ck = 0; ck < gz; ck++) {
    for (let ci = 0; ci < gx; ci++) {
      let n = 0, all = 0
      for (let k = ck * step; k < Math.min(f.nz, (ck + 1) * step); k++) {
        for (let i = ci * step; i < Math.min(f.nx, (ci + 1) * step); i++) {
          all++
          const y = f.h[k * f.nx + i]!
          if (y > gone) vals[n++] = y
        }
      }
      if (n === 0 || n < all * SOLID_SHARE) continue
      out[ck * gx + ci] = vals.subarray(0, n).sort()[n >> 1]!
    }
  }
  return out
}

/**
 * A box over the fine cells that stand in the span ia..ib x ka..kb (end exclusive), shrunk to their tight bounds,
 * from the stock's bottom up to `y`, or to the highest of them when `y` is not given. Null when none stands.
 */
function tightBox(f: CarveHeights, gone: number, ia: number, ib: number, ka: number, kb: number, y?: number): CargoPiece | null {
  let i0 = ib, i1 = -1, k0 = kb, k1 = -1, top = 0
  for (let k = ka; k < kb; k++) {
    for (let i = ia; i < ib; i++) {
      const h = f.h[k * f.nx + i]!
      if (h <= gone) continue
      if (i < i0) i0 = i
      if (i > i1) i1 = i
      if (k < k0) k0 = k
      if (k > k1) k1 = k
      if (h > top) top = h
    }
  }
  if (i1 < 0) return null
  const hy = y ?? top
  const xa = f.x0 + i0 * f.cx, xb = f.x0 + (i1 + 1) * f.cx
  const za = f.z0 + k0 * f.cz, zb = f.z0 + (k1 + 1) * f.cz
  return { shape: 'box', half: [(xb - xa) / 2, hy / 2, (zb - za) / 2], pos: [(xa + xb) / 2, f.y0 + hy / 2, (za + zb) / 2], quat: [0, 0, 0, 1] }
}

/** one box over every fine cell that stands, as high as the highest; empty when none does */
function wholeBox(f: CarveHeights, gone: number): CargoPiece[] {
  const b = tightBox(f, gone, 0, f.nx, 0, f.nz)
  return b ? [b] : []
}
