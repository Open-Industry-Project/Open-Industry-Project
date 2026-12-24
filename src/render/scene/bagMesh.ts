import { BAG_CELLS, BAG_SHEETS, PARCEL_VERTICES } from '../../core/parcelMesh'
import type { Vec3 } from '../../core/rig/rigPose'
import { VERTEX_WORDS, type Mesh } from './mesh'

/** Where each part of the bag sits in the Polybag textures, as [u, v, width, height]. The texture script
 *  (scripts/build-polybag-textures.mjs) draws the same layout. */
export const BAG_ATLAS = {
  front: [0, 0, 0.62, 0.5],
  back: [0, 0.5, 0.62, 0.5],
  label: [0.64, 0, 0.36, 0.54],
} as const
/** The share of a sheet's texture on each side that shows the sealed seam. */
export const BAG_SEAM_UV = 0.03
/** Keep the filter off the neighbouring part of the texture. */
const INSET = 2 / 512
const SEAM = 0.012
const LABEL = [0.1, 0.15] as const

// The drawn sheet has two cells for each of the solver's, and one more on each side for the seam.
const CELLS = 2 * BAG_CELLS
const POINTS = CELLS + 1
const SIDE = CELLS + 3
const SHEET = SIDE * SIDE

// A smooth curve through the solver's points: even rows copy one, odd rows lie between two.
const STENCIL = Array.from({ length: CELLS / 2 }, (_, k) =>
  k === 0 ? [0, 1, 2, 2, 3 / 8, 3 / 4, -1 / 8, 0]
    : k === BAG_CELLS - 1 ? [k + 1, k, k - 1, k - 1, 3 / 8, 3 / 4, -1 / 8, 0]
      : [k - 1, k, k + 1, k + 2, -1 / 16, 9 / 16, 9 / 16, -1 / 16])

interface Label { a: number; b: number; rows: number; columns: number }

/** The label covers whole cells, so it bends with the film and never cuts through it. */
function labelOf([length, , width]: Vec3): Label {
  const cells = (want: number, size: number) => Math.max(2, Math.min(10, Math.round(want / size * CELLS)))
  const rows = cells(LABEL[0], length), columns = cells(LABEL[1], width)
  // The flap covers the far end, so the label sits toward the near one.
  return { a: Math.max(2, Math.round((0.8 * CELLS - rows) / 2)) + 1, b: Math.round((CELLS - columns) / 2) + 1, rows, columns }
}

function indicesOf({ a, b, rows, columns }: Label) {
  const out: number[] = []
  const quad = (p: number, side: number, down: boolean) => {
    const [i, j, k, l] = [p, p + 1, p + side + 1, p + side]
    out.push(...(down ? [i, k, j, i, l, k] : [i, j, k, i, k, l]))
  }
  for (const down of [false, true]) {
    for (let i = 0; i < SIDE - 1; i++) for (let j = 0; j < SIDE - 1; j++) {
      if (!down && i >= a && i < a + rows && j >= b && j < b + columns) continue
      quad((down ? SHEET : 0) + i * SIDE + j, SIDE, down)
    }
  }
  for (let i = 0; i < rows; i++) for (let j = 0; j < columns; j++) quad(2 * SHEET + i * (columns + 1) + j, columns + 1, false)
  return Uint32Array.from(out)
}

const topology = new Map<string, Uint32Array>()

const channel = (v: number) => Math.round(255 * Math.min(1, Math.max(0, v)))

/** A polybag as it looks: a smooth sheet on each side, joined in a flat seam that stands out all round, with a
 *  shipping label. The solver's points carry it, in the order of core/parcelMesh.ts. */
export class BagMesh implements Mesh {
  readonly vertices: Float32Array
  readonly indices: Uint32Array
  readonly min: Vec3 = [0, 0, 0]
  readonly max: Vec3 = [0, 0, 0]
  readonly sphere: [number, number, number, number] = [0, 0, 0, 0]
  private readonly points = new Float32Array(PARCEL_VERTICES * 3).fill(NaN)
  private readonly label: Label
  private readonly seam: number

  /** `film` is the linear colour of the bag. The label keeps its own. */
  constructor(points: Float32Array, size: Vec3, film: Vec3) {
    const label = this.label = labelOf(size)
    this.seam = Math.min(SEAM, 0.05 * Math.min(size[0], size[2]))
    const key = [label.a, label.b, label.rows, label.columns].join()
    let indices = topology.get(key)
    if (!indices) topology.set(key, indices = indicesOf(label))
    this.indices = indices
    this.vertices = new Float32Array((2 * SHEET + (label.rows + 1) * (label.columns + 1)) * VERTEX_WORDS)
    this.paint(film)
    this.update(points)
  }

  private paint(film: Vec3) {
    const words = new Uint32Array(this.vertices.buffer)
    const tint = (0xff000000 | channel(film[2]) << 16 | channel(film[1]) << 8 | channel(film[0])) >>> 0
    let row = 0
    const put = ([u, v, w, h]: readonly number[], s: number, t: number, color: number) => {
      this.vertices[row + 6] = u! + INSET + s * (w! - 2 * INSET)
      this.vertices[row + 7] = v! + INSET + t * (h! - 2 * INSET)
      words[row + 10] = color
      row += VERTEX_WORDS
    }
    const along = (i: number) => i === 0 ? 0 : i === SIDE - 1 ? 1 : BAG_SEAM_UV + (1 - 2 * BAG_SEAM_UV) * (i - 1) / CELLS
    for (const part of [BAG_ATLAS.front, BAG_ATLAS.back])
      for (let i = 0; i < SIDE; i++) for (let j = 0; j < SIDE; j++) put(part, along(i), along(j), tint)
    const { rows, columns } = this.label
    // The label reads from the near end of the bag, with its long side across it.
    for (let i = 0; i <= rows; i++) for (let j = 0; j <= columns; j++) put(BAG_ATLAS.label, i / rows, j / columns, 0xffffffff)
  }

  /** Follow the solver. Answers whether the bag moved. */
  update(points: Float32Array): boolean {
    if (points.length !== this.points.length) throw Error('Changed parcel vertex count')
    let moved = false
    for (let i = 0; i < points.length; i++) {
      if (!Number.isFinite(points[i])) throw Error('Non-finite parcel positions')
      if (points[i] !== this.points[i]) moved = true
    }
    if (!moved) return false
    this.points.set(points)
    this.sheets()
    this.stitch()
    this.shade()
    this.bound()
    return true
  }

  /** Lay a smooth surface through the points of each sheet. */
  private sheets() {
    const v = this.vertices, p = this.points
    const at = (side: number, i: number, j: number) => (side * SHEET + (i + 1) * SIDE + j + 1) * VERTEX_WORDS
    for (let side = 0; side < 2; side++) {
      for (let i = 0; i <= BAG_CELLS; i++) for (let j = 0; j <= BAG_CELLS; j++) {
        const from = BAG_SHEETS[i]![j]![side as 0 | 1] * 3, to = at(side, 2 * i, 2 * j)
        v[to] = p[from]!
        v[to + 1] = p[from + 1]!
        v[to + 2] = p[from + 2]!
      }
      for (let i = 0; i < POINTS; i += 2) for (let k = 0; k < BAG_CELLS; k++) {
        const s = STENCIL[k]!
        this.blend(at(side, i, 2 * k + 1), s, at(side, i, 2 * s[0]!), at(side, i, 2 * s[1]!), at(side, i, 2 * s[2]!), at(side, i, 2 * s[3]!))
      }
      for (let k = 0; k < BAG_CELLS; k++) for (let j = 0; j < POINTS; j++) {
        const s = STENCIL[k]!
        this.blend(at(side, 2 * k + 1, j), s, at(side, 2 * s[0]!, j), at(side, 2 * s[1]!, j), at(side, 2 * s[2]!, j), at(side, 2 * s[3]!, j))
      }
    }
  }

  private blend(to: number, s: readonly number[], a: number, b: number, c: number, d: number) {
    const v = this.vertices
    for (let k = 0; k < 3; k++) v[to + k] = s[4]! * v[a + k]! + s[5]! * v[b + k]! + s[6]! * v[c + k]! + s[7]! * v[d + k]!
  }

  /** Run the seam out from the rim, in the direction the two sheets meet in. */
  private stitch() {
    const v = this.vertices, last = SIDE - 1
    const row = (i: number, j: number) => (i * SIDE + j) * VERTEX_WORDS
    const lower = SHEET * VERTEX_WORDS
    const extend = (edge: number, inner: number, out: number, from = edge) => {
      let n = 0
      const d = this.step
      for (let k = 0; k < 3; k++) {
        d[k] = v[edge + k]! - (v[inner + k]! + v[lower + inner + k]!) / 2
        n += d[k]! * d[k]!
      }
      n = n > 0 ? this.seam / Math.sqrt(n) : 0
      for (let k = 0; k < 3; k++) v[out + k] = v[lower + out + k] = v[from + k]! + n * d[k]!
    }
    for (let t = 1; t < last; t++) {
      extend(row(1, t), row(2, t), row(0, t))
      extend(row(last - 1, t), row(last - 2, t), row(last, t))
      extend(row(t, 1), row(t, 2), row(t, 0))
      extend(row(t, last - 1), row(t, last - 2), row(t, last))
    }
    for (const i of [0, last]) for (const j of [0, last]) {
      const a = i ? last - 1 : 1, b = j ? last - 1 : 1
      extend(row(a, b), row(a, j ? b - 1 : b + 1), row(i, j), row(i, b))
    }
  }
  private readonly step: Vec3 = [0, 0, 0]

  private shade() {
    const v = this.vertices, W = VERTEX_WORDS
    for (let side = 0; side < 2; side++) {
      const start = side * SHEET, sign = side ? -1 : 1
      for (let i = 0; i < SIDE; i++) for (let j = 0; j < SIDE; j++) {
        const n = start + i * SIDE + j, o = n * W
        const a = (i ? n - SIDE : n) * W, b = (i < SIDE - 1 ? n + SIDE : n) * W
        const c = (j ? n - 1 : n) * W, d = (j < SIDE - 1 ? n + 1 : n) * W
        const x = v[b]! - v[a]!, y = v[b + 1]! - v[a + 1]!, z = v[b + 2]! - v[a + 2]!
        const r = v[d]! - v[c]!, s = v[d + 1]! - v[c + 1]!, t = v[d + 2]! - v[c + 2]!
        const nx = s * z - t * y, ny = t * x - r * z, nz = r * y - s * x
        const l = Math.sqrt(nx * nx + ny * ny + nz * nz)
        const m = l > 0 ? sign / l : 0
        v[o + 3] = nx * m
        v[o + 4] = ny * m
        v[o + 5] = nz * m
      }
    }
    const { a, b, rows, columns } = this.label
    let to = 2 * SHEET * W
    for (let i = 0; i <= rows; i++) for (let j = 0; j <= columns; j++, to += W) {
      const from = ((a + i) * SIDE + b + j) * W
      for (let k = 0; k < 6; k++) v[to + k] = v[from + k]!
    }
  }

  private bound() {
    const v = this.vertices, { min, max, sphere } = this
    min.fill(Infinity)
    max.fill(-Infinity)
    for (let i = 0; i < v.length; i += VERTEX_WORDS) for (let k = 0; k < 3; k++) {
      const x = v[i + k]!
      if (x < min[k]!) min[k] = x
      if (x > max[k]!) max[k] = x
    }
    for (let k = 0; k < 3; k++) sphere[k] = (min[k]! + max[k]!) / 2
    let far = 0
    for (let i = 0; i < v.length; i += VERTEX_WORDS) {
      const x = v[i]! - sphere[0], y = v[i + 1]! - sphere[1], z = v[i + 2]! - sphere[2]
      far = Math.max(far, x * x + y * y + z * z)
    }
    sphere[3] = Math.sqrt(far)
  }
}
