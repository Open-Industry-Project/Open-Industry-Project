import { cross, dot, minus, plus, times, unit } from '../../core/geometry/affine'
import { partRootQuat } from '../../core/rig/partRoot'
import { qApply, type Vec3 } from '../../core/rig/rigPose'
import type { GizmoConstraint, GizmoHandle, GizmoSnap, GizmoState, IRenderView } from '../api'
import { axes, circle, Ink, rgba, type Point } from './ink'
import { rayPlane, type Projection, type Ray } from './projection'
import {
  rustInkRingWedge,
  rustLineParameter,
  rustTransformLayout,
  rustTranslateDelta,
} from './sceneMeshKernel'

const names = ['x', 'y', 'z'] as const
const rings = ['rotX', 'rotY', 'rotZ'] as const
const radius = 95
const colors = [0xce8681, 0x8ab384, 0x7ca8ca, 0xbfc1c4] as const
const hoverColors = [0xccbcbb, 0xbcc5bc, 0xbbc2cc, 0xc9cacb] as const
const handleColor = (i: number, active: boolean, opacity = 1) =>
  active ? rgba(hoverColors[i]!) : rgba(colors[i]!, opacity)
type Basis = readonly [Vec3, Vec3, Vec3]

const HANDLE_LIST: readonly (GizmoHandle | null)[] = [
  null, 'x', 'y', 'z', 'yz', 'xz', 'xy', 'view', 'rotX', 'rotY', 'rotZ', 'rotView', 'rotTrackball',
]
function handleToId(h: GizmoHandle | null): number {
  if (!h) return 0
  const idx = HANDLE_LIST.indexOf(h)
  return idx > 0 ? idx : 0
}

function basis(state: GizmoState, local: boolean): Basis {
  if (!local) return axes
  const q = state.frame ?? partRootQuat(state)
  return [qApply(q, axes[0]), qApply(q, axes[1]), qApply(q, axes[2])]
}

const step = (x: number, increment?: number | null) => increment && increment > 0 ? Math.round(x / increment) * increment : x

export function lineParameter(origin: Vec3, axis: Vec3, ray: Ray): number | null {
  return rustLineParameter(origin, axis, ray.origin, ray.direction)
}

export class RingDrag {
  private last?: Vec3
  private start?: Vec3
  private readonly facing: Vec3
  private readonly planar: boolean
  private angle = 0
  private displayed = 0
  private cursor?: Vec3
  constructor(
    readonly center: Vec3,
    readonly axis: Vec3,
    readonly camera: Projection,
    readonly click: Ray,
    private readonly scale: number,
  ) {
    this.facing = camera.sight(center)
    const ring = rayPlane(click, center, axis, camera.ortho)
    this.planar = Math.abs(dot(axis, this.facing)) >= 0.25 && !!ring && Math.hypot(...minus(ring, center)) > 1e-6
    const at = this.planar ? ring : rayPlane(click, center, this.facing, camera.ortho)
    if (at) {
      this.last = unit(minus(at, center))
      const start = minus(ring ?? at, center)
      const projected = minus(start, times(axis, dot(start, axis)))
      this.start = unit(dot(projected, projected) > 1e-9 ? projected : cross(Math.abs(axis[0]) < 0.9 ? axes[0] : axes[1], axis))
    }
  }
  at(ray: Ray, increment?: number | null): number {
    const hit = rayPlane(ray, this.center, this.planar ? this.axis : this.facing, this.camera.ortho)
    if (!hit) return this.displayed
    const v = minus(hit, this.center)
    if (!this.planar && Math.abs(dot(this.facing, this.axis)) < Math.cos(85 * Math.PI / 180)) {
      const at = rayPlane(this.click, this.center, this.facing, this.camera.ortho)
      if (at) this.angle = dot(minus(hit, at), cross(this.facing, this.axis)) * Math.PI / (2 * this.scale)
    } else if (dot(v, v) > 1e-12) {
      const current = unit(v)
      if (this.last && dot(this.last, this.last) > 0) {
        const d = Math.max(-1, Math.min(1, dot(current, this.last)))
        const side = dot(cross(this.last, current), this.axis)
        this.angle += Math.sign(side || 1) * Math.acos(d)
      }
      this.last = current
      this.cursor = hit
    }
    this.displayed = step(this.angle, increment)
    return this.displayed
  }
  draw(_ink: Ink) {
    if (!this.start) return
    rustInkRingWedge(this.camera, this.center, this.axis, this.start, this.scale, this.displayed, this.cursor)
  }
}

class Drag {
  private last: Vec3 = [0, 0, 0]
  private local: boolean
  private readonly ray: Ray
  ring?: RingDrag
  constructor(
    readonly state: GizmoState,
    readonly camera: Projection,
    public handle: GizmoHandle,
    private readonly press: Point,
  ) {
    this.local = state.space === 'local' && handle !== 'view' && handle !== 'rotView'
    this.ray = camera.ray(press.x, press.y)
    this.seed()
  }

  private seed() {
    const i = rings.findIndex(r => r === this.handle)
    if (i < 0 && this.handle !== 'rotView') return
    const axis = i < 0 ? this.camera.sight(this.state.center) : basis(this.state, this.local)[i]!
    const scale = this.camera.metres(radius, this.state.center) * (i < 0 ? 1.14 : 1)
    this.ring = new RingDrag(this.state.center, axis, this.camera, this.ray, scale)
  }

  constrain(target: GizmoConstraint) {
    if (this.handle === 'rotTrackball' || (this.ring && (this.state.rotateYawOnly || target.length > 1))) return
    const h = this.ring ? rings[names.findIndex(n => n === target)]! : target
    if (this.handle !== h) { this.handle = h; this.local = false }
    else if (!this.local) this.local = true
    else { this.handle = this.ring ? 'rotView' : 'view'; this.local = false }
    this.seed()
  }

  delta(x: number, y: number, snap?: GizmoSnap | null): ReturnType<IRenderView['gizmoDragDelta']> {
    const p = this.camera
    if (this.handle === 'rotTrackball') {
      const axis = plus(times(p.up, x - this.press.x), times(p.right, y - this.press.y))
      const angle = Math.hypot(...axis)
      return { rotationDelta: step(angle * 0.005, snap?.rotate), rotationAxis: angle ? unit(axis) : [0, 1, 0] }
    }
    const ray = p.ray(x, y)
    if (this.ring) return { rotationDelta: this.ring.at(ray, snap?.rotate), rotationAxis: this.ring.axis }
    const center = this.state.center
    const frame = basis(this.state, this.local)
    const lockMask = (this.state.lockMove?.[0] ? 1 : 0) | (this.state.lockMove?.[1] ? 2 : 0) | (this.state.lockMove?.[2] ? 4 : 0)
    const hit = rustTranslateDelta(
      this.ray.origin, this.ray.direction, ray.origin, ray.direction, center, frame,
      p.sight(center), p.forward, p.ortho, handleToId(this.handle), lockMask, snap?.translate ?? 0,
    )
    if (hit) this.last = hit
    return { translation: this.last }
  }
}

/** The drawn handles and their hit regions are projected from one layout, including locks and edge-on suppression. */
export class Transform {
  state: GizmoState | null = null
  hover: GizmoHandle | null = null
  private drag?: Drag
  private readonly quadrant: Vec3 = [1, 1, 1]

  private facePads(frame: Basis, sight: Vec3) {
    for (let i = 0; i < 3; i++) {
      const d = dot(frame[i]!, sight)
      if (Math.abs(d) > 0.02) this.quadrant[i] = d > 0 ? -1 : 1
    }
  }

  begin(handle: GizmoHandle, camera: Projection, x: number, y: number) {
    if (!this.state) return
    this.facePads(basis(this.state, this.state.space === 'local'), camera.sight(this.state.center))
    this.drag = new Drag(this.state, camera, handle, { x, y })
  }

  delta(x: number, y: number, snap?: GizmoSnap | null) { return this.drag?.delta(x, y, snap) ?? null }
  constrain(target: GizmoConstraint) { this.drag?.constrain(target) }
  end() { this.drag = undefined }

  layout(p: Projection, ink?: Ink, pointer?: Point): GizmoHandle | null {
    const state = this.state
    if (!state || this.drag?.handle === 'rotTrackball') return null
    const { center, mode, lockMove: lock } = state
    const frame = basis(state, state.space === 'local')
    const active = this.drag?.handle ?? this.hover
    const directInk = !ink || ink.line === Ink.prototype.line
    if (ink && mode !== 'move' && !state.lockRotate) this.drag?.ring?.draw(ink)
    const modeId = mode === 'move' ? 1 : mode === 'rotate' ? 2 : 0
    const lockMask = (lock?.[0] ? 1 : 0) | (lock?.[1] ? 2 : 0) | (lock?.[2] ? 4 : 0)
    const flags =
      (state.lockRotate ? 1 : 0)
      | (state.rotateYawOnly ? 2 : 0)
      | (state.trackball ? 4 : 0)
      | (this.drag ? 8 : 0)
      | (ink && directInk ? 16 : 0)
      | (pointer ? 32 : 0)
    const hitId = rustTransformLayout(p, center, frame, this.quadrant, modeId, lockMask, flags, handleToId(active), pointer)
    if (ink && !directInk && mode !== 'move' && !state.lockRotate && dot(minus(center, p.eye), p.forward) >= p.near) {
      const r = Math.max(p.metres(radius, center), 0.0001)
      const sight = p.sight(center)
      for (let i = 3; i >= 0; i--) {
        if (state.rotateYawOnly && i !== 1) continue
        const handle = rings[i] ?? 'rotView'
        const col = handleColor(i, active === handle, i === 3 ? 0.96 : 0.99)
        circle(p, center, frame[i] ?? sight, i === 3 ? r * 1.14 : r, !state.rotateYawOnly, (a, b) => {
          ink.line(a, b, radius * (i === 3 ? 0.036 : 0.04), col)
        })
      }
    }
    return HANDLE_LIST[hitId] ?? null
  }
}
