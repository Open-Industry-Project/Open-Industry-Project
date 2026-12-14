// The BoxFrame the worker posts: every live cargo row (pose, size, colour, owner) plus what each part's behavior
// produced this step - joints, lamps, tags, beam hits, speeds, displays, marks, dressings. Reads SimWorld's state only.
import type { BoxFrame, CargoShapeRef, FrameBeamHit, FrameDressing } from '../core/frame'
import type { CargoMarkValue } from '../core/parts/partPackage'
import type { SubPose } from '../core/rig/rigPose'
import { marksOf } from './worldTypes'
import type { BehaviorRecord, LiveBox, UnitLoad } from './worldTypes'

/** Only columns fixed at spawn live in the template. Ownership, marks and loads can change in place. */
export class FrameTemplate {
  rev = -1
  buffer = new ArrayBuffer(0)
  shapes?: (string | null)[]
}

/** the frame for this step; `snap` is the batched pose rows */
export function buildFrame(
  template: FrameTemplate,
  rev: number,
  boxes: readonly LiveBox[],
  snap: Float32Array,
  behaviors: readonly BehaviorRecord[],
  units: ReadonlySet<UnitLoad>,
  liveDressings: ReadonlyMap<number, ReadonlyMap<string, FrameDressing>>,
  liveSpeeds: ReadonlyMap<string, number>,
  simTime: number,
  shapeRefs: ReadonlyMap<string, CargoShapeRef> = new Map(),
): BoxFrame {
  const count = boxes.length
  // The worker transfers these columns together. Keep the byte columns last for float alignment.
  const bytes = count * Float32Array.BYTES_PER_ELEMENT
  const rebuild = template.rev !== rev
  const buffer = rebuild ? new ArrayBuffer(14 * bytes + 2 * count) : template.buffer.slice(0)
  const ids = new Uint32Array(buffer, 0, count)
  const positions = new Float32Array(buffer, bytes, count * 3)
  const quats = new Float32Array(buffer, 4 * bytes, count * 4)
  const halfExtents = new Float32Array(buffer, 8 * bytes, count * 3)
  const colors = new Float32Array(buffer, 11 * bytes, count * 3)
  const kinds = new Uint8Array(buffer, 14 * bytes, count)
  const caps = new Uint8Array(buffer, 14 * bytes + count, count)
  const partIds: (string | null)[] = []
  if (rebuild) {
    let shapes: (string | null)[] | undefined
    for (let i = 0; i < count; i++) {
      const box = boxes[i]!
      if (box.shapeKey !== undefined) (shapes ??= new Array<string | null>(count).fill(null))[i] = box.shapeKey
      ids[i] = box.id
      kinds[i] = box.kind
      caps[i] = box.caps
      colors[i * 3] = box.color[0]
      colors[i * 3 + 1] = box.color[1]
      colors[i * 3 + 2] = box.color[2]
      halfExtents[i * 3] = box.hx
      halfExtents[i * 3 + 1] = box.hy
      halfExtents[i * 3 + 2] = box.hz
    }
    // Each frame must own its buffer. The worker transfers it and headless callers may retain it.
    template.buffer = buffer.slice(0)
    template.shapes = shapes
    template.rev = rev
  }
  const shapes = template.shapes?.slice()
  let loads: (string | null)[] | undefined
  let marks: Record<string, Record<string, CargoMarkValue>> | undefined
  for (let i = 0; i < count; i++) {
    const box = boxes[i]!
    if (box.load !== null) (loads ??= new Array<string | null>(count).fill(null))[i] = box.load
    if (box.partId) {
      const m = marksOf(box)
      if (m && Object.keys(m).length) (marks ??= {})[box.partId] = m
    }
    partIds.push(box.partId ?? box.ownerId)
    const o = i * 7
    positions[i * 3] = snap[o] as number
    positions[i * 3 + 1] = snap[o + 1] as number
    positions[i * 3 + 2] = snap[o + 2] as number
    quats[i * 4] = snap[o + 3] as number
    quats[i * 4 + 1] = snap[o + 4] as number
    quats[i * 4 + 2] = snap[o + 5] as number
    quats[i * 4 + 3] = snap[o + 6] as number
  }
  // rig joint + setSubPose commands this step, keyed by part id, for the view to animate rig visuals;
  // plus any PLC tags behaviors wrote (the part→PLC half of the bus), keyed by part id for the controller.
  let joints: Record<string, Record<string, number>> | undefined
  let subPoses: Record<string, Record<string, SubPose>> | undefined
  let copySpeeds: Record<string, Record<string, number[]>> | undefined
  let lamps: Record<string, Record<string, boolean>> | undefined
  let tags: Record<string, Record<string, number | boolean | string>> | undefined
  // C-drive: the live root pose of any part that has driven its base (ctx.drive), keyed by part id, so the
  // view can move the part visual's root (the saved scene pose stays put - only the running pose moves).
  let basePoses: Record<string, { pos: [number, number, number]; yaw: number }> | undefined
  // C-convey visual follow: the effective (tag-gated / tag-commanded) speed each conveying behavior drove
  // this step (the same value tickBehaviors recorded for the spawner interlock: linear m/s; arc omega
  // rad/s), so the view scrolls the belt fabric / spins the rollers at the speed the PLC actually set.
  let conveyorSpeeds: Record<string, number> | undefined
  // C-sensing: each behavior's beam results this step (castBeam, the ctx.sense input), keyed by part id,
  // so the view draws beam lines from the sim's own answer instead of re-casting on the main thread.
  let beamHits: Record<string, Record<string, FrameBeamHit>> | undefined
  const refs = shapes && shapeRefs.size > 0 ? Object.fromEntries(shapeRefs) : undefined
  // An authored unit load's own attributes are its unit's marks.
  for (const u of units) if (u.partId && Object.keys(u.marks).length) (marks ??= {})[u.partId] = { ...u.marks }
  // dressings on loads, each riding its anchor (removeBox drops a dressing with its anchor)
  let dressings: FrameDressing[] | undefined
  if (liveDressings.size > 0) {
    dressings = []
    for (const m of liveDressings.values()) for (const d of m.values()) dressings.push(d)
  }
  // C-report: each behavior's effective param values this step (ctx.report), keyed by part id - the
  // Inspector's live readout source. Measured from the behavior's own output, never re-derived.
  let values: Record<string, Record<string, number | boolean>> | undefined
  // C-display: each behavior's named display values this step (ctx.display), keyed by part id - what the
  // view paints on that part's screens/labels. Same measured-not-re-derived rule as `values`: the number
  // on the panel is the one the step computed, not a host-side re-read of the tag it came from.
  let displays: Record<string, Record<string, number | boolean | string>> | undefined
  for (const b of behaviors) {
    if (!b.partId) continue
    if (b.joints && Object.keys(b.joints).length > 0) (joints ??= {})[b.partId] = b.joints
    if (b.subPoses && Object.keys(b.subPoses).length > 0) (subPoses ??= {})[b.partId] = b.subPoses
    if (b.copySpeeds) (copySpeeds ??= {})[b.partId] = b.copySpeeds
    if (b.lamps && Object.keys(b.lamps).length > 0) (lamps ??= {})[b.partId] = b.lamps
    if (b.values && Object.keys(b.values).length > 0) (values ??= {})[b.partId] = b.values
    if (b.displays && Object.keys(b.displays).length > 0) (displays ??= {})[b.partId] = b.displays
    if (b.tags && Object.keys(b.tags).length > 0) (tags ??= {})[b.partId] = b.tags
    if (b.beamHits && Object.keys(b.beamHits).length > 0) (beamHits ??= {})[b.partId] = b.beamHits
    if (b.mobile) (basePoses ??= {})[b.partId] = { pos: b.pos, yaw: Math.atan2(-b.fwd[2], b.fwd[0]) }
    if (b.entry || b.conveyorEntries) {
      const v = liveSpeeds.get(b.partId)
      if (v !== undefined) (conveyorSpeeds ??= {})[b.partId] = v
    }
  }
  return { count, ids, positions, quats, halfExtents, colors, kinds, caps, partIds, simTime, ...(joints ? { joints } : {}), ...(subPoses ? { subPoses } : {}), ...(copySpeeds ? { copySpeeds } : {}), ...(lamps ? { lamps } : {}), ...(values ? { values } : {}), ...(displays ? { displays } : {}), ...(tags ? { tags } : {}), ...(basePoses ? { basePoses } : {}), ...(conveyorSpeeds ? { conveyorSpeeds } : {}), ...(beamHits ? { beamHits } : {}), ...(dressings ? { dressings } : {}), ...(marks ? { marks } : {}), ...(shapes ? { shapes } : {}), ...(refs ? { shapeRefs: refs } : {}), ...(loads ? { loads } : {}) }
}
