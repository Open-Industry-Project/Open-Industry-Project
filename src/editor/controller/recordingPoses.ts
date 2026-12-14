import type { BoxFrame } from '../../core/frame'

export interface RecordedPoses {
  rows: Uint32Array
  values: Float32Array
}

/** All seven columns share a buffer. Leaving even one in the patch clones the entire frame. */
export function packPoses(frame: BoxFrame, rows: Uint32Array, patch: Partial<BoxFrame>): RecordedPoses {
  delete patch.ids
  delete patch.positions
  delete patch.quats
  delete patch.halfExtents
  delete patch.colors
  delete patch.kinds
  delete patch.caps
  const values = new Float32Array(rows.length * 7)
  for (let j = 0; j < rows.length; j++) {
    const i = rows[j]!
    for (let k = 0; k < 3; k++) values[j * 7 + k] = frame.positions[i * 3 + k]!
    for (let k = 0; k < 4; k++) values[j * 7 + 3 + k] = frame.quats[i * 4 + k]!
  }
  return { rows, values }
}

/** The recording worker owns this copy and advances it in message order. */
export function applyPoses(frame: BoxFrame, { rows, values }: RecordedPoses): void {
  for (let j = 0; j < rows.length; j++) {
    const i = rows[j]!
    for (let k = 0; k < 3; k++) frame.positions[i * 3 + k] = values[j * 7 + k]!
    for (let k = 0; k < 4; k++) frame.quats[i * 4 + k] = values[j * 7 + 3 + k]!
  }
}
