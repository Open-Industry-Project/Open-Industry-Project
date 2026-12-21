import type { WallSide } from '../parts/wallAutoHide'

/** Absolute instance values for rows changed since the previous sample. The first
 * sample resets every animated row, so a seek can restart without reloading meshes. */
export interface CaptureFrame {
  time: number
  rows: Uint32Array
  poses: Float32Array
  materials: Uint32Array
  rollers: Uint32Array
}

export interface SceneCapture {
  opening: Uint8Array
  geometry: Uint8Array
  pages: Uint32Array
  textures: { size: number; layer: number; data: Uint8Array }[]
  partIds: (string | null)[]
  bounds: { min: [number, number, number]; max: [number, number, number] }
  frames: CaptureFrame[]
  warehouse?: {
    local: number[]
    hx: number
    hz: number
    eave: number
    sections: { side: WallSide | 'roof'; rows: Uint32Array; visible: Float32Array; hidden: Float32Array }[]
  }
}
