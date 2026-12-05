import { describe, expect, it } from 'vitest'
import { PerspectiveCamera, Vector3 } from 'three'
import { SPACE_MOUSE_STALE_MS, SpaceMouseNavState, applySpaceMouse, setSpaceMouseMotion } from './spaceMouseNav'
import type { SpaceMouseHost, SpaceMouseMotion } from './spaceMouseNav'

const ZERO: SpaceMouseMotion = { tx: 0, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0 }

function rig(opts: { orthographic?: boolean; flying?: boolean } = {}) {
  const camera = Object.assign(new PerspectiveCamera(50, 1, 0.1, 1000), { orthographic: opts.orthographic ?? false })
  camera.position.set(0, 5, 10)
  const target = new Vector3(0, 0, 0)
  camera.lookAt(target)
  let followStopped = 0
  const turns: [number, number][] = []
  const view: SpaceMouseHost = {
    camera,
    controls: { target, enabled: true, minDistance: 1, maxDistance: 50, minPolarAngle: 0, maxPolarAngle: Math.PI / 2 },
    nav: { focusAnim: null, zoomPending: 0.5, orbitPivot: new Vector3() },
    freelook: { active: opts.flying ?? false, isPanning: false, flySpeed: 5, turn: (y, p) => void turns.push([y, p]) },
    pilot: { active: false },
    xr: null,
    stopFollow: () => void followStopped++,
  }
  return { camera, target, view, turns, followed: () => followStopped }
}

function push(state: SpaceMouseNavState, view: SpaceMouseHost, m: Partial<SpaceMouseMotion>, frames: number, dt = 1 / 60): void {
  for (let i = 0; i < frames; i++) {
    setSpaceMouseMotion(state, { ...ZERO, ...m }, 1000)
    applySpaceMouse(state, view, dt, 1000)
  }
}

describe('applySpaceMouse', () => {
  it('yaw turns about world Y through the target and keeps the distance', () => {
    const { camera, target, view } = rig()
    const s = new SpaceMouseNavState()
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
    const s = new SpaceMouseNavState()
    push(s, view, { rx: 1 }, 600) // pitch up: the camera swings down toward maxPolarAngle (the horizon)
    expect(camera.position.y).toBeGreaterThanOrEqual(-1e-6)
    expect(camera.position.y).toBeLessThan(1e-3)
    push(s, view, { rx: -1 }, 600) // pitch down: up to the pole, never past it
    expect(camera.position.y).toBeCloseTo(camera.position.distanceTo(target), 4)
    expect(Number.isFinite(camera.position.x)).toBe(true)
  })

  it('pan moves the camera and the target together', () => {
    const { camera, target, view } = rig()
    const s = new SpaceMouseNavState()
    const off0 = camera.position.clone().sub(target)
    push(s, view, { tx: 1, ty: 0.5 }, 30)
    expect(target.x).toBeGreaterThan(0) // +tx moves right (+x, looking down -z)
    expect(camera.position.clone().sub(target).distanceTo(off0)).toBeLessThan(1e-9)
  })

  it('dolly shortens the distance and clamps at minDistance', () => {
    const { camera, target, view } = rig()
    const s = new SpaceMouseNavState()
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
    const s = new SpaceMouseNavState()
    const d0 = camera.position.distanceTo(target)
    push(s, view, { tz: 1 }, 10)
    expect(camera.zoom).toBeGreaterThan(1)
    expect(camera.position.distanceTo(target)).toBeCloseTo(d0, 9)
  })

  it('zero motion changes nothing and starts no gesture', () => {
    const { camera, view, followed } = rig()
    const s = new SpaceMouseNavState()
    const p0 = camera.position.clone()
    push(s, view, {}, 30)
    expect(camera.position.equals(p0)).toBe(true)
    expect(s.active).toBe(false)
    expect(followed()).toBe(0)
    expect(view.nav.zoomPending).toBe(0.5)
  })

  it('a gesture start drops focus, wheel zoom, pivot and follow; release ends it', () => {
    const { view, followed } = rig()
    const s = new SpaceMouseNavState()
    push(s, view, { tx: 1 }, 3)
    expect(s.active).toBe(true)
    expect(followed()).toBe(1)
    expect(view.nav.zoomPending).toBe(0)
    expect(view.nav.orbitPivot).toBeNull()
    push(s, view, {}, 1)
    expect(s.active).toBe(false)
  })

  it('stale input stops the camera', () => {
    const { camera, view } = rig()
    const s = new SpaceMouseNavState()
    setSpaceMouseMotion(s, { ...ZERO, tx: 1 }, 1000)
    expect(applySpaceMouse(s, view, 1 / 60, 1000 + SPACE_MOUSE_STALE_MS - 1)).toBe(true)
    const p = camera.position.clone()
    expect(applySpaceMouse(s, view, 1 / 60, 1000 + SPACE_MOUSE_STALE_MS + 1)).toBe(false)
    expect(camera.position.equals(p)).toBe(true)
    expect(s.active).toBe(false)
  })

  it('does nothing while pilot is active or the headset presents', () => {
    const a = rig()
    const s = new SpaceMouseNavState()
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
    const s = new SpaceMouseNavState()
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
