// Custom rig parts in the running world: each rig's link bodies, driven every step to the FK pose of its behavior's
// latest joint commands (FK shared with the renderer via core/rig/rigPose) so the links push cargo where the visual shows
// them, and its grippers, which take hold of cargo through the holds and carry it rigidly. SimWorld builds each rig's
// bodies (rigBuild.ts), hands the instance over here and drives it once per step, after tickBehaviors.
import { nextActive, setActive } from './activeRows'
import { motionTrig } from '../core/motionTrig'
import type { RigidWorld } from './rigidWorld'
import { composePose } from '../core/cargoAssembly'
import { quatAt, vecAt } from '../core/cargoGeometry'
import type { RigLink } from '../core/parts/partPackage'
import { CARGO_CAP_FORK_POCKETS } from '../core/frame'
import { forkEntryProblem } from '../core/pallet'
import { reportPartDiagnostic } from '../core/parts/partDiagnostics'
import { arrayInstanceDeltas, measuredJointValue, parseCopyGripName, posedInstanceInto, POSE_STRIDE, resolvedGripTakes, rigLinkIndex } from '../core/rig/rigPose'
import type { Quat, Vec3 } from '../core/rig/rigPose'
import type { BodyHolds } from './bodyHolds'
import type { CargoRegistry } from './cargoRegistry'
import type { CheckpointDecline } from './checkpointIssue'
import { GripAction, gripTool } from './gripState'
import { KinematicTargets } from './kinematicTargets'
import { reportUnknownRigNames } from './rigBuild'
import { resolveRigPoses, RigKinematics } from './rigKinematics'
import type { SensorRegistry } from './sensorRegistry'
import { flatRecEq, snapshotRigInputs, subPosesEq } from './worldTypes'
import type { LiveBox, RigInstance } from './worldTypes'

/** scratch for one posable array instance's local pose (position + quaternion) */
const INST = new Float64Array(7)

export class RigDriver {
  // Custom rig parts: kinematic collision body per link, driven each step by the behavior's joint output
  // (FK shared with the renderer via core/rig/rigPose) so the links push cargo where the visual shows them.
  // Read anywhere (the frame's film web, bodyStats); added to only through add().
  readonly rigs: RigInstance[] = []
  private readonly targets: KinematicTargets
  private readonly kinematics = new RigKinematics()
  private active = new Uint32Array(0)
  /** the rigs the last drive() posed: their links may have moved on the step that followed (drivenContacts.ts) */
  readonly moved: RigInstance[] = []

  constructor(
    private readonly bodyInterface: RigidWorld,
    private readonly cargo: CargoRegistry,
    private readonly holds: BodyHolds,
    private readonly sensors: SensorRegistry,
    private readonly rigMsByPart: Map<string, number>,
    native: boolean,
    /** Lift products out of fixtures and return one anchor per load. */
    private readonly gripTargets: (picked: LiveBox[]) => LiveBox[],
  ) {
    this.targets = new KinematicTargets(bodyInterface, native)
  }

  /** a rig built for a part: driven from the next step on */
  add(rig: RigInstance): void {
    this.kinematics.bind(rig)
    rig.rec.rigIndex = this.rigs.length
    this.rigs.push(rig)
    if (this.rigs.length > this.active.length * 32) {
      const words = new Uint32Array(Math.max(1, this.active.length * 2))
      words.set(this.active)
      this.active = words
    }
    this.wake(rig.rec.rigIndex)
  }

  /** The rigid world already has the link bodies. Resume the current settle pass
   * and carry from the captured offsets without moving any bodies on restore. */
  capture(decline?: CheckpointDecline) {
    const restoreHolds = this.holds.captureHolds(this.rigs)
    if (!restoreHolds) {
      decline?.({ reason: 'grip' })
      return null
    }
    const active = this.active.slice()
    const moved = this.moved.map(r => r.rec.rigIndex!)
    const saved = this.rigs.map(({ rec, applied, settleSteps, poseBuf, grips }) => ({
      id: rec.partId, applied: structuredClone(applied), settleSteps, poseBuf: poseBuf?.slice(),
      grips: Array.from(grips, ([name, slot]) => [name, this.holds.grips.checkpoint(slot)] as const),
      beams: rec.partId ? this.sensors.beamsOf(rec.partId)?.map(({ origin, dir }) => structuredClone({ origin, dir })) : undefined,
    }))
    return (target: RigDriver) => {
      if (target.rigs.length !== saved.length) throw new Error('Rig count changed during restore')
      for (const [i, state] of saved.entries()) {
        const rig = target.rigs[i]!
        if (rig.rec.partId !== state.id) throw new Error('Rig order changed during restore')
        rig.applied = structuredClone(state.applied)
        rig.settleSteps = state.settleSteps
        rig.poseBuf = state.poseBuf?.slice()
        for (const [name, data] of state.grips) rig.grips.set(name, target.holds.grips.restore(data))
        if (state.id && state.beams) {
          const beams = target.sensors.beamsOf(state.id)!
          state.beams.forEach((beam, j) => Object.assign(beams[j]!, structuredClone(beam)))
        }
      }
      target.active = active.slice()
      for (const index of moved) target.moved.push(target.rigs[index]!)
      restoreHolds(target.holds, target.rigs)
    }
  }

  wake(index: number): void {
    setActive(this.active, index, true)
  }

  // Drive each rig's link bodies to the FK pose for the latest joint commands (after tickBehaviors),
  // then resolve gripper commands so a closed gripper carries cargo. `perfParts` times each rig into rigMsByPart.
  drive(perfParts: boolean): void {
    this.moved.length = 0
    if (this.rigs.length === 0) return
    const targets = this.targets
    for (let i = nextActive(this.active, 0); i < this.rigs.length; i = nextActive(this.active, i + 1)) {
      const rig = this.rigs[i]!
      const tr = perfParts ? performance.now() : 0
      const rec = rig.rec
      const rk = rec.partId ?? '#anon'
      // C-drive: a mobile part (one that called ctx.drive) has a live root pose on its behavior record that has
      // moved off the saved scene pose; compose the rig from it so the kinematic bodies follow as it navigates.
      const rootPos = rec.mobile ? rec.pos : rig.pos
      const rootYaw = rec.mobile ? motionTrig.atan2(-rec.fwd[2], rec.fwd[0]) : rig.rotationY
      // A stationary rig settles once before its bodies sleep. Its grippers can still poll for cargo.
      const ap = rig.applied
      const sameInputs =
        !!ap && ap.mobile === !!rec.mobile && ap.rx === rootPos[0] && ap.ry === rootPos[1] && ap.rz === rootPos[2] && ap.yaw === rootYaw &&
        flatRecEq(rec.joints, ap.joints) && flatRecEq(rec.grips, ap.grips) && subPosesEq(rec.subPoses, ap.subPoses)
      if (sameInputs && rig.settleSteps) {
        const poll = rec.gripsOn && rec.grips && this.cargo.boxes.length && this.holds.grips.needsCargo(rig)
        if (!rec.gripsOn && !rec.mobile) setActive(this.active, i, false)
        if (rig.settleSteps === 1 || poll) targets.flush()
        if (rig.settleSteps === 1) {
          // Stop any residual velocity from drifting the links until their next motion command.
          for (const { id } of rig.bodies) this.bodyInterface.sleep(id)
          rig.settleSteps = 2
        }
        if (poll) {
          rec.feedbackRev = (rec.feedbackRev ?? 0) + 1
          this.handleGrips(rig, rig.poseBuf ?? resolveRigPoses(rig), rigLinkIndex(rig.geo))
        }
        if (perfParts) this.rigMsByPart.set(rk, (this.rigMsByPart.get(rk) ?? 0) + (performance.now() - tr))
        continue
      }
      rig.settleSteps = sameInputs ? 1 : 0
      // what the part reads back is written below (its measured joints, what its grippers hold)
      rec.feedbackRev = (rec.feedbackRev ?? 0) + 1
      if (!sameInputs) rig.applied = snapshotRigInputs(rec, rootPos, rootYaw)
      reportUnknownRigNames(rig)
      // joint feedback: record the host-applied (clamped-to-limits) joint pose so the behavior reads it
      // next tick via ctx.measured.joints (the closed-loop read half). Mirrors the clamp FK applies, and a joint that
      // turns without end reads wrapped, as its servo does; only joints the script commanded this tick update, the
      // rest hold position.
      if (rig.rec.joints) {
        const measured = (rig.rec.measuredJoints ??= {})
        for (const j of rig.geo.joints) {
          const cmd = rig.rec.joints[j.name]
          if (cmd !== undefined) {
            measured[j.name] = measuredJointValue(j, cmd, rig.params)
          }
        }
      }
      const emitters = rec.partId ? this.sensors.beamsOf(rec.partId) : undefined
      const grips = rec.gripsOn || rig.grips.size
      // A visual-only rig still publishes measured joints and feedback revisions.
      if (!rig.poseBuf && !rig.bodies.length && !grips && !emitters?.length) {
        this.moved.push(rig)
        if (perfParts) this.rigMsByPart.set(rk, (this.rigMsByPart.get(rk) ?? 0) + (performance.now() - tr))
        continue
      }
      const poses = sameInputs && !rec.mobile && rig.poseBuf ? rig.poseBuf : resolveRigPoses(rig)
      targets.drive(rig, poses, emitters, !ap)
      // Open commands still need to release a held load or reset a taken gripper.
      if (grips) {
        targets.flush()
        this.handleGrips(rig, poses, rigLinkIndex(rig.geo))
      }
      this.moved.push(rig)
      if (perfParts) this.rigMsByPart.set(rk, (this.rigMsByPart.get(rk) ?? 0) + (performance.now() - tr))
    }
    targets.flush()
  }

  // where copy `index` of the posable array at link `li` stands in the world, its link standing at `link`; undefined
  // for a copy outside the row (its gripper then does nothing)
  private copyGripPose(rig: RigInstance, li: number, link: { pos: Vec3; quat: Quat }, index: number): { pos: Vec3; quat: Quat } | undefined {
    const l = rig.geo.links[li]!
    if (!l.array?.posable) return undefined
    // All copies share the same rest layout, including grippers with no collision body.
    const offsets = rig.gripOffsets ??= new Map<number, Vec3[]>()
    let row = offsets.get(li)
    if (!row) {
      row = arrayInstanceDeltas(l.array, rig.params, undefined, l.showParam)
      offsets.set(li, row)
    }
    const rest = row[index]
    if (!rest) return undefined
    posedInstanceInto(INST, rig.geo, li, rig.rec.joints ?? {}, rig.rec.subPoses, rig.params, rig.inclineRad, rig.rec.subPoses?.[l.name]?.instances?.[index], rest)
    const { p, q } = composePose({ p: link.pos, q: link.quat }, {
      p: [INST[0]! * rig.scale, INST[1]! * rig.scale, INST[2]! * rig.scale], q: quatAt(INST, 3),
    })
    return { pos: p, quat: q }
  }

  private handleGrips(rig: RigInstance, world: Float64Array, linkIdx: ReadonlyMap<string, number>): void {
    const state = this.holds.grips
    const cmds = rig.rec.grips ?? {}
    const names = new Set(Object.keys(cmds))
    for (const name of rig.grips.keys()) names.add(name)
    let batch = state.plan(rig, names, !!this.cargo.boxes.length)
    let at = 0
    let captured = false
    for (const name of names) {
      const action = batch[at]
      at += 2
      if (action === GripAction.idle) continue
      if (action === GripAction.open) {
        state.release(rig, name, false, this.holds)
        continue
      }
      // A posable array grips from the live pose of its named copy.
      const copy = linkIdx.has(name) ? null : parseCopyGripName(name)
      const li = linkIdx.get(copy?.link ?? name)
      if (li === undefined) continue
      const link = rig.geo.links[li]!
      const offset = li * POSE_STRIDE
      const base = { pos: vecAt(world, offset), quat: quatAt(world, offset + 3) }
      const frame = copy ? this.copyGripPose(rig, li, base, copy.index) : base
      if (!frame) continue
      if (action === GripAction.carry) {
        state.follow(rig.grips.get(name)!, frame, this.holds)
        continue
      }

      let picked = state.pickup(this.cargo, this.holds.holders, frame, link, rig)
      if (!picked.length) continue
      const seat = resolvedGripTakes(link)
      if (seat) picked = state.select(picked, frame, seat, rig.scale)
      if (!picked.length) continue
      const anchors = this.gripTargets(picked)
      if (!anchors.length) continue
      // A seat sets the exact place of the whole product.
      const tool = seat ? undefined : gripTool(link, rig, frame)
      for (const box of anchors) this.holds.claim(box, { kind: 'grip', rig, gripper: name }, tool)
      const faces = state.capture(rig, name, anchors, frame, seat)
      this.checkForkFit(rig, link, anchors, faces)
      captured = true
      if (state.invalidated(rig)) {
        batch = state.plan(rig, names, !!this.cargo.boxes.length)
        captured = false
      }
    }

    // Publish after all transfers, including an explicit false for a released hand.
    const heldNow: Record<string, boolean> = {}
    let widths: Record<string, number> | undefined
    if (captured) batch = state.plan(rig, names, !!this.cargo.boxes.length)
    at = 1
    for (const name of names) {
      const reach = batch[at]!
      at += 2
      heldNow[name] = reach >= 0
      if (reach >= 0) (widths ??= {})[name] = reach
    }
    rig.rec.heldGrips = heldNow
    rig.rec.heldWidths = widths
  }

  /** Report fork settings that miss the channels without changing the pickup. */
  private checkForkFit(rig: RigInstance, link: RigLink, picked: readonly LiveBox[], faces: Float64Array): void {
    const forks = link.grip?.forks
    if (!forks) return
    const fromParam = forks.spreadParam !== undefined ? rig.params[forks.spreadParam] : undefined
    const spread = typeof fromParam === 'number' && Number.isFinite(fromParam) ? fromParam : forks.spread
    if (spread === undefined) return
    const s = rig.scale
    picked.forEach((box, i) => {
      if ((box.caps & CARGO_CAP_FORK_POCKETS) === 0) return
      const face = faces[i] ? 'short' : 'long'
      const problem = forkEntryProblem(box.hx * 2, box.hz * 2, face, { spread: spread * s, bladeWidth: forks.bladeWidth * s, bladeThickness: forks.bladeThickness * s })
      if (problem) reportPartDiagnostic({ source: 'fit', partId: rig.rec.partId ?? '', message: problem })
    })
  }

  /** drop these rigs (their part is rebuilt or deleted; its group tears down the bodies) */
  remove(rigs: readonly RigInstance[]): void {
    const gone = new Set(rigs)
    // Flow facts read the previous step's movers before drive() rebuilds the list.
    // Keep its array identity and drop bodies about to be destroyed by a live edit.
    let moved = 0
    for (const r of this.moved) if (!gone.has(r)) this.moved[moved++] = r
    this.moved.length = moved
    let n = 0
    for (const r of this.rigs) {
      if (gone.has(r)) {
        r.rec.rigIndex = undefined
        continue
      }
      const index = r.rec.rigIndex!
      if (n !== index) setActive(this.active, n, !!(this.active[index >>> 5]! & (1 << (index & 31))))
      r.rec.rigIndex = n
      this.rigs[n++] = r
    }
    if (n & 31) this.active[n >>> 5]! &= (1 << (n & 31)) - 1
    this.active.fill(0, Math.ceil(n / 32))
    this.rigs.length = n
  }

  /** drop every rig (their bodies are torn down via their part groups; these are just stale refs) */
  clear(): void {
    this.targets.clear()
    this.moved.length = 0
    this.active = new Uint32Array(0)
    this.rigs.length = 0
  }
}
