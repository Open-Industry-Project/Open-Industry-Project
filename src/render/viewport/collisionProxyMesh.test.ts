import { describe, expect, it } from 'vitest'
import { apply, cross, minus } from '../../core/geometry/affine'
import { recordPort, testFactory } from '../scene/fixture'
import { VERTEX_WORDS } from '../scene/mesh'
import { QUERY_ONLY } from '../scene/surface'
import type { PartPackage } from '../../core/parts/partPackage'
import type { SdkPart } from '../../core/types'
import { registerPackage } from '../../core/parts/partRegistry'
import { collisionProxy, shapeCornersLocal } from '../../core/geometry/collisionShapes'
import { conveyingSurfaceAt } from '../../core/conveyor/conveyorSurface'
import { PACKAGE_FORMAT } from '../../core/parts/partPackage'

// Cargo (box) is the C-cargo SDK part: a `custom` part whose package declares geometry.kind:'cargo' (there is
// no built-in box type; docs/architecture.md). collisionProxy reads its centre-origin box
// footprint through cargoView, so we register the package and build the drop-target fixture as an `oip.box`.
registerPackage({
  format: PACKAGE_FORMAT,
  id: 'oip.box',
  name: 'Box',
  params: {
    length: { type: 'number', default: 0.6 },
    height: { type: 'number', default: 0.4 },
    width: { type: 'number', default: 0.4 },
    mass: { type: 'number', default: 10 },
    color: { type: 'color', default: '#ffffff' },
  },
  behavior: 'definePart({ step(){} })',
  geometry: { kind: 'cargo', cargoKind: 'box', size: { length: 0.6, width: 0.4, height: 0.4 } },
} as unknown as PartPackage)

// Intersect the submitted support triangles independently of the Rust index.
function dropSurface(part: SdkPart) {
  const { table, factory } = testFactory()
  const cargo = part.packageId === 'oip.box'
  const { port } = recordPort()
  const sync = () => {
    factory.supports.sync(part, cargo, part, false)
    table.flush(port)
  }
  sync()
  const dropY = (x: number, z = 0) => {
    let top = -Infinity
    for (let i = 0; i < table.stats.reserved; i++) {
      const slot = table.instance(i)
      if (!slot?.visible) continue
      expect(slot.owner.volume).toBe(cargo ? 'cargo' : 'deck')
      expect(slot.surface.flags & QUERY_ONLY).toBeTruthy()
      const { vertices, indices } = slot.batch.mesh
      const point = (j: number) => {
        const offset = indices[j]! * VERTEX_WORDS
        return apply(slot.model, [vertices[offset]!, vertices[offset + 1]!, vertices[offset + 2]!])
      }
      for (let j = 0; j < indices.length; j += 3) {
        const a = point(j), ab = minus(point(j + 1), a), ac = minus(point(j + 2), a)
        const normal = cross(ab, ac)
        if (normal[1] <= 0) continue
        const u = ((z - a[2]) * ac[0] - (x - a[0]) * ac[2]) / normal[1]
        const v = ((x - a[0]) * ab[2] - (z - a[2]) * ab[0]) / normal[1]
        if (u >= -1e-7 && v >= -1e-7 && u + v <= 1 + 1e-7) top = Math.max(top, a[1] + u * ab[1] + v * ac[1])
      }
    }
    return top
  }
  return { dropY, sync, table, factory }
}

function boxPart(id: string, position: [number, number, number], rotationY: number): SdkPart {
  return { id, type: 'part', packageId: 'oip.box', position, rotationY, params: { length: 0.6, height: 0.4, width: 0.4, mass: 10, color: '#ffffff' } }
}

describe('collisionProxy (core)', () => {
  it('exposes the part footprint as one flat-topped solid (top above bottom, real depth)', () => {
    const part = boxPart('s', [0, 1, 0], 0)
    const h = (part.params as { height: number }).height
    const shapes = collisionProxy(part)
    expect(shapes).toHaveLength(1)
    const pts = shapeCornersLocal(shapes[0]!)
    expect(Math.max(...pts.map((p) => p.y))).toBeCloseTo(h / 2, 9) // flat top face
    expect(Math.min(...pts.map((p) => p.y))).toBeCloseTo(-h / 2, 9) // slab has depth
  })
})

describe('Supports (drop target)', () => {
  it('rests a downward ray on the flat top across the full width', () => {
    const part = boxPart('s', [0, 1, 0], 0)
    const h = (part.params as { height: number }).height
    const hw = (part.params as { width: number }).width / 2
    const top = 1 + h / 2 // world y of the proxy top (part at y=1)
    const { dropY } = dropSurface(part)
    for (const fraction of [-1, -0.9, -0.5, 0, 0.5, 0.9, 1]) {
      expect(dropY(0, fraction * hw)).toBeCloseTo(top, 6)
    }
    for (const side of [-1, 1]) expect(dropY(0, side * (hw + 0.001))).toBe(-Infinity)
  })

  it('updates the pose in place and clears the row when removed', () => {
    const part = boxPart('s', [0, 1, 0], 0)
    const { dropY, table, sync, factory } = dropSurface(part)
    const first = table.stats
    expect(first.instances).toBe(1)
    sync()
    part.position = [4, 2, 1]
    part.rotationY = Math.PI / 2
    sync()
    expect(table.stats).toEqual(first)
    expect([...table.visible()]).toHaveLength(0)
    expect(dropY(0)).toBe(-Infinity)
    expect(dropY(4, 1.27)).toBeCloseTo(2.2, 6)
    expect(dropY(4.27, 1)).toBe(-Infinity)
    factory.supports.remove(part.id)
    expect(table.stats.instances).toBe(0)
    expect(dropY(4, 1.27)).toBe(-Infinity)
  })
})

// An inclined straight roller conveyor: its render deck tilts about the centre (rigWorldPoses inclineRad,
// docs/conveyor-incline.md), and the drop-raycast proxy must follow the tilt so drops land on the true deck. A
// rise-expanded axis-aligned footprint AABB would be a phantom flat top at head height across the whole bed: a
// box dropped over the tail would float up (and, cast from an angled camera ray, land displaced).
registerPackage({
  format: PACKAGE_FORMAT,
  id: 'oip.roller-conveyor',
  name: 'Roller Conveyor', conveyor: { bed: 'straight', surface: 'roller' },
  params: {
    length: { type: 'number', default: 3, handle: { kind: 'face', axis: 'x' } },
    width: { type: 'number', default: 1, handle: { kind: 'face', axis: 'z' } },
    tiltDeg: { type: 'number', default: 0 },
    standHeight: { type: 'number', default: 0.75 },
  },
  behavior: 'definePart({ step(){} })',
  geometry: {
    kind: 'rig',
    inclineParam: 'tiltDeg',
    maxInclineDeg: 30,
    links: [{ name: 'deck', shape: { kind: 'box', size: [3, 0.04, 1] }, offset: [0, -0.02, 0], conveys: true }],
    joints: [],
    bounds: { length: 3, width: 1, top: 2.3 },
  },
} as unknown as PartPackage)

function rollerPart(id: string, position: [number, number, number], tiltDeg: number, length = 3): SdkPart {
  return { id, type: 'part', packageId: 'oip.roller-conveyor', position, rotationY: 0, params: { length, width: 1, tiltDeg, standHeight: 0.75 } }
}

describe('collisionProxy (inclined roller conveyor)', () => {
  it('drop-raycast follows the tilted deck - tail is lower than the head, both track hx·sin', () => {
    const tiltDeg = 20
    const length = 3
    const part = rollerPart('r', [0, 0, 0], tiltDeg, length) // origin at belt height (y=0), centre-pivot tilt
    const { dropY } = dropSurface(part)

    const rise = (length / 2) * Math.sin((tiltDeg * Math.PI) / 180) // head lift / tail drop from the centre

    const head = dropY(1.2) // near the +X (raised) head
    const centre = dropY(0) // centre stays at belt height
    const tail = dropY(-1.2) // near the −X (lowered) tail

    // the tilt is real: head is meaningfully above the tail (a flat AABB top would make these equal)
    expect(head - tail).toBeGreaterThan(0.7)
    // a vertical ray at world x hits the tilted top plane at Δy = x·tanθ from the centre, linear + symmetric,
    // not a phantom flat top (an AABB proxy would land every ray at the same head height)
    const tan = Math.tan((tiltDeg * Math.PI) / 180)
    expect(head - centre).toBeCloseTo(1.2 * tan, 2)
    expect(centre - tail).toBeCloseTo(1.2 * tan, 2)
    // sanity: sampled inside the ±length/2 bed, so below the full-run rise above the centre
    expect(head - centre).toBeLessThan(rise + 1e-6)
    // the proxy reaches the bed's real ends: 2 cm short of the head in plan ((L/2)·cos) still lands on the deck.
    // The slab is the slope length even though partFootprint reports the plan length ((L/2)·cos): built from
    // the footprint's hx it would stop ~7 cm short here and a box dropped on the head would fall through
    const endX = (length / 2) * Math.cos((tiltDeg * Math.PI) / 180) - 0.02
    expect(dropY(endX) - centre).toBeCloseTo(endX * tan, 2)
  })
})

// A Z-frame belt (path bed): its footprint is one box topped at the high run. As a drop target that box put a
// phantom top 0.6 m above the low run, so an angled cursor ray hit it far from where it pointed on the belt.
registerPackage({
  format: PACKAGE_FORMAT,
  id: 'test.belt',
  name: 'Test Belt', conveyor: { bed: 'path', surface: 'belt', speedParam: 'speed' },
  params: {
    segments: { type: 'numberList', arity: 2, default: [[4, 0]], handle: { kind: 'path', lengthCol: 0, tiltCol: 1 } },
    width: { type: 'number', default: 0.6 },
    height: { type: 'number', default: 0.5 },
    speed: { type: 'number', default: 1 },
  },
  behavior: 'definePart({ step(){} })',
  geometry: { kind: 'drawn', bounds: { length: 4, width: 0.6, top: 0.5 }, conveys: true },
} as unknown as PartPackage)

describe('collisionProxy (Z-frame belt)', () => {
  it('drop-raycast lands on the belt path, low run and high run alike', () => {
    const segments = [[2, 0], [3, 12], [2, -12]]
    const part: SdkPart = { id: 'b', type: 'part', packageId: 'test.belt', position: [0, 0, 0], rotationY: 0, params: { segments, width: 0.6, height: 0.5, speed: 1 } }
    const { dropY } = dropSurface(part)
    for (const x of [0.5, 1.5, 3.5, 5.5, 6.5]) {
      expect(dropY(x), `x=${x}`).toBeCloseTo(conveyingSurfaceAt(part, x, 0)!.y, 2)
    }
    expect(dropY(6.5) - dropY(0.5)).toBeGreaterThan(0.5) // the high run really is higher
  })
})
