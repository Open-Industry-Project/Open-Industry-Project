import type { CarveField } from '../../core/carve'

/**
 * What the carved mesh needs beyond the heights, as plain numbers: a baked ambient occlusion per cell, and a plan
 * position and wall normal per cell corner that put the drawn outline of a cut where the tool's edge ran. Both update
 * over a touched rect only.
 */

/** cells the occlusion looks out over */
export const AO_RADIUS = 4
/** a rise (m) above a cell that shades it fully */
const AO_DEPTH = 0.003
/** the darkest a cell may get */
const AO_MIN = 0.32
/** cells closer in height than this (m) are one surface: the blur and the corner averages stay within it */
export const SAME_SURFACE = 0.0003

/** the weight of a neighbour at (di, dk): falls to zero past the radius */
const WEIGHTS = (() => {
  const n = 2 * AO_RADIUS + 1
  const w = new Float32Array(n * n)
  for (let dk = -AO_RADIUS; dk <= AO_RADIUS; dk++) {
    for (let di = -AO_RADIUS; di <= AO_RADIUS; di++) {
      const d = Math.hypot(di, dk)
      w[(dk + AO_RADIUS) * n + di + AO_RADIUS] = d === 0 ? 0 : Math.max(0, 1 - d / (AO_RADIUS + 1))
    }
  }
  return w
})()

/** the touched cell rect grown by `pad`, clamped to the field: [i0, k0, i1, k1] */
export function padRect(f: Pick<CarveField, 'nx' | 'nz'>, i0: number, k0: number, i1: number, k1: number, pad: number, out: Int32Array): Int32Array {
  out[0] = Math.max(0, i0 - pad)
  out[1] = Math.max(0, k0 - pad)
  out[2] = Math.min(f.nx - 1, i1 + pad)
  out[3] = Math.min(f.nz - 1, k1 + pad)
  return out
}

/**
 * Ambient occlusion per cell (1 open, AO_MIN buried): how far the cells round it rise above it, nearer ones weighing
 * more, both the highest rise (a floor beside a wall) and the mean (a cell down a narrow hole or slot). Blurred over
 * 3 x 3 within the cell's own surface, so a floor darkens smoothly toward its wall and a rim stays bright.
 */
export class CarveShade {
  readonly raw: Float32Array
  readonly ao: Float32Array
  private readonly r = new Int32Array(4)

  constructor(private readonly f: CarveField) {
    this.raw = new Float32Array(f.nx * f.nz).fill(1)
    this.ao = new Float32Array(f.nx * f.nz).fill(1)
    this.update(0, 0, f.nx - 1, f.nz - 1)
  }

  /** cells i0..i1 x k0..k1 changed height: recompute what that reaches (the rect grown by AO_RADIUS + 1) */
  update(i0: number, k0: number, i1: number, k1: number): void {
    const { nx, nz, h } = this.f
    const n = 2 * AO_RADIUS + 1
    const r = padRect(this.f, i0, k0, i1, k1, AO_RADIUS, this.r)
    for (let k = r[1]!; k <= r[3]!; k++) {
      for (let i = r[0]!; i <= r[2]!; i++) {
        const c = k * nx + i
        const hc = h[c]!
        let peak = 0, sum = 0, count = 0
        for (let dk = -AO_RADIUS; dk <= AO_RADIUS; dk++) {
          const kk = k + dk
          if (kk < 0 || kk >= nz) continue
          const wrow = (dk + AO_RADIUS) * n + AO_RADIUS
          const hrow = kk * nx
          for (let di = -AO_RADIUS; di <= AO_RADIUS; di++) {
            const ii = i + di
            if (ii < 0 || ii >= nx) continue
            const w = WEIGHTS[wrow + di]!
            if (w <= 0) continue
            count += w
            const rise = h[hrow + ii]! - hc
            if (rise <= 0) continue
            const wr = rise * w
            if (wr > peak) peak = wr
            sum += wr
          }
        }
        const mean = count > 0 ? sum / count : 0
        const occl = 0.4 * Math.min(1, peak / AO_DEPTH) + 0.35 * Math.min(1, mean / (AO_DEPTH * 0.4))
        this.raw[c] = Math.max(AO_MIN, 1 - occl)
      }
    }
    padRect(this.f, i0, k0, i1, k1, AO_RADIUS + 1, r)
    for (let k = r[1]!; k <= r[3]!; k++) {
      for (let i = r[0]!; i <= r[2]!; i++) {
        const c = k * nx + i
        const hc = h[c]!
        let sum = this.raw[c]! * 2, wsum = 2
        for (let dk = -1; dk <= 1; dk++) {
          const kk = k + dk
          if (kk < 0 || kk >= nz) continue
          for (let di = -1; di <= 1; di++) {
            const ii = i + di
            if ((di === 0 && dk === 0) || ii < 0 || ii >= nx) continue
            const o = kk * nx + ii
            if (Math.abs(h[o]! - hc) > SAME_SURFACE) continue
            sum += this.raw[o]!
            wsum += 1
          }
        }
        this.ao[c] = sum / wsum
      }
    }
  }

  /** the occlusion at corner (ci, ck), averaged over the cells round it on the surface at height `hc` (1 if none) */
  at(ci: number, ck: number, hc: number): number {
    const { nx, nz, h } = this.f
    let sum = 0, n = 0
    for (let kk = ck - 1; kk <= ck; kk++) {
      if (kk < 0 || kk >= nz) continue
      for (let ii = ci - 1; ii <= ci; ii++) {
        if (ii < 0 || ii >= nx) continue
        const c = kk * nx + ii
        if (Math.abs(h[c]! - hc) > SAME_SURFACE) continue
        sum += this.ao[c]!
        n++
      }
    }
    return n > 0 ? sum / n : 1
  }
}

/** the largest a corner moves off its grid point, in cells (keeps every quad the right way round) */
const CORNER_REACH = 0.49

/**
 * The plan position of every cell corner ((nx + 1) x (nz + 1), x fastest), moved off the grid onto the cut's outline,
 * and the horizontal normal of the wall through it.
 *
 * At a corner whose four cells stand at different heights they split into a high group and a low group at the
 * height half way between. Each cell gets a signed distance to the outline: a low cell how far it sits inside the
 * pass that cut it (CarveField.inside), a high cell how far it sits outside the nearest deeper pass
 * (CarveField.outside). Along each side of the square joining the four cell centres where the group changes, the
 * outline crosses where that distance goes through zero, and the corner moves to the mean of those crossings (2D
 * surface nets). A round cut so draws round to well under a cell, not as a staircase.
 */
export class CarveCorners {
  readonly x: Float32Array
  readonly z: Float32Array
  /** the wall normal at the corner (unit, toward the low side), or 0, 0 where no wall meets it */
  readonly wx: Float32Array
  readonly wz: Float32Array
  /** the height splitting the corner's high cells from its low ones, or -1 where no wall meets it */
  readonly mid: Float32Array

  constructor(private readonly f: CarveField) {
    const n = (f.nx + 1) * (f.nz + 1)
    this.x = new Float32Array(n)
    this.z = new Float32Array(n)
    this.wx = new Float32Array(n)
    this.wz = new Float32Array(n)
    this.mid = new Float32Array(n)
    this.update(0, 0, f.nx, f.nz)
  }

  /** recompute corners ci0..ci1 x ck0..ck1 (corner indices; clamped) */
  update(ci0: number, ck0: number, ci1: number, ck1: number): void {
    const { nx, nz } = this.f
    const a0 = Math.max(0, ci0), a1 = Math.min(nx, ci1)
    const b0 = Math.max(0, ck0), b1 = Math.min(nz, ck1)
    for (let ck = b0; ck <= b1; ck++) for (let ci = a0; ci <= a1; ci++) this.corner(ci, ck)
  }

  private corner(ci: number, ck: number): void {
    const f = this.f
    const { nx, nz, h, cx, cz } = f
    const q = ck * (nx + 1) + ci
    const gx = f.x0 + ci * cx, gz = f.z0 + ck * cz
    this.x[q] = gx
    this.z[q] = gz
    this.wx[q] = 0
    this.wz[q] = 0
    this.mid[q] = -1
    // the four cells round the corner: 0 (-x, -z), 1 (+x, -z), 2 (+x, +z), 3 (-x, +z), in order round the square
    let hi = -Infinity, lo = Infinity
    for (let s = 0; s < 4; s++) {
      const ii = ci - 1 + (s === 1 || s === 2 ? 1 : 0), kk = ck - 1 + (s >= 2 ? 1 : 0)
      if (ii < 0 || ii >= nx || kk < 0 || kk >= nz) {
        cell[s] = -1
        continue
      }
      const c = kk * nx + ii
      cell[s] = c
      const hc = h[c]!
      if (hc > hi) hi = hc
      if (hc < lo) lo = hc
    }
    if (!(hi - lo > 1e-7)) return
    const mid = (hi + lo) / 2
    this.mid[q] = mid
    const cell0 = Math.min(cx, cz)
    let nxs = 0, nzs = 0
    for (let s = 0; s < 4; s++) {
      const c = cell[s]!
      if (c < 0) continue
      const ox = (s === 1 || s === 2 ? 0.5 : -0.5) * cx, oz = (s >= 2 ? 0.5 : -0.5) * cz
      offX[s] = ox
      offZ[s] = oz
      if (h[c]! <= mid) {
        const e = f.inside[c]!
        val[s] = e > 0 ? Math.min(1.5 * cell0, Math.max(0.02 * cell0, e)) : 0.5 * cell0
        nxs += ox
        nzs += oz
      } else {
        const e = f.outside[c]!
        val[s] = Number.isFinite(e) && e < 0 ? Math.max(-1.5 * cell0, Math.min(-0.02 * cell0, e)) : -0.5 * cell0
        nxs -= ox
        nzs -= oz
      }
    }
    let sx = 0, sz = 0, n = 0
    for (let s = 0; s < 4; s++) {
      const t = (s + 1) % 4
      const a = cell[s]!, b = cell[t]!
      if (a < 0 || b < 0) continue
      const va = val[s]!, vb = val[t]!
      if ((va > 0) === (vb > 0)) continue
      const u = va / (va - vb)
      sx += offX[s]! + (offX[t]! - offX[s]!) * u
      sz += offZ[s]! + (offZ[t]! - offZ[s]!) * u
      n++
    }
    if (n > 0) {
      let dx = sx / n, dz = sz / n
      dx = Math.max(-CORNER_REACH * cx, Math.min(CORNER_REACH * cx, dx))
      dz = Math.max(-CORNER_REACH * cz, Math.min(CORNER_REACH * cz, dz))
      // a corner on the stock's edge slides along it only
      if (ci > 0 && ci < nx) this.x[q] = gx + dx
      if (ck > 0 && ck < nz) this.z[q] = gz + dz
    }
    // The wall normal is the gradient of the signed distance over the four cells (it grows toward the low side).
    // The high/low split alone gives only eight directions, which shades a round wall in vertical stripes.
    let ux = nxs, uz = nzs
    if (cell[0]! >= 0 && cell[1]! >= 0 && cell[2]! >= 0 && cell[3]! >= 0) {
      const ex = (val[1]! + val[2]! - val[0]! - val[3]!) / cx
      const ez = (val[2]! + val[3]! - val[0]! - val[1]!) / cz
      if (ex * nxs + ez * nzs > 0) {
        ux = ex
        uz = ez
      }
    }
    const len = Math.hypot(ux, uz)
    if (len > 1e-9) {
      this.wx[q] = ux / len
      this.wz[q] = uz / len
    }
  }
}

// scratch for CarveCorners.corner (one corner at a time)
const cell = new Int32Array(4)
const val = new Float32Array(4)
const offX = new Float32Array(4)
const offZ = new Float32Array(4)
