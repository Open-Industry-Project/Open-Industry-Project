import { meshShape } from '../../core/geometry/drawKernel'
import { emptyBox, growBox, type Box3Like } from '../../core/glbBox'

const TRANSFORMED_BOUNDS = 20
const WORDS = 16 + 3 + 3 // column-major matrix, local min and max

/** Collect a selection in bounded batches. Reading a deformed mesh can itself
 * call the drawing kernel, so keep staged rows outside its borrowed workspace. */
export class TransformedBounds {
  private readonly box = emptyBox()
  private readonly rows = new Float64Array(64 * WORDS)
  private used = 0

  point(p: readonly number[]) {
    growBox(this.box, p)
  }

  add(model: readonly number[], local: Box3Like) {
    const { rows, used } = this
    rows.set(model, used)
    rows.set(local.min, used + 16)
    rows.set(local.max, used + 19)
    this.used += WORDS
    if (this.used === rows.length) this.flush()
  }

  private flush() {
    const result = meshShape(TRANSFORMED_BOUNDS, this.used === this.rows.length ? this.rows : this.rows.subarray(0, this.used))
    if (result.length !== 7 || result[0] !== 0) throw Error('Invalid transformed mesh bounds')
    const { min, max } = this.box
    for (let i = 0; i < 3; i++) {
      min[i] = Math.min(min[i]!, result[1 + i]!)
      max[i] = Math.max(max[i]!, result[4 + i]!)
    }
    this.used = 0
  }

  finish(): Box3Like {
    if (this.used) this.flush()
    return this.box
  }
}
