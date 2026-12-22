// Physics, picking and drawing use the same hierarchy and link order.
// The motion kernel and scene store quaternions as (x, y, z, w).

import { motionKernel, motionTrig } from '../motionTrig'
import { clamp, forwardXZ } from '../math'
import type { PartPackageGeometry, RigJoint, RigLegShape, RigLink, RigShape, SizeParamRef, Vec3Tuple } from '../parts/partPackage'
import { showParamShows } from './rigLinkBody'

/** Instance param bag (custom-part params: number/boolean/string), as seen by C-paramgeo size resolution. */
export type RigParams = Record<string, number | boolean | string>

export type Quat = [number, number, number, number]
export type Vec3 = [number, number, number]
export interface LinkPose {
  pos: Vec3
  quat: Quat
}
/** A free-form override of a link's local pose (ctx.setSubPose) - a field omitted = keep rest. `quat` (unit) takes
 *  precedence over the Euler `rotation` when both are given. */
export interface SubPose {
  position?: Vec3
  rotation?: Vec3
  quat?: Quat
  /** a posable array link's instances, by index (`ctx.setSubPose(link, pose, i)`): each in the link's own frame,
   *  a hole or `null` standing at its rest place in the row */
  instances?: (InstancePose | null)[]
}

/** One posable array instance's pose in its link's frame; an omitted field keeps the instance's rest value. */
export interface InstancePose {
  position?: Vec3
  rotation?: Vec3
  quat?: Quat
}

/** Euler XYZ (radians, the setSubPose convention) as a quaternion, written into `out` at `o`. */
export function eulerXYZQuatInto(e: ArrayLike<number>, out: Float64Array | number[], o = 0): void {
  const c1 = motionTrig.cos(e[0]! / 2)
  const c2 = motionTrig.cos(e[1]! / 2)
  const c3 = motionTrig.cos(e[2]! / 2)
  const s1 = motionTrig.sin(e[0]! / 2)
  const s2 = motionTrig.sin(e[1]! / 2)
  const s3 = motionTrig.sin(e[2]! / 2)
  out[o] = s1 * c2 * c3 + c1 * s2 * s3
  out[o + 1] = c1 * s2 * c3 - s1 * c2 * s3
  out[o + 2] = c1 * c2 * s3 + s1 * s2 * c3
  out[o + 3] = c1 * c2 * c3 - s1 * s2 * s3
}

function vecEq(a: readonly number[] | undefined, b: readonly number[] | undefined): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}
const poseEq = (a: InstancePose, b: InstancePose): boolean => vecEq(a.position, b.position) && vecEq(a.rotation, b.rotation) && vecEq(a.quat, b.quat)

/** Two sub-poses command the same thing: position, rotation and every instance pose. */
export function subPoseEq(a: SubPose | undefined, b: SubPose | undefined): boolean {
  if (!a || !b) return !a && !b
  if (!poseEq(a, b)) return false
  const ai = a.instances
  const bi = b.instances
  if (ai === bi) return true
  if (!ai || !bi || ai.length !== bi.length) return false
  for (let i = 0; i < ai.length; i++) {
    const x = ai[i]
    const y = bi[i]
    if (!x || !y) {
      if (!x !== !y) return false
      continue
    }
    if (!poseEq(x, y)) return false
  }
  return true
}

/** An own-value copy of a sub-pose, so a later write to the behavior's output can't change it. */
export function copySubPose(s: SubPose): SubPose {
  const copy = (p: InstancePose): InstancePose => ({
    ...(p.position ? { position: [p.position[0], p.position[1], p.position[2]] as Vec3 } : {}),
    ...(p.rotation ? { rotation: [p.rotation[0], p.rotation[1], p.rotation[2]] as Vec3 } : {}),
    ...(p.quat ? { quat: [p.quat[0], p.quat[1], p.quat[2], p.quat[3]] as Quat } : {}),
  })
  const out: SubPose = copy(s)
  if (s.instances) out.instances = s.instances.map((p) => (p ? copy(p) : null))
  return out
}

/** One posable array instance placed in its link's frame, as position then quaternion into `out` (7 numbers).
 *  `setSubPose(link, pose, i)` places the instance where `setSubPose(link, pose)` would place the link, in the link's
 *  parent frame, so this is that pose relative to where FK stands the link this tick (`values`, `subPoses`, `params`,
 *  `inclineRad` as FK took them). An instance not posed stands at its rest place `rest` (its array delta). The sim and
 *  the view both place instances through this, so a carrier is drawn where it collides. */
export function posedInstanceInto(out: Float64Array, geo: RigGeometry, i: number, values: Record<string, number>, subPoses: Record<string, SubPose> | undefined, params: RigParams, inclineRad: number, pose: InstancePose | null | undefined, rest: readonly number[]): void {
  if (!pose) {
    out[0] = rest[0]!
    out[1] = rest[1]!
    out[2] = rest[2]!
    out[3] = 0
    out[4] = 0
    out[5] = 0
    out[6] = 1
    return
  }
  const link = linkLocalPoseInto(L0, geo, i, values, subPoses?.[geo.links[i]!.name], params, inclineRad)
  const inst = linkLocalPoseInto(LI, geo, i, values, pose, params, inclineRad)
  // inverse(link) * inst: the instance's pose seen from the link's own frame
  const cx = -link[3]!, cy = -link[4]!, cz = -link[5]!, cw = link[6]!
  const dx = inst[0]! - link[0]!, dy = inst[1]! - link[1]!, dz = inst[2]! - link[2]!
  const tx = 2 * (cy * dz - cz * dy), ty = 2 * (cz * dx - cx * dz), tz = 2 * (cx * dy - cy * dx)
  out[0] = dx + cw * tx + (cy * tz - cz * ty)
  out[1] = dy + cw * ty + (cz * tx - cx * tz)
  out[2] = dz + cw * tz + (cx * ty - cy * tx)
  const bx = inst[3]!, by = inst[4]!, bz = inst[5]!, bw = inst[6]!
  out[3] = cw * bx + cx * bw + cy * bz - cz * by
  out[4] = cw * by - cx * bz + cy * bw + cz * bx
  out[5] = cw * bz + cx * by - cy * bx + cz * bw
  out[6] = cw * bw - cx * bx - cy * by - cz * bz
}
const L0 = new Float64Array(7)
const LI = new Float64Array(7)

type RigGeometry = Extract<PartPackageGeometry, { kind: 'rig' }>

export const IDENTITY_QUAT: Quat = [0, 0, 0, 1]

/** Hamilton product a·b (matches three.js Quaternion.multiplyQuaternions). */
export function qMul(a: Quat, b: Quat): Quat {
  return [
    a[0] * b[3] + a[3] * b[0] + a[1] * b[2] - a[2] * b[1],
    a[1] * b[3] + a[3] * b[1] + a[2] * b[0] - a[0] * b[2],
    a[2] * b[3] + a[3] * b[2] + a[0] * b[1] - a[1] * b[0],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ]
}

/** Inverse of a unit quaternion (its conjugate). */
export function qConjugate(q: Quat): Quat {
  return [-q[0], -q[1], -q[2], q[3]]
}

export function qFromAxisAngle(axis: Vec3, angle: number): Quat {
  const len = Math.hypot(axis[0], axis[1], axis[2]) || 1
  const h = angle / 2
  const s = motionTrig.sin(h) / len
  return [axis[0] * s, axis[1] * s, axis[2] * s, motionTrig.cos(h)]
}

/** Euler (x, y, z) in three.js default 'XYZ' order → quaternion (matches buildRig's g.rotation.set). */
export function qFromEulerXYZ(e: Vec3): Quat {
  const c1 = motionTrig.cos(e[0] / 2)
  const c2 = motionTrig.cos(e[1] / 2)
  const c3 = motionTrig.cos(e[2] / 2)
  const s1 = motionTrig.sin(e[0] / 2)
  const s2 = motionTrig.sin(e[1] / 2)
  const s3 = motionTrig.sin(e[2] / 2)
  return [
    s1 * c2 * c3 + c1 * s2 * s3,
    c1 * s2 * c3 - s1 * c2 * s3,
    c1 * c2 * s3 + s1 * s2 * c3,
    c1 * c2 * c3 - s1 * s2 * s3,
  ]
}

/**
 * World rotation that aims a link's local +Z (the glTF model-front axis) from `eye` at `target`, with `up`
 * fixing the roll. Returns a copy of `fallback` when the aim is degenerate (eye ≈ target, or `up` parallel
 * to the forward axis).
 */
export function lookAtQuat(eye: Vec3, target: Vec3, up: Vec3, fallback: Quat = IDENTITY_QUAT): Quat {
  const rows = workspace()
  writeVec(rows, 0, eye)
  writeVec(rows, 3, target)
  writeVec(rows, 6, up)
  writeQuat(rows, 9, fallback)
  if (!motionKernel().rig_aim()) throw new Error('Invalid rig aim')
  return [rows[0]!, rows[1]!, rows[2]!, rows[3]!]
}

/** Rotate v by quaternion q (matches three.js Vector3.applyQuaternion). */
export function qApply(q: Quat, v: Vec3): Vec3 {
  return qApplyInto([0, 0, 0], q, v[0], v[1], v[2])
}

export function qApplyInto(out: Vec3, q: Quat, x: number, y: number, z: number): Vec3 {
  const qx = q[0], qy = q[1], qz = q[2], qw = q[3]
  const tx = 2 * (qy * z - qz * y)
  const ty = 2 * (qz * x - qx * z)
  const tz = 2 * (qx * y - qy * x)
  out[0] = x + qw * tx + (qy * tz - qz * ty)
  out[1] = y + qw * ty + (qz * tx - qx * tz)
  out[2] = z + qw * tz + (qx * ty - qy * tx)
  return out
}

/**
 * A link's local transform relative to its parent: the rest pose (offset + Euler rotation) with its
 * joint applied - revolute rotates about the axis (in the link's local frame), prismatic slides along
 * it. Matches render/parts/sdkPart.ts's per-joint math exactly.
 */
/** A link's rest rotation: the explicit quaternion if set, else Euler XYZ (with its `rotationParams` resolved
 *  against `params`, when given), else identity. */
export function restQuatOf(link: RigLink, params?: RigParams): Quat {
  if (link.quat) return link.quat
  if (params && link.rotationParams?.length) return qFromEulerXYZ(resolvedOffset(link.rotation ?? [0, 0, 0], link.rotationParams, params))
  return link.rotation ? qFromEulerXYZ(link.rotation) : IDENTITY_QUAT
}

/**
 * A joint's limits for this instance: its static `[min, max]`, narrowed by any `minParam` / `maxParam` resolved
 * against the params (and never widened past the static envelope). Every place a joint is posed clamps through
 * here, so the sim, the rendered FK and `ctx.measured.joints` agree.
 */
export function jointLimits(joint: RigJoint, params?: RigParams): [number, number] {
  let lo = joint.min
  let hi = joint.max
  if (params) {
    const rlo = joint.minParam ? resolvedRef(joint.minParam, params) : null
    const rhi = joint.maxParam ? resolvedRef(joint.maxParam, params) : null
    if (rlo !== null) lo = clamp(rlo, joint.min, joint.max)
    if (rhi !== null) hi = clamp(rhi, joint.min, joint.max)
    if (lo > hi) lo = hi = (lo + hi) / 2 // crossed by the params (a frame shrunk to nothing): pin the middle
  }
  return [lo, hi]
}

/** A leg row's deck → frame-bottom depth for this instance: `frameDepthParam` resolved against the params, else
 *  the static `frameDepth`. */
export function legFrameDepth(shape: Pick<RigLegShape, 'frameDepth' | 'frameDepthParam'>, params: RigParams): number {
  const r = shape.frameDepthParam ? resolvedRef(shape.frameDepthParam, params) : null
  return r ?? shape.frameDepth
}

/** A revolute servo that wraps (`servo.modulo`): it turns without end, and its own min / max do not hold it. Its
 *  joint value is its travel, never wrapped, so a joint following it at any ratio turns on smoothly. */
export function jointTurnsWithoutEnd(joint: RigJoint): boolean {
  return joint.type === 'revolute' && typeof joint.servo?.modulo === 'number' && joint.servo.modulo > 0
}

function clampJoint(joint: RigJoint, value: number, params?: RigParams) {
  if (!joint.minParam && !joint.maxParam && joint.min <= joint.max) return clamp(value, joint.min, joint.max)
  const [lo, hi] = jointLimits(joint, params)
  return clamp(value, lo, hi)
}

/** What `ctx.measured.joints` reports for a joint the behavior commanded with `value`: the value held to the joint's
 *  limits, or for a joint that turns without end its position wrapped into [0, modulo), as its servo reports it. */
export function measuredJointValue(joint: RigJoint, value: number, params?: RigParams): number {
  if (jointTurnsWithoutEnd(joint)) return fposmod(value, joint.servo!.modulo!)
  return clampJoint(joint, value, params)
}

/** A joint's own pose rule, given the value it is posed at: a joint that turns without end takes it as it is, a
 *  joint geared to one that does not turn with it (a prismatic joint, or a revolute one limited to less than a turn)
 *  runs from its min to its max and starts again at min, and any other joint is held to its limits. `t` says which joints follow an endless leader. */
function heldValue(t: RigTables, joint: RigJoint, value: number, params: RigParams | undefined): number {
  if (t.endless !== null) {
    const e = t.endless.get(joint)
    if (e === 'turns') return value
    if (e === 'slides') {
      const [lo, hi] = jointLimits(joint, params)
      return hi > lo ? lo + fposmod(value - lo, hi - lo) : lo
    }
  }
  return clampJoint(joint, value, params)
}

export function rigLocalPose(link: RigLink, joint: RigJoint | undefined, value: number, params?: RigParams): LinkPose {
  const restQuat = restQuatOf(link, params)
  const restPos = link.offset
  if (!joint) return { pos: restPos, quat: restQuat }
  const [lo, hi] = jointLimits(joint, params)
  const v = jointTurnsWithoutEnd(joint) ? value : clamp(value, lo, hi)
  const rows = workspace()
  writeVec(rows, 0, restPos)
  writeQuat(rows, 3, restQuat)
  writeAxis(rows, 0, joint)
  rows[VALUE] = v
  if (!motionKernel().rig_local(0)) throw new Error('Invalid local rig pose')
  return { pos: [rows[0]!, rows[1]!, rows[2]!], quat: [rows[3]!, rows[4]!, rows[5]!, rows[6]!] }
}

/** A link's local pose with a setSubPose override taking precedence over its rest+joint transform. */
export function rigLinkLocalPose(link: RigLink, joint: RigJoint | undefined, value: number, subPose: SubPose | undefined, params?: RigParams): LinkPose {
  if (subPose) {
    const quat = subPose.quat ?? (subPose.rotation ? qFromEulerXYZ(subPose.rotation) : restQuatOf(link, params))
    return { pos: subPose.position ?? link.offset, quat }
  }
  return rigLocalPose(link, joint, value, params)
}

/**
 * Keyed on `geo` identity and re-derived if either source array is swapped, so a regenerated geometry
 * never gets a stale table. In-place mutation of `geo.links` would go undetected; the derivation memos
 * rely on the same shared-immutable invariant.
 */
interface RigTables {
  links: RigGeometry['links']
  joints: RigGeometry['joints']
  /** link name → its index in `links`, i.e. its slot (`i * POSE_STRIDE`) in a pose buffer */
  index: Map<string, number>
  /** evaluation order: every link after its parent, so FK is one flat forward loop */
  order: Int32Array
  /** iteration order of the `Map` form (see {@link rigWorldPoses}). Body build order depends on it, so it
   *  must not change. */
  mapOrder: Int32Array
  /** parent link index, −1 for a root (also for an unresolved parent name - validation rejects one) */
  parentIdx: Int32Array
  /** the joint driving each link, if any (on a duplicate, the last one declared) */
  jointOf: (RigGeometry['joints'][number] | undefined)[]
  /** rest rotation per link, 4 floats each: constant per link, so the Euler→quat conversion is paid
   *  once per geometry instead of once per link per step */
  restQuats: Float64Array
  /** aim target's link index per link, −1 when the link has no `aim` (or names a missing target) */
  aimTargetIdx: Int32Array
  /** each aim link's roll reference, `aim.up` defaulted to +Y (so the per-step path allocates none) */
  aimUp: (readonly [number, number, number] | undefined)[]
  hasAim: boolean
  /** `order` restricted to the links whose pose can differ between the rest prepass and the aimed pass:
   *  the aim links themselves plus everything descending from one (an aim rotation carries its
   *  subtree). Empty when the rig has no aim links. */
  aimOrder: Int32Array
  /** 1 per link that is a `leg` (excluded from the incline tilt); null ⇒ the rig has none */
  legs: Uint8Array | null
  plan?: PosePlan
  /** backing buffer for the `Map` form, so cold callers don't allocate one per call */
  mapScratch: Float64Array | null
  /** each `mimic` joint's leader, by the follower's name; null ⇒ the rig has none */
  leaders: Map<string, RigGeometry['joints'][number]> | null
  /** the joints that turn without end (`turns`: a wrapping servo, or a revolute joint geared to one whose limits
   *  cover a turn) and the other joints geared to one (`slides`: a prismatic joint, or a revolute one whose limits
   *  span less than a turn, wrapping within their limits); null ⇒ the rig has none */
  endless: Map<RigJoint, 'turns' | 'slides'> | null
}
const rigTableCache = new WeakMap<RigGeometry, RigTables>()

/**
 * The value a joint is posed at, before its own pose rule: its command in `values`, or for a `mimic` joint its leader's
 * value (as the leader is posed: held to its limits, or as it is for one that turns without end) × multiplier + offset.
 * A leader that follows another resolves the same way, down the chain. Absent is rest (0).
 */
export function jointValue(joint: RigGeometry['joints'][number], values: Record<string, number>, geo: RigGeometry, params?: RigParams): number {
  return valueIn(rigTables(geo), joint, values, params)
}

function valueIn(t: RigTables, joint: RigGeometry['joints'][number], values: Record<string, number>, params: RigParams | undefined): number {
  const leader = joint.mimic ? t.leaders?.get(joint.name) : undefined
  if (!leader) return values[joint.name] ?? 0
  // the leaders map holds no loop (leadersOf), so the chain ends at a joint that follows none
  return heldValue(t, leader, valueIn(t, leader, values, params), params) * (joint.mimic!.multiplier ?? 1) + (joint.mimic!.offset ?? 0)
}
function rigTables(geo: RigGeometry): RigTables {
  const hit = rigTableCache.get(geo)
  if (hit && hit.links === geo.links && hit.joints === geo.joints) return hit
  const links = geo.links
  const n = links.length
  const index = new Map<string, number>()
  for (let i = 0; i < n; i++) index.set(links[i]!.name, i)
  const parentIdx = new Int32Array(n)
  const restQuats = new Float64Array(4 * n)
  const legs = new Uint8Array(n)
  let legCount = 0
  for (let i = 0; i < n; i++) {
    const l = links[i]!
    parentIdx[i] = l.parent !== undefined ? (index.get(l.parent) ?? -1) : -1
    const q = restQuatOf(l)
    restQuats[4 * i] = q[0]
    restQuats[4 * i + 1] = q[1]
    restQuats[4 * i + 2] = q[2]
    restQuats[4 * i + 3] = q[3]
    if (l.shape.kind === 'leg') {
      legs[i] = 1
      legCount++
    }
  }
  const jointOf: (RigGeometry['joints'][number] | undefined)[] = new Array<RigGeometry['joints'][number] | undefined>(n).fill(undefined)
  for (const j of geo.joints) {
    const i = index.get(j.link)
    if (i !== undefined) jointOf[i] = j
  }
  // Topological order via DFS on the parent edge, links visited in declaration order. This sets the `Map`
  // form's iteration order, which body build order depends on. A link whose parent is mid-visit is only reachable through a cycle (validation
  // rejects one); it is emitted where it stands rather than recursing forever.
  const order = new Int32Array(n)
  const state = new Uint8Array(n) // 0 = unseen, 1 = visiting, 2 = emitted
  let w = 0
  const emit = (i: number): void => {
    if (state[i] !== 0) return
    state[i] = 1
    const p = parentIdx[i]!
    if (p >= 0) emit(p)
    state[i] = 2
    order[w++] = i
  }
  for (let i = 0; i < n; i++) emit(i)
  // aim closure: seed with the aim links, then sweep to a fixed point adding any link whose parent
  // is already in. (Link order is not guaranteed topological, hence the sweep rather than one pass.)
  const aimAffected = new Set(links.filter((l) => l.aim).map((l) => l.name))
  if (aimAffected.size > 0) {
    for (let grew = true; grew; ) {
      grew = false
      for (const l of links) {
        if (l.parent && aimAffected.has(l.parent) && !aimAffected.has(l.name)) {
          aimAffected.add(l.name)
          grew = true
        }
      }
    }
  }
  const hasAim = aimAffected.size > 0
  const aimTargetIdx = new Int32Array(n).fill(-1)
  const aimUp: (readonly [number, number, number] | undefined)[] = new Array<readonly [number, number, number] | undefined>(n).fill(undefined)
  for (let i = 0; i < n; i++) {
    const aim = links[i]!.aim
    if (!aim) continue
    aimTargetIdx[i] = index.get(aim.target) ?? -1
    aimUp[i] = aim.up ?? [0, 1, 0]
  }
  const aimOrder = new Int32Array(hasAim ? aimAffected.size : 0)
  const mapOrder = new Int32Array(n)
  if (hasAim) {
    // pass 2 seeded the unaffected poses first (in prepass order), then appended the recomputed ones -
    // mirror that split so the Map form iterates exactly as it always has
    let a = 0
    let m = 0
    for (let k = 0; k < n; k++) if (!aimAffected.has(links[order[k]!]!.name)) mapOrder[m++] = order[k]!
    for (let k = 0; k < n; k++) {
      if (!aimAffected.has(links[order[k]!]!.name)) continue
      aimOrder[a++] = order[k]!
      mapOrder[m++] = order[k]!
    }
  } else {
    mapOrder.set(order)
  }
  const built: RigTables = {
    links,
    joints: geo.joints,
    index,
    order,
    mapOrder,
    parentIdx,
    jointOf,
    restQuats,
    aimTargetIdx,
    aimUp,
    hasAim,
    aimOrder,
    legs: legCount > 0 ? legs : null,
    mapScratch: null,
    leaders: null,
    endless: null,
  }
  built.leaders = leadersOf(geo.joints)
  built.endless = endlessOf(geo.joints, built.leaders)
  rigTableCache.set(geo, built)
  return built
}

/** Each mimic joint's leader, which may follow another in turn. A follower whose leader is missing, or whose chain
 *  comes back round to itself, is left out (validation refuses both), so that follower poses from its own command. */
function leadersOf(joints: RigGeometry['joints']): Map<string, RigGeometry['joints'][number]> | null {
  if (!joints.some((j) => j.mimic)) return null
  const byName = new Map(joints.map((j) => [j.name, j]))
  const out = new Map<string, RigGeometry['joints'][number]>()
  for (const j of joints) {
    const leader = j.mimic ? byName.get(j.mimic.joint) : undefined
    if (leader && !loops(j, byName)) out.set(j.name, leader)
  }
  return out
}

/** Whether following `j`'s leaders ever comes back to a joint already passed (a loop, `j` following itself included). */
function loops(j: RigJoint, byName: ReadonlyMap<string, RigJoint>): boolean {
  const seen = new Set<RigJoint>([j])
  for (let at = j.mimic ? byName.get(j.mimic.joint) : undefined; at; at = at.mimic ? byName.get(at.mimic.joint) : undefined) {
    if (seen.has(at)) return true
    seen.add(at)
  }
  return false
}

/** Which joints turn without end or slide geared to one ({@link RigTables.endless}), or null when none does. */
function endlessOf(joints: RigGeometry['joints'], leaders: RigTables['leaders']): RigTables['endless'] {
  const turns = (j: RigJoint): boolean => {
    if (jointTurnsWithoutEnd(j)) return true
    const leader = leaders?.get(j.name)
    return j.type === 'revolute' && !!leader && !turnsAPitch(j) && turns(leader)
  }
  let out: RigTables['endless'] = null
  for (const j of joints) {
    if (turns(j)) (out ??= new Map()).set(j, 'turns')
    else {
      const leader = leaders?.get(j.name)
      if (leader && turns(leader) && (j.type === 'prismatic' || turnsAPitch(j))) (out ??= new Map()).set(j, 'slides')
    }
  }
  return out
}

/** A revolute joint whose limits span less than a turn: geared to a joint that turns without end, it is one pitch of
 *  a repeating part (a helix of slats turned by one slat), so it runs from its min to its max and starts again at
 *  min. With limits of a turn or more it turns on with its leader. */
export function turnsAPitch(j: Pick<RigJoint, 'type' | 'min' | 'max'>): boolean {
  return j.type === 'revolute' && j.max > j.min && j.max - j.min < 2 * Math.PI - 1e-9
}

// ─── Flat pose composition ────────────────────────────────────────────────────────────────────────
//
// FK is the single biggest worker cost on a rig-heavy scene (the demo's 60-link Loader robot), and an
// allocating FK spends most of it on GC, not maths: a fresh array out of every qApply/qMul, a {pos, quat}
// object per link, a Map to hold them, and a `{...link}` spread per param-driven offset, ~500 short-lived
// objects per rig per step. The composition below writes into a caller-owned Float64Array instead and
// allocates nothing per step. The arithmetic is the helpers above inlined expression for expression, so
// poses are bit-identical; rigPose.test.ts checks that.
//
// Layout: POSE_STRIDE floats per link - position xyz then quaternion xyzw - with link `i` at `i *
// POSE_STRIDE`, `i` being `rigLinkIndex(geo).get(name)`. Cold callers keep the Map form below.

/** Floats per link in a pose buffer: position xyz + quaternion xyzw. */
export const POSE_STRIDE = 7

/** A pose buffer sized for `geo`. Hold one per rig instance (not per geometry - instances share it). */
export function rigPoseBuffer(geo: RigGeometry): Float64Array {
  return new Float64Array(geo.links.length * POSE_STRIDE)
}

/** Link name → its index in a pose buffer (multiply by {@link POSE_STRIDE}). Memoized per geometry. */
export function rigLinkIndex(geo: RigGeometry): ReadonlyMap<string, number> {
  return rigTables(geo).index
}

// The layout matches engine/motion/src/rig.rs. The header holds one local
// query or the root placement. It never overwrites a resident hierarchy.
const LINK_WORDS = 17
const AXIS_LENGTH = 10
const VALUE = 11
const OFF = new Float64Array(3)
const ZERO: Vec3 = [0, 0, 0]
let scratch: Float64Array | undefined
let resident: Float64Array | undefined

function workspace(words = LINK_WORDS): Float64Array {
  if (scratch && scratch.length >= words) return scratch
  resident = undefined
  return scratch = motionKernel().workspace(words)
}

interface PosePlan {
  template: Float64Array
  offsets: Uint32Array
  parameters: { link: RigLink; at: number }[]
  drives: { joint: RigJoint; at: number }[]
  output?: Float64Array
}

// An authored tuple can contain extra entries. A write must stay within
// its own field, including when the next row holds cached link indices.
function writeVec(row: Float64Array, at: number, v: ArrayLike<number>) {
  row[at] = v[0]!
  row[at + 1] = v[1]!
  row[at + 2] = v[2]!
}

function writeQuat(row: Float64Array, at: number, q: ArrayLike<number>) {
  writeVec(row, at, q)
  row[at + 3] = q[3]!
}

function writeAxis(row: Float64Array, at: number, joint: RigJoint) {
  const [x, y, z] = joint.axis
  row[at + 7] = x
  row[at + 8] = y
  row[at + 9] = z
  row[at + AXIS_LENGTH] = joint.type === 'revolute' ? Math.hypot(x, y, z) || 1 : -1
}

function compilePose(t: RigTables): PosePlan {
  const n = t.order.length
  const template = new Float64Array(n * LINK_WORDS)
  const indices = new Int32Array(template.buffer)
  const offsets = new Uint32Array(n)
  const parameters: PosePlan['parameters'] = []
  const drives: PosePlan['drives'] = []
  let aim = 0
  for (let k = 0; k < n; k++) {
    const i = t.order[k]!
    const o = k * LINK_WORDS
    const at = offsets[i] = LINK_WORDS + o
    const link = t.links[i]!
    writeVec(template, o, link.offset)
    template.set(t.restQuats.subarray(4 * i, 4 * i + 4), o + 3)
    if (link.offsetParams || (link.rotationParams && !link.quat)) parameters.push({ link, at })
    const joint = t.jointOf[i]
    if (joint) {
      writeAxis(template, o, joint)
      drives.push({ joint, at })
    }
    const ix = 2 * (o + 12)
    indices[ix] = i
    indices[ix + 1] = t.parentIdx[i]!
    indices[ix + 2] = t.aimTargetIdx[i]!
    const aimed = t.aimOrder[aim] === i
    if (aimed) aim++
    indices[ix + 3] = (aimed ? 1 : 0) | (t.legs?.[i] ? 2 : 0)
    if (t.aimUp[i]) writeVec(template, o + 14, t.aimUp[i]!)
  }
  return { template, offsets, parameters, drives }
}

function resolvedOffsetInto(offset: Vec3, offsetParams: readonly SizeParamRef[], params: RigParams, out: Float64Array): void {
  out[0] = offset[0]
  out[1] = offset[1]
  out[2] = offset[2]
  for (const sp of offsetParams) {
    const resolved = foldedRef(out[sp.axis]!, sp, params)
    if (resolved !== null) out[sp.axis] = resolved
  }
}

function applyParams(rows: Float64Array, at: number, link: RigLink, params: RigParams) {
  if (link.offsetParams) {
    resolvedOffsetInto(link.offset, link.offsetParams, params, OFF)
    writeVec(rows, at, OFF)
  }
  if (link.rotationParams && !link.quat) {
    resolvedOffsetInto(link.rotation ?? ZERO, link.rotationParams, params, OFF)
    eulerXYZQuatInto(OFF, rows, at + 3)
  }
}

function overrideLink(rows: Float64Array, at: number, pose: InstancePose) {
  rows[at + AXIS_LENGTH] = 0
  if (pose.position) writeVec(rows, at, pose.position)
  if (pose.quat) writeQuat(rows, at + 3, pose.quat)
  else if (pose.rotation) eulerXYZQuatInto(pose.rotation, rows, at + 3)
}

function command(t: RigTables, joint: RigJoint, values: Record<string, number>, params: RigParams) {
  const raw = joint.mimic ? valueIn(t, joint, values, params) : values[joint.name] ?? 0
  return heldValue(t, joint, raw, params)
}

/** The IK solver needs many evaluations of one pose plan. Send its links
 * and leader-ordered commands once, including the non-controller joints
 * from each seed. See engine/robot/src/rig.rs. */
export function rigIterationPlan(geo: RigGeometry, joints: readonly RigJoint[], params: RigParams,
  seeds: readonly Readonly<Record<string, number>>[]): Float64Array {
  const t = rigTables(geo)
  const plan = t.plan ??= compilePose(t)
  const sources = new Map(joints.map((j, i) => [j.name, i]))
  const targets = new Map(plan.drives.map(({ joint, at }) => [joint, at / LINK_WORDS - 1]))
  const indices = new Map<RigJoint, number>()
  const commands: number[] = []
  function drive(joint: RigJoint): number {
    const known = indices.get(joint)
    if (known !== undefined) return known
    const leader = joint.mimic && t.leaders?.get(joint.name)
    const source = leader ? -1 - drive(leader) : sources.get(joint.name) ?? NaN
    const [lo, hi] = jointLimits(joint, params)
    const endless = t.endless?.get(joint)
    const index = indices.size
    indices.set(joint, index)
    commands.push(targets.get(joint) ?? -1, source, joint.mimic?.multiplier ?? 1, joint.mimic?.offset ?? 0,
      lo, hi, endless === 'turns' ? 1 : endless === 'slides' ? 2 : 0)
    if (!seeds.length) commands.push(0)
    for (const seed of seeds) commands.push(seed[joint.name] ?? 0)
    return index
  }
  for (const { joint } of plan.drives) drive(joint)
  const rows = new Float64Array(plan.template.length + commands.length)
  rows.set(plan.template)
  for (const { at, link } of plan.parameters) applyParams(rows, at - LINK_WORDS, link, params)
  rows.set(commands, plan.template.length)
  return rows
}

/** Resolve one link relative to its parent. Incline only tilts a root. */
export function rigLinkLocalPoseInto(out: Float64Array, geo: RigGeometry, i: number, values: Record<string, number>, subPoses: Record<string, SubPose> | undefined, params: RigParams, inclineRad = 0): Float64Array {
  return linkLocalPoseInto(out, geo, i, values, subPoses?.[geo.links[i]!.name], params, inclineRad)
}

function linkLocalPoseInto(out: Float64Array, geo: RigGeometry, i: number, values: Record<string, number>, subPose: SubPose | InstancePose | undefined, params: RigParams, inclineRad: number): Float64Array {
  const t = rigTables(geo)
  const plan = t.plan ??= compilePose(t)
  const src = plan.offsets[i]! - LINK_WORDS
  const rows = workspace()
  rows.set(plan.template.subarray(src, src + LINK_WORDS))
  applyParams(rows, 0, t.links[i]!, params)
  const joint = t.jointOf[i]
  if (subPose) overrideLink(rows, 0, subPose)
  else if (joint) rows[VALUE] = command(t, joint, values, params)
  if (!motionKernel().rig_local(inclineRad)) throw new Error('Invalid local rig pose')
  out.set(rows.subarray(0, POSE_STRIDE))
  return out
}

/** Resolve in part space or apply the supplied world placement. The rig
 * workspace is synchronous. Only the caller's independent poses survive. */
export function rigWorldPosesInto(out: Float64Array, geo: RigGeometry, values: Record<string, number>, subPoses?: Record<string, SubPose>, scale = 1, params: RigParams = {}, inclineRad = 0, origin?: Vec3, orientation?: Quat): Float64Array {
  const t = rigTables(geo)
  const n = t.links.length
  const need = n * POSE_STRIDE
  if (out.length < need) throw new Error(`rig pose buffer too small: ${out.length} < ${need} (rebuild it with rigPoseBuffer)`)
  if (!n) return out
  const plan = t.plan ??= compilePose(t)
  const { template, parameters, drives } = plan
  const end = LINK_WORDS + template.length + need
  const rows = workspace(end + (t.hasAim ? 3 * n : 0))
  if (resident !== template) {
    rows.set(template, LINK_WORDS)
    resident = template
  }
  for (let i = 0; i < parameters.length; i++) {
    const { link, at } = parameters[i]!
    applyParams(rows, at, link, params)
  }
  for (let i = 0; i < drives.length; i++) {
    const { joint, at } = drives[i]!
    rows[at + VALUE] = command(t, joint, values, params)
  }
  if (subPoses) for (const name in subPoses) {
    const i = t.index.get(name)
    const pose = subPoses[name]
    if (i === undefined || !pose) continue
    // Restore the template next time, including any joint a script replaced.
    resident = undefined
    overrideLink(rows, plan.offsets[i]!, pose)
  }
  let flags = t.hasAim ? 1 : 0
  if (origin && orientation) {
    flags |= 2
    writeVec(rows, 0, origin)
    writeQuat(rows, 3, orientation)
  }
  if (!motionKernel().rig_solve(n, scale, inclineRad, flags)) throw new Error('Invalid rig pose buffer')
  if (plan.output?.buffer !== rows.buffer) plan.output = rows.subarray(end - need, end)
  out.set(plan.output)
  return out
}

/**
 * World pose (relative to the part origin) of every link, keyed by link name - the convenience form for
 * callers that run once per edit rather than once per step (guard runs, collision shapes, render FK, body
 * build). It materialises a fresh {@link LinkPose} per link on top of {@link rigWorldPosesInto}; the
 * per-step sim path uses the flat buffer directly. Iteration order is the composition order, which body
 * build order depends on - see `mapOrder`.
 */
export function rigWorldPoses(geo: RigGeometry, values: Record<string, number>, subPoses?: Record<string, SubPose>, scale = 1, params: RigParams = {}, inclineRad = 0): Map<string, LinkPose> {
  const t = rigTables(geo)
  const buf = (t.mapScratch ??= new Float64Array(t.links.length * POSE_STRIDE))
  rigWorldPosesInto(buf, geo, values, subPoses, scale, params, inclineRad)
  const world = new Map<string, LinkPose>()
  for (let k = 0; k < t.mapOrder.length; k++) {
    const i = t.mapOrder[k]!
    const o = i * POSE_STRIDE
    world.set(t.links[i]!.name, { pos: [buf[o]!, buf[o + 1]!, buf[o + 2]!], quat: [buf[o + 3]!, buf[o + 4]!, buf[o + 5]!, buf[o + 6]!] })
  }
  return world
}

/**
 * Compose every pose in `buf` (part-local, from {@link rigWorldPosesInto}) with the part's own world
 * placement, in place. This is the flat form of the sim's per-link `composeRigLink`, so the buffer holds world
 * poses ready to drive kinematic bodies.
 */
export function composePartWorldInPlace(buf: Float64Array, partPos: readonly [number, number, number], partQuat: Quat): void {
  const qx = partQuat[0]
  const qy = partQuat[1]
  const qz = partQuat[2]
  const qw = partQuat[3]
  for (let o = 0; o < buf.length; o += POSE_STRIDE) {
    const x = buf[o]!
    const y = buf[o + 1]!
    const z = buf[o + 2]!
    const tx = 2 * (qy * z - qz * y) // qApply(partQuat, lp.pos)
    const ty = 2 * (qz * x - qx * z)
    const tz = 2 * (qx * y - qy * x)
    buf[o] = partPos[0] + (x + qw * tx + (qy * tz - qz * ty))
    buf[o + 1] = partPos[1] + (y + qw * ty + (qz * tx - qx * tz))
    buf[o + 2] = partPos[2] + (z + qw * tz + (qx * ty - qy * tx))
    const lx = buf[o + 3]!
    const ly = buf[o + 4]!
    const lz = buf[o + 5]!
    const lw = buf[o + 6]!
    buf[o + 3] = qx * lw + qw * lx + qy * lz - qz * ly // qMul(partQuat, lp.quat)
    buf[o + 4] = qy * lw + qw * ly + qz * lx - qx * lz
    buf[o + 5] = qz * lw + qw * lz + qx * ly - qy * lx
    buf[o + 6] = qw * lw - qx * lx - qy * ly - qz * lz
  }
}

/** One C-paramgeo entry resolved against the param bag: `param [× mulParam] × scale + add`, clamped to the
 *  ref's optional `[min, max]` - the clamp expresses a floor/ceiling the linear map can't (e.g. the Blade
 *  Stop's cornerZ floor); `mulParam` a param product it can't (the chain transfer's deck width =
 *  `chains` × `distance`). Returns null (the static axis stands) when `param` - or a declared `mulParam` -
 *  is missing/non-numeric. */
export function resolvedRef(sp: Omit<SizeParamRef, 'axis'>, params: RigParams): number | null {
  const v = params[sp.param]
  if (typeof v !== 'number' || !Number.isFinite(v)) return null
  let base = v
  if (sp.mulParam !== undefined) {
    const m = params[sp.mulParam]
    if (typeof m !== 'number' || !Number.isFinite(m)) return null
    base *= m
  }
  let out = base * (sp.scale ?? 1) + (sp.add ?? 0)
  if (sp.min !== undefined && out < sp.min) out = sp.min
  if (sp.max !== undefined && out > sp.max) out = sp.max
  return out
}

/** What one entry makes of a field that holds `current` so far: its resolved value, or that added to `current` for a
 *  `plus` entry (entries for one field apply in order). Null when the entry does not resolve (the field stands). */
export function foldedRef(current: number, sp: Omit<SizeParamRef, 'axis'>, params: RigParams): number | null {
  const v = resolvedRef(sp, params)
  return v === null ? null : sp.plus ? current + v : v
}

/**
 * A box's size with any C-paramgeo overrides applied: each `sizeParams` entry replaces one axis with
 * `params[param] * scale + add` (clamped to the entry's `[min, max]`) when that param is a finite number,
 * else the static `size` axis stands. The resolved size stays positive-or-fallback (a non-positive resolved
 * value falls back to the static axis, so a mis-set param can't make a degenerate/inverted box).
 */
export function resolvedBoxSize(size: Vec3, sizeParams: readonly SizeParamRef[] | undefined, params: RigParams): Vec3 {
  if (!sizeParams || sizeParams.length === 0) return size
  const out: Vec3 = [size[0], size[1], size[2]]
  for (const sp of sizeParams) {
    const resolved = foldedRef(out[sp.axis], sp, params)
    if (resolved !== null && resolved > 0) out[sp.axis] = resolved
  }
  return out
}

/** A link's `offset` with C-paramgeo offsetParams applied (a param positioning the sub-part, e.g. a hinge at
 *  ±length/2). Unlike size, an offset can be any sign, so there's no positivity guard. */
export function resolvedOffset(offset: Vec3, offsetParams: readonly SizeParamRef[] | undefined, params: RigParams): Vec3 {
  if (!offsetParams || offsetParams.length === 0) return offset
  const out: Vec3 = [offset[0], offset[1], offset[2]]
  for (const sp of offsetParams) {
    const resolved = foldedRef(out[sp.axis], sp, params)
    if (resolved !== null) out[sp.axis] = resolved
  }
  return out
}

/** The node-scaling factors for a mesh link: each `sizeParams` entry stretches one axis by `params[param] *
 *  scale + add` (a multiplier ~1 at the default param), the rest stay 1. A non-positive/NaN result falls back
 *  to 1 (a mis-set param can't collapse or invert the node). Used by render (node scale) + sim (collider). */
export function resolvedMeshScale(sizeParams: readonly SizeParamRef[] | undefined, params: RigParams): Vec3 {
  const out: Vec3 = [1, 1, 1]
  if (!sizeParams) return out
  for (const sp of sizeParams) {
    const f = foldedRef(out[sp.axis], sp, params)
    if (f !== null && f > 0) out[sp.axis] = f
  }
  return out
}

/** A cylinder's radius/height with C-paramgeo overrides applied: a `sizeParams` entry whose axis is 1 drives the
 *  height (the cylinder's local +Y length), axis 0 or 2 drives the radius. Non-positive resolved values fall back
 *  to the static dim (a mis-set param can't make a degenerate cylinder). */
export function resolvedCylinder(shape: Extract<RigShape, { kind: 'cylinder' }>, params: RigParams): { radius: number; height: number } {
  let radius = shape.radius
  let height = shape.height
  for (const sp of shape.sizeParams ?? []) {
    const resolved = foldedRef(sp.axis === 1 ? height : radius, sp, params)
    if (resolved !== null && resolved > 0) {
      if (sp.axis === 1) height = resolved
      else radius = resolved
    }
  }
  return { radius, height }
}

/** A beam's length (m) at these default-resolved params: its `rangeParam`'s value when that is a number > 0,
 *  else the static `range`. One rule for the sim's sensing ray and the renderer's line, so they can't disagree. */
export function resolvedBeamRange(beam: NonNullable<RigLink['beam']>, params: Readonly<Record<string, unknown>>): number {
  const v = beam.rangeParam !== undefined ? params[beam.rangeParam] : undefined
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : beam.range
}

/**
 * Where each ray of a beam link leaves from, as offsets from the link's own origin in its frame, or null for a link
 * that is one beam. A beam link with an `array` is a row of beams (a light curtain): one ray a copy, all along the
 * link's beam axis. Every reader of a beam's geometry asks here (the run, the view, the guard holes).
 */
export function beamCopyOffsets(link: RigLink, params: RigParams): Vec3[] | null {
  if (!link.beam || !link.array || link.array.posable) return null
  return arrayInstanceDeltas(link.array, params, undefined, link.showParam)
}

/** Link half-extents with C-paramgeo size resolution (params known) - use in render + sim where the instance
 *  params are available; `shapeHalfExtents` is the param-less fallback (static size). */
export function linkHalfExtents(link: RigLink, params: RigParams): Vec3 {
  const s = link.shape
  if (s.kind === 'box' && s.sizeParams) {
    const sz = resolvedBoxSize(s.size, s.sizeParams, params)
    return [sz[0] / 2, sz[1] / 2, sz[2] / 2]
  }
  if (s.kind === 'cylinder' && s.sizeParams) {
    const { radius, height } = resolvedCylinder(s, params)
    return [radius, height / 2, radius]
  }
  const box = linkCollisionBox(link)
  if (s.kind === 'mesh' && box && s.sizeParams) {
    // node scaling: the collider stretches with the visual node so the sim body tracks a param-reshaped mesh
    const f = resolvedMeshScale(s.sizeParams, params)
    return [(box[0] / 2) * f[0], (box[1] / 2) * f[1], (box[2] / 2) * f[2]]
  }
  return shapeHalfExtents(s, box)
}

/** A gripper link's grab reach (metres) with C-paramgeo applied: the largest `grip.radiusParams` entry resolved
 *  against the instance params (`params[param] × scale + add`, clamped - the entry's `axis` is ignored for a
 *  spherical reach), else the static `grip.radius`, else the host 0.2 m default. Sized to the param-sized
 *  pickup volumes (the EOAT vacuum box = tool size + skin). */
export function resolvedGrabReach(link: RigLink, params: RigParams): number {
  let reach = link.grip?.radius ?? 0.2
  for (const sp of link.grip?.radiusParams ?? []) {
    const resolved = resolvedRef(sp, params)
    if (resolved !== null && resolved > reach) reach = resolved
  }
  return reach
}

/** C-multigrab: a gripper link's pickup volume in the link's own frame: half-extents with C-paramgeo applied
 *  (`grip.zone.sizeParams`, resolved exactly like a box link's size) plus its link-local centre `offset` (where the
 *  tool actually engages: a fork's load rides on the tines, ahead of the grab frame). Null when the link declares
 *  no zone - the caller then falls back to the {@link resolvedGrabReach} sphere. A box zone is the right shape
 *  for a vacuum plate: a sphere wide enough to span the plate also reaches under and beside it, and a gripper
 *  lifts everything its volume holds, so the volume decides how many bodies the tool can pick. */
export function resolvedGrabZone(link: RigLink, params: RigParams): { half: Vec3; offset: Vec3 } | null {
  const zone = link.grip?.zone
  if (!zone) return null
  const s = resolvedBoxSize(zone.size, zone.sizeParams, params)
  const o = zone.offset
  return { half: [s[0] / 2, s[1] / 2, s[2] / 2], offset: o ? [o[0], o[1], o[2]] : [0, 0, 0] }
}

/** The place a gripper made for one part holds it (`grip.takes`), in the link's frame, and the limits on what it
 *  takes; null for a gripper that takes whatever is in its volume. */
export function resolvedGripTakes(link: RigLink): { part: string; at: Vec3; quat: Quat; snap: boolean; reach?: number; maxTurn?: number | Vec3 } | null {
  const t = link.grip?.takes
  if (!t) return null
  return {
    part: t.part,
    at: t.at ? [t.at[0], t.at[1], t.at[2]] : [0, 0, 0],
    quat: t.rotation ? qFromEulerXYZ([t.rotation[0], t.rotation[1], t.rotation[2]]) : [0, 0, 0, 1],
    snap: t.snap !== false,
    ...(t.reach !== undefined ? { reach: t.reach } : {}),
    ...(t.maxTurn !== undefined ? { maxTurn: typeof t.maxTurn === 'number' ? t.maxTurn : [t.maxTurn[0], t.maxTurn[1], t.maxTurn[2]] } : {}),
  }
}

/**
 * Host-computed cross-part geometry input for a placed part - the SDK-visible half of the seam-resolver
 * model (docs/seam-resolvers.md). Carries the part's world placement (so world-phase array distribution
 * puts rollers on a shared grid) plus any host-resolved seam struct. Optional + deterministic; `core`-only.
 */
export interface SeamContext {
  /** part world position (metres) */
  worldPos: Vec3
  /** part world yaw (radians) */
  worldRotY: number
  /** resolved grid anchor world point the pitch grid passes through; null/omitted = world origin */
  anchor?: readonly [number, number, number] | null
}

/** fposmod (floored modulo): positive remainder (shared with rollerGrid.ts). */
function fposmod(a: number, b: number): number {
  const r = a % b
  return r < 0 ? r + b : r
}

// The general per-link instance ceiling for the lattice (`grid`) and fixed-`count` forms, whose copies can
// be cloned scene nodes (EOAT cup GLBs, chain-transfer lanes) at one draw call each, so a tight budget.
const MAX_INSTANCES = 256
// The 1-D `distribute` form is only ever a bank of instanced primitives (roller beds, fence/guard-rail posts,
// platform support beams, all pooled InstancedMeshes), where each extra copy is ~16 floats sharing one draw
// call. The built-in roller bed has no cap at all.
// So it gets a far higher sanity ceiling, sized so no realistic bed truncates: 8192 copies is ~614 m at the
// 0.075 m roller pitch. The ceiling exists only to bound a pathological rig (a span ÷ a near-zero spacing)
// before it can OOM the tab; a genuine truncation is surfaced to the author (render buildRig's warnIfCapped).
export const MAX_DISTRIBUTE_INSTANCES = 8192
// The `pitch` form counts carriers, each its own kinematic body when posable: 365 moving carriers on a 100 m loop
// sorter measured 0.37 ms of physics a step, so this leaves room for the longest loops without letting a runaway
// span build thousands of bodies.
export const MAX_PITCH_INSTANCES = 1024

/** What to tell the author when this link's `pitch` row wants more copies than it holds at these params, else null:
 *  the copies would otherwise just spread out (a loop sorter's carriers drifting off their pitch). */
export function pitchCapMessage(link: RigLink, params: RigParams): string | null {
  const pitch = link.array?.pitch
  if (!pitch) return null
  const wanted = pitchArrayWanted(pitch, params)
  if (wanted <= MAX_PITCH_INSTANCES) return null
  return `"${link.name}" needs ${wanted} copies at this ${pitch.spanParam}, past the ${MAX_PITCH_INSTANCES} a pitch array holds: it has ${MAX_PITCH_INSTANCES}, so ctx.arrayCount and the row stop there. Shorten the span or widen the pitch.`
}

/** How many copies a `pitch` array wants for these params, round(span / pitch), before the MAX_PITCH_INSTANCES cap. */
export function pitchArrayWanted(pitch: NonNullable<NonNullable<RigLink['array']>['pitch']>, params: RigParams): number {
  const num = (name: string): number => {
    const v = params[name]
    return typeof v === 'number' && Number.isFinite(v) ? v : 0
  }
  let span = num(pitch.spanParam) * (pitch.spanScale ?? 1) + (pitch.spanAdd ?? 0)
  for (const t of pitch.spanTerms ?? []) span += num(t.param) * (t.scale ?? 1)
  span = Math.max(0, span)
  // +1e-9: a span of exactly n and a half pitches in decimal can land a hair under the half in binary (0.35 / 0.1)
  return pitch.pitch > 0 ? Math.max(1, Math.round(span / pitch.pitch + 1e-9)) : 1
}

/** Signed distance along the conveyor to the grid origin. Motion across
 * the bed or vertically leaves every local roller position unchanged. */
export function rollerGridOffset(seam: SeamContext): number {
  const f = forwardXZ(seam.worldRotY)
  const origin = seam.worldPos[0] * f.x + seam.worldPos[2] * f.z
  const anchor = seam.anchor
  return (anchor ? anchor[0] * f.x + anchor[2] * f.z : 0) - origin
}

/** World-phase distribution: copies are placed where `(W · flow axis)` is a multiple of `pitch` (offset by the
 *  anchor), so two collinear beds share grid lines with no snap-time communication - the SDK port of
 *  rollerStations' `anchor === null` path. Faithful to that function: phase from the part origin to the
 *  anchor, snap an FP-epsilon-short phase back to 0 so a grid-aligned seam keeps its edge copy. Placed along
 *  local +X (the conveyor flow axis); the perpendicular/vertical axes have no world-phase meaning. */
function worldPhaseDeltas(span: number, pitch: number, seam: SeamContext): Vec3[] {
  const hasAnchor = seam.anchor != null
  const toAnchor = rollerGridOffset(seam)
  let phase = fposmod(toAnchor, pitch)
  if (pitch - phase < 1e-6) phase = 0
  const lo = -span / 2
  const hi = span / 2
  const out: Vec3[] = []
  let x = phase + Math.ceil((lo - phase) / pitch) * pitch
  while (x < hi && out.length < MAX_DISTRIBUTE_INSTANCES) {
    // an anchored butt (a curve seam) owns the copy within half a pitch of the anchor. Drop ours so the seam
    // doesn't double up, exactly like rollerStations' anchored path. Collinear straight butts carry no anchor.
    if (!(hasAnchor && Math.abs(x - toAnchor) < pitch * 0.5)) out.push([x, 0, 0])
    x += pitch
  }
  return out.length ? out : [[0, 0, 0]]
}

/** One axis of a `grid` array resolved to instance coordinates. Two spacing modes:
 *   - default: usable = max(size − 2·margin, 0), count = floor(usable/pitch)+1
 *     clamped 1..64 - the cup bed's "fit as many as pitch allows" (actual spacing ≈ pitch).
 *   - `maxSpacing` (structure grid): ceil/OSHA semantics - count = spans+1 where spans = max(1, ceil(usable/
 *     maxSpacing)), so every gap stays ≤ maxSpacing. This mirrors a 1-D `distribute` and the
 *     built-in platform's supportPositions - an X×Z lattice of support columns at OSHA max column spacing.
 *  Either way the instances spread edge-to-edge across ±usable/2 (single instance → centred at 0). The spec's
 *  static size/pitch/margin stand in when a param doesn't resolve (a pre-schema scene's sparse instance params). */
function gridAxisCoords(axis: { sizeParam: string; pitchParam?: string; marginParam?: string; size?: number; pitch?: number; margin?: number; maxSpacing?: number }, params: RigParams, num: (name: string, fallback: number) => number): number[] {
  const size = num(axis.sizeParam, axis.size ?? 0)
  const margin = axis.marginParam !== undefined || axis.margin !== undefined ? Math.max(num(axis.marginParam ?? '', axis.margin ?? 0), 0) : 0
  const usable = Math.max(size - margin * 2, 0)
  let count: number
  if (axis.maxSpacing !== undefined && axis.maxSpacing > 0) {
    count = Math.min(64, Math.max(1, Math.ceil(usable / axis.maxSpacing)) + 1)
  } else {
    const pitch = Math.max(num(axis.pitchParam ?? '', axis.pitch ?? 0.1), 1e-4)
    // +1e-6 before floor: usable/pitch is FP-lossy (1.9/0.1 = 18.999…, not 19), and truncating that drops a
    // whole row - the epsilon rounds the near-integer up to the count the author means (a cup every `pitch`).
    count = Math.max(1, Math.min(64, Math.floor(usable / pitch + 1e-6) + 1))
  }
  if (count === 1) return [0]
  const start = -usable / 2
  const step = usable / (count - 1)
  return Array.from({ length: count }, (_, i) => start + i * step)
}

/** array-links: the per-instance offset delta (relative to a link's base offset) for each generated copy.
 *  `distribute` spreads N = ceil(span/maxSpacing)+1 copies evenly + centred across the span; with
 *  `worldPhase` (+ a `seam`) the copies instead sit on the world pitch grid so collinear beds align
 *  (docs/seam-resolvers.md). `count`+`step` places `params[count]` copies `step` apart (centred or growing
 *  from the base); `stepParams` (C-paramgeo) makes a `step` axis track an instance param - the chain
 *  transfer's lane spacing following its `distance` param - with the static axis as the fallback. `grid`
 *  crosses two param-driven axes into an X×Z lattice (the EOAT cup bed; see gridAxisCoords). `pitch` fits round(span /
 *  pitch) copies exactly `pitch` apart, centred. `showParam` is the link's switch (RigLink.showParam): false ⇒ zero
 *  deltas (mesh + collision vanish). The lattice and `count` forms are capped at MAX_INSTANCES (256), `pitch` at
 *  MAX_PITCH_INSTANCES (1024), and the always-instanced `distribute` form at the far higher MAX_DISTRIBUTE_INSTANCES. A
 *  non-array link (or one with no resolvable count) yields a single `[0,0,0]` (the link itself). */
export function arrayInstanceDeltas(array: NonNullable<RigLink['array']>, params: RigParams, seam?: SeamContext, showParam?: string): Vec3[] {
  if (!showParamShows(showParam, params)) return []
  const MAX = MAX_INSTANCES
  const num = (name: string, fallback: number): number => {
    const v = params[name]
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback
  }
  // End-omission for the 1-D forms: drop the first/last copy when the named boolean param is true, so two
  // barriers butt together without a doubled post at the junction (the built-in guard rail's omitPostStart/End).
  // "first" = the low end of the axis (−span/2). Never empties the array - a lone instance keeps at least itself.
  const trimEnds = (out: Vec3[]): Vec3[] => {
    const omitFirst = array.omitFirstParam ? params[array.omitFirstParam] === true : false
    const omitLast = array.omitLastParam ? params[array.omitLastParam] === true : false
    if (!omitFirst && !omitLast) return out
    let lo = 0
    let hi = out.length
    if (omitFirst && hi - lo > 1) lo++
    if (omitLast && hi - lo > 1) hi--
    return lo === 0 && hi === out.length ? out : out.slice(lo, hi)
  }
  if (array.grid) {
    const xs = gridAxisCoords(array.grid.x, params, num)
    const zs = gridAxisCoords(array.grid.z, params, num)
    // per-axis counts are already capped at 64; keep the total within the array budget by thinning the
    // larger axis (spacing degrades toward > pitch instead of the lattice silently truncating one corner)
    let cx = xs.length
    let cz = zs.length
    while (cx * cz > MAX) {
      if (cx >= cz) cx--
      else cz--
    }
    const thin = (coords: number[], n: number): number[] =>
      n === coords.length ? coords : n === 1 ? [0] : Array.from({ length: n }, (_, i) => coords[0]! + ((coords[coords.length - 1]! - coords[0]!) * i) / (n - 1))
    const out: Vec3[] = []
    for (const x of thin(xs, cx)) for (const z of thin(zs, cz)) out.push([x, 0, z])
    return out
  }
  if (array.distribute) {
    const { axis, spanParam, spanAdd, maxSpacing, worldPhase } = array.distribute
    const span = Math.max(0, num(spanParam, 0) + (spanAdd ?? 0))
    // world-phase (opt-in): flow-axis grid alignment across parts; needs the placement seam. Falls back to
    // centred distribution when no seam is supplied (e.g. a bare geometry-eval call) so it stays deterministic.
    if (worldPhase && seam && axis === 0 && span > 0 && maxSpacing > 0) {
      return trimEnds(worldPhaseDeltas(span, maxSpacing, seam))
    }
    const numSpans = Math.max(1, Math.min(MAX_DISTRIBUTE_INSTANCES - 1, Math.ceil(span / maxSpacing)))
    const step = span / numSpans
    const out: Vec3[] = []
    for (let i = 0; i <= numSpans; i++) {
      const d: Vec3 = [0, 0, 0]
      d[axis] = -span / 2 + i * step
      out.push(d)
    }
    return trimEnds(out)
  }
  if (array.pitch) {
    const { axis, pitch } = array.pitch
    const n = Math.min(MAX_PITCH_INSTANCES, pitchArrayWanted(array.pitch, params))
    const out: Vec3[] = []
    for (let i = 0; i < n; i++) {
      const d: Vec3 = [0, 0, 0]
      d[axis] = (i - (n - 1) / 2) * pitch
      out.push(d)
    }
    return trimEnds(out)
  }
  const n = Math.max(1, Math.min(MAX, Math.round(array.count === undefined && typeof array.copies === 'number' ? array.copies : num(array.count ?? '', 1))))
  // C-paramgeo: a stepParams entry replaces one static `step` axis with `params[param] × scale + add`
  // (same resolution as a link's offsetParams - sign-free), so e.g. lane spacing follows a live param.
  const step = resolvedOffset(array.step ?? [0, 0, 0], array.stepParams, params)
  const base = array.centered ? -(n - 1) / 2 : 0
  const out: Vec3[] = []
  for (let i = 0; i < n; i++) {
    const k = base + i
    out.push([k * step[0], k * step[1], k * step[2]])
  }
  return trimEnds(out)
}

export { copyGripName, parseCopyGripName } from '../parts/partPackage'

/** A posable array link as a behavior is told about it: what `ctx.arrayCount` resolves from its params. */
export interface PosableArraySpec {
  name: string
  array: NonNullable<RigLink['array']>
  showParam?: string
  /** a magazine link ({@link RigLink.magazine}): its declaration, and where its first copy stands at rest */
  magazine?: NonNullable<RigLink['magazine']>
  offset?: Vec3Tuple
  offsetParams?: SizeParamRef[]
  /** any other row: how its link rests in its parent's frame, for an axis its script does not command */
  rest?: Pick<RigLink, 'offset' | 'offsetParams' | 'rotation' | 'rotationParams' | 'quat'>
  /** a magazine link: its rest rotation, which its copies keep */
  quat?: Quat
  /** a magazine link: the centre of its grip zone in the link's frame, when not the link's origin. An item
   *  stands there in a copy, so a starting item is made there */
  gripOffset?: Vec3Tuple
  /** a magazine link under another link: the links above it, root first, and the joints that move them (with the
   *  joint each follower follows). The magazine poses them with the placed copy's params and the joints as they
   *  stand, to make its starting items where its positions are. A rig that inclines carries its incline too */
  chain?: { links: RigLink[]; joints: RigJoint[]; inclineParam?: string; maxInclineDeg?: number }
}

/** The rig's posable array links (`array.posable`), as the JSON a behavior is created with, or undefined when it has
 *  none. The behavior resolves each count with its own params, the ones the sim builds the instance bodies from. */
export function posableArraysJson(geometry: { kind: string; links?: readonly RigLink[] }): string | undefined {
  if (geometry.kind !== 'rig' || !geometry.links) return undefined
  const byName = new Map(geometry.links.map((l) => [l.name, l]))
  const allJoints = (geometry as { joints?: readonly RigJoint[] }).joints ?? []
  const { inclineParam, maxInclineDeg } = geometry as { inclineParam?: string; maxInclineDeg?: number }
  const incline = inclineParam !== undefined ? { inclineParam, ...(maxInclineDeg !== undefined ? { maxInclineDeg } : {}) } : {}
  const restOf = (l: RigLink): Pick<PosableArraySpec, 'quat' | 'gripOffset' | 'chain'> => {
    const links: RigLink[] = []
    for (let up = l.parent !== undefined ? byName.get(l.parent) : undefined, guard = 0; up && guard < 64; up = up.parent !== undefined ? byName.get(up.parent) : undefined, guard++) {
      // what poses the link, without what it holds or stores
      const pose: RigLink = { ...up }
      delete pose.array
      delete pose.grip
      delete pose.magazine
      links.unshift(pose)
    }
    const names = new Set(links.map((x) => x.name))
    const joints = allJoints.filter((j) => names.has(j.link))
    // a follower is posed from its leader's value, so the leader comes too (its own link need not be in the chain)
    for (const j of [...joints]) {
      const leader = j.mimic ? allJoints.find((x) => x.name === j.mimic!.joint) : undefined
      if (leader && !joints.includes(leader)) joints.push(leader)
    }
    const own = restQuatOf(l)
    const o = l.grip?.zone?.offset
    const gripOffset = o && (o[0] !== 0 || o[1] !== 0 || o[2] !== 0) ? { gripOffset: [o[0], o[1], o[2]] as Vec3Tuple } : {}
    return { ...(own !== IDENTITY_QUAT ? { quat: own } : {}), ...gripOffset, ...(links.length > 0 ? { chain: { links, joints, ...incline } } : {}) }
  }
  const specs: PosableArraySpec[] = geometry.links
    .filter((l) => l.array?.posable === true)
    .map((l) => ({
      name: l.name,
      array: l.array!,
      ...(l.showParam ? { showParam: l.showParam } : {}),
      ...(l.magazine ? { magazine: l.magazine, offset: l.offset, ...(l.offsetParams ? { offsetParams: l.offsetParams } : {}), ...restOf(l) }
        : { rest: { offset: l.offset, offsetParams: l.offsetParams, rotation: l.rotation, rotationParams: l.rotationParams, quat: l.quat } }),
    }))
  return specs.length ? JSON.stringify(specs) : undefined
}

/** Where each copy of a posable array rests, in the frame of its link's parent. */
export function posableRestPlaces(arraysJson: string | undefined, name: string, params: RigParams): Vec3[] {
  const spec = arraysJson ? (JSON.parse(arraysJson) as PosableArraySpec[]).find(a => a.name === name) : undefined
  if (!spec?.rest) return []
  const link = { name, shape: { kind: 'frame' }, ...spec.rest } as RigLink
  const at = resolvedOffset(link.offset, link.offsetParams, params)
  const quat = restQuatOf(link, params)
  return arrayInstanceDeltas(spec.array, params, undefined, spec.showParam).map(d => {
    const r = qApply(quat, d)
    return [at[0] + r[0], at[1] + r[1], at[2] + r[2]]
  })
}

/** A mesh or frame link's declared collision box (its full size), or undefined: `collision: { box }` on the link. */
export function linkCollisionBox(link: { collision?: RigLink['collision'] }): Vec3Tuple | undefined {
  return typeof link.collision === 'object' ? link.collision.box : undefined
}

/** Box half-extents approximating a link shape - the kinematic collision proxy for cargo pushing. A mesh or a
 *  frame uses the link's declared collision `box` (pass it in: {@link linkCollisionBox}), or zero (no body - the
 *  sim skips one for it). */
export function shapeHalfExtents(shape: RigShape, meshBox?: Vec3Tuple): Vec3 {
  switch (shape.kind) {
    case 'box':
      return [shape.size[0] / 2, shape.size[1] / 2, shape.size[2] / 2]
    case 'cylinder':
      return [shape.radius, shape.height / 2, shape.radius]
    case 'surface':
    case 'cone':
      return [0, 0, 0] // render-only schematic cue: no collision body (cargo passes through)
    case 'mesh':
      return meshBox ? [meshBox[0] / 2, meshBox[1] / 2, meshBox[2] / 2] : [0, 0, 0]
    case 'frame':
      // transform-only, unless it declares a collision box (a solid whose look comes from geometry())
      return meshBox ? [meshBox[0] / 2, meshBox[1] / 2, meshBox[2] / 2] : [0, 0, 0]
    case 'label':
      return [0, 0, 0] // render-only text plane: no collision body
    case 'leg':
      return [0, 0, 0] // support-leg trestle row: structural, render-only (cargo never touches it)
  }
}
