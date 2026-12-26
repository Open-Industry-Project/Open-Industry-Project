import { conveyorSurfaceVelocity } from '../../core/conveyor/conveyorSurface'
import { dot, minus, plus, times } from '../../core/geometry/affine'
import { resolveKeyAction, type KeyActionId } from '../../core/keymap'
import type { Vec3 } from '../../core/rig/rigPose'
import { FLOOR_SURFACE_Y } from '../../core/types'
import type { IRenderView, PilotHandlers } from '../api'
import type { Factory } from '../scene/factory'
import { spherical } from '../scene/framing'
import { Figure, FIGURE_HEIGHT, HI_VIS } from '../scene/figure'
import type { Grip } from '../scene/gait'
import type { Target } from '../scene/piece'
import { poseOf, type Ray } from '../scene/projection'
import type { Hit, Queries } from '../scene/queries'
import type { SceneTable } from '../scene/table'
import {
  BOOM_BACK, BOOM_CENTRED_UP, BOOM_HALF, BOOM_IN_TAU, BOOM_MARGIN, BOOM_OUT_TAU, BOOM_RIGHT, BOOM_SHOW_FIGURE,
  BOOM_SIDE_AHEAD, BOOM_SIDE_LINES, BOOM_SIDE_TAU, BOOM_UP, CARRY_CAUGHT, GRAVITY, GROUND_SAMPLES, GROUND_SAMPLE_R,
  HEAD_AHEAD, HEAD_EVERY, HEAD_FROM, HEAD_SIDES, HEADROOM_SHOWN, MOVE_SPEED, PILOT_EYE_HEIGHT, PITCH_LIMIT, RADIUS, SENSITIVITY,
  SKIN, SPRINT_SPEED, STEP_HEIGHT, STEP_MIN_RISE, STEP_PROBE_AHEAD, TOUCH_SENSITIVITY, VIEW_CATCH_UP,
  VIEW_CATCH_UP_TAU, WALL_NORMAL_MIN_XZ, WALL_SAMPLES,
} from '../scene/walkSettings'
import type { Navigation } from './navigation'

export interface HeadMotion extends Ray {
  forward: number
  strafe: number
  turn: number
  use: string | null
  controller?: Ray
}

const rotate = ([x, y, z]: Vec3, yaw: number): Vec3 => {
  const c = Math.cos(yaw), s = Math.sin(yaw)
  return [x * c + z * s, y, z * c - x * s]
}

const down: Vec3 = [0, -1, 0]
const up: Vec3 = [0, 1, 0]
const reach = 3
const clamp = (x: number, limit: number) => Math.max(-limit, Math.min(limit, x))

/** Feet sample the same surfaces used for pointing. The eye catches up gradually over steps. */
// A project without a building gets a visual backdrop. Only authored walls can block the pilot.
const walkable = (hit: Hit) => hit.partId !== undefined && hit.frameId === undefined && hit.volume !== 'interact'

/** Another person's figure. Their positions arrive in steps, so the figure eases to the last one. */
interface Avatar { figure: Figure; at: Vec3; yaw: number; time: number }
const AVATAR_TAU = 0.08
/** farther than this from its new position a figure is put there and does not walk */
const AVATAR_JUMP = 3

export class Walk {
  private readonly keys = new Set<KeyActionId>()
  private readonly avatars = new Map<number, Avatar>()
  private input?: AbortController
  private handlers?: PilotHandlers
  private touch = false
  private pos: Vec3 = [0, 0, 0]
  private eyeY = 0
  private yaw = 0
  private pitch = 0
  private fwd = 0
  private strafe = 0
  private vertical = 0
  private grounded = false
  private hits?: Hit[]
  private rigOrigin?: Vec3
  private controller?: Ray
  private third = false
  /** how far the third-person camera is from the eye now, metres */
  private boom = 0
  /** 1 over the shoulder, 0 straight behind */
  private side = 1
  private self?: Figure
  private standIn?: Figure
  private carried?: { frameId: number; size: Vec3; reached: boolean }
  /** the person's height: lower when someone in a headset really ducks */
  private tall = FIGURE_HEIGHT
  private low?: { clearance: number; time: number }
  private paused = false
  /** the pointer lock was given up for a pause, so its release is not the person leaving */
  private unlocking = false
  speedLimit: number | null = null
  aim = false

  constructor(
    private canvas: HTMLCanvasElement, private nav: Navigation, private queries: Queries,
    private factory: Factory, private table: SceneTable<Target>,
  ) {}

  get active() { return !!this.input }
  get pose() { return this.active ? { position: [...this.pos] as Vec3, yaw: this.yaw } : null }
  get rig() { return this.rigOrigin && { position: this.rigOrigin, yaw: this.yaw } }
  get laser() {
    if (!this.controller) return
    return { ...this.controller, length: this.target()[0]?.distance ?? reach, live: this.aim }
  }
  /** The person as someone else would see them, while the camera is behind them. */
  get standing() {
    return this.active && this.self?.visible ? { position: [...this.pos] as Vec3, yaw: this.yaw } : null
  }
  /** The clearance under what just stopped the person, or null. */
  get headroom() {
    return this.active && this.low && performance.now() - this.low.time < HEADROOM_SHOWN ? this.low.clearance : null
  }
  /** Where the hands are. A box of this `size` is held against the body, higher or lower with the look. */
  held(size?: readonly number[]) {
    if (!this.active) return null
    if (size && !this.rigOrigin) {
      const ahead = Math.max(RADIUS + size[2]! / 2 + 0.03, 0.55)
      const height = Math.max(0.55, Math.min(1.7, 1.15 + this.pitch))
      return { position: plus(this.pos, [-Math.sin(this.yaw) * ahead, height, -Math.cos(this.yaw) * ahead]), rotationY: this.yaw }
    }
    const position = plus(this.eye, times(this.nav.camera.forward, 2.2))
    position[1] -= 0.5
    return { position, rotationY: this.yaw }
  }

  /** the walking person's eye, wherever the camera is */
  private get eye(): Vec3 {
    return this.rigOrigin ? this.nav.camera.eye : [this.pos[0], this.eyeY + PILOT_EYE_HEIGHT, this.pos[2]]
  }

  /** Third person is a choice of camera only: walking, aiming and reach stay the person's. */
  setThirdPerson(on: boolean) {
    if (on === this.third) return
    this.third = on
    if (!on) this.boom = 0
    this.hits = undefined
    if (this.active && !this.rigOrigin) this.updateCamera()
  }

  /** Give the keys and the pointer to something being typed, and take them back. The person stays where they are. */
  setPaused(on: boolean) {
    if (!this.active || this.rigOrigin || on === this.paused) return
    this.paused = on
    if (on) {
      this.keys.clear()
      this.move(0, 0)
      this.canvas.style.cursor = ''
      if (document.pointerLockElement === this.canvas) {
        this.unlocking = true
        document.exitPointerLock()
      }
    } else {
      if (!this.touch) this.canvas.style.cursor = 'none'
      this.lock()
    }
  }

  private lock() {
    if (this.rigOrigin || this.touch || this.paused || document.pointerLockElement === this.canvas) return
    const req = this.canvas.requestPointerLock?.() as Promise<void> | undefined
    req?.catch(() => { /* touch controls remain available */ })
  }

  enter(handlers?: PilotHandlers, headset = false) {
    this.handlers = handlers
    if (this.input) return
    this.input = new AbortController()
    const { signal } = this.input
    this.nav.setPilot(true)
    this.nav.projection('perspective', false, !headset)
    const { eye, forward } = this.nav.camera
    this.pos = [eye[0], headset ? FLOOR_SURFACE_Y : eye[1] - PILOT_EYE_HEIGHT, eye[2]]
    this.rigOrigin = headset ? [...this.pos] : undefined
    this.eyeY = this.pos[1]
    this.vertical = this.fwd = this.strafe = 0
    this.grounded = false
    this.yaw = Math.hypot(forward[0], forward[2]) > 1e-3 ? Math.atan2(-forward[0], -forward[2]) : 0
    this.pitch = clamp(Math.asin(clamp(forward[1], 1)), PITCH_LIMIT)
    this.touch = window.matchMedia('(pointer: coarse)').matches
    this.hits = undefined
    this.boom = 0
    this.paused = this.unlocking = false
    this.updateCamera()
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    if (!this.touch) this.canvas.style.cursor = 'none'
    this.canvas.addEventListener('pointerdown', e => {
      if (this.rigOrigin || this.touch || this.paused) return
      if (document.pointerLockElement !== this.canvas) this.lock()
      else if (e.button === 0) this.interact()
    }, { signal })
    document.addEventListener('pointerlockchange', () => {
      if (this.unlocking) {
        this.unlocking = false
        return
      }
      if (this.active && !this.rigOrigin && !this.touch && document.pointerLockElement !== this.canvas) this.exit(true)
    }, { signal })
    window.addEventListener('mousemove', e => {
      if (document.pointerLockElement === this.canvas) this.look(e.movementX, e.movementY, SENSITIVITY)
    }, { signal })
    const key = (e: KeyboardEvent) => {
      if (this.paused) return
      const action = e.key === 'Escape' ? 'pilot.exit' : resolveKeyAction(e, 'pilot')
      if (!action) return
      if (e.type === 'keyup') this.keys.delete(action)
      else if (action === 'pilot.exit') this.exit(true)
      else if (action === 'pilot.interact') this.interact()
      else if (action === 'pilot.view' || action === 'pilot.comment') {
        if (!e.repeat) (action === 'pilot.view' ? this.handlers?.onToggleView : this.handlers?.onComment)?.()
      }
      else this.keys.add(action)
      e.preventDefault()
      e.stopPropagation()
    }
    window.addEventListener('keydown', key, { signal, capture: true })
    window.addEventListener('keyup', key, { signal, capture: true })
    window.addEventListener('blur', () => this.keys.clear(), { signal })
    this.lock()
  }

  exit(notify = false) {
    if (!this.input) return
    this.factory.cargo.drop()
    this.input.abort()
    this.input = undefined
    this.rigOrigin = this.controller = undefined
    this.paused = false
    this.self?.remove()
    this.self = undefined
    this.carried = this.low = undefined
    const handlers = this.handlers
    this.handlers = undefined
    this.keys.clear()
    this.canvas.style.cursor = ''
    if (document.pointerLockElement === this.canvas) document.exitPointerLock()
    this.nav.setPilot(false)
    if (notify) handlers?.onExit()
  }

  look(x: number, y: number, sensitivity = TOUCH_SENSITIVITY) {
    this.yaw -= x * sensitivity
    this.pitch = clamp(this.pitch - y * sensitivity, PITCH_LIMIT)
  }

  move(fwd: number, strafe: number) {
    this.fwd = clamp(fwd, 1)
    this.strafe = clamp(strafe, 1)
  }

  interact() { this.handlers?.onInteract() }

  private updateCamera(head?: HeadMotion, dt = 0) {
    if (head) {
      const eye: Vec3 = [this.pos[0], this.eyeY + head.origin[1], this.pos[2]]
      const origin = this.rigOrigin = minus(eye, rotate(head.origin, this.yaw))
      this.controller = head.controller && {
        origin: plus(origin, rotate(head.controller.origin, this.yaw)),
        direction: rotate(head.controller.direction, this.yaw),
      }
      this.nav.change(poseOf(eye, plus(eye, rotate(head.direction, this.yaw))))
      return
    }
    const forward = spherical(this.yaw + Math.PI, Math.PI / 2 - this.pitch)
    const eye = this.third ? this.behind(this.eye, forward, dt) : this.eye
    this.drawSelf()
    this.nav.change(poseOf(eye, plus(eye, times(forward, 5))))
  }

  /** Where the third-person camera stands: behind the shoulder, or as far that way as there is room. */
  private behind(eye: Vec3, forward: Vec3, dt: number): Vec3 {
    const right: Vec3 = [Math.cos(this.yaw), 0, -Math.sin(this.yaw)]
    const beside = BOOM_SIDE_LINES.every(x => !this.queries.cast({
      origin: plus(plus(plus(eye, times(right, x)), [0, BOOM_UP, 0]), times(forward, BOOM_SIDE_AHEAD)), direction: times(forward, -1),
    }, BOOM_BACK + BOOM_SIDE_AHEAD).some(walkable))
    this.side += (Number(beside) - this.side) * (1 - Math.exp(-dt / BOOM_SIDE_TAU))
    const up = BOOM_UP + BOOM_CENTRED_UP * (1 - this.side)
    const away = plus(plus(times(forward, -BOOM_BACK), times(right, BOOM_RIGHT * this.side)), [0, up, 0])
    const length = Math.hypot(...away)
    const direction = times(away, 1 / length)
    // Five rays, and three must be stopped. A post or a rail thinner than the camera's space stops one or two, and
    // walking past a row of them would otherwise jerk the view in and out.
    const room = [[0, 0], [1, 1], [1, -1], [-1, 1], [-1, -1]].map(([x, y]) => {
      const origin = plus(plus(eye, times(right, x! * BOOM_HALF)), [0, y! * BOOM_HALF, 0])
      return this.queries.cast({ origin, direction }, length + BOOM_MARGIN).find(walkable)?.distance ?? length + BOOM_MARGIN
    }).sort((a, b) => a - b)[2]! - BOOM_MARGIN
    // the floor of a scene without a building is not a surface the rays meet
    const above = direction[1] < 0 ? (eye[1] - FLOOR_SURFACE_Y - BOOM_MARGIN) / -direction[1] : Infinity
    const clear = Math.max(0, Math.min(length, room, above))
    this.boom += (clear - this.boom) * (1 - Math.exp(-dt / (clear < this.boom ? BOOM_IN_TAU : BOOM_OUT_TAU)))
    return plus(eye, times(direction, this.boom))
  }

  private drawSelf() {
    const on = this.third && this.boom >= BOOM_SHOW_FIGURE
    if (!on && !this.self) return
    this.self ??= new Figure(this.table, HI_VIS)
    this.self.show(on)
    if (on) this.self.place([this.pos[0], this.eyeY, this.pos[2]], this.yaw, this.pitch)
  }

  /** Another person's or an earlier walk's place in the scene, shown as a standing figure. */
  setStandIn(person: { position: Vec3; yaw: number } | null) {
    if (person) {
      this.standIn ??= new Figure(this.table, HI_VIS)
      this.standIn.place(person.position, person.yaw)
    } else {
      this.standIn?.remove()
      this.standIn = undefined
    }
  }

  /** The carried box where it is drawn, in the person's own frame, once it has come to the hands. */
  private get grip(): Grip | undefined {
    const box = this.carried?.reached && this.factory.cargo.pick(this.carried.frameId)
    if (!box) return
    const at = rotate(minus(box.position, [this.pos[0], this.eyeY, this.pos[2]]), -this.yaw)
    return { at, halfWidth: box.size[0] / 2, halfDepth: box.size[2] / 2 }
  }

  /** The lowest thing over a standing person at `at`, metres above the floor there, or Infinity with room to stand. */
  private clearance(at: Vec3) {
    const from = plus(at, [0, HEAD_FROM, 0])
    const over = this.queries.cast({ origin: from, direction: up }, this.tall + STEP_HEIGHT - HEAD_FROM).find(walkable)
    if (!over) return Infinity
    const floor = this.floor(plus(at, [0, STEP_HEIGHT + SKIN, 0]), 2 * STEP_HEIGHT + SKIN)?.point[1] ?? at[1]
    const room = over.point[1] - floor
    return room < this.tall ? room : Infinity
  }

  /** How far the person can go along `dir` before their head meets something, with the way that faces. */
  private headway(dir: Vec3, travel: number) {
    const side: Vec3 = [-dir[2], 0, dir[0]]
    const room = (ahead: number) => HEAD_SIDES.reduce((least, x) =>
      Math.min(least, this.clearance(plus(this.pos, plus(times(dir, ahead), times(side, x))))), Infinity)
    const steps = Math.max(1, Math.ceil(travel / HEAD_EVERY))
    let here: number | undefined
    for (let i = 1; i <= steps; i++) {
      const s = travel * i / steps
      const clearance = room(s + HEAD_AHEAD)
      if (clearance === Infinity) continue
      // someone already under it, a door that closed or a rig that came down, can still walk out
      if (clearance >= (here ??= room(0))) continue
      this.low = { clearance, time: performance.now() }
      const clear = travel * (i - 1) / steps
      // its face, just above its underside. A side ray can meet it well before the middle does, coming at an angle.
      const face = this.queries.cast({ origin: plus(this.pos, [0, clearance + 0.02, 0]), direction: dir }, s + 2 * HEAD_AHEAD + 0.2).find(walkable)
      const flat = face ? Math.hypot(face.normal[0], face.normal[2]) : 0
      if (!face || flat < WALL_NORMAL_MIN_XZ) return { travel: clear, normal: times(dir, -1) }
      return { travel: clear, normal: [face.normal[0] / flat, 0, face.normal[2] / flat] as Vec3 }
    }
    return null
  }

  private floor(at: Vec3, limit: number) {
    return this.queries.cast({ origin: at, direction: down }, limit).find(walkable)
  }

  private slide(dx: number, dz: number) {
    for (let i = 0; i < 2; i++) {
      const d = Math.hypot(dx, dz)
      if (d < 1e-6) return
      const dir: Vec3 = [dx / d, 0, dz / d]
      let travel = d
      let normal: Vec3 | null = null
      for (const h of WALL_SAMPLES) {
        const origin = plus(this.pos, [0, h, 0])
        for (const hit of this.queries.cast({ origin, direction: dir }, d + RADIUS)) {
          if (!walkable(hit)) continue
          const [nx, , nz] = hit.normal
          const len = Math.hypot(nx, nz)
          if (len < WALL_NORMAL_MIN_XZ) continue
          if (h <= STEP_HEIGHT) {
            const test = plus(this.pos, times(dir, hit.distance + STEP_PROBE_AHEAD))
            test[1] += STEP_HEIGHT + SKIN
            const step = this.floor(test, STEP_HEIGHT + SKIN)
            if (step && step.point[1] - this.pos[1] > STEP_MIN_RISE) break
          }
          if (hit.distance - RADIUS < travel) {
            travel = hit.distance - RADIUS
            normal = [nx / len, 0, nz / len]
          }
          break
        }
      }
      const head = this.headway(dir, normal ? Math.max(0, travel - SKIN) : d)
      if (head) ({ travel, normal } = head)
      const allowed = normal ? Math.max(0, travel - SKIN) : d
      this.pos = plus(this.pos, times(dir, allowed))
      if (!normal) return
      const tangent = minus(dir, times(normal, dot(normal, dir)))
      dx = tangent[0] * (d - allowed)
      dz = tangent[2] * (d - allowed)
    }
  }

  tick(dt: number, head?: HeadMotion) {
    if (!this.active) return
    this.hits = undefined
    let heading = this.yaw
    if (head && this.rigOrigin) {
      // Place the feet at the tracked head before turning about that point.
      // Physical steps move the rig freely. Stick movement still tests walls.
      const tracked = plus(this.rigOrigin, rotate(head.origin, this.yaw))
      this.pos = [tracked[0], this.pos[1], tracked[2]]
      this.yaw += head.turn
      const [x, , z] = head.direction
      heading = this.yaw + (Math.hypot(x, z) > 1e-3 ? Math.atan2(-x, -z) : 0)
      this.move(head.forward, head.strafe)
    }
    const speed = this.keys.has('pilot.sprint') ? SPRINT_SPEED : MOVE_SPEED
    const f = this.fwd + Number(this.keys.has('pilot.forward')) - Number(this.keys.has('pilot.back'))
    const r = this.strafe + Number(this.keys.has('pilot.right')) - Number(this.keys.has('pilot.left'))
    const stride = Math.min(speed, this.speedLimit ?? speed) * dt / Math.max(1, Math.hypot(f, r))
    const c = Math.cos(heading), s = Math.sin(heading)
    const from = this.pos
    this.tall = head ? Math.min(FIGURE_HEIGHT, head.origin[1] + FIGURE_HEIGHT - PILOT_EYE_HEIGHT) : FIGURE_HEIGHT
    const step = this.withBox([(r * c - f * s) * stride, 0, (-f * c - r * s) * stride])
    this.slide(step[0], step[2])
    this.self?.gait.step(dt, this.pos[0] - from[0], this.pos[2] - from[2], this.yaw, this.grip)
    let ground: Hit | undefined
    let y = FLOOR_SURFACE_Y
    for (const [x, z] of GROUND_SAMPLES) {
      const hit = this.floor(plus(this.pos, [x * GROUND_SAMPLE_R, STEP_HEIGHT, z * GROUND_SAMPLE_R]), 60)
      if (hit && hit.point[1] > y) { ground = hit; y = hit.point[1] }
    }
    this.vertical -= GRAVITY * dt
    const next = this.pos[1] + this.vertical * dt
    this.grounded = next <= y + SKIN || (this.grounded && y >= this.pos[1] - STEP_HEIGHT)
    this.pos[1] = this.grounded ? y : next
    if (this.grounded) this.vertical = 0
    if (this.grounded && ground?.partId && this.factory.frame) {
      const part = this.factory.parts.get(ground.partId)
      const belt = part && conveyorSurfaceVelocity(part, this.pos[0], this.pos[2])
      if (belt) this.slide(belt.vx * dt, belt.vz * dt)
    }
    const lag = this.pos[1] - this.eyeY
    const rate = Math.max(VIEW_CATCH_UP * speed / MOVE_SPEED, Math.abs(lag) / VIEW_CATCH_UP_TAU)
    this.eyeY = this.pos[1] - clamp(lag - clamp(lag, rate * dt), STEP_HEIGHT)
    this.updateCamera(head, dt)
    if (head?.use) this.interact()
    const carry = this.handlers?.onCarry?.()
    if (!carry) this.carried = undefined
    else if (this.carried?.frameId !== carry.frameId) this.carried = { frameId: carry.frameId, size: carry.size, reached: false }
    if (carry) this.factory.cargo.carry(carry.frameId, this.yaw, dt, carry.timeScale)
    else this.factory.cargo.drop()
  }

  /** A step with a carried box, less the part of it that would leave behind a box caught on something. */
  private withBox(step: Vec3): Vec3 {
    const box = this.carried && !this.rigOrigin && this.factory.cargo.pick(this.carried.frameId)
    const hands = box && this.held(this.carried!.size)
    if (!hands) return step
    const lag = minus(hands.position, box.position)
    lag[1] = 0
    const far = Math.hypot(...lag)
    // it first has to come to the hands, from as far as Use reaches
    this.carried!.reached ||= far < CARRY_CAUGHT / 2
    if (far < (this.carried!.reached ? CARRY_CAUGHT : reach)) return step
    const toward = times(lag, 1 / far)
    return minus(step, times(toward, Math.max(0, dot(step, toward))))
  }

  private target() {
    return this.hits ??= this.controller ? this.queries.cast(this.controller, reach) : this.ahead(reach)
  }
  /** What the crosshair is on within `limit` of the person. In third person the ray starts behind them, so what stands
   *  between the camera and the person is left out, and reach is still measured from the person. */
  private ahead(limit: number) {
    const camera = this.nav.camera
    const hits = this.queries.cast({ origin: camera.eye, direction: camera.forward }, limit + this.boom)
    if (!this.boom) return hits
    const eye = this.eye
    return hits.filter(h => {
      const from = minus(h.point, eye)
      return dot(from, camera.forward) > 0 && Math.hypot(...from) <= limit
    })
  }
  /** the surface under the crosshair at any distance, for a comment on it */
  surface() {
    if (!this.active) return null
    const h = this.ahead(Infinity).find(h => h.volume !== 'interact' && h.volume !== 'cargo')
    return h ? { point: h.point, partId: h.partId } : null
  }
  parts() { return [...new Set(this.target().flatMap(h => h.partId && h.frameId === undefined ? [h.partId] : []))] }
  link(id: string) { return this.target().find(h => h.partId === id && h.link)?.link ?? null }
  door() {
    const h = this.target().find(h => h.partId && h.volume !== 'deck')
    return h?.building && h.partId && h.node ? { partId: h.partId, leafKey: h.node } : null
  }
  box() {
    const h = this.target().find(h => h.frameId !== undefined)
    if (h?.frameId === undefined) return null
    const pick = this.factory.cargo.pick(h.frameId)
    return pick && Math.hypot(...minus(pick.position, this.eye)) <= reach ? pick : null
  }

  setAvatars(avatars: Parameters<IRenderView['setPilotAvatars']>[0]) {
    const keep = new Set<number>()
    const now = performance.now()
    for (const a of avatars) {
      keep.add(a.id)
      let current = this.avatars.get(a.id)
      if (current && current.figure.color !== a.color) {
        current.figure.remove()
        current = undefined
      }
      if (!current || Math.hypot(...minus(a.position, current.at)) > AVATAR_JUMP) {
        const figure = current?.figure ?? new Figure(this.table, a.color)
        current = { figure, at: [...a.position], yaw: a.yaw, time: now }
        this.avatars.set(a.id, current)
      } else {
        const dt = Math.min(0.1, (now - current.time) / 1000)
        const k = 1 - Math.exp(-dt / AVATAR_TAU)
        const by = times(minus(a.position, current.at), k)
        const turn = a.yaw - current.yaw
        current.at = plus(current.at, by)
        current.yaw += Math.atan2(Math.sin(turn), Math.cos(turn)) * k
        current.time = now
        current.figure.gait.step(dt, by[0], by[2], current.yaw)
      }
      current.figure.place(current.at, current.yaw)
    }
    for (const [id, avatar] of this.avatars) if (!keep.has(id)) { avatar.figure.remove(); this.avatars.delete(id) }
  }
}
