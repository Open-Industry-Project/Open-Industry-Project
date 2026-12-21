import type { BoxFrame, CargoDeformation } from './frame'
import type { Vec3 } from './rig/rigPose'

/** Current world-axis limits of the shell in metres, to 0.1 mm. */
export interface ShellBounds {
  min: Vec3
  max: Vec3
}

export function shellBounds({ positions }: CargoDeformation): ShellBounds {
  const min: Vec3 = [Infinity, Infinity, Infinity]
  const max: Vec3 = [-Infinity, -Infinity, -Infinity]
  for (let axis = 0; axis < 3; axis++) {
    let low = Infinity, high = -Infinity
    for (let i = axis; i < positions.length; i += 3) {
      low = Math.min(low, positions[i]!)
      high = Math.max(high, positions[i]!)
    }
    min[axis] = Math.round(low * 1e4) / 1e4
    max[axis] = Math.round(high * 1e4) / 1e4
  }
  return { min, max }
}

/** Index once by stable body id. Scan vertices only for rows that pass the caller's filters and limit. */
export function shellReader(frame: BoxFrame) {
  if (!frame.deformations?.length) return undefined
  const meshes = new Map<number, CargoDeformation>()
  for (const mesh of frame.deformations) meshes.set(mesh.id, mesh)
  return (id: number) => {
    const mesh = meshes.get(id)
    return mesh && { shellBounds: shellBounds(mesh) }
  }
}

/** The sampled cargo rows shared by inspect_at_time and read-recording. */
export function recordedBodies(frame: BoxFrame, cargo?: number, limit = frame.count) {
  const shell = shellReader(frame)
  const bodies = []
  for (let i = 0; i < frame.count && bodies.length < limit; i++) {
    const id = frame.ids[i]!
    if (cargo !== undefined && id !== cargo) continue
    bodies.push({
      id, part: frame.partIds[i],
      position: Array.from(frame.positions.subarray(3 * i, 3 * i + 3)),
      rotation: Array.from(frame.quats.subarray(4 * i, 4 * i + 4)),
      ...shell?.(id),
    })
  }
  return bodies
}
