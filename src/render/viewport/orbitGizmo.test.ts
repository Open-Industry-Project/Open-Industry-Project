import { describe, expect, it } from 'vitest'
import { Matrix4, PerspectiveCamera, Quaternion, Vector3 } from 'three'
import { layoutAxes, type Axis2D } from './orbitGizmo'
import { atAxisView, axisReachable, axisViewDir, updateFocus } from './viewCamera'
import type { FocusAnim } from './viewTypes'

const POLAR = { minPolarAngle: 0, maxPolarAngle: Math.PI / 2 - 0.05 }

/** the camera's turn when it sits at `target + offset` looking at the target, as lookAt gives it */
function lookFrom(offset: Vector3): Quaternion {
  const m = new Matrix4().lookAt(offset, new Vector3(), new Vector3(0, 1, 0))
  return new Quaternion().setFromRotationMatrix(m)
}

function ball(axes: Axis2D[], axis: number): Axis2D {
  return axes.find((a) => a.axis === axis)!
}

describe('orbit gizmo layout', () => {
  it('places all six balls when the camera looks exactly down an axis, the near one on top', () => {
    // the front view's turn is exactly the identity, which used to take a one-ball branch that snapped to the rear
    const axes = layoutAxes(lookFrom(new Vector3(0, 0, 1)), [])
    expect(axes.map((a) => a.axis).sort()).toEqual([0, 1, 2, 3, 4, 5])
    const top = axes[axes.length - 1]!
    expect(top).toMatchObject({ axis: 2, positive: true })
    expect(ball(axes, 5)).toMatchObject({ positive: false })
    expect(ball(axes, 5).x).toBeCloseTo(top.x)
  })

  it('draws +X to the right and +Y up from the front', () => {
    const axes = layoutAxes(lookFrom(new Vector3(0, 0, 1)), [])
    expect(ball(axes, 0).x).toBeGreaterThan(ball(axes, 3).x)
    expect(ball(axes, 1).y).toBeLessThan(ball(axes, 4).y)
  })
})

describe('axis views', () => {
  const view = { controls: POLAR }

  it('puts a side view just above the horizon and refuses the bottom view', () => {
    const front = axisViewDir(view, new Vector3(0, 0, 1), new Vector3())!
    expect(front.z).toBeCloseTo(Math.cos(0.05))
    expect(front.y).toBeCloseTo(Math.sin(0.05))
    expect(axisReachable(view, new Vector3(0, 1, 0))).toBe(true)
    expect(axisReachable(view, new Vector3(0, -1, 0))).toBe(false)
  })

  it('knows when the camera rests in an axis view', () => {
    const target = new Vector3(2, 0, 3)
    const dir = axisViewDir(view, new Vector3(1, 0, 0), new Vector3())!
    const host = { controls: { ...POLAR, target }, camera: { position: target.clone().addScaledVector(dir, 10) }, nav: { focusAnim: null } }
    const at = (d: Vector3): boolean => atAxisView(host as unknown as Parameters<typeof atAxisView>[0], d)
    expect(at(new Vector3(1, 0, 0))).toBe(true)
    expect(at(new Vector3(-1, 0, 0))).toBe(false)
    host.camera.position.set(2, 10, 3)
    expect(at(new Vector3(1, 0, 0))).toBe(false)
  })
})

describe('camera ease', () => {
  function ease(fromPos: Vector3, toPos: Vector3, target = new Vector3()): Vector3[] {
    const anim: FocusAnim = { t: 0, fromTarget: target.clone(), toTarget: target.clone(), fromPos, toPos }
    const camera = new PerspectiveCamera()
    camera.position.copy(fromPos)
    const host = { nav: { focusAnim: anim as FocusAnim | null }, controls: { target: target.clone() }, camera }
    const path: Vector3[] = []
    while (host.nav.focusAnim) {
      updateFocus(host as unknown as Parameters<typeof updateFocus>[0], 0.02)
      path.push(camera.position.clone())
    }
    return path
  }

  it('swings around the target at its distance when the view direction changes', () => {
    for (const p of ease(new Vector3(10, 0, 0), new Vector3(0, 0, 10))) expect(p.length()).toBeCloseTo(10)
  })

  it('is part way round halfway through, not still at the start', () => {
    const path = ease(new Vector3(10, 0, 0), new Vector3(0, 0, 10))
    const mid = path[Math.floor(path.length / 2)]!
    expect(mid.x).toBeLessThan(9)
    expect(mid.z).toBeGreaterThan(1)
  })

  it('turns a flip between opposite side views level about the target', () => {
    const path = ease(new Vector3(0, 0, 10), new Vector3(0, 0, -10))
    for (const p of path) {
      expect(p.length()).toBeCloseTo(10)
      expect(p.y).toBeCloseTo(0)
    }
    expect(path[path.length - 1]!.z).toBeCloseTo(-10)
  })

  it('moves straight in and out when the direction stays the same', () => {
    const path = ease(new Vector3(0, 0, 20), new Vector3(0, 0, 5))
    for (const p of path) expect(Math.hypot(p.x, p.y)).toBeCloseTo(0)
    expect(path[path.length - 1]!.z).toBeCloseTo(5)
  })
})
