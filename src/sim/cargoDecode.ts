import type { BoxFrame } from '../core/frame'

type Layout = Required<Pick<BoxFrame, 'ids' | 'halfExtents' | 'colors' | 'kinds' | 'caps'>>
type Poses = Pick<BoxFrame, 'positions' | 'quats'>
export type CargoColumns = (Layout & Poses & { shared?: false }) | { shared: true; layout?: Layout; poses?: Partial<Poses> }

export class CargoWireDecoder {
  private layout?: Layout
  private poses?: Poses

  accept(msg: CargoColumns): Layout & Poses {
    if (!msg.shared) {
      this.layout = this.poses = undefined
      return msg
    }
    if (msg.layout) this.layout = msg.layout
    if (msg.poses) {
      const positions = msg.poses.positions ?? this.poses?.positions
      const quats = msg.poses.quats ?? this.poses?.quats
      if (!positions || !quats) throw new Error('Missing shared cargo poses')
      this.poses = { positions, quats }
    }
    if (!this.layout || !this.poses) throw new Error('Missing shared cargo columns')
    return { ...this.layout, ...this.poses }
  }
}
