import { describe, expect, it } from 'vitest'
import { minus, plus } from '../../core/geometry/affine'
import type { Mouse3dMotion } from '../../core/mouse3d'
import type { Vec3 } from '../../core/rig/rigPose'
import { poseOf, Projection, type Pose } from '../scene/projection'
import type { Hit, Queries } from '../scene/queries'
import { applyMouse3d, MOUSE3D_STALE_MS, Mouse3dNavState, pickMouse3dPivot, setMouse3dMotion, type Mouse3dNavHost } from './mouse3d'

const ZERO: Mouse3dMotion = { tx: 0, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0 }
const RECT = { left: 0, top: 0, width: 800, height: 600 }

function rig(opts: { ortho?: boolean; flying?: boolean; blocked?: boolean; pivot?: Vec3 | null; pose?: Pose } = {}) {
  const mode = opts.ortho ? 'orthographic' : 'perspective'
  let cam = new Projection(opts.pose ?? poseOf([0, 5, 10], [0, 0, 0]), mode, RECT)
  let starts = 0
  let picks = 0
  const turns: [number, number][] = []
  const host: Mouse3dNavHost = {
    camera: () => cam,
    get blocked() { return opts.blocked ?? false },
    get flying() { return opts.flying ?? false },
    flySpeed: 5,
    minDistance: 1,
    maxDistance: 50,
    onStart: () => { starts++ },
    pickPivot: () => { picks++; return opts.pivot ?? null },
    applyPose: (pose) => { cam = new Projection(pose, mode, RECT) },
    turn: (dy, dp) => { turns.push([dy, dp]) },
    translate: (by) => { cam = new Projection(poseOf(plus(cam.eye, by), plus(cam.target, by)), mode, RECT) },
  }
  return {
    camera: () => cam,
    host,
    turns,
    starts: () => starts,
    picks: () => picks,
  }
}

function push(state: Mouse3dNavState, host: Mouse3dNavHost, m: Partial<Mouse3dMotion>, frames: number, dt = 1 / 60): void {
  for (let i = 0; i < frames; i++) {
    setMouse3dMotion(state, { ...ZERO, ...m }, 1000)
    applyMouse3d(state, host, dt, 1000)
  }
}

describe('pickMouse3dPivot', () => {
  function fakeQueries(hit: Vec3 | null): Pick<Queries, 'cast' | 'bounds'> {
    return {
      cast: () => (hit ? [{ point: hit, normal: [0, 1, 0], distance: 5 } as Hit] : []),
      bounds: (ids) => {
        if (ids.length === 1 && ids[0] === 'a') return { min: [9.5, 0, -0.5], max: [10.5, 1, 0.5] }
        if (ids.length === 1 && ids[0] === 'b') return { min: [19.5, 0, -0.5], max: [20.5, 1, 0.5] }
        if (ids.length === 0) return { min: [9.5, 0, -0.5], max: [20.5, 1, 0.5] }
        return null
      },
    }
  }

  const lookingAt = new Projection(poseOf([15, 5, 30], [15, 0.5, 0]), 'perspective', RECT)
  const lookingAway = new Projection(poseOf([15, 5, 30], [15, 0.5, 60]), 'perspective', RECT)
  const at = { x: 400, y: 300 }

  it('prefers the surface under the pointer', () => {
    expect(pickMouse3dPivot(lookingAt, fakeQueries([1, 2, 3]), ['a'], at)).toEqual([1, 2, 3])
  })

  it('falls back to the selection centre when there is no pointer or no hit', () => {
    expect(pickMouse3dPivot(lookingAt, fakeQueries([1, 2, 3]), ['b'], null)?.[0]).toBeCloseTo(20, 6)
    expect(pickMouse3dPivot(lookingAt, fakeQueries(null), ['a'], at)?.[0]).toBeCloseTo(10, 6)
  })

  it('falls back to the scene centre without a selection', () => {
    expect(pickMouse3dPivot(lookingAt, fakeQueries(null), [], at)?.[0]).toBeCloseTo(15, 6)
  })

  it('returns null when every centre is off screen', () => {
    expect(pickMouse3dPivot(lookingAway, fakeQueries(null), ['a'], at)).toBeNull()
  })
})

describe('applyMouse3d', () => {
  it('turns yaw around world Y and keeps target distance', () => {
    const r = rig()
    const s = new Mouse3dNavState()
    const d0 = r.camera().distance
    const y0 = r.camera().eye[1]
    push(s, r.host, { ry: 1 }, 30)
    expect(r.camera().distance).toBeCloseTo(d0, 5)
    expect(r.camera().eye[1]).toBeCloseTo(y0, 5)
    expect(r.camera().eye[0]).toBeGreaterThan(0)
    expect(r.camera().target).toEqual([0, 0, 0])
  })

  it('clamps pitch at the polar limits', () => {
    const r = rig()
    const s = new Mouse3dNavState()
    push(s, r.host, { rx: 1 }, 600)
    expect(r.camera().eye[1]).toBeGreaterThan(0)
    expect(r.camera().eye[1]).toBeLessThan(1)
    push(s, r.host, { rx: -1 }, 600)
    expect(r.camera().eye[1]).toBeCloseTo(r.camera().distance, 4)
    expect(Number.isFinite(r.camera().eye[0])).toBe(true)
  })

  it('pans camera and target together', () => {
    const r = rig()
    const s = new Mouse3dNavState()
    const off0 = minus(r.camera().eye, r.camera().target)
    push(s, r.host, { tx: 1, ty: 0.5 }, 30)
    expect(r.camera().target[0]).toBeGreaterThan(0)
    const off1 = minus(r.camera().eye, r.camera().target)
    expect(Math.hypot(...minus(off1, off0))).toBeLessThan(1e-9)
  })

  it('dollies along the view axis and clamps to distance bounds', () => {
    const r = rig()
    const s = new Mouse3dNavState()
    const d0 = r.camera().distance
    push(s, r.host, { tz: 1 }, 10)
    expect(r.camera().distance).toBeLessThan(d0)
    push(s, r.host, { tz: 1 }, 2000)
    expect(r.camera().distance).toBeCloseTo(1, 6)
    push(s, r.host, { tz: -1 }, 5000)
    expect(r.camera().distance).toBeCloseTo(50, 6)
  })

  it('zooms orthographic projection by scaling frustum distance', () => {
    const r = rig({ ortho: true })
    const s = new Mouse3dNavState()
    const span0 = r.camera().metres(RECT.height)
    push(s, r.host, { tz: 1 }, 10)
    expect(r.camera().metres(RECT.height)).toBeLessThan(span0)
  })

  it('ignores zero motion and starts no gesture', () => {
    const r = rig()
    const s = new Mouse3dNavState()
    const p0 = r.camera().pose
    push(s, r.host, {}, 30)
    expect(r.camera().pose).toEqual(p0)
    expect(s.active).toBe(false)
    expect(r.starts()).toBe(0)
  })

  it('keeps the gesture pivot fixed on screen during orbit', () => {
    const pivot: Vec3 = [3, 1, -2]
    const r = rig({ pivot })
    const s = new Mouse3dNavState()
    const before = r.camera().project(pivot)
    push(s, r.host, { ry: 0.6, rx: 0.3 }, 40)
    const after = r.camera().project(pivot)
    expect(s.pivot).toEqual(pivot)
    expect(after.x).toBeCloseTo(before.x, 5)
    expect(after.y).toBeCloseTo(before.y, 5)
  })

  it('picks the pivot once per gesture and clears it on release', () => {
    const r = rig({ pivot: [1, 0, 0] })
    const s = new Mouse3dNavState()
    s.pointer = { x: 10, y: 20 }
    push(s, r.host, { ry: 1 }, 5)
    expect(r.picks()).toBe(1)
    expect(s.pivot).not.toBeNull()
    push(s, r.host, {}, 1)
    expect(s.pivot).toBeNull()
    push(s, r.host, { ry: 1 }, 2)
    expect(r.picks()).toBe(2)
  })

  it('stops when reports go stale past MOUSE3D_STALE_MS', () => {
    const r = rig()
    const s = new Mouse3dNavState()
    setMouse3dMotion(s, { ...ZERO, tx: 1 }, 1000)
    expect(applyMouse3d(s, r.host, 1 / 60, 1000 + MOUSE3D_STALE_MS - 1)).toBe(true)
    const p = r.camera().pose
    expect(applyMouse3d(s, r.host, 1 / 60, 1000 + MOUSE3D_STALE_MS + 1)).toBe(false)
    expect(r.camera().pose).toEqual(p)
    expect(s.active).toBe(false)
  })

  it('does nothing while blocked', () => {
    const r = rig({ blocked: true })
    const s = new Mouse3dNavState()
    const p0 = r.camera().pose
    push(s, r.host, { tx: 1, ry: 1, tz: 1 }, 10)
    expect(r.camera().pose).toEqual(p0)
    expect(s.active).toBe(false)
  })

  it('flies along camera axes at flySpeed and turns through freelook', () => {
    const r = rig({ flying: true, pose: poseOf([0, 0, 0], [0, 0, -1]) })
    const s = new Mouse3dNavState()
    push(s, r.host, { tz: 1, ry: 0.5, rx: -0.25 }, 60)
    expect(r.camera().eye[2]).toBeCloseTo(-5, 5)
    expect(r.turns.length).toBe(60)
    expect(r.turns[0]![0]).toBeGreaterThan(0)
    expect(r.turns[0]![1]).toBeLessThan(0)
  })

  it('twists smoothly from an exact top plan view without a pole azimuth jump', () => {
    const r = rig({ pose: poseOf([0, 10, 0], [0, 0, 0]) })
    const s = new Mouse3dNavState()
    push(s, r.host, { ry: 0.5 }, 30)
    const cam = r.camera()
    const az = Math.atan2(cam.pose.px - cam.pose.tx, cam.pose.pz - cam.pose.tz)
    const rightAz = Math.atan2(-cam.right[2], cam.right[0])
    expect(az).toBeCloseTo(0.375, 2)
    expect(rightAz).toBeCloseTo(0.375, 2)
  })
})
