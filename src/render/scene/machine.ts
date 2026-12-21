import type { RigColumns } from '../../core/cargoChanges'
import type { BoxFrame, ConveyorMotion } from '../../core/frame'
import { column, fromTRS, minus, mul } from '../../core/geometry/affine'
import { foldConveyorSpeed } from '../../core/conveyor/conveyorDirection'
import { bedView } from '../../core/parts/partGeometry'
import { advanceSquash, squashAt, squashWeight } from '../../core/rig/rigSquash'
import { PoseGroups, type LocalPoseGroup } from '../../core/rig/poseGroups'
import { partRootQuat } from '../../core/rig/partRoot'
import { posedInstanceInto, qApply, qFromAxisAngle, rigPoseBuffer, rigWorldPosesInto, subPoseEq,
  type RigParams, type Quat, type Vec3, type SubPose } from '../../core/rig/rigPose'
import type { PartPackage } from '../../core/parts/partPackage'
import type { ResolvedContext } from '../../core/scene/sceneResolve'
import type { SdkPart } from '../../core/types'
import { MachineLink } from './bodyPoses'
import { NodeMotion, type DrivenNode } from './nodeMotion'
import { Caption } from './labels'
import { Fabric, fabricSurface } from './fabric'
import { Beams } from './beams'
import type { Piece, Target } from './piece'
import { GLOW, pair, TILED, type Color } from './surface'
import type { Instance, SceneTable } from './table'
import type { Template } from './templates'

interface Mounted {
  caption?: Caption
  readonly piece: Piece
  readonly slot: Instance<Target>
  world?: number[]
  travel: number
  compression: number
  bank?: number
  node?: NodeMotion
  attached?: MachineLink<Target>
}
type Joints = Record<string, number>
type Poses = Record<string, SubPose>
type Lamps = Record<string, boolean>
type Values = Record<string, number | boolean>
type Labels = Record<string, number | boolean | string>
type Base = { pos: Vec3; yaw: number }

function equal<T>(a: Record<string, T>, b: Record<string, T>, same?: (x: T, y: T) => boolean) {
  if (a === b) return true
  for (const k in b) if (a[k] !== b[k] && (!same || !(k in a) || !same(a[k]!, b[k]!))) return false
  for (const k in a) if (!(k in b)) return false
  return true
}

export function poseMatrix(poses: Float64Array, offset = 0, scale = 1): number[] {
  const o = offset
  return fromTRS([poses[o]!, poses[o + 1]!, poses[o + 2]!], [poses[o + 3]!, poses[o + 4]!, poses[o + 5]!, poses[o + 6]!], scale === 1 ? undefined : [scale, scale, scale])
}

/** Count a machine once per rendered frame, even when several links move. */
export class MachineMotion {
  readonly groups = new PoseGroups()
  frame = 0
  count = 0
  last = 0
  finishFrame() {
    this.last = this.count
    this.count = 0
    this.frame++
  }
}

/** A machine binds a shared part definition to its own pose columns and draw slots. */
export class Machine {
  private mounted: Mounted[] = []
  private panels?: { start: number; count: number }
  private animated: Mounted[] = []
  private banks?: Mounted[]
  private belts?: Fabric[]
  private drives?: Map<DrivenNode, NodeMotion>
  private captions: Caption[] = []
  private cups?: Mounted[]
  private bulbs: Mounted[] = []
  private group?: LocalPoseGroup
  private poses: Float64Array
  private previous?: Float64Array
  private origin!: Vec3
  private orientation!: Quat
  private placedScale?: number
  private copyPose = new Float64Array(7)
  private links: (number[] | undefined)[] = []
  private attached?: MachineLink<Target>[][]
  private subs: Poses = {}
  private lamps: Lamps = {}
  private base?: Base
  private values: Values = {}
  private copySpeeds?: Record<string, number[]>
  private movedAt = -1
  private posed = false
  private shown = true
  private live = true
  private reportedSpeed?: number
  private command?: ConveyorMotion
  private nominal: number
  private speedScale: number
  private table: SceneTable<Target>
  readonly beams?: Beams
  template: Template
  pkg: PartPackage
  part: SdkPart
  root: number[]
  joints: Joints
  displays: Labels = {}
  delivered = 0
  jogged = false
  pending = 0

  constructor(table: SceneTable<Target>, part: SdkPart, pkg: PartPackage, template: Template, wake: () => void, layout?: ResolvedContext, private readonly meter?: MachineMotion) {
    this.table = table
    this.part = part
    this.pkg = pkg
    this.template = template
    this.group = this.meter?.groups.bind(template.rig, template.params as RigParams, template.scale, template.incline)
    this.joints = template.idle
    this.poses = template.rig ? rigPoseBuffer(template.rig) : new Float64Array(0)
    this.root = this.rootOf()
    const speed = pkg.conveyor?.speedParam
    const value = speed ? template.params[speed] : 0
    this.nominal = foldConveyorSpeed(part, typeof value === 'number' ? value : 0)
    const arc = pkg.conveyor ? bedView(part, 'arc') : undefined
    this.speedScale = arc ? Math.max(arc.innerRadius + arc.width / 2, 1e-3) : 1
    this.placeLinks()
    if (template.rig?.links.some(l => l.beam)) this.beams = new Beams(table, template.rig, template.params as RigParams,
      link => this.world(link), template.scale)
    this.mount(template.pieces)
    this.recut(layout)
    this.pending = template.models.length
    for (const job of template.models) void job.then(pieces => {
      if (this.live) this.mount(pieces)
    }).catch(error => {
      if (this.live) console.warn('Could not render ' + this.part.id, error)
    }).finally(() => {
      this.pending--
      if (this.live) wake()
    })
  }

  private rootOf() {
    const { scale } = this.template
    const p = this.base ?? { pos: this.part.position, yaw: this.part.rotationY }
    this.origin = p.pos
    this.orientation = partRootQuat({ rotationY: p.yaw, rotationX: this.part.rotationX, rotationZ: this.part.rotationZ })
    return fromTRS(p.pos, this.orientation, [scale, scale, scale])
  }

  private motion(node: DrivenNode, placement: number[]): NodeMotion {
    const drives = this.drives ??= new Map()
    const current = drives.get(node)
    if (current) return current
    const parent = node.parent && this.motion(node.parent, placement)
    const axis = new NodeMotion(node, placement, this.pkg.conveyor?.speedParam, parent)
    drives.set(node, axis)
    return axis
  }

  private parent(piece: Piece) {
    // Copies and driven nodes have their own local motion.
    if (!this.meter || !this.template.rig?.joints.length || !piece.link || piece.label ||
        piece.motion || piece.spin || piece.instance) return
    const i = this.template.indices.get(piece.link)
    if (i === undefined) return
    const links = this.attached ??= []
    const groups = links[i] ??= []
    const s = piece.squash
    for (const group of groups) {
      const t = group.squash
      if (s === t || (s && t && s.amount === t.amount && s.anchor === t.anchor && s.lamp === t.lamp)) return group
    }
    const group = new MachineLink<Target>(this, 7 * i, piece.link, s)
    groups.push(group)
    return group
  }

  private mount(pieces: readonly Piece[]) {
    let bank: Mounted | undefined
    for (const piece of pieces) {
      const parent = this.parent(piece)
      const slot = this.table.add({ partId: this.part.id, link: piece.link, node: piece.name, volume: piece.volume },
        piece.mesh, fabricSurface(piece), parent ? piece.local : this.root, this.shown, parent, true)
      const m: Mounted = { slot, piece, travel: 0, compression: 0, attached: parent }
      this.mounted.push(m)
      if (slot.surface.uvRate !== undefined) {
        const belts = this.belts ??= []
        let belt = belts.at(-1)
        if (!belt?.accepts(piece)) belts.push(belt = new Fabric(piece))
        belt.add(this.table, slot, piece.fabric!, this.speed)
      } else if (piece.fabric) this.fabric(m, this.speed)
      if (piece.motion) m.node = this.motion(piece.motion.node, piece.motion.placement)
      if (piece.grain) {
        if (bank?.piece.surface !== piece.surface || bank.piece.grain !== piece.grain || bank.piece.drive !== piece.drive) {
          bank = m
          bank.bank = this.table.rollers.allocate()
          ;(this.banks ??= []).push(m)
          if (this.posed && this.shown) this.updateBank(bank)
        }
        slot.surface.roller = bank.bank!
        if (m.node) this.animated.push(m)
      } else if (slot.surface.uvRate === undefined && (piece.scroll || piece.fabric || piece.spin || m.node)) this.animated.push(m)
      if (piece.squash && (!parent || parent.slots.length === 1)) (this.cups ??= []).push(m)
      if (piece.lamps?.length) {
        this.bulbs.push(m)
        this.paint(m)
      }
      this.place(m)
      if (piece.label) {
        m.caption = new Caption(this.table, slot, piece.label, this.template.params)
        this.captions.push(m.caption)
        m.caption.update(this.displays)
        if (!this.shown) m.caption.show(false)
      }
    }
  }

  recut(layout?: ResolvedContext) {
    if (!this.template.guards) return
    if (this.panels) {
      for (const m of this.mounted.splice(this.panels.start, this.panels.count)) this.table.remove(m.slot)
    }
    const pieces = this.template.guards(layout)
    this.panels = { start: this.mounted.length, count: pieces.length }
    this.mount(pieces)
  }
  private placeLinks(rigs?: RigColumns) {
    const { rig, params, incline } = this.template
    if (!rig) return
    // Keep a stable world matrix for unaffected branches, including rays on those links.
    const before = this.placedScale === this.template.scale ? this.poses : undefined
    if (before) {
      this.poses = this.previous ?? rigPoseBuffer(rig)
      this.previous = before
    }
    this.placedScale = this.template.scale
    const next = this.poses
    const at = rigs?.offsets[this.part.id]
    if (rigs && at !== undefined && rigs.poses[at] === next.length) {
      for (let i = 0; i < next.length; i++) next[i] = rigs.poses[at + 1 + i]!
    } else {
      if (this.group) this.group.resolve(next, this.joints, this.subs, this.origin, this.orientation)
      else rigWorldPosesInto(next, rig, this.joints, this.subs, this.template.scale, params as RigParams, incline, this.origin, this.orientation)
    }
    for (let i = 0; i < rig.links.length; i++) {
      const start = 7 * i
      if (before) {
        let j = start
        while (j < start + 7 && next[j] === before[j]) j++
        if (j === start + 7) continue
      }
      this.links[i] = undefined
      const groups = this.attached?.[i]
      if (groups) {
        for (let j = 0; j < groups.length; j++) this.table.links.move(groups[j]!)
        this.recordMovement()
      }
    }
  }

  /** Authoritative world poses. Only editor queries and independently animated pieces need a JS matrix. */
  get linkPoses() { return this.poses }
  world(link?: string): number[] {
    if (link === undefined) return this.root
    const i = this.template.indices.get(link)
    return i === undefined ? this.root : this.links[i] ??= poseMatrix(this.poses, 7 * i, this.template.scale)
  }

  get slots(): readonly Mounted[] { return this.mounted }
  get speed() { return this.reportedSpeed ?? this.nominal }
  get hasFabric() { return !!this.belts }
  get ticks() {
    if (this.cups || this.animated.length) return true
    if (this.belts) for (const belt of this.belts) if (belt.ticking) return true
    return false
  }
  get animates() { return !!this.beams || !!this.banks || !!this.belts || this.ticks }
  get visible() { return this.shown }

  gizmo(link: string) {
    const index = this.template.indices.get(link)
    const l = index === undefined ? undefined : this.template.rig?.links[index]
    if (!l) return null
    return { worldPos: column(this.world(link), 3), parentWorld: this.world(l.parent) }
  }

  private recordMovement() {
    if (this.meter && this.movedAt !== this.meter.frame) {
      this.movedAt = this.meter.frame
      this.meter.count++
    }
  }

  private place(m: Mounted, poseOnly = false, moving = false) {
    if (m.attached) return
    const { template: t } = this
    const { slot, piece: p } = m
    let world = this.world(p.link)
    if (poseOnly && world === m.world && !p.instance) return
    m.world = world
    if (p.instance && p.link && t.rig) {
      const { index, rest } = p.instance
      const moved = this.subs[p.link]?.instances?.[index]
      posedInstanceInto(this.copyPose, t.rig, t.indices.get(p.link)!, this.joints, this.subs, t.params as RigParams, t.incline, moved, rest)
      world = mul(world, poseMatrix(this.copyPose))
    }
    let local = p.local
    if (m.travel && p.spin && p.spin.radius > 0) {
      const q = qFromAxisAngle([...p.spin.axis], m.travel / p.spin.radius)
      const c: Vec3 = p.spin.center ? [...p.spin.center] : [0, 0, 0]
      const rotation = fromTRS(minus(c, qApply(q, c)), q)
      local = p.spin.center ? mul(rotation, local) : mul(local, rotation)
    }
    if (m.node?.transform) local = mul(m.node.transform, local)
    if (m.compression && p.squash) {
      const shrink = p.squash.amount * m.compression
      local = mul(fromTRS([0, p.squash.anchor * shrink, 0], undefined, [1, 1 - shrink, 1]), local)
    }
    if (moving && local === p.local && this.table.placeRigid(slot, world, local)) {
      this.recordMovement()
      m.caption?.move()
      return
    }
    const next = mul(world, local)
    const previous = slot.model
    for (let i = 0; i < next.length; i++) {
      if (previous[i] === next[i]) continue
      this.recordMovement()
      this.table.move(slot, next)
      m.caption?.move()
      break
    }
  }

  private paint(m: Mounted) {
    const { piece: p, slot } = m
    const lamps = p.lamps ?? []
    const on = lamps.find(l => this.lamps[l.name ?? p.link ?? ''] ?? (l.param && this.template.params[l.param] === true))
    const s = p.surface.color
    const off = lamps[0]?.offColor
    const color: Color = on ? [...on.emissive, on.opacity ?? s[3]] : off ? [...off, s[3]] : s
    const flags = on ? slot.surface.flags | GLOW : slot.surface.flags & ~GLOW
    if (flags !== slot.surface.flags) this.table.paint(slot, { ...slot.surface, flags })
    if (!color.every((v, i) => slot.color[i] === v)) {
      slot.color = color
      this.table.touch(slot)
    }
  }

  private setCompression(m: Mounted, value: number) {
    if (m.compression === value) return
    m.compression = value
    if (m.attached) {
      m.attached.compression = value
      this.recordMovement()
      this.table.links.move(m.attached)
    } else this.place(m)
  }

  compress(dt: number, frame?: BoxFrame) {
    if (!this.cups) return false
    const edges = frame?.squash?.[this.part.id]
    const weight = squashWeight(dt)
    let moving = false
    for (const m of this.cups) {
      const p = m.piece
      const name = p.squash!.lamp ?? p.link ?? ''
      const target = this.posed && this.lamps[name] ? 1 : 0
      const edge = edges && Object.hasOwn(edges, name) ? edges[name] : undefined
      const next = edge ? squashAt(edge, frame!.simTime) : advanceSquash(m.compression, target, weight)
      if (next === m.compression) continue
      this.setCompression(m, next)
      if (target !== m.compression) moving = true
    }
    return moving
  }

  rebind(pkg: PartPackage, template: Template) {
    this.pkg = pkg
    this.template = template
    this.group = this.meter?.groups.bind(template.rig, template.params as RigParams, template.scale, template.incline)
    this.repose()
  }

  move(part: SdkPart) {
    const before = this.part
    this.part = part
    if (before.rotationX === part.rotationX && before.rotationY === part.rotationY && before.rotationZ === part.rotationZ &&
      before.position.every((v, i) => v === part.position[i])) return
    this.root = this.rootOf()
    this.repose(undefined, true)
  }

  show(on: boolean, frame?: BoxFrame) {
    if (this.shown === on) return
    this.shown = on
    if (this.posed) this.updateBanks()
    // A machine can be revealed during a pause, with no next step to refresh its surfaces.
    if (on && frame && this.command) this.tick(frame, 0, true)
    else if (on && this.belts) for (const belt of this.belts) belt.invalidate()
    this.beams?.show(on)
    for (const { slot, caption } of this.mounted) {
      if (caption) caption.show(on)
      else this.table.show(slot, on)
    }
  }

  private repose(rigs?: RigColumns, moving = false) {
    this.placeLinks(rigs)
    this.beams?.reposition()
    for (let i = 0; i < this.mounted.length; i++) {
      const m = this.mounted[i]!
      if (!m.attached) this.place(m, true, moving)
    }
  }

  pose(joints?: Joints, subs?: Poses, lamps?: Lamps, base?: Base, rigs?: RigColumns) {
    let changed = false
    if (base && (!this.base || base.yaw !== this.base.yaw || base.pos.some((x, i) => x !== this.base!.pos[i]))) {
      this.base = base
      this.root = this.rootOf()
      changed = true
    }
    if (joints && !equal(this.joints, joints)) {
      this.joints = joints
      changed = true
    }
    if (subs && !equal(this.subs, subs, subPoseEq)) {
      this.subs = subs
      changed = true
    }
    if (changed) this.repose(rigs)
    if (lamps && !equal(this.lamps, lamps)) {
      this.lamps = lamps
      for (const m of this.bulbs) this.paint(m)
    }
  }

  restoreJog(previous: Machine) {
    if (this.pkg === previous.pkg && equal(this.template.idle, previous.template.idle)) this.jog(previous.joints)
  }

  jog(joints?: Joints) {
    this.jogged = !!joints && Object.keys(joints).some(k => Math.abs((this.template.idle[k] ?? 0) - joints[k]!) > 1e-6)
    this.pose(joints ?? this.template.idle, {})
  }

  frame(frame: BoxFrame, dt: number, handPosed = false, rigs?: RigColumns, before?: BoxFrame) {
    const id = this.part.id
    this.posed = true
    // A replacement script can stop publishing a whole channel. The frame omits its empty row.
    const joints = frame.joints?.[id] ?? (before?.joints?.[id] ? this.template.idle : undefined)
    const subs = frame.subPoses?.[id] ?? (before?.subPoses?.[id] ? {} : undefined)
    const lamps = frame.lamps?.[id] ?? (before?.lamps?.[id] ? {} : undefined)
    const base = frame.basePoses?.[id]
    if (this.base && !base) {
      this.base = undefined
      this.root = this.rootOf()
      this.repose()
    }
    this.pose(handPosed ? undefined : joints, handPosed ? undefined : subs, lamps, base, handPosed ? undefined : rigs)
    this.beams?.probe(frame, id)
    const displays = frame.displays?.[id] ?? (before?.displays?.[id] ? {} : undefined)
    if (displays) {
      this.displays = displays
      for (const c of this.captions) c.update(displays)
    }
    this.values = frame.values?.[id] ?? (before?.values?.[id] ? {} : this.values)
    this.copySpeeds = frame.copySpeeds?.[id]
    const velocity = frame.conveyorSpeeds?.[id]
    this.reportedSpeed = velocity === undefined ? undefined : velocity * this.speedScale
    const previous = this.command
    this.command = frame.conveyorMotion?.[id]
    this.updateBanks()
    this.tick(frame, dt, !!this.command && this.command !== previous)
  }

  private updateBanks() {
    if (this.banks) for (const m of this.banks) this.updateBank(m)
  }

  private updateBank(m: Mounted) {
    const p = m.piece
    const speed = this.shown ? this.drive(p.drive) * p.grain! : 0
    const command = this.shown && this.driveCommand(p.drive)
    const offset = command ? command.travel * this.speedScale * p.grain! - speed * command.time : undefined
    this.table.rollers.drive(m.bank!, speed, offset)
  }

  tick(frame: BoxFrame, dt: number, rebase = false) {
    if (this.cups && this.shown) this.compress(dt, frame)
    if ((dt > 0 || rebase) && this.shown) {
      if (this.belts) for (const belt of this.belts) {
        const p = belt.piece
        const copy = p.instance && p.link
        const speed = copy ? this.copySpeeds?.[p.link!]?.[p.instance!.index] ?? 0 : this.drive(p.drive)
        belt.advance(this.table, frame.simTime, dt, speed, copy ? undefined : this.driveCommand(p.drive), this.speedScale)
      }
      if (this.animated.length) this.advance(dt, frame.simTime)
    }
  }

  /** Advance once per delivered simulation interval. A stationary or paused frame writes nothing. */
  private fabric(m: Mounted, speed: number) {
    const { slot, piece } = m
    const uv = piece.fabric!
    const sign = speed < 0 ? -1 : 1
    const scale = pair(sign * (uv[0] ?? 1), uv[2] ?? 1)
    const offset = pair((sign * (uv[1] ?? 0) - m.travel) % 1, uv[3] ?? 0)
    if (!(slot.surface.flags & TILED)) return
    if (scale !== slot.surface.lightMap) {
      this.table.paint(slot, { ...slot.surface, color: slot.color, lightMap: scale, light: offset })
    } else this.table.scroll(slot, offset)
  }

  // A reported rig channel has its own travel. A raised chain transfer
  // still runs sideways when the conveyor's forward speed is zero.
  private driveCommand(name?: string) {
    if (name && (name !== this.pkg.conveyor?.speedParam || typeof this.values[name] === 'number')) return
    return this.command
  }

  private drive(name?: string) {
    if (!name || this.driveCommand(name)) return this.speed
    const reported = this.values[name]
    const value = typeof reported === 'number' ? reported : this.template.params[name]
    return typeof value === 'number' ? value : 0
  }

  private advance(dt: number, seconds: number) {
    if (this.drives) for (const axis of this.drives.values()) {
      const speed = this.drive(axis.drive)
      const command = this.driveCommand(axis.drive)
      axis.advance(speed, dt, command && command.travel * this.speedScale + (seconds - command.time) * speed)
    }
    for (const m of this.animated) {
      if (m.node) {
        if (m.node.changed) this.place(m)
        if (!m.piece.fabric) continue
      }
      const p = m.piece
      const speed = this.drive(p.drive)
      const copy = p.instance && p.link && p.fabric
      const velocity = copy ? this.copySpeeds?.[p.link!]?.[p.instance!.index] ?? 0 : speed
      const command = copy ? undefined : this.driveCommand(p.drive)
      if (typeof velocity !== 'number' || (!command && velocity === 0)) continue
      if (p.fabric) {
        // Mirror the arrows on reversal, including the offset of a strip
        // within a loop. The mirrored texture then moves in the other direction.
        m.travel = command ? command.distance * this.speedScale + (seconds - command.time) * Math.abs(velocity)
          : m.travel + dt * Math.abs(velocity)
        this.fabric(m, command?.reverse ? -1 : velocity)
      } else {
        m.travel = command ? command.travel * this.speedScale + (seconds - command.time) * velocity
          : m.travel + dt * velocity
        if (p.scroll && m.slot.surface.flags & TILED) this.table.scroll(m.slot, pair((-m.travel * p.scroll.tilesPerMeter) % 1, 0))
      }
      if (p.spin) this.place(m)
    }
  }

  reset(ease = false) {
    if (!this.posed) return false
    this.posed = false
    this.base = undefined
    this.root = this.rootOf()
    this.reportedSpeed = undefined
    this.command = undefined
    if (this.belts) for (const belt of this.belts) belt.reset(this.table, this.nominal)
    if (this.drives) for (const axis of this.drives.values()) axis.reset()
    this.values = {}
    this.displays = {}
    for (const c of this.captions) c.update(this.displays)
    this.lamps = {}
    this.joints = this.template.idle
    this.subs = {}
    this.jogged = false
    if (this.banks) for (const m of this.banks) this.table.rollers.reset(m.bank!)
    for (const m of this.animated) {
      // A local drive can return to rest while its parent link stays fixed.
      if (m.node || m.piece.spin) m.world = undefined
      m.travel = 0
      if (m.piece.fabric) this.fabric(m, this.nominal)
      else if (m.piece.scroll && m.slot.surface.flags & TILED) this.table.scroll(m.slot, m.piece.surface.light)
    }
    for (const m of this.bulbs) this.paint(m)
    if (!ease && this.cups) for (const m of this.cups) this.setCompression(m, 0)
    this.repose()
    return !!this.cups?.some(m => m.compression)
  }

  dispose() {
    this.live = false
    this.cups = undefined
    this.beams?.dispose()
    if (this.banks) for (const m of this.banks) this.table.rollers.release(m.bank!)
    for (const c of this.captions) c.dispose()
    for (const m of this.mounted) this.table.remove(m.slot)
    this.mounted.length = this.animated.length = this.bulbs.length = 0
  }
}
