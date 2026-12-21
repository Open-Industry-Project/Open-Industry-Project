import type { BoxFrame } from './frame'

/** Changed cargo rows in ascending order, valid until the next pose snapshot.
 *  A reader that missed a snapshot must visit every row. */
export interface CargoChanges {
  readonly revision: number
  readonly rows: Uint32Array
  readonly length: number
  readonly full: boolean
}

/** Collect rows between two samples. A missing list means a full refresh, including
 *  on the first sample. The output is sorted so batch slots and recording order agree. */
export class PendingRows {
  private bits = new Uint32Array(0)
  private count = 0
  private size = 0
  private full = true

  private staged?: Uint32Array
  private scratch = new Uint32Array(0)

  /** A single sorted delta needs no merge. Native rows must be copied before
   * the next physics snapshot. Published rows are already immutable. */
  addSnapshot(changes: CargoChanges): void {
    if (changes.full) return this.add(undefined)
    if (this.full || !changes.length) return
    const { rows, length } = changes
    if (this.staged || this.size) return this.add(rows, length)
    if (this.scratch.length < length) this.scratch = new Uint32Array(length)
    this.scratch.set(rows.subarray(0, length))
    this.addPublished(this.scratch.subarray(0, length))
  }

  /** Retain only immutable, sorted rows from a published frame. */
  addPublished(rows: Uint32Array | undefined): void {
    if (!rows || rows.length > this.count / 2 || (rows.length && rows[rows.length - 1]! >= this.count)) {
      this.full = true
      this.staged = undefined
    } else if (!this.full && rows.length) {
      if (this.staged || this.size) this.add(rows, rows.length)
      else this.staged = rows
    }
  }

  add(rows: Uint32Array | undefined, length = rows?.length ?? 0): void {
    if (!rows) return this.addPublished(undefined)
    if (this.full) return
    if (this.staged) {
      this.collect(this.staged, this.staged.length)
      this.staged = undefined
    }
    this.collect(rows, length)
  }

  private collect(rows: Uint32Array, length: number): void {
    const bits = this.bits
    for (let j = 0; j < length; j++) {
      const i = rows[j]!
      const word = i >>> 5
      const mask = 1 << (i & 31)
      if (i >= this.count) {
        this.full = true
        return
      }
      if (!(bits[word]! & mask)) {
        bits[word] = bits[word]! | mask
        this.size++
      }
    }
  }

  take(count: number, shared = false): Uint32Array | undefined {
    const staged = this.staged
    this.staged = undefined
    if (staged && count === this.count) {
      if (!shared) return staged.buffer === this.scratch.buffer ? staged.slice() : staged
      const rows = new Uint32Array(new SharedArrayBuffer(staged.byteLength))
      rows.set(staged)
      return rows
    }
    const words = Math.ceil(count / 32)
    let rows: Uint32Array | undefined
    if (!this.full && count === this.count && this.size <= count / 2) {
      rows = shared && this.size ? new Uint32Array(new SharedArrayBuffer(this.size * 4)) : new Uint32Array(this.size)
      let at = 0
      for (let w = 0; w < words; w++) {
        let bits = this.bits[w]!
        while (bits) {
          rows[at++] = w * 32 + 31 - Math.clz32(bits & -bits)
          bits &= bits - 1
        }
      }
    }
    if (this.bits.length < words) this.bits = new Uint32Array(words)
    else if (this.size) this.bits.fill(0)
    this.size = 0
    this.count = count
    this.full = false
    return rows
  }
}

// Only the original frame has this hint. Copies, interpolations and replay frames
// may have different poses. Tokens link adjacent frames without retaining the frames.
interface PoseDelta {
  from: object
  rows: Uint32Array | undefined
}

/** A worker decoder keeps unchanged records by identity. Patches only describe
 * the immediately preceding publication. Snapshots and replay can skip frames. */
type PartPatches = Partial<Record<keyof BoxFrame, { set?: Record<string, unknown>; drop?: readonly string[] }>>
/** Resolved link poses for machines whose joint commands changed in this publication.
 * Each run starts with a word count followed by world positions and orientations. */
export interface RigColumns {
  readonly offsets: Record<string, number>
  readonly poses: Float64Array
}

/** World pose ranges by part, counted in complete position and quaternion pairs. */
export type NativeLinks = Readonly<Record<string, readonly [number, number]>>
export type NativeBeams = readonly (readonly [part: string, name: string])[]

interface Publication extends Pick<BoxFrame, 'ids' | 'positions' | 'quats'> {
  id: number
  current: boolean
  live?: { id: number; links: NativeLinks; beams?: NativeBeams; stream?: number }
}

const links = new WeakMap<BoxFrame, {
  to: object; delta: PoseDelta; previous?: PoseDelta; patches?: PartPatches; rigs?: RigColumns; publication?: Publication
}>()

/** A copied, replaced or retained frame must supply its own poses, even if its IDs match. */
function currentPublication(frame: BoxFrame) {
  const p = links.get(frame)?.publication
  if (p?.current && p.ids === frame.ids && p.positions === frame.positions && p.quats === frame.quats &&
      p.ids.length === frame.count && p.positions.length === 3 * frame.count && p.quats.length === 4 * frame.count) return p
}

export function nativePublicationOf(frame: BoxFrame) { return currentPublication(frame)?.id }

/** Only a running, original frame may follow newer publications with the same row order. */
export function nativeLiveOf(frame: BoxFrame) { return currentPublication(frame)?.live }

export function partPatchesSince(before: BoxFrame, frame: BoxFrame) {
  const next = links.get(frame)
  if (next && next.delta.from === links.get(before)?.to) return next.patches
}

export function rigColumns(frame: BoxFrame) { return links.get(frame)?.rigs }

export class PoseStream {
  private token = {}
  private previous?: PoseDelta
  private publication?: Publication

  releasePublication() {
    if (this.publication) {
      this.publication.current = false
      this.publication.live = undefined
    }
    this.publication = undefined
  }

  publish(frame: BoxFrame, rows?: Uint32Array, patches?: PartPatches, rigs?: RigColumns, publication?: number,
    nativeLinks?: NativeLinks, nativeBeams?: NativeBeams, stream?: number): void {
    const delta = { from: this.token, rows }
    this.token = {}
    if (this.publication) this.releasePublication()
    if (publication && (publication >>> 0) === publication) {
      this.publication = { id: publication, current: true, ids: frame.ids, positions: frame.positions, quats: frame.quats }
      if (nativeLinks) this.publication.live = { id: publication, links: nativeLinks, beams: nativeBeams, stream }
    }
    links.set(frame, { to: this.token, delta, previous: this.previous, patches, rigs, publication: this.publication })
    this.previous = delta
  }
}

// A view can miss one publication while the recorder reads both. Keep only
// the preceding delta so neither consumer needs to retain old frame buffers.
function mergeRows(a: Uint32Array, b: Uint32Array): Uint32Array {
  if (!a.length) return b
  if (!b.length) return a
  const rows = new Uint32Array(a.length + b.length)
  let i = 0, j = 0, n = 0
  while (i < a.length || j < b.length) {
    const x = a[i] ?? Infinity, y = b[j] ?? Infinity
    rows[n++] = Math.min(x, y)
    if (x <= y) i++
    if (y <= x) j++
  }
  return rows.subarray(0, n)
}

export class PoseCursor {
  private token?: object

  read(frame: BoxFrame): Uint32Array | undefined {
    const link = links.get(frame)
    const from = this.token
    this.token = link?.to
    if (!link?.delta.rows) return undefined
    if (link.delta.from === from) return link.delta.rows
    if (link.previous?.rows && link.previous.from === from) return mergeRows(link.previous.rows, link.delta.rows)
    return undefined
  }
}
