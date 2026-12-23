import { apply, column, cross, direction, dot, inverse, minus, mul, plus, times, unit } from '../../core/geometry/affine'
import type { RigJoint } from '../../core/parts/partPackage'
import { showParamShows } from '../../core/rig/rigLinkBody'
import { jointLimits, type RigParams, type Vec3 } from '../../core/rig/rigPose'
import { solveRobotIk } from '../../core/robot/robotIk'
import type { IRenderView, RobotHandle } from '../api'
import { axes, distance, handleColors, handleDot, rgba, type Ink, type Point } from './ink'
import type { Machine } from './machine'
import { rayPlane, type Projection } from './projection'
import { rustRobotArcPoints } from './sceneMeshKernel'
import { lineParameter } from './transform'

const degrees = 180 / Math.PI
const ringSizes = [46, 40, 34, 29, 25, 30]
const valueUnit = (joint: RigJoint) => joint.type === 'revolute' ? degrees : 1
type Layout = { shown: RigJoint[]; chain: RigJoint[]; end: string }
type Handle = { name: RobotHandle; center: Vec3; at: Vec3; axis?: Vec3; scale: number; turn: boolean }
type Drag = { handle: Handle; camera: Projection; machine: Machine; at: number; total: number; orientation?: number[] }

function layout(m: Machine): Layout | null {
  const { rig, robot, indices } = m.template
  const all = rig?.posable ? rig.joints.filter(j => !j.cosmetic && !j.mimic) : []
  // A rig with nothing to pose can still have links with size dots.
  if (!rig || !all.length) return Object.values(m.pkg.params).some(p => p.handle?.kind === 'rigSize') ? { shown: [], chain: [], end: '' } : null
  const end = robot?.end ?? rig.tool ?? all.at(-1)!.link
  const parents: string[] = []
  for (let name: string | undefined = end; name && !parents.includes(name);) {
    parents.push(name)
    name = rig.links[indices.get(name)!]?.parent
  }
  const path = all.filter(j => parents.includes(j.link)).sort((a, b) => parents.indexOf(b.link) - parents.indexOf(a.link))
  const chain = robot?.joints ?? (path.length ? path : all)
  const shown = [...chain, ...all.filter(j => !chain.includes(j))].slice(0, 8)
  return { shown, chain, end }
}

/** Local joint storage is shared with the frame adapter. Drag results use degrees for turns and metres for slides. */
export class Robot {
  id: string | null = null
  hover: RobotHandle | null = null
  private drag?: Drag
  private cache = new WeakMap<Machine, Layout | null>()

  constructor(private readonly lookup: (id: string) => Machine | undefined) {}

  private of(m: Machine) {
    if (!this.cache.has(m)) this.cache.set(m, layout(m))
    return this.cache.get(m) ?? null
  }

  has(id: string) {
    const m = this.lookup(id)
    return !!(m && this.of(m))
  }

  hasJoints(id: string) {
    const m = this.lookup(id)
    return !!(m && this.of(m)?.shown.length)
  }

  angle(id: string, i: number) {
    const m = this.lookup(id)
    const j = m && this.of(m)?.shown[i]
    return j ? (m.joints[j.name] ?? 0) * valueUnit(j) : 0
  }

  set(id: string, i: number, value: number) {
    const m = this.lookup(id)
    const j = m && this.of(m)?.shown[i]
    if (j) this.pose(id, { [j.name]: value / valueUnit(j) })
  }

  pose(id: string, values: Record<string, number>) {
    const m = this.lookup(id)
    if (!m || !this.of(m)) return
    const next = { ...m.joints }
    for (const j of m.template.rig!.joints) {
      const v = values[j.name]
      if (j.cosmetic || j.mimic || v === undefined || !Number.isFinite(v)) continue
      const [lo, hi] = jointLimits(j, m.template.params as RigParams)
      next[j.name] = Math.max(lo, Math.min(hi, v))
    }
    m.jog(next)
  }

  handles(m: Machine, camera: Projection, trace?: (name: RobotHandle, a: Vec3, b: Vec3) => void): Handle[] {
    const spec = this.of(m)
    if (!spec) return []
    const out: Handle[] = []
    const ee: Vec3 = spec.end ? column(m.world(spec.end), 3) : [0, 0, 0]
    if (spec.chain.length >= 2) out.push({ name: 'ee', center: ee, at: ee, turn: false, scale: 1 })
    const links = m.pkg.geometry.kind === 'rig' ? m.pkg.geometry.links : []
    const rectangles = new Map<string, { x?: number; z?: number; y: number }>()
    for (const [key, param] of Object.entries(m.pkg.params)) {
      const h = param.handle
      if (h?.kind !== 'rigSize' || !m.template.indices.has(h.link)) continue
      if (!showParamShows(links.find(l => l.name === h.link)?.showParam, m.template.params)) continue
      const size = m.template.params[key]
      if (typeof size !== 'number' || !Number.isFinite(size)) continue
      const world = m.world(h.link), y = h.frameY ?? 0
      const a = column(world, h.axis === 'x' ? 0 : 2)
      const center = apply(world, [0, y, 0])
      const at = plus(center, times(a, size / 2))
      out.push({ name: `size:${key}`, center, at, axis: unit(a), scale: Math.hypot(...a), turn: false })
      const rect = rectangles.get(h.link) ?? { y }
      rect[h.axis] = size
      rectangles.set(h.link, rect)
    }
    if (trace) for (const [name, r] of rectangles) {
      const x = (r.x ?? r.z!) / 2, z = (r.z ?? r.x!) / 2
      const frame = m.world(name)
      const points = [[-x, r.y, -z], [x, r.y, -z], [x, r.y, z], [-x, r.y, z]].map(v => apply(frame, v))
      for (let i = 0; i < 4; i++) trace('size:', points[i]!, points[(i + 1) % 4]!)
    }
    spec.shown.forEach((j, i) => {
      const name: RobotHandle = `j${i}`
      const world = m.world(j.link)
      const axis = unit(direction(world, j.axis))
      const scale = Math.hypot(...column(world, 0))
      const angle = m.joints[j.name] ?? 0
      const [lo, hi] = jointLimits(j, m.template.params as RigParams)
      let center = column(world, 3)
      const turn = j.type === 'revolute'
      if (turn && Math.hypot(...minus(center, column(m.root, 3))) < 0.05 * scale) {
        const next = spec.shown[i + 1]
        const end = next ? column(m.world(next.link), 3) : ee
        center = plus(center, times(axis, dot(minus(end, center), axis)))
      }
      let at = center
      if (turn) {
        const local = cross([...j.axis], Math.abs(j.axis[1]) < 0.9 ? axes[1] : axes[0])
        const arm = times(unit(direction(world, local)), camera.metres(ringSizes[i] ?? 26, center))
        at = plus(center, arm)
        if (trace) {
          const pts = rustRobotArcPoints(center, axis, arm, lo, hi, angle)
          for (let n = 1; n < pts.length; n++) trace(name, pts[n - 1]!, pts[n]!)
        }
      } else if (trace) {
        const length = camera.metres(40, center)
        trace(name, plus(center, times(axis, Math.max(-length, (lo - angle) * scale))),
          plus(center, times(axis, Math.min(length, (hi - angle) * scale))))
      }
      out.push({ name, center, at, scale, axis, turn })
    })
    return out
  }

  show(camera: Projection, ink?: Ink, pointer?: Point, readout?: (text: string, at: Point) => void): RobotHandle | null {
    const m = this.id ? this.lookup(this.id) : undefined
    if (!m?.visible) return null
    const active = this.drag?.handle.name ?? this.hover
    let best: RobotHandle | null = null, score = Infinity
    const handles = this.handles(m, camera, (name, a, b) => {
      const start = camera.project(a), end = camera.project(b)
      if (!start.visible && !end.visible) return
      if (name === 'size:') {
        ink?.line(start, end, 1, rgba(handleColors.size.fill, 0.8))
        return
      }
      if (ink) {
        ink.line(start, end, 5, rgba(0, 0.35))
        ink.line(start, end, 2.5, rgba(name === active ? handleColors.hover.fill : handleColors.joint.fill))
      }
      if (pointer) {
        const d = distance(pointer, start, end)
        if (d < 7 && d + 20 < score) { best = name; score = d + 20 }
      }
    })
    const occupied: Point[] = []
    for (const { name, at, turn } of handles) {
      const p = camera.project(at)
      if (!p.visible) continue
      if (name === active && readout && name.startsWith('j')) {
        const i = Number(name.slice(1)), value = this.angle(m.part.id, i)
        readout(`J${i + 1} ${turn ? value.toFixed(1) + ' deg' : value.toFixed(3) + ' m'}`, p)
      }
      if (occupied.some(o => distance(o, p, p) < 18)) continue
      occupied.push(p)
      const r = name === 'ee' ? 9 : 7
      const kind = name === 'ee' ? 'tool' : name.startsWith('j') ? 'joint' : 'size'
      if (ink) handleDot(ink, p, 2 * r, name === active ? 'hover' : kind)
      if (pointer) {
        const d = distance(pointer, p, p)
        if (d < r + 5 && d < score) { best = name; score = d }
      }
    }
    return best
  }

  begin(name: RobotHandle, camera: Projection, x: number, y: number) {
    const machine = this.id ? this.lookup(this.id) : undefined
    if (!machine) return
    const h = this.handles(machine, camera).find(h => h.name === name)
    if (!h) return
    const center = camera.project(h.center)
    const at = h.turn ? Math.atan2(y - center.y, x - center.x) : h.axis ? lineParameter(h.center, h.axis, camera.ray(x, y)) : 0
    if (at === null || !h.scale) return
    const inv = inverse(machine.root)
    const orientation = inv && name === 'ee' ? mul(inv, machine.world(this.of(machine)!.end)) : undefined
    this.drag = { handle: h, camera, machine, at, total: 0, orientation }
  }

  result(x: number, y: number, free = false): ReturnType<IRenderView['robotDragResult']> {
    const d = this.drag
    if (!d) return null
    const { camera, handle: h, machine: m } = d
    const ray = camera.ray(x, y)
    if (h.turn) {
      const center = camera.project(h.center)
      const a = Math.atan2(y - center.y, x - center.x)
      d.total += Math.atan2(Math.sin(a - d.at), Math.cos(a - d.at))
      d.at = a
      return { jointDelta: d.total * degrees * (dot(h.axis!, camera.forward) >= 0 ? 1 : -1) }
    }
    if (h.axis) {
      const t = lineParameter(h.center, h.axis, ray)
      if (t == null) return null
      return h.name.startsWith('size:') ? { sizeValue: Math.abs(t) * 2 / h.scale } : { jointDelta: (t - d.at) / h.scale }
    }
    const target = rayPlane(ray, h.center, camera.forward)
    const inv = inverse(m.root)
    if (!inv || !target) return null
    const { chain, shown, end } = this.of(m)!
    const hold = !free && chain.length >= 6 && chain.filter(j => j.type === 'revolute').length >= 3 && d.orientation
    const solution = solveRobotIk({
      geometry: m.template.rig!, params: m.template.params as RigParams, joints: chain.map(j => j.name),
      target: apply(inv, target), end, seed: m.joints, tolerance: { miss: 0.001, turn: 0.001 },
      ...(hold ? {
        approach: { link: end, axis: axes[2], toward: column(hold, 2) },
        face: { link: end, axis: axes[0], toward: column(hold, 0) },
      } : {}),
    })
    m.jog(solution.values)
    return { ik: shown.map(j => (solution.values[j.name] ?? 0) * valueUnit(j)) }
  }

  end() { this.drag = undefined }
}
