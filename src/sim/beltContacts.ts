import { boxesOverlap } from '../core/boxOverlap'
import { motionTrig } from '../core/motionTrig'
import type { FlowBody, FlowContact } from '../core/flow/flowFacts'
import type { BoxFrame } from '../core/frame'
import { qApply, qConjugate, qFromAxisAngle, qMul, type Quat, type Vec3 } from '../core/rig/rigPose'
import { FLOOR_SURFACE_Y } from '../core/types'
import type { BladeStop, ProjectSpec } from './beltProject'
import { TOUCH_GAP } from './cargoContacts'

function box(name: string, center: Vec3, half: Vec3, rotation: Quat, cargo?: number) {
  const inverse = qConjugate(rotation)
  function reach(axis: Vec3) {
    const d = qApply(inverse, axis)
    return half[0] * Math.abs(d[0]) + half[1] * Math.abs(d[1]) + half[2] * Math.abs(d[2])
  }
  const width: Vec3 = [reach([1, 0, 0]), reach([0, 1, 0]), reach([0, 0, 1])]
  const lo: Vec3 = [center[0] - width[0], center[1] - width[1], center[2] - width[2]]
  const hi: Vec3 = [center[0] + width[0], center[1] + width[1], center[2] + width[2]]
  return { name, center, half, rotation, inverse, lo, hi, cargo }
}

/** Called only when a stall starts, using the same poses as the sensor
 * phase. A nearby blade can move before the next physics sample. */
export function stallStops(stops: readonly BladeStop[], heights: Float64Array, candidates: readonly number[],
  b: FlowBody, poses: Float32Array, row: number): FlowContact[] {
  const contacts: FlowContact[] = []
  const i = 7 * row
  const point: Vec3 = [poses[i]!, poses[i + 1]!, poses[i + 2]!]
  const rotation: Quat = [poses[i + 3]!, poses[i + 4]!, poses[i + 5]!, poses[i + 6]!]
  for (const k of candidates) {
    const stop = stops[k]!
    const inverse = qFromAxisAngle([0, 1, 0], -stop.yaw)
    const center = qApply(inverse, [point[0] - stop.x, point[1] - stop.y - heights[k]!, point[2] - stop.z])
    const half: Vec3 = [stop.hx + TOUCH_GAP, stop.hy + TOUCH_GAP, stop.hz + TOUCH_GAP]
    if (boxesOverlap(half, center, qMul(inverse, rotation), [b.hx, b.hy, b.hz]))
      contacts.push({ part: stop.id, link: 'collider' })
  }
  return contacts
}

/** Inspect the published poses only when a snapshot asks. Pinned and
 * resting cases have no active impulses but can still touch other boxes. */
export function beltContacts(spec: ProjectSpec, frame: BoxFrame, heights: Float64Array): Map<number, string[]> {
  const { ids, count, positions: p, quats: q, halfExtents: h } = frame
  const contacts = new Map<number, Set<string>>()
  const boxes = spec.solids.map(b => {
    if (b.shape) return box(b.id, [b.x, b.y, b.z], b.shape.half, b.shape.q)
    const yaw = qFromAxisAngle([0, 1, 0], b.yaw)
    return box(b.id, [b.x, b.y, b.z], [b.hx, b.hy, b.hz],
      b.pitch ? qMul(yaw, qFromAxisAngle([0, 0, 1], b.pitch)) : yaw)
  })
  for (const b of spec.belts) {
    const yaw = qFromAxisAngle([0, 1, 0], b.yaw)
    if (!b.panels) boxes.push(box(b.id, [b.x, b.y, b.z], [b.hx, b.hy, b.hz], yaw))
    else for (const f of b.panels) {
      const [x, , z] = qApply(yaw, [f.x, 0, 0])
      const q = qMul(yaw, qFromAxisAngle([0, 0, 1], motionTrig.atan2(f.s, f.c)))
      boxes.push(box(b.id, [b.x + x, f.y, b.z + z], [f.hx, f.hy, b.hz], q))
    }
  }
  if (spec.stops) for (const [i, b] of spec.stops.entries()) {
    boxes.push(box(b.id + ' (collider)', [b.x, b.y + heights[i]!, b.z], [b.hx, b.hy, b.hz], qFromAxisAngle([0, 1, 0], b.yaw)))
  }
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity
  for (let i = 0; i < count; i++) {
    const id = ids[i]!, j = i * 3, k = i * 4
    const b = box('cargo ' + id, [p[j]!, p[j + 1]!, p[j + 2]!], [h[j]!, h[j + 1]!, h[j + 2]!],
      [q[k]!, q[k + 1]!, q[k + 2]!, q[k + 3]!], id)
    boxes.push(b)
    contacts.set(id, new Set(b.lo[1] <= FLOOR_SURFACE_Y + TOUCH_GAP ? ['floor'] : []))
    minX = Math.min(minX, b.lo[0])
    maxX = Math.max(maxX, b.hi[0])
    minZ = Math.min(minZ, b.lo[2])
    maxZ = Math.max(maxZ, b.hi[2])
  }
  // Sweep along the larger horizontal span before testing oriented boxes.
  const axis = maxX - minX >= maxZ - minZ ? 0 : 2
  const side = axis === 0 ? 2 : 0
  boxes.sort((a, b) => a.lo[axis] - b.lo[axis])
  for (let i = 0; i < boxes.length; i++) {
    const a = boxes[i]!
    const padded: Vec3 = [a.half[0] + TOUCH_GAP, a.half[1] + TOUCH_GAP, a.half[2] + TOUCH_GAP]
    for (let j = i + 1; j < boxes.length; j++) {
      const b = boxes[j]!
      if (b.lo[axis] > a.hi[axis] + TOUCH_GAP) break
      if (a.cargo === undefined && b.cargo === undefined) continue
      if (b.lo[side] > a.hi[side] + TOUCH_GAP || a.lo[side] > b.hi[side] + TOUCH_GAP ||
        b.lo[1] > a.hi[1] + TOUCH_GAP || a.lo[1] > b.hi[1] + TOUCH_GAP) continue
      const c = qApply(a.inverse, [b.center[0] - a.center[0], b.center[1] - a.center[1], b.center[2] - a.center[2]])
      if (!boxesOverlap(padded, c, qMul(a.inverse, b.rotation), b.half)) continue
      if (a.cargo !== undefined) contacts.get(a.cargo)!.add(b.name)
      if (b.cargo !== undefined) contacts.get(b.cargo)!.add(a.name)
    }
  }
  return new Map(Array.from(contacts, ([id, names]) => [id, [...names].sort()]))
}
