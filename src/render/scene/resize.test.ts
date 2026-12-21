import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { minus, plus, times, unit } from '../../core/geometry/affine'
import { resizeHandleMidY, toWorldXZ } from '../../core/parts/partGeometry'
import { PACKAGE_FORMAT, type PartPackage } from '../../core/parts/partPackage'
import { clearPackages, registerPackage } from '../../core/parts/partRegistry'
import type { Vec3 } from '../../core/rig/rigPose'
import type { SdkPart } from '../../core/types'
import { examplePart, type RigGeo } from '../parts/examplePart'
import { guardHandles } from './dimensions'
import { Ink, type Point } from './ink'
import { poseOf, Projection } from './projection'
import { Resize } from './resize'

const { geometry } = examplePart<RigGeo>('oip.roller-conveyor')
const rollerPkg = {
  format: PACKAGE_FORMAT,
  id: 'test.roller',
  name: 'Roller',
  conveyor: { bed: 'straight', surface: 'roller' },
  params: {
    length: { type: 'number', default: 4, handle: { kind: 'face', axis: 'x' } },
    width: { type: 'number', default: 1, handle: { kind: 'face', axis: 'z' } },
    tiltDeg: { type: 'number', default: 0 },
    guardOpenings: { type: 'numberList', arity: 3, default: [] },
  },
  behavior: 'definePart({ step(){} })',
  geometry,
} as unknown as PartPackage

// the belt's path handle is what makes a part belt-like (a path bed, conveyorBeds.ts); the shipped belt declares it so
const belt0 = examplePart('oip.belt-conveyor')
const beltPkg = {
  format: PACKAGE_FORMAT,
  id: 'test.belt',
  name: 'Belt',
  conveyor: { bed: 'path', surface: 'belt' },
  params: {
    segments: { type: 'numberList', arity: 2, default: [[4, 0]], handle: { kind: 'path', lengthCol: 0, tiltCol: 1 } },
    width: { type: 'number', default: 1 },
    height: { type: 'number', default: 0.2 },
    guardOpenings: { type: 'numberList', arity: 3, default: [] },
  },
  behavior: belt0.behavior,
  geometry: belt0.geometry,
} as unknown as PartPackage

function cameraAt(eye: Vec3, at: Vec3, size = 1000) {
  return new Projection(poseOf(eye, at), 'perspective', { left: 0, top: 0, width: size, height: size })
}

beforeEach(() => {
  clearPackages()
  registerPackage(rollerPkg)
  registerPackage(beltPkg)
})

afterEach(clearPackages)

// The size dots of a selected part: a press anywhere on a dot keeps the size it had, and a dot whose drag line
// points at the viewer is left out.
describe('ResizeHandles size dots', () => {
  const part: SdkPart = { id: 'r', type: 'part', packageId: 'test.roller', position: [2, 1, 3], rotationY: 0.4, params: { length: 3, width: 1, tiltDeg: 0 } }

  function setup() {
    const h = new Resize()
    h.setPart(part)
    const dot = (axis: 'x' | 'z', sign: 1 | -1): Vec3 => {
      const { x, z } = toWorldXZ(part, axis === 'x' ? 1.5 * sign : 0, axis === 'z' ? 0.5 * sign : 0)
      return [x, part.position[1] + resizeHandleMidY(part), z]
    }
    return { h, dot }
  }

  it('a press off the centre of a dot keeps the size, and the drag adds to it', () => {
    const { h, dot } = setup()
    const head = dot('x', 1)
    const along = unit(minus(head, dot('x', -1)))
    const p = cameraAt([6, 7, 9], head, 800)
    const press = plus(head, times(along, 0.08))
    const { x, y } = p.project(press)
    const handle = h.show(p, undefined, { x, y })
    expect(handle).toEqual({ axis: 'x', sign: 1 })
    h.begin(handle!, p.ray(x, y))
    expect(h.extent(p, x, y)).toBeCloseTo(3, 6)
    const move = p.project(plus(press, times(along, 0.5)))
    expect(h.extent(p, move.x, move.y)).toBeCloseTo(3.5, 6)
    h.end()
    expect(h.extent(p, x, y)).toBeNull()
  })

  it('a dot whose drag line points at the viewer is not picked, and comes back when the view turns', () => {
    const { h, dot } = setup()
    const head = dot('x', 1)
    const tail = dot('x', -1)
    const along = unit(minus(head, tail))
    const pick = (cam: Projection, p: Vec3) => h.show(cam, undefined, cam.project(p))
    const off: Vec3 = [0, Math.sin(5 * Math.PI / 180) * 8, 0]
    const endOn = cameraAt(plus(plus(head, times(along, 8)), off), head, 800)
    expect(pick(endOn, head)).toBeNull()
    // the width dots, across that view, are still there
    expect(pick(endOn, dot('z', 1))).toEqual({ axis: 'z', sign: 1 })
    const side = cameraAt([6, 7, 9], head, 800)
    expect(pick(side, head)).toEqual({ axis: 'x', sign: 1 })
  })
})

// The guard-openings gizmo (G) reads the pointer off each guard wall, the line its dots sit on. Grabbing a dot
// must read back that dot's own row value from any viewpoint. On an inclined straight bed, a drag computed on a
// level line while the dots follow the slope snaps an end dot grabbed at 2.9 m on a 30-degree bed to 2.71 m. On
// a bent belt, a drag computed level at the part's base while the dots climb the incline makes a grab jump by up
// to 0.8 m depending on the camera.
const roller = (tiltDeg: number): SdkPart => ({
  id: 'r',
  type: 'part',
  packageId: 'test.roller',
  position: [2, 1, 3],
  rotationY: 0.4,
  params: { length: 3, width: 1, tiltDeg, guardOpenings: [[1, 2.9, 1]] },
})

const belt = (segments: number[][]): SdkPart =>
  ({
    id: 'b',
    type: 'part',
    packageId: 'test.belt',
    position: [2, 1, 3],
    rotationY: 0.4,
    params: { segments, width: 1, height: 0.2, guardOpenings: [[1, 4, 1]] },
  }) as unknown as SdkPart

class HandlesInk extends Ink {
  dots: { at: Point }[] = []
  override disc(at: Point, radius: number, color: number, style?: Parameters<Ink['disc']>[3]) {
    if (style && 'rim' in style) this.dots.push({ at })
    super.disc(at, radius, color, style)
  }
}

function handlesFor(part: SdkPart) {
  const h = new Resize()
  h.setGuardMode(true)
  h.setPart(part)
  const draw = (p: Projection) => {
    const ink = new HandlesInk()
    ink.begin(p)
    h.show(p, ink)
    return ink.dots
  }
  return { h, draw }
}

function grab(part: SdkPart, edge: 'start' | 'end', eye: Vec3) {
  const { h, draw } = handlesFor(part)
  const { walls } = guardHandles(part)!
  const line = walls.right.p
  const p = cameraAt(eye, times(plus(line[0]!, line.at(-1)!), 0.5))
  for (const { at } of draw(p)) {
    const handle = h.show(p, undefined, at)
    if (handle && 'guard' in handle && handle.edge === edge) {
      expect(handle).toEqual({ guard: 'right', opening: 0, edge })
      h.begin(handle, p.ray(at.x, at.y))
      return h.extent(p, at.x, at.y)
    }
  }
  throw new Error('No dot for ' + edge)
}

const EYES: Vec3[] = [[4, 6, 9], [-3, 2, -1], [8, 3, 3], [-4, 5, 0]]

describe('guard opening drag reads back the grabbed dot', () => {
  it('the incline param is live on the roller fixture (else the tilt cases are vacuous)', () => {
    expect(geometry.inclineParam).toBe('tiltDeg')
  })

  for (const tilt of [0, 30, -20]) {
    it(`on an inclined straight bed (tilt ${tilt} deg), from any viewpoint`, () => {
      for (const eye of EYES) {
        expect(grab(roller(tilt), 'end', eye)).toBeCloseTo(2.9, 4)
        expect(grab(roller(tilt), 'start', eye)).toBeCloseTo(1, 4)
      }
    })
  }

  for (const [name, segs] of [['flat', [[5, 0]]], ['bent', [[1, 0], [3, 25], [1, 0]]]] as const) {
    it(`on a ${name} belt, from any viewpoint`, () => {
      for (const eye of EYES) {
        expect(grab(belt(segs as unknown as number[][]), 'end', eye)).toBeCloseTo(4, 3)
        expect(grab(belt(segs as unknown as number[][]), 'start', eye)).toBeCloseTo(1, 3)
      }
    })
  }
})

describe('guard wall picking', () => {
  const cam = cameraAt([4, 6, 9], [2, 1, 3])

  it('finds a wall and its arc length and rejects a miss', () => {
    const { h, draw } = handlesFor(roller(0))
    const { x, y } = draw(cam)[1]!.at
    const hit = h.pickWall(cam, x, y)
    expect(hit?.guard).toBe('right')
    expect(hit?.s).toBeCloseTo(2.9, 4)
    expect(h.pickWall(cam, x, y - 200)).toBeNull()
  })

  it('omits a disabled wall and its handles', () => {
    const part = roller(0)
    const { x, y } = handlesFor(part).draw(cam)[0]!.at
    const off: SdkPart = { ...part, params: { ...part.params, rightGuard: false } }
    const { h, draw } = handlesFor(off)
    expect(draw(cam)).toHaveLength(0)
    expect(h.pickWall(cam, x, y)).toBeNull()
    const { walls } = guardHandles(off)!
    expect(walls.right.p).toHaveLength(0)
    expect(walls.left.p.length).toBeGreaterThan(1)
  })

  it('excludes neighbour gaps unless an authored opening overlaps them', () => {
    const part: SdkPart = { ...roller(0), params: { ...roller(0).params, guardOpenings: [] } }
    const { h } = handlesFor(part)
    const line = guardHandles(part)!.walls.right.p
    const { x, y } = cam.project(times(plus(line[0]!, line[1]!), 0.5))
    expect(h.pickWall(cam, x, y)?.s).toBeCloseTo(1.5, 4)
    h.junctions = { left: [], right: [[1, 2]] }
    expect(h.pickWall(cam, x, y)).toBeNull()
    h.setPart({ ...part, params: { ...part.params, guardOpenings: [[1.2, 1.8, 1]] } })
    expect(h.pickWall(cam, x, y)?.s).toBeCloseTo(1.5, 4)
  })

  it('only draws the opening edges and leaves guard ends clear', () => {
    const { h, draw } = handlesFor(roller(0))
    expect(draw(cam).map(d => h.show(cam, undefined, d.at))).toEqual([
      { guard: 'right', opening: 0, edge: 'start' },
      { guard: 'right', opening: 0, edge: 'end' },
    ])
  })
})
