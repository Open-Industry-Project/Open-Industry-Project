import type { BoxFrame } from '../core/frame'
import type { CargoColumns } from './cargoDecode'

export { CargoWireDecoder, type CargoColumns } from './cargoDecode'

/** Shared blocks are immutable. Identity changes even on a same-size replacement. */
export class CargoWireEncoder {
  private layout?: ArrayBufferLike
  private positions?: ArrayBufferLike
  private rotations?: ArrayBufferLike

  reset(): void {
    this.layout = this.positions = this.rotations = undefined
  }

  encode(f: BoxFrame, shared: boolean): CargoColumns {
    const { ids, halfExtents, colors, kinds, positions, quats } = f
    const caps = f.caps!
    if (!shared) {
      this.reset()
      return { ids, halfExtents, colors, kinds, caps, positions, quats }
    }
    const layout = this.layout === ids.buffer ? undefined : { ids, halfExtents, colors, kinds, caps }
    const moved = this.positions !== positions.buffer
    const rotated = this.rotations !== quats.buffer
    const poses = moved && rotated ? { positions, quats } : moved ? { positions } : rotated ? { quats } : undefined
    this.rotations = quats.buffer
    this.layout = ids.buffer
    this.positions = positions.buffer
    return { shared: true, layout, poses }
  }
}
