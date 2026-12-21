import { describe, expect, it } from 'vitest'
import { cross, minus, plus, times, unit } from '../../core/geometry/affine'
import { qApply, qFromAxisAngle, type Vec3 } from '../../core/rig/rigPose'
import type { GizmoHandle, GizmoSnap, GizmoState, ProjectionMode } from '../api'
import { axes, Ink, rgba, type Point } from '../scene/ink'
import { poseOf, Projection, rayPlane } from '../scene/projection'
import { lineParameter, Transform } from '../scene/transform'

const origin: Vec3 = [0, 0, 0]
const rect = { left: 48, top: 83, width: 800, height: 800 }
const camera = (eye: Vec3, mode: ProjectionMode = 'perspective', target = origin) =>
  new Projection(poseOf(eye, target), mode, rect)
const front = camera([0, 0, 10], 'orthographic')
const top = camera([0, 10, 0], 'orthographic')
const right = camera([10, 0, 0], 'orthographic')
const snap = { translate: 1, rotate: Math.PI / 12 }
const rot = { mode: 'rotate' as const }
const local = { space: 'local' as const }
const rad = (deg: number) => deg * Math.PI / 180

function gizmo(p: Projection, state: Partial<GizmoState> = {}) {
  const g = new Transform()
  g.state = { center: origin, mode: 'move', rotationY: 0, space: 'global', ...state }
  const r = p.metres(95, g.state.center)
  const at = (x: number, y: number, z: number) => plus(g.state!.center, times([x, y, z], r))
  function press(h: GizmoHandle, a = origin) {
    const s = p.project(a)
    g.begin(h, p, s.x, s.y)
    return s
  }
  function move(a: Vec3, step?: GizmoSnap) {
    const s = p.project(a)
    return g.delta(s.x, s.y, step)!
  }
  function pick(a: Vec3, projection = p) {
    return g.layout(projection, undefined, projection.project(a))
  }
  return { g, r, at, press, move, pick }
}

function near(a: Vec3 | undefined, b: Vec3) {
  expect(a).toBeDefined()
  for (let j = 0; j < 3; j++) expect(a![j]).toBeCloseTo(b[j]!, 5)
}

class Feedback extends Ink {
  lines: { a: Point; b: Point; width: number; color: number }[] = []
  override line(a: Point, b: Point, width: number, color: number) {
    this.lines.push({ a, b, width, color })
    super.line(a, b, width, color)
  }
}

function draw(g: Transform, p: Projection) {
  const ink = new Feedback()
  ink.begin(p)
  g.layout(p, ink)
  return ink
}

describe('translation constraints', () => {
  it('quantizes the distance along an axis', () => {
    const t = gizmo(top)
    t.press('x')
    near(t.move([2.3, 0, 0]).translation, [2.3, 0, 0])
    near(t.move([2.3, 0, 0], snap).translation, [2, 0, 0])
  })

  it('moves along the part or world axes', () => {
    for (const space of ['local', 'global'] as const) {
      const t = gizmo(top, { space, rotationY: Math.PI / 2 })
      t.press('x')
      near(t.move([2, 0, -2]).translation, space === 'local' ? [0, 0, -2] : [2, 0, 0])
    }
  })

  it('constrains the cursor to the selected plane', () => {
    const a = gizmo(front), b = gizmo(right)
    a.press('xy')
    b.press('yz')
    near(a.move([2, 3, 0]).translation, [2, 3, 0])
    near(b.move([0, 3, 2]).translation, [0, 3, 2])
  })

  it('uses a camera-facing plane for a body drag', () => {
    const t = gizmo(front)
    t.press('view')
    near(t.move([2, 1, 0]).translation, [2, 1, 0])
  })

  it('cycles a keyboard lock through global, local and view', () => {
    const t = gizmo(front, { rotationZ: Math.PI / 2 })
    t.press('view')
    for (const want of [[2, 0, 0], [0, 1, 0], [2, 1, 0]] as Vec3[]) {
      t.g.constrain('x')
      near(t.move([2, 1, 0]).translation, want)
    }
  })

  it('rotates local handles into the parent frame of a rig node', () => {
    const t = gizmo(top, { ...local, frame: [Math.SQRT1_2, 0, 0, Math.SQRT1_2] })
    t.press('y')
    near(t.move([1, 0, 2]).translation, [0, 0, 2])
  })

  it('leaves out owned axes and their plane pads', () => {
    const t = gizmo(top)
    expect(t.pick(t.at(0.8, 0, 0))).toBe('x')
    t.g.state!.lockMove = [true, false, false]
    expect(t.pick(t.at(0.8, 0, 0))).toBeNull()
    expect(t.pick(t.at(0.42, 0, 0.42))).toBeNull()
    expect(t.pick(t.at(0, 0, 0.8))).toBe('z')
  })

  it('snaps movement in a yawed frame', () => {
    const t = gizmo(top, { ...local, rotationY: Math.PI / 6 })
    t.press('x')
    const axis: Vec3 = [Math.cos(Math.PI / 6), 0, -0.5]
    near(t.move(times(axis, 1.2), snap).translation, axis)
  })
})

describe('plane pads and arrows', () => {
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
    it('puts each pad in the near quadrant from ' + [sx, sy, sz], () => {
      const t = gizmo(camera([5 * sx, 4 * sy, 6 * sz]))
      const x = sx * 0.42, y = sy * 0.42, z = sz * 0.42
      expect(t.pick(t.at(x, y, 0))).toBe('xy')
      expect(t.pick(t.at(x, 0, z))).toBe('xz')
      expect(t.pick(t.at(0, y, z))).toBe('yz')
      expect(t.pick(t.at(-x, 0, -z))).not.toBe('xz')
    })
  }

  it('holds the quadrant during a drag and then follows the camera', () => {
    const t = gizmo(camera([5, 5, 5]))
    t.press('xz')
    const back = camera([-5, 5, -5])
    const point = t.at(-0.42, 0, -0.42)
    expect(t.pick(point, back)).not.toBe('xz')
    t.g.end()
    expect(t.pick(point, back)).toBe('xz')
  })

  it('keeps the arrow by an edge-on pad accessible', () => {
    const t = gizmo(camera([10 * Math.cos(rad(5)), 2, 10 * Math.sin(rad(5))]))
    expect(t.pick(t.at(0.42, 0.42, 0))).not.toBe('xy')
    expect(t.pick(t.at(0.3, 0.42, 0))).toBe('y')
    expect(t.pick(t.at(0, 0.42, 0.42))).toBe('yz')
    const open = gizmo(camera([7, 2, 7]))
    expect(open.pick(open.at(0.42, 0.42, 0))).toBe('xy')
  })

  it('does not grab an end-on axis', () => {
    const t = gizmo(camera([0.3, 10, 0.3]))
    expect(t.pick(t.at(0, 0.5, 0))).toBeNull()
    expect(t.pick(t.at(0.8, 0, 0))).toBe('x')
  })

  it('drags in the drawn plane after a tilted part refreshes', () => {
    const t = gizmo(camera([3, 10, 3]), { ...local, rotationX: Math.PI / 2 })
    const pad = t.at(0.42, 0, 0.42)
    expect(t.pick(pad)).toBe('xy')
    t.press('xy', pad)
    t.g.state = { ...t.g.state! }
    near(t.move(plus(pad, [1, 0, 2])).translation, [1, 0, 2])
  })
})

describe('drag projection', () => {
  it('holds the last point beyond the horizon and caps near-parallel movement', () => {
    const t = gizmo(camera([0, 1, 10]))
    t.press('xz')
    near(t.move([0, 0, -2]).translation, [0, 0, -2])
    near(t.move([0, 1.01, 0]).translation, [0, 0, -2])
    expect(Math.hypot(...t.move([0, 0.99, 0]).translation!)).toBeLessThanOrEqual(20 * Math.hypot(1, 10) + 1e-6)
  })

  it('intersects an orthographic plane even behind the eye plane', () => {
    const p = camera([0, 10 * Math.sin(rad(10)), 10 * Math.cos(rad(10))], 'orthographic')
    const t = gizmo(p)
    t.press('xz')
    const z = 10 + 1 / Math.tan(rad(10))
    const pt = p.project([0, 0, z])
    expect(p.ray(pt.x, pt.y).origin[1]).toBeLessThan(0)
    near(t.move([0, 0, z]).translation, [0, 0, z])
  })

  it('resolves an off-centre axis even when the cursor strays sideways', () => {
    const p = camera([0, 10 * Math.sin(rad(60)), 10 * Math.cos(rad(60))])
    const center: Vec3 = [-4, 0, 3]
    const t = gizmo(p, { center })
    const side = times(unit(cross(axes[1], minus(center, p.eye))), 0.5)
    const a: Vec3 = [-4, 0.5, 3], b = plus([-4, 1.3, 3], side)
    const param = (point: Vec3) => {
      const { x, y } = p.project(point)
      return lineParameter(center, axes[1], p.ray(x, y))!
    }
    const want = param(b) - param(a)
    t.press('y', a)
    const v = t.move(b).translation!
    expect(want).toBeGreaterThan(0.3)
    expect(Math.abs(v[1] - want)).toBeLessThan(0.2 * want)
    expect(v[0]).toBe(0)
    expect(v[2]).toBe(0)
  })
})

describe('rotation controls', () => {
  it('snaps the rotation angle', () => {
    const t = gizmo(front, rot)
    t.press('rotZ', axes[0])
    const d = t.move([Math.cos(0.2), Math.sin(0.2), 0], snap)
    expect(d.rotationDelta).toBeCloseTo(snap.rotate, 6)
  })

  for (const [p, axis, handle, a, angle] of [
    [front, axes[2], 'rotZ', axes[0], 0.4],
    [right, axes[0], 'rotX', axes[1], 0.3],
  ] as const) {
    it('tracks a face-on ' + handle + ' ring', () => {
      const t = gizmo(p, rot)
      t.press(handle, a)
      const d = t.move(qApply(qFromAxisAngle(axis, angle), a))
      near(d.rotationAxis, axis)
      expect(d.rotationDelta).toBeCloseTo(angle, 5)
    })
  }

  it('rotates a quarter turn per radius when viewed edge-on', () => {
    const t = gizmo(front, rot)
    t.press('rotX', t.at(0, 0.2, 0))
    const d = t.move(t.at(0, 0.7, 0))
    near(d.rotationAxis, axes[0])
    expect(d.rotationDelta).toBeCloseTo(-Math.PI / 4, 5)
  })

  it('keeps linear rotation when the cursor drifts along an edge-on axis', () => {
    const t = gizmo(front, rot)
    t.press('rotY', t.at(0.2, 0, 0))
    for (const y of [0, 0.5, 0.9, 1.5]) expect(t.move(t.at(0.7, y, 0)).rotationDelta).toBeCloseTo(Math.PI / 4, 5)
  })

  it('orients the local X ring about negative Z on a yawed part', () => {
    const t = gizmo(front, { ...rot, ...local, rotationY: Math.PI / 2 })
    t.press('rotX', axes[0])
    near(t.move(axes[1]).rotationAxis, [0, 0, -1])
  })

  it('re-picks the axis from the original press', () => {
    const t = gizmo(top, { ...rot, rotationY: Math.PI / 2 })
    t.press('rotY', axes[0])
    for (const want of [axes[0], [0, 0, -1], [0, -1, 0]] as Vec3[]) {
      t.g.constrain('x')
      near(t.move([0.3, 0, 0.3]).rotationAxis, want)
    }
  })

  it('ignores a plane lock on a rotation ring', () => {
    const t = gizmo(front, rot)
    t.press('rotZ', axes[0])
    t.g.constrain('xy')
    near(t.move(axes[1]).rotationAxis, axes[2])
  })

  it('cannot tilt a yaw-only conveyor with keys or trackball', () => {
    const t = gizmo(top, { ...rot, rotateYawOnly: true, trackball: true })
    expect(t.pick(origin)).toBeNull()
    t.press('rotY', axes[0])
    for (const key of ['x', 'z', 'y', 'y', 'y'] as const) t.g.constrain(key)
    const d = t.move([Math.cos(0.4), 0, -Math.sin(0.4)])
    near(d.rotationAxis, axes[1])
    expect(d.rotationDelta).toBeCloseTo(0.4, 5)
  })

  it('uses the actual inclined plane for every point on a tilted ring', () => {
    const p = camera([0, 10 * Math.sin(rad(40)), 10 * Math.cos(rad(40))], 'perspective')
    const t = gizmo(p, rot)
    const onRing = (deg: number): Vec3 => [Math.cos(rad(deg)), 0, -Math.sin(rad(deg))]
    t.press('rotY', onRing(-60))
    for (let deg = -45; deg <= 120; deg += 15) {
      const d = t.move(onRing(deg))
      near(d.rotationAxis, axes[1])
      expect(d.rotationDelta).toBeCloseTo(rad(deg + 60), 5)
    }
  })

  it('continues counting past one turn', () => {
    const t = gizmo(front, rot)
    t.press('rotZ', axes[0])
    for (let angle = -1; angle >= -12; angle--) {
      expect(t.move([Math.cos(angle), Math.sin(angle), 0]).rotationDelta).toBeCloseTo(angle, 5)
    }
  })

  it('retains the last angle when a drag passes through the centre', () => {
    const t = gizmo(front, rot)
    t.press('rotZ', axes[0])
    t.move(axes[1])
    expect(t.move(origin).rotationDelta).toBeCloseTo(Math.PI / 2)
    expect(t.move([-1, 0, 0]).rotationDelta).toBeCloseTo(Math.PI)
  })
})

describe('trackball', () => {
  const track = { ...rot, trackball: true }
  for (const [dx, dy, axis, expected] of [
    [100, 0, axes[1], 0.5],
    [0, 120, axes[0], 0.6],
    [70, 70, [Math.SQRT1_2, Math.SQRT1_2, 0] as Vec3, Math.PI / 6],
  ] as const) {
    it('rotates on the screen axes by ' + dx + ',' + dy, () => {
      const t = gizmo(front, track)
      const s = t.press('rotTrackball')
      const d = t.g.delta(s.x + dx, s.y + dy, dx && dy ? snap : undefined)!
      near(d.rotationAxis, axis)
      expect(d.rotationDelta).toBeCloseTo(expected, 6)
    })
  }

  it('leaves rotation alone before the cursor moves', () => {
    const t = gizmo(front, track)
    const s = t.press('rotTrackball')
    expect(t.g.delta(s.x, s.y)?.rotationDelta).toBe(0)
    expect(t.pick(t.at(0.65, 0, 0))).toBeNull()
  })

  it('only picks the interior with the toggle on', () => {
    const t = gizmo(front, rot)
    const a = t.at(0.35, 0.35, 0)
    expect(t.pick(a)).toBeNull()
    t.g.state!.trackball = true
    expect(t.pick(a)).toBe('rotTrackball')
  })

  it('honours a rotation lock after releasing the trackball', () => {
    const t = gizmo(front, track)
    t.press('rotTrackball')
    t.g.state!.lockRotate = true
    t.g.end()
    expect(t.pick(t.at(0.65, 0, 0))).toBeNull()
    expect(t.pick(t.at(0.35, 0.35, 0))).toBeNull()
  })

  for (const s of [-1, 1]) {
    it((s < 0 ? 'skips the hidden' : 'picks the visible') + ' half of a tilted ring', () => {
      const t = gizmo(front, { ...track, ...local, rotationY: Math.PI / 9 })
      expect(t.pick(t.at(s * 0.242, -0.707, 0))).toBe(s < 0 ? 'rotTrackball' : 'rotX')
    })
  }
})

describe('view rotation off the optical axis', () => {
  for (const mode of ['perspective', 'orthographic'] as const) {
    const center: Vec3 = [3, 0, -5]
    const p = camera(origin, mode, [0, 0, -5])
    const sight = mode === 'perspective' ? unit(center) : p.forward
    it('turns about the ' + mode + ' sight line', () => {
      const t = gizmo(p, { ...rot, center })
      t.press('rotView', [3.6, 0.2, -5])
      near(t.move([3.4, 0.6, -5]).rotationAxis, sight)
    })

    it('draws the outer ring perpendicular to the ' + mode + ' sight line', () => {
      const t = gizmo(p, { ...rot, center })
      const lines = draw(t.g, p).lines.filter(line => line.color === rgba(0xbfc1c4, 0.96))
      expect(lines.length).toBeGreaterThan(0)
      for (const { b } of lines) {
        const v = minus(rayPlane(p.ray(b.x, b.y), center, sight)!, center)
        expect(Math.hypot(...v)).toBeCloseTo(1.14 * t.r, 5)
      }
    })
  }
})
