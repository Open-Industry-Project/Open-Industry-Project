import { describe, expect, it } from 'vitest'
import { BoxGeometry, Mesh, PerspectiveCamera, Raycaster, Vector3 } from 'three'
import { MOUSE3D_STALE_MS, Mouse3dNavState, applyMouse3d, setMouse3dMotion } from './mouse3dNav'
import type { Mouse3dHost, Mouse3dMotion } from './mouse3dNav'
import { CameraNavState, pickMouse3dPivot } from './viewCamera'
import type { CameraHost } from './viewCamera'

const ZERO: Mouse3dMotion = { tx: 0, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0 }

function rig(opts: { orthographic?: boolean; flying?: boolean; pivot?: Vector3 | null } = {}) {
  const camera = Object.assign(new PerspectiveCamera(50, 1, 0.1, 1000), { orthographic: opts.orthographic ?? false })
  camera.position.set(0, 5, 10)
  const target = new Vector3(0, 0, 0)
  camera.lookAt(target)
  let followStopped = 0
  const turns: [number, number][] = []
  const view: Mouse3dHost = {
    camera,
    controls: { target, enabled: true, minDistance: 1, maxDistance: 50, minPolarAngle: 0, maxPolarAngle: Math.PI / 2 },
    nav: Object.assign(new CameraNavState(), { zoomPending: 0.5, orbitPivot: new Vector3() as Vector3 | null }),
    freelook: { active: opts.flying ?? false, isPanning: false, flySpeed: 5, turn: (y, p) => void turns.push([y, p]) },
    pilot: { active: false },
    xr: null,
    stopFollow: () => void followStopped++,
    pickPivot: () => opts.pivot ?? null,
  }
  return { camera, target, view, turns, followed: () => followStopped }
}

function push(state: Mouse3dNavState, view: Mouse3dHost, m: Partial<Mouse3dMotion>, frames: number, dt = 1 / 60): void {
  for (let i = 0; i < frames; i++) {
    setMouse3dMotion(state, { ...ZERO, ...m }, 1000)
    applyMouse3d(state, view, dt, 1000)
  }
}

describe('pickMouse3dPivot', () => {
  function entry(id: string, x: number) {
    const object = new Mesh(new BoxGeometry(1, 1, 1))
    object.position.set(x, 0.5, 0)
    return { part: { id, kind: 'box', position: [x, 0, 0], params: {} }, visual: { object } }
  }
  function host(opts: { hit: Vector3 | null; selected: string[]; lookAway?: boolean }): CameraHost {
    const entries = new Map([['a', entry('a', 10)], ['b', entry('b', 20)]])
    const hits = opts.hit ? [{ distance: 5, point: opts.hit, object: new Mesh() }] : []
    const raycaster = Object.assign(new Raycaster(), { intersectObjects: () => hits })
    // the parts sit between x 10 and 20; the camera frames them, or faces away to put every centre off screen
    const camera = new PerspectiveCamera(50, 1, 0.1, 1000)
    camera.position.set(15, 5, 30)
    camera.lookAt(15, 0.5, opts.lookAway ? 60 : 0)
    camera.updateMatrixWorld()
    return {
      camera,
      nav: { pivotD: new Vector3() },
      entries,
      selection: new Set(opts.selected),
      raycaster,
      raycastParts: () => [],
      setPointerRay: () => undefined,
      partsGroup: null,
      hidden: new Set(),
      stagingId: null,
      boxes: { livePartBox: () => false },
    } as unknown as CameraHost
  }
  const at = { x: 5, y: 5 }

  it('takes the surface under the pointer first', () => {
    const p = pickMouse3dPivot(host({ hit: new Vector3(1, 2, 3), selected: ['a'] }), at)
    expect(p?.toArray()).toEqual([1, 2, 3])
  })

  it('without a pointer or a hit, takes the selection centre', () => {
    expect(pickMouse3dPivot(host({ hit: new Vector3(1, 2, 3), selected: ['b'] }), null)?.x).toBeCloseTo(20, 6)
    expect(pickMouse3dPivot(host({ hit: null, selected: ['a'] }), at)?.x).toBeCloseTo(10, 6)
  })

  it('without a selection, takes the centre of the scene', () => {
    expect(pickMouse3dPivot(host({ hit: null, selected: [] }), at)?.x).toBeCloseTo(15, 6)
  })

  it('skips a centre that is off screen, leaving the orbit target', () => {
    expect(pickMouse3dPivot(host({ hit: null, selected: ['a'], lookAway: true }), at)).toBeNull()
  })
})

describe('applyMouse3d', () => {
  it('yaw turns about world Y through the target and keeps the distance', () => {
    const { camera, target, view } = rig()
    const s = new Mouse3dNavState()
    const d0 = camera.position.distanceTo(target)
    const y0 = camera.position.y
    push(s, view, { ry: 1 }, 30)
    expect(camera.position.distanceTo(target)).toBeCloseTo(d0, 6)
    expect(camera.position.y).toBeCloseTo(y0, 6)
    // yaw left: the camera swings round to the +x side of a target it looked at from +z
    expect(camera.position.x).toBeGreaterThan(0)
    expect(target.length()).toBe(0)
  })

  it('pitch clamps at the polar limits', () => {
    const { camera, target, view } = rig()
    const s = new Mouse3dNavState()
    push(s, view, { rx: 1 }, 600) // pitch up: the camera swings down toward maxPolarAngle (the horizon)
    expect(camera.position.y).toBeGreaterThanOrEqual(-1e-6)
    expect(camera.position.y).toBeLessThan(1e-3)
    push(s, view, { rx: -1 }, 600) // pitch down: up to the pole, never past it
    expect(camera.position.y).toBeCloseTo(camera.position.distanceTo(target), 4)
    expect(Number.isFinite(camera.position.x)).toBe(true)
  })

  it('pan moves the camera and the target together', () => {
    const { camera, target, view } = rig()
    const s = new Mouse3dNavState()
    const off0 = camera.position.clone().sub(target)
    push(s, view, { tx: 1, ty: 0.5 }, 30)
    expect(target.x).toBeGreaterThan(0) // +tx moves right (+x, looking down -z)
    expect(camera.position.clone().sub(target).distanceTo(off0)).toBeLessThan(1e-9)
  })

  it('dolly shortens the distance and clamps at minDistance', () => {
    const { camera, target, view } = rig()
    const s = new Mouse3dNavState()
    const d0 = camera.position.distanceTo(target)
    push(s, view, { tz: 1 }, 10)
    const d1 = camera.position.distanceTo(target)
    expect(d1).toBeLessThan(d0)
    push(s, view, { tz: 1 }, 2000)
    expect(camera.position.distanceTo(target)).toBeCloseTo(1, 6)
    push(s, view, { tz: -1 }, 5000)
    expect(camera.position.distanceTo(target)).toBeCloseTo(50, 6)
  })

  it('in orthographic projection dolly changes the zoom, not the distance', () => {
    const { camera, target, view } = rig({ orthographic: true })
    const s = new Mouse3dNavState()
    const d0 = camera.position.distanceTo(target)
    push(s, view, { tz: 1 }, 10)
    expect(camera.zoom).toBeGreaterThan(1)
    expect(camera.position.distanceTo(target)).toBeCloseTo(d0, 9)
  })

  it('zero motion changes nothing and starts no gesture', () => {
    const { camera, view, followed } = rig()
    const s = new Mouse3dNavState()
    const p0 = camera.position.clone()
    push(s, view, {}, 30)
    expect(camera.position.equals(p0)).toBe(true)
    expect(s.active).toBe(false)
    expect(followed()).toBe(0)
    expect(view.nav.zoomPending).toBe(0.5)
  })

  it('a gesture start drops focus, wheel zoom, pivot and follow; release ends it', () => {
    const { view, followed } = rig()
    const s = new Mouse3dNavState()
    push(s, view, { tx: 1 }, 3)
    expect(s.active).toBe(true)
    expect(followed()).toBe(1)
    expect(view.nav.zoomPending).toBe(0)
    expect(view.nav.orbitPivot).toBeNull()
    push(s, view, {}, 1)
    expect(s.active).toBe(false)
  })

  it('rotation turns about the gesture pivot: it stays at the same screen spot', () => {
    const pivot = new Vector3(3, 1, -2)
    const { camera, view } = rig({ pivot })
    const s = new Mouse3dNavState()
    camera.updateMatrixWorld()
    const before = pivot.clone().project(camera)
    push(s, view, { ry: 0.6, rx: 0.3 }, 40)
    camera.updateMatrixWorld()
    const after = pivot.clone().project(camera)
    expect(s.pivot).toBe(pivot)
    expect(view.nav.orbitPivot).toBe(pivot)
    expect(after.x).toBeCloseTo(before.x, 6)
    expect(after.y).toBeCloseTo(before.y, 6)
    expect(after.z).toBeCloseTo(before.z, 6)
  })

  it('the pivot is picked once, at the start, and cleared at the end', () => {
    let picks = 0
    const { view } = rig({ pivot: new Vector3(1, 0, 0) })
    const pick = view.pickPivot
    view.pickPivot = (p) => (picks++, pick(p))
    const s = new Mouse3dNavState()
    s.pointer = { x: 10, y: 20 }
    push(s, view, { ry: 1 }, 5)
    expect(picks).toBe(1)
    expect(s.pivot).not.toBeNull()
    push(s, view, {}, 1)
    expect(s.pivot).toBeNull()
    expect(view.nav.orbitPivot).toBeNull()
    push(s, view, { ry: 1 }, 2)
    expect(picks).toBe(2)
  })

  it('stale input stops the camera', () => {
    const { camera, view } = rig()
    const s = new Mouse3dNavState()
    setMouse3dMotion(s, { ...ZERO, tx: 1 }, 1000)
    expect(applyMouse3d(s, view, 1 / 60, 1000 + MOUSE3D_STALE_MS - 1)).toBe(true)
    const p = camera.position.clone()
    expect(applyMouse3d(s, view, 1 / 60, 1000 + MOUSE3D_STALE_MS + 1)).toBe(false)
    expect(camera.position.equals(p)).toBe(true)
    expect(s.active).toBe(false)
  })

  it('does nothing while pilot is active or the headset presents', () => {
    const a = rig()
    const s = new Mouse3dNavState()
    const p0 = a.camera.position.clone()
    ;(a.view.pilot as { active: boolean }).active = true
    push(s, a.view, { tx: 1, ry: 1 }, 10)
    expect(a.camera.position.equals(p0)).toBe(true)
    const b = rig()
    const p1 = b.camera.position.clone()
    push(s, { ...b.view, xr: { presenting: true } }, { tz: 1 }, 10)
    expect(b.camera.position.equals(p1)).toBe(true)
  })

  it('flying: translates along camera axes at the fly speed and turns through freelook', () => {
    const { camera, target, view, turns } = rig({ flying: true })
    const s = new Mouse3dNavState()
    camera.position.set(0, 0, 0)
    camera.lookAt(0, 0, -1)
    push(s, view, { tz: 1, ry: 0.5, rx: -0.25 }, 60)
    expect(camera.position.z).toBeCloseTo(-5, 6) // 5 m/s for 1 s, forward = -z
    expect(target.length()).toBe(0)
    expect(turns.length).toBe(60)
    expect(turns[0]![0]).toBeGreaterThan(0)
    expect(turns[0]![1]).toBeLessThan(0)
  })
})
