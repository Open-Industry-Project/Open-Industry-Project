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

  add(rows: Uint32Array | undefined, length = rows?.length ?? 0): void {
    if (!rows) this.full = true
    if (this.full || !rows) return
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

  take(count: number): Uint32Array | undefined {
    const words = Math.ceil(count / 32)
    let rows: Uint32Array | undefined
    if (!this.full && count === this.count && this.size <= count / 2) {
      rows = new Uint32Array(this.size)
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

const links = new WeakMap<BoxFrame, { to: object; delta: PoseDelta; previous?: PoseDelta }>()

export class PoseStream {
  private token = {}
  private previous?: PoseDelta

  publish(frame: BoxFrame, rows?: Uint32Array): void {
    const delta = { from: this.token, rows }
    this.token = {}
    links.set(frame, { to: this.token, delta, previous: this.previous })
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
