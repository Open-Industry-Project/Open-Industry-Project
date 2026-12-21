import { column, cross, dot, fromTRS, orientation } from '../../core/geometry/affine'
import { fabricTime } from '../scene/fabric'
import type { CaptureFrame } from './format'

interface PlaybackPort {
  update(rows: Uint32Array, poses: Float32Array): void
  materials(rows: Uint32Array, words: Uint32Array): void
  rollers(words: Uint32Array): void
  set_motion_time(seconds: number): void
}

function sampleAt(frames: CaptureFrame[], seconds: number) {
  let lo = 0, hi = frames.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (frames[mid]!.time <= seconds) lo = mid + 1
    else hi = mid
  }
  return Math.max(0, lo - 1)
}

function basis(pose: Float32Array, offset: number) {
  const m = Array.from(pose.subarray(offset, offset + 12))
  const x = column(m, 0), y = column(m, 1), z = column(m, 2)
  const handedness = Math.sign(dot(cross(x, y), z))
  return { rotation: orientation(m), scale: [handedness * Math.hypot(...x), Math.hypot(...y), Math.hypot(...z)] }
}

// The output starts as the complete left pose. Visibility and tint change only
// at sample boundaries. Cargo must never travel from a hidden spawn position.
function interpolate(out: Float32Array, o: number, next: Float32Array, n: number, t: number) {
  if (out[o + 19]! <= 0 || next[n + 19]! <= 0) return
  for (let j = 12; j < 15; j++) out[o + j] = out[o + j]! + (next[n + j]! - out[o + j]!) * t
  for (let j = 0; j < 12; j++) {
    if (out[o + j] === next[n + j]) continue
    // Blend along the shorter quaternion arc. Blending matrix elements
    // directly would shrink rotating parts and skew nonuniform scales.
    const a = basis(out, o), b = basis(next, n)
    if (a.scale[0]! * b.scale[0]! <= 0) return
    const sign = a.rotation.reduce((sum, v, k) => sum + v * b.rotation[k]!, 0) < 0 ? -1 : 1
    const q = a.rotation.map((v, k) => (1 - t) * v + t * sign * b.rotation[k]!)
    const length = Math.hypot(...q)
    const scale = a.scale.map((v, k) => v + (b.scale[k]! - v) * t)
    const matrix = fromTRS(undefined, q.map(v => v / length), scale)
    for (let k = 0; k < 12; k++) out[o + k] = matrix[k]!
    break
  }
}

/** Keep the last recorded values separate from the interpolated GPU poses.
 * The first frame restores all animated rows, including cargo that has left. */
export function createPlayback(frames: CaptureFrame[], count: number, port: PlaybackPort) {
  const poses = new Float32Array(count * 20)
  const materials = new Uint32Array(count * 4)
  const dirty = new Set<number>(), painted = new Set<number>()
  const rows = new Uint32Array(count)
  const output = new Float32Array(count * 20)
  const words = new Uint32Array(count * 4)
  let index = -1, lastTime = -1

  return (seconds: number) => {
    if (!frames.length || seconds === lastTime) return
    const at = sampleAt(frames, seconds)
    const left = frames[at]!, right = frames[at + 1]
    const t = right ? Math.max(0, (seconds - left.time) / (right.time - left.time)) : 0
    dirty.clear()
    painted.clear()
    let rollers: Uint32Array | undefined
    // Collapse skipped steps before crossing into Wasm. Most moving rows
    // keep the same material for the entire clip.
    for (let i = at < index ? 0 : index + 1; i <= at; i++) {
      const frame = frames[i]!
      if (frame.rollers.length) rollers = frame.rollers
      for (let j = 0; j < frame.rows.length; j++) {
        const row = frame.rows[j]!
        dirty.add(row)
        for (let k = 0; k < 20; k++) poses[row * 20 + k] = frame.poses[j * 20 + k]!
        for (let k = 0; k < 4; k++) {
          const value = frame.materials[j * 4 + k]!
          if (value !== materials[row * 4 + k]) {
            materials[row * 4 + k] = value
            painted.add(row)
          }
        }
      }
    }
    // A backward seek within this interval must undo the previous blend,
    // even for rows that last moved many samples before the left frame.
    if (right && (t > 0 || at === index)) for (const row of right.rows) dirty.add(row)
    if (dirty.size) {
      let n = 0
      for (const row of dirty) rows[n++] = row
      const changed = rows.subarray(0, n).sort()
      let j = 0
      for (let i = 0; i < n; i++) {
        const row = changed[i]!
        for (let k = 0; k < 20; k++) output[i * 20 + k] = poses[row * 20 + k]!
        if (right && t > 0 && right.rows[j] === row) {
          interpolate(output, i * 20, right.poses, j * 20, t)
          j++
        }
      }
      port.update(changed, output.subarray(0, n * 20))
    }
    if (painted.size) {
      let n = 0
      for (const row of painted) rows[n++] = row
      const changed = rows.subarray(0, n).sort()
      for (let i = 0; i < n; i++) {
        for (let k = 0; k < 4; k++) words[i * 4 + k] = materials[changed[i]! * 4 + k]!
      }
      port.materials(changed, words.subarray(0, n * 4))
    }
    if (rollers) port.rollers(rollers)
    port.set_motion_time(fabricTime(seconds))
    index = at
    lastTime = seconds
  }
}
