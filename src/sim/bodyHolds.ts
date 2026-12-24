// Who holds each live cargo body - a rig gripper, the walking pilot's carry, or a pin - and the per-step steering of
// what the pilot carries. Every hold goes through claim() / letGo() here. SimWorld owns one; the cargo registry asks
// it to let go of a piece before a unit is taken apart and to forget a body leaving the world.
import { holdCargo, holdKind } from './cargoSlots'
import { GripState } from './gripState'
import type { RigidWorld } from './rigidWorld'
import { geometry, quatAt, vecAt } from '../core/cargoGeometry'
import { boxById } from './worldTypes'
import type { BodyHolder, GripTool, LiveBox, PartGroup, PlaceBody } from './worldTypes'

/** a rig gripper as a holder sees it (BodyHolder's `grip` rig) */
type GripRig = NonNullable<Extract<BodyHolder, { kind: 'grip' }>['rig']>

const enum Motion { Stop = 1, Wake = 2, GravityOff = 4, GravityOn = 8, Dynamic = 16, Kinematic = 32, Pinned = 64 }

export class BodyHolds {
  /**
   * Who holds each live cargo body (by frame body id): one holder at a time, and every hold goes through
   * claim / letGo. Without one table, the rig gripper, the pilot's carry and the pin/drag freeze would each flip
   * a body's motion type on their own, blind to the others: the pilot "picking up" a box an AGV carries would get
   * the Drop prompt while the gripper kept teleporting it, and unpinning a gripped box would turn it dynamic under
   * the gripper. Each claim releases the previous holder first.
   * A body with no entry is plain dynamic cargo. Read anywhere; written only by this class.
   */
  readonly holders = new Map<number, BodyHolder>()
  readonly grips = new GripState()
  /** A compound load shares one holder. Rebind its rig without claiming the load a second time. */
  captureHolds(rigs: readonly GripRig[]) {
    const indices = new Map(rigs.map((rig, index) => [rig, index]))
    const owners = [...new Set(this.holders.values())]
    const index = new Map(owners.map((owner, i) => [owner, i]))
    for (const h of owners) if (h.kind === 'grip' && h.rig && !indices.has(h.rig)) return null
    const saved = structuredClone({
      owners: owners.map(h => h.kind === 'grip' ? { ...h, rig: h.rig ? indices.get(h.rig)! : null } : h),
      members: Array.from(this.holders, ([id, holder]) => [id, index.get(holder)!] as const),
      pilot: this.pilotHeld,
    })
    return (target: BodyHolds, rigs: readonly GripRig[]) => {
      const { owners, members, pilot } = structuredClone(saved)
      const holders: BodyHolder[] = owners.map(h => h.kind === 'grip' ? { ...h, rig: h.rig === null ? null : rigs[h.rig]! } : h)
      for (const [id, index] of members) target.holders.set(id, holders[index]!)
      for (const [id, goal] of pilot) target.pilotHeld.set(id, goal)
    }
  }

  /** cargo parts held by the pilot: part id -> world-space target pose the body chases each step */
  private readonly pilotHeld = new Map<string, { x: number; y: number; z: number; yaw: number }>()

  /** `boxes` and `partGroups` are the world's live cargo list and part groups, read (never written) here; `placeBody`
   *  is how a hold sets a body's pose (CargoRegistry.placeBody); `relayer` puts a body on the object layer its holder
   *  calls for, when a hold begins or ends (CargoRegistry.relayer) */
  constructor(
    private readonly bodies: RigidWorld,
    private readonly boxes: readonly LiveBox[],
    private readonly partGroups: ReadonlyMap<string, PartGroup>,
    private readonly placeBody: PlaceBody,
    private readonly relayer: (box: LiveBox) => void,
    private readonly takeMotion: (box: LiveBox, tool?: GripTool) => void,
  ) {}

  /** cargo the walking pilot is carrying: in a person's hands, not on the line. Zones never count or despawn it,
   *  so walking one over a sink does not take it out of their hands. (Beams still see it: a carried box blocks a
   *  photo-eye as it would on a real line.) */
  personHeld(box: LiveBox): boolean {
    return this.holders.get(box.id)?.kind === 'pilot'
  }

  /** a rig gripper holds this piece */
  gripHeld(box: LiveBox): boolean {
    return this.holders.get(box.id)?.kind === 'grip'
  }

  /**
   * Make `holder` the only holder of `box` (see holders) and set the body up for it: a gripper or a pin takes it
   * kinematic, at rest, and sets its pose itself; the pilot keeps it dynamic with gravity off for drive()
   * to steer. Whoever held it before lets go first (letGo), by its own rule. A bag stays soft in a gripper that says
   * where its `tool` is.
   */
  claim(box: LiveBox, holder: BodyHolder, tool?: GripTool): void {
    this.takeMotion(box, tool)
    this.letGo(box.id)
    holdCargo(this.bodies, box.id, this.holders, holder)
    this.transition(box, holder, false)
  }

  /** Apply the holder transition in engine/cargo-geometry/src/lifecycle.rs.
   * Restore dynamic mode before clearing velocity on a release. */
  private transition(box: LiveBox, holder: BodyHolder, release: boolean): void {
    this.relayer(box)
    const id = box.body.id
    const op = geometry.wasm.hold_transition(holdKind[holder.kind], release)
    if (op & Motion.GravityOff) this.bodies.gravity(id, 0)
    if (op & Motion.GravityOn) this.bodies.gravity(id, 1)
    if (op & Motion.Dynamic) this.bodies.mode(id, 'dynamic')
    if (op & Motion.Stop) this.bodies.velocity(id, [0, 0, 0])
    if (op & Motion.Pinned) this.bodies.mode(id, 'pinned')
    if (op & Motion.Kinematic) this.bodies.mode(id, 'kinematic')
    if (op & Motion.Wake) this.bodies.wake(id)
  }

  /**
   * `box`'s body was rebuilt while it is held, with new pieces (a piece seated on a held assembly base,
   * CargoRegistry.seatRow): the hold carries on. The new pieces are the same holder's, and the new body is set up as
   * claim() sets one up. The holder's own record of what it carries names `box`, which is still there, so a gripper
   * keeps posing it. No-op for a body nothing holds.
   */
  rehold(box: LiveBox): void {
    const holder = this.holders.get(box.id)
    if (!holder) return
    holdCargo(this.bodies, box.id, this.holders, holder)
    this.transition(box, holder, false)
  }

  /** Taking one body releases its entire stack or carried part. */
  letGo(boxId: number): void {
    const h = this.holders.get(boxId)
    if (!h) return
    if (h.kind === 'grip' && h.rig) this.grips.release(h.rig, h.gripper, true, this)
    else if (h.kind === 'pilot') this.dropPilotPart(h.partId)
    if (this.holders.get(boxId) === h) this.drop(boxId)
  }

  /** Rigs leaving the world return their loads to physics and free their gripper slots. */
  releaseRig(rig: GripRig): void {
    for (const name of rig.grips.keys()) this.grips.release(rig, name, false, this)
  }

  /** the pilot lets go of a carried part: every body of it the pilot holds, and its hold target */
  dropPilotPart(partId: string): void {
    this.pilotHeld.delete(partId)
    for (const boxId of [...(this.partGroups.get(partId)?.boxIds ?? [])]) {
      if (this.holders.get(boxId)?.kind === 'pilot') this.drop(boxId)
    }
  }

  /** end body `boxId`'s hold and hand it back to physics as plain dynamic cargo: full gravity, at rest */
  drop(boxId: number): void {
    const h = this.holders.get(boxId)
    if (!h) return
    const box = boxById(this.boxes, boxId)
    if (!box) return
    holdCargo(this.bodies, boxId, this.holders)
    this.transition(box, h, true)
  }

  /** a body leaving the world leaves its holder too: a gripper just stops carrying that one (no latch -
   *  nothing was taken out of it, the body is gone) */
  forget(boxId: number): void {
    const holder = this.holders.get(boxId)
    if (holder) {
      this.holders.delete(boxId)
      if (holder.kind === 'grip' && holder.rig) this.grips.forget(holder.rig, holder.gripper, boxId)
    }
  }

  /** set a grabbed body's full kinematic pose (gripper transform) each step; only a body a grip holds */
  setGrabbedPose(bodyId: number, position: [number, number, number], quat: [number, number, number, number]): void {
    if (this.holders.get(bodyId)?.kind !== 'grip') return
    const box = boxById(this.boxes, bodyId)
    if (!box) return
    this.placeBody(box.body.id, position, quat)
  }

  /** start (or restart) the pilot's carry of `partId` with its hold target at a pose */
  holdTarget(partId: string, x: number, y: number, z: number): void {
    this.pilotHeld.set(partId, { x, y, z, yaw: 0 })
  }

  /** update where a pilot-held part should chase to (its hold point in front of the camera) */
  setHoldTarget(partId: string, position: [number, number, number], rotationY: number): void {
    const t = this.pilotHeld.get(partId)
    if (!t) return
    t.x = position[0]
    t.y = position[1]
    t.z = position[2]
    t.yaw = rotationY
  }

  /** a part that no longer exists has no hold target */
  forgetPart(partId: string): void {
    this.pilotHeld.delete(partId)
  }

  /**
   * Each step, steer every pilot-held body toward its hold point: linear velocity
   * eases it in (so contacts resolve and it can't pass through a belt/guard), yaw
   * snaps to the look direction with spin and gravity zeroed so it rides level.
   */
  drive(): void {
    if (this.pilotHeld.size === 0) return
    for (const [partId, t] of this.pilotHeld) {
      const group = this.partGroups.get(partId)
      if (!group) continue
      for (const boxId of group.boxIds) {
        const box = boxById(this.boxes, boxId)
        if (!box) continue
        const id = box.body.id
        const p = box.body.position
        const d = geometry.data(7)
        d[0] = p[0]
        d[1] = p[1]
        d[2] = p[2]
        d[3] = t.x
        d[4] = t.y
        d[5] = t.z
        geometry.wasm.carry(t.yaw)
        this.bodies.velocity(id, vecAt(d))
        this.placeBody(id, null, quatAt(d, 3))
      }
    }
  }
}
