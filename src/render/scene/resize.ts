import { beltSegmentFrames } from '../../core/conveyor/beltPath'
import { sweepGizmoOf, sweepHandleLocal, sweepHandlesOf, sweepHandleValue } from '../../core/conveyor/sweepGizmo'
import { dot, minus, plus, times, unit } from '../../core/geometry/affine'
import { openingAt, type GuardWall } from '../../core/guards/guardOpeningEdit'
import {
  curvedGizmoOf, curvedHandleLocal, curvedHandleValue, effectiveResize, flexPathOf, isBeltLike,
  resizeHandleMidY, resolveInclineRad, toLocalXZ, toWorldXZ,
} from '../../core/parts/partGeometry'
import type { Vec3 } from '../../core/rig/rigPose'
import type { PartInstance } from '../../core/types'
import type { BoxResizeHandle, GuardWallPoint, ResizeHandle } from '../api'
import { beltSegmentsOf, faceY, guardHandles, paramCenterX, paramHalf, sameHandle, type WallLine } from './dimensions'
import { axes, handleDot, type Ink, type Point } from './ink'
import { rayPlane, type Projection, type Ray } from './projection'
import { rustNearestWallPoint } from './sceneMeshKernel'
import { lineParameter } from './transform'

interface Dot {
  at: Vec3
  handle: ResizeHandle
  line?: { origin: Vec3; dir: Vec3 }
  value?: (x: number, z: number) => number | null
}
interface Pull {
  mark: Dot
  offset: number
  flex?: Vec3
}

function place(part: PartInstance, x: number, y: number, z: number): Vec3 {
  const w = toWorldXZ(part, x, z)
  return [w.x, part.position[1] + y, w.z]
}

function wallPoint(wall: WallLine, s: number) {
  for (let i = 1; i < wall.p.length; i++) {
    if (s > wall.s[i]!) continue
    const a = wall.p[i - 1]!, b = wall.p[i]!
    const t = Math.max(0, (s - wall.s[i - 1]!) / Math.max(1e-9, wall.s[i]! - wall.s[i - 1]!))
    return plus(a, times(minus(b, a), t))
  }
  return wall.p.at(-1)
}

function marks(p: PartInstance, out: Dot[]) {
  const curve = curvedGizmoOf(p)
  const flex = flexPathOf(p)
  const sweep = sweepGizmoOf(p)
  const belt = isBeltLike(p)
  if (curve) for (const name of ['angle', 'width'] as const) {
    const a = curvedHandleLocal(curve, name)
    out.push({ at: place(p, a.x, 0, a.z), handle: { curve: name }, value: (x, z) => curvedHandleValue(curve, name, x, z) })
  }
  if (flex?.points.length) {
    out.push({ at: [...p.position], handle: { flexPoint: 'infeed' } })
    flex.points.forEach(([x, z], flexPoint) => out.push({ at: place(p, x, 0, z), handle: { flexPoint } }))
  }
  if (sweep) for (const handle of sweepHandlesOf(sweep)) {
    const a = sweepHandleLocal(sweep, handle)
    if (!a) continue
    const at = place(p, a.x, a.y, a.z)
    if (handle.sweep !== 'rise') {
      out.push({ at, handle, value: (x, z) => sweepHandleValue(sweep, handle, x, z) })
    } else {
      const frame = sweep.frames[handle.row]!
      out.push({ at, handle, line: { origin: [at[0], p.position[1] + frame.start.y, at[2]], dir: axes[1] } })
    }
  }
  if (belt) {
    const { corners } = beltSegmentFrames(beltSegmentsOf(p))
    for (let i = 0; i < corners.length; i++) {
      const a = corners[i]!, b = corners[i - 1]
      const at = place(p, a.x, a.y, 0)
      const origin = b ? place(p, b.x, b.y, 0) : [...p.position] as Vec3
      const dir = unit(minus(b ? at : place(p, 1, 0, 0), origin))
      out.push({ at, handle: { belt: i ? i - 1 : 'tail' }, line: { origin, dir } })
    }
  }
  if (curve || flex || sweep) return
  const resize = effectiveResize(p), tilt = resolveInclineRad(p), cx = paramCenterX(p)
  const face = (axis: BoxResizeHandle['axis'], sign: 1 | -1) => {
    if (axis === 'y') return place(p, 0, faceY(p, sign), 0)
    const x = cx + (axis === 'x' ? sign * paramHalf(p, axis) : 0)
    return place(p, x * Math.cos(tilt), resizeHandleMidY(p) + x * Math.sin(tilt), axis === 'z' ? sign * paramHalf(p, axis) : 0)
  }
  for (const axis of ['x', 'y', 'z'] as const) {
    if (!resize[axis] || (belt && axis !== 'z')) continue
    for (const sign of [-1, 1] as const) {
      const at = face(axis, sign), origin = face(axis, sign === 1 ? -1 : 1)
      out.push({ at, handle: { axis, sign }, line: { origin, dir: unit(minus(at, origin)) } })
    }
  }
}

export class Resize {
  private part: PartInstance | null = null
  private dots: Dot[] = []
  private layout: ReturnType<typeof guardHandles> = null
  private guardMode = false
  private pull?: Pull
  private wall?: GuardWall
  hover: ResizeHandle | null = null
  ghost: GuardWallPoint | null = null
  selected: { index: number; guard: GuardWall } | null = null
  junctions: Record<GuardWall, [number, number][]> | null = null

  setPart(p: PartInstance | null) {
    this.dots.length = 0
    this.part = p
    this.layout = this.guardMode && p ? guardHandles(p) : null
    if (!p) return
    if (!this.layout) return marks(p, this.dots)
    const { dots, walls } = this.layout
    for (const { handle, s } of dots) {
      const at = wallPoint(walls[handle.guard], s)
      if (at) this.dots.push({ at, handle })
    }
  }

  setGuardMode(on: boolean) {
    if (on === this.guardMode) return
    this.guardMode = on
    if (!on) {
      this.ghost = null
      this.selected = null
      this.wall = undefined
    }
    this.setPart(this.part)
  }

  private nearest(guard: GuardWall, p: Projection, x: number, y: number) {
    const wall = this.layout?.walls[guard]
    if (!wall) return null
    const hit = rustNearestWallPoint(p, wall.s, wall.p, x, y)
    return hit ? { px: hit.px, guard, s: hit.s } : null
  }

  pickWall(p: Projection, x: number, y: number) {
    if (!this.layout) return null
    const a = this.nearest('left', p, x, y), b = this.nearest('right', p, x, y)
    const hit = !a || (b && b.px < a.px) ? b : a
    if (!hit || hit.px > 14) return null
    const { s, guard } = hit
    if (this.junctions?.[guard].some(([l, r]) => s > l + 1e-4 && s < r - 1e-4) && openingAt(this.layout.specs, guard, s) < 0) return null
    return { s, guard }
  }

  show(p: Projection, ink?: Ink, cursor?: Point) {
    const opening = this.ghost && this.layout && !this.wall
      ? openingAt(this.layout.specs, this.ghost.guard, this.ghost.s) : -1
    let best: ResizeHandle | null = null, distance = 11
    for (const d of this.dots) {
      const { handle } = d
      if (d.line && Math.abs(dot(d.line.dir, p.ortho ? p.forward : unit(minus(d.at, p.eye)))) > 0.985) continue
      const center = p.project(d.at)
      if (!center.visible) continue
      if (cursor) {
        const px = Math.hypot(center.x - cursor.x, center.y - cursor.y)
        if (px < distance) { best = handle; distance = px }
      }
      if (ink) {
        const hover = this.pull?.mark.handle ?? this.hover
        const active = hover && sameHandle(handle, hover)
        const selected = 'guard' in handle && handle.guard === this.selected?.guard && handle.opening === this.selected.index
        const over = 'guard' in handle && handle.guard === this.ghost?.guard && handle.opening === opening
        handleDot(ink, center, 13, active || over || selected ? 'hover' : 'size')
      }
    }
    if (ink && this.layout && this.ghost && !this.wall && opening < 0) {
      const at = wallPoint(this.layout.walls[this.ghost.guard], this.ghost.s)
      if (at) {
        const q = p.project(at)
        if (q.visible) handleDot(ink, q, 13 * 0.8, 'hover', 0.55)
      }
    }
    return best
  }

  beginWall(guard: GuardWall) { this.wall = guard }

  private value(mark: Dot, ray: Ray): number | null {
    if (mark.line) return lineParameter(mark.line.origin, mark.line.dir, ray)
    if (!mark.value || !this.part) return null
    const at = rayPlane(ray, mark.at, axes[1])
    if (!at) return null
    const local = toLocalXZ(this.part, at[0], at[2])
    return mark.value(local.x, local.z)
  }

  begin(handle: ResizeHandle, ray: Ray) {
    if ('guard' in handle) return this.beginWall(handle.guard)
    const mark = this.dots.find(d => sameHandle(handle, d.handle))
    if (!mark || !this.part) return
    const at = this.value(mark, ray)
    const local = toLocalXZ(this.part, mark.at[0], mark.at[2])
    const initial = mark.line ? dot(minus(mark.at, mark.line.origin), mark.line.dir) : mark.value?.(local.x, local.z)
    const click = 'flexPoint' in handle && rayPlane(ray, mark.at, axes[1])
    this.pull = { mark, offset: initial != null && at !== null ? initial - at : 0, flex: click ? minus(mark.at, click) : undefined }
  }

  extent(p: Projection, x: number, y: number) {
    if (this.wall) return this.nearest(this.wall, p, x, y)?.s ?? null
    if (!this.pull) return null
    const value = this.value(this.pull.mark, p.ray(x, y))
    return value === null ? null : value + this.pull.offset
  }

  point(ray: Ray) {
    if (!this.pull || !this.part) return null
    const at = rayPlane(ray, this.part.position, axes[1])
    if (!at) return null
    const v = this.pull.flex ? plus(at, this.pull.flex) : at
    return { x: v[0], z: v[2] }
  }

  end() { this.pull = undefined; this.wall = undefined }
}
