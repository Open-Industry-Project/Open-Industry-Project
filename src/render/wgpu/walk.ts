import { conveyorSurfaceVelocity } from '../../core/conveyor/conveyorSurface'
import { dot, fromTRS, minus, plus, times } from '../../core/geometry/affine'
import { resolveKeyAction, type KeyActionId } from '../../core/keymap'
import { qFromAxisAngle, type Vec3 } from '../../core/rig/rigPose'
import { FLOOR_SURFACE_Y } from '../../core/types'
import type { IRenderView, PilotHandlers } from '../api'
import type { Factory } from '../scene/factory'
import { spherical } from '../scene/framing'
import { CYLINDER } from '../scene/mesh'
import type { Target } from '../scene/piece'
import { poseOf, type Ray } from '../scene/projection'
import type { Hit, Queries } from '../scene/queries'
import { finish } from '../scene/surface'
import type { Instance, SceneTable } from '../scene/table'
import {
  GRAVITY, GROUND_SAMPLES, GROUND_SAMPLE_R, MOVE_SPEED, PILOT_EYE_HEIGHT, PITCH_LIMIT, RADIUS, SENSITIVITY,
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
const reach = 3
const clamp = (x: number, limit: number) => Math.max(-limit, Math.min(limit, x))

/** Feet sample the same surfaces used for pointing. The eye catches up gradually over steps. */
// A project without a building gets a visual backdrop. Only authored walls can block the pilot.
const walkable = (hit: Hit) => hit.partId !== undefined && hit.frameId === undefined && hit.volume !== 'interact'

export class Walk {
  private readonly keys = new Set<KeyActionId>()
  private readonly avatars = new Map<number, Instance<Target>>()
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
  get held() {
    if (!this.active) return null
    const camera = this.nav.camera
    const position = plus(camera.eye, times(camera.forward, 2.2))
    position[1] -= 0.5
    return { position, rotationY: this.yaw }
  }

  private lock() {
    if (this.rigOrigin || this.touch || document.pointerLockElement === this.canvas) return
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
    this.updateCamera()
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    if (!this.touch) this.canvas.style.cursor = 'none'
    this.canvas.addEventListener('pointerdown', e => {
      if (this.rigOrigin || this.touch) return
      if (document.pointerLockElement !== this.canvas) this.lock()
      else if (e.button === 0) this.interact()
    }, { signal })
    document.addEventListener('pointerlockchange', () => {
      if (this.active && !this.rigOrigin && !this.touch && document.pointerLockElement !== this.canvas) this.exit(true)
    }, { signal })
    window.addEventListener('mousemove', e => {
      if (document.pointerLockElement === this.canvas) this.look(e.movementX, e.movementY, SENSITIVITY)
    }, { signal })
    const key = (e: KeyboardEvent) => {
      const action = e.key === 'Escape' ? 'pilot.exit' : resolveKeyAction(e, 'pilot')
      if (!action) return
      if (e.type === 'keyup') this.keys.delete(action)
      else if (action === 'pilot.exit') this.exit(true)
      else if (action === 'pilot.interact') this.interact()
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

  private updateCamera(head?: HeadMotion) {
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
    const eye: Vec3 = [this.pos[0], this.eyeY + PILOT_EYE_HEIGHT, this.pos[2]]
    const forward = spherical(this.yaw + Math.PI, Math.PI / 2 - this.pitch)
    this.nav.change(poseOf(eye, plus(eye, times(forward, 5))))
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
    this.slide((r * c - f * s) * stride, (-f * c - r * s) * stride)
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
    this.updateCamera(head)
    if (head?.use) this.interact()
    const carry = this.handlers?.onCarry?.()
    if (carry) this.factory.cargo.carry(carry.frameId, this.yaw, dt, carry.timeScale)
    else this.factory.cargo.drop()
  }

  private target() {
    const { eye, forward } = this.nav.camera
    return this.hits ??= this.queries.cast(this.controller ?? { origin: eye, direction: forward }, reach)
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
    return pick && Math.hypot(...minus(pick.position, this.nav.camera.eye)) <= reach ? pick : null
  }

  setAvatars(avatars: Parameters<IRenderView['setPilotAvatars']>[0]) {
    const keep = new Set<number>()
    for (const a of avatars) {
      keep.add(a.id)
      const position = plus(a.position, [0, 0.9, 0])
      const matrix = fromTRS(position, qFromAxisAngle([0, 1, 0], a.yaw), [0.55, 1.8, 0.55])
      const current = this.avatars.get(a.id)
      if (current) this.table.move(current, matrix)
      else this.avatars.set(a.id, this.table.add({ ignorePick: true }, CYLINDER, finish(a.color), matrix))
    }
    for (const [id, item] of this.avatars) if (!keep.has(id)) { this.table.remove(item); this.avatars.delete(id) }
  }
}
