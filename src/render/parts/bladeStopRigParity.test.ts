import { describe, expect, it } from 'vitest'
import { linkHalfExtents, rigWorldPoses } from '../../core/rig/rigPose'
import { evalPartGeometry } from '../../core/geometry/geometryEval'
import type { MeshPart } from '../../core/parts/partApi'
import { examplePart, type RigGeo } from './examplePart'
const { behavior: BLADE_STOP_BEHAVIOR, geometry: BLADE_STOP_RIG } = examplePart<RigGeo>('oip.blade-stop')

// The Blade Stop is a small rig whose visuals come from procedural geometry(). A `bladeRoot` frame on a
// prismatic `raise` joint carries the blade, its end posts, clamps, guide rods and bolts. The housing (pinned
// under the belt surface) and the pneumatic cylinders sit on the static root, the cylinders at the blade's rest
// frame, so the corner guide rods sit sheathed inside the never-moving cylinders and slide up through them on
// raise. The shapes are BladeStop.glb's, measured off it in native units and scaled by S = 0.45;
// a 0.06 raiseHeight reproduces the built-in's fixed stroke (0.24 native · S = 0.108 m) the rod length is
// authored for. Width reshapes the built-in way: the middle of every run is built to cornerZ = width/2 − 0.09
// and the corner hardware slides out with it, floored at the built-in's 0.01-native clamp. Collision is two
// hidden boxes (render nothing, sim body still built).

// the retired built-in's constants (its render/parts/bladeStop.ts, sim/world.ts and core BLADE_THICKNESS are gone,
// so these are the only copy): pinned values the SDK rig is asserted against
const S = 0.45 // MODEL_SCALE
const NATIVE_TOP = 0.2494
const LOWERED_TOP = -0.05
const HOUSING_TOP = -0.12
const BLADE_BOTTOM = -0.15 // sim raised-box bottom
const BLADE_THICKNESS = 0.03
// The fixed blade stroke: 0.24 native · S = 0.108 m - the travel the rod length is authored for
// (rest sheath depth ≈ 0.119 m, so a full raise leaves a rod tip ~0.011 m inside its cylinder)
const BLADE_STROKE = 0.108
const cornerZ = (width: number): number => Math.max(width / 2 - 0.2 * S, 0.01 * S)

const geo = BLADE_STOP_RIG
const byName = (n: string) => geo.links.find((l) => l.name === n)!
const DEF = { width: 1.524, raiseHeight: 0.06, airPressureHeight: 0.07 }
const realize = (params: Record<string, unknown> = {}): MeshPart[] => {
  const parts = evalPartGeometry(BLADE_STOP_BEHAVIOR, { ...DEF, ...params } as never)
  if (!parts) throw new Error('blade-stop geometry() returned no parts')
  return parts
}
const part = (parts: MeshPart[], material: string, link?: string): MeshPart => {
  const p = parts.find((x) => x.material === material && x.link === link)
  if (!p) throw new Error(`missing blade-stop submesh material=${material} link=${link}`)
  return p
}
type V3 = [number, number, number]
const verts = (p: MeshPart): V3[] => {
  const out: V3[] = []
  const a = p.desc.positions
  for (let i = 0; i + 2 < a.length; i += 3) out.push([a[i]!, a[i + 1]!, a[i + 2]!])
  return out
}
const range = (vs: V3[], k: 0 | 1 | 2): [number, number] => [Math.min(...vs.map((v) => v[k])), Math.max(...vs.map((v) => v[k]))]
// the cylinder cap + guide rod sit around native z ±1.0995; past the housing's own vertices (which are only at
// its ends, native |z| ≥ 1.148), so a band there picks out the corner hardware alone
const nearRod = (vs: V3[], width: number): V3[] => {
  const cz = cornerZ(width)
  return vs.filter((v) => Math.abs(v[2]) > cz + 0.05 * S && Math.abs(v[2]) < cz + 0.14 * S)
}

describe('Blade Stop custom-part rig - clearances, mount height and collision spans', () => {
  it('the corner guide rods stay sheathed in the static cylinders through the default stroke', () => {
    const parts = realize()
    const rodBottom = range(verts(part(parts, 'plate', 'bladeRoot')), 1)[0]
    const cylTop = range(nearRod(verts(part(parts, 'steel')), DEF.width), 1)[1]
    // default raiseHeight 0.06 → full-raise joint value 0.11, just past the full stroke with ~9 mm still sheathed
    for (const raise of [0, BLADE_STROKE / 2, BLADE_STROKE, 0.06 - LOWERED_TOP]) {
      const lift = rigWorldPoses(geo, { raise }).get('bladeRoot')!.pos[1]
      expect(cylTop - (rodBottom + lift)).toBeGreaterThan(0.008) // rod tip stays inside its cylinder
    }
  })

  it('a longer stroke lengthens the rods + cylinders so the blade never leaves them (the demo row stop raises 0.15)', () => {
    const sheathAtFullRaise = (params: { raiseHeight: number; airPressureHeight?: number }) => {
      const apH = params.airPressureHeight ?? DEF.airPressureHeight
      const parts = realize(params)
      const rodBottom = range(verts(part(parts, 'plate', 'bladeRoot')), 1)[0]
      const cyl = range(nearRod(verts(part(parts, 'steel')), DEF.width), 1)
      const travel = params.raiseHeight - (apH + HOUSING_TOP)
      const lift = rigWorldPoses(geo, { raise: travel }, undefined, 1, { airPressureHeight: apH }).get('bladeRoot')!.pos[1]
      const cylBottom = range(nearRod(verts(part(parts, 'belt')), DEF.width), 1)[0]
      const slabTop = HOUSING_TOP - S * (NATIVE_TOP + 0.6124) // the housing's floor slab, native top −0.6124
      return { sheath: cyl[1] - (rodBottom + lift), clearance: cylBottom - slabTop }
    }
    // up to ~0.24 at the default mount: past that the extra travel outgrows the room above the floor slab
    for (const raiseHeight of [0.06, 0.1, 0.15, 0.2, 0.24]) {
      const { sheath, clearance } = sheathAtFullRaise({ raiseHeight })
      expect(sheath).toBeGreaterThan(0.008) // same ~9 mm as the default stroke, however long the stroke
      expect(clearance).toBeGreaterThan(0.009) // the cylinder stops short of the floor slab
    }
    // the default stroke is the model's own geometry, untouched
    expect(realize({ raiseHeight: 0.06 })).toEqual(realize())
    // past what the housing can hold the cylinder stops at the slab rather than poking through it
    expect(sheathAtFullRaise({ raiseHeight: 0.5 }).clearance).toBeGreaterThan(0.009)
  })

  it('airPressureHeight re-mounts pistons + blade + rods together above the housing (air_pressure_height)', () => {
    // raising the mount 0.03 above the 0.07 default shifts the whole moving assembly; the housing stays put
    // and the rod↔cylinder sheath depth is untouched (they move together)
    const rest = rigWorldPoses(geo, {}, undefined, 1, { airPressureHeight: 0.07 })
    const up = rigWorldPoses(geo, {}, undefined, 1, { airPressureHeight: 0.1 })
    for (const n of ['bladeRoot', 'collider']) expect(up.get(n)!.pos[1]).toBeCloseTo(rest.get(n)!.pos[1] + 0.03, 6)
    expect(rigWorldPoses(geo, {}).get('bladeRoot')!.pos[1]).toBeCloseTo(rest.get('bladeRoot')!.pos[1], 6)
    const lo = realize({ airPressureHeight: 0.07 })
    const hi = realize({ airPressureHeight: 0.1 })
    const cyl = (p: MeshPart[]) => range(nearRod(verts(part(p, 'steel')), DEF.width), 1)
    expect(cyl(hi)[1]).toBeCloseTo(cyl(lo)[1] + 0.03, 6)
    // the housing does not move: its slab (the only steel that low; the cylinders bottom out ~0.2 m above it)
    const slab = (p: MeshPart[]) => verts(part(p, 'steel')).filter((v) => v[1] < -0.45)
    expect(slab(lo).length).toBeGreaterThan(0)
    expect(slab(hi)).toEqual(slab(lo))
    // and the blade's own geometry is mount-independent: the link carries the shift
    expect(part(hi, 'blade', 'bladeRoot').desc.positions).toEqual(part(lo, 'blade', 'bladeRoot').desc.positions)
  })

  it('collision mirrors the built-in sim boxes (blade box top −0.05 rest / raiseHeight raised, static base box)', () => {
    const params = { width: 0.5, raiseHeight: 0.15 }
    // geometry() is render-only; exactly the two hidden boxes carry collision (built-in: two addStaticBox)
    for (const p of realize(params)) expect(p.collision).toBeUndefined()
    const collider = byName('collider')
    const base = byName('baseCollider')
    expect(collider.hidden).toBe(true)
    expect(base.hidden).toBe(true)
    // blade box: BLADE_THICKNESS × (raiseHeight − BLADE_BOTTOM) × width, top at LOWERED_TOP when lowered…
    const he = linkHalfExtents(collider, params)
    expect(he[0]).toBeCloseTo(BLADE_THICKNESS / 2, 6)
    expect(he[1]).toBeCloseTo((params.raiseHeight - BLADE_BOTTOM) / 2, 6)
    expect(he[2]).toBeCloseTo(params.width / 2, 6)
    const restY = rigWorldPoses(geo, { raise: 0 }, undefined, 1, params).get('collider')!.pos[1]
    expect(restY + he[1]).toBeCloseTo(LOWERED_TOP, 6)
    // …and spanning exactly [BLADE_BOTTOM, raiseHeight] when raised (the built-in active box)
    const raisedY = rigWorldPoses(geo, { raise: params.raiseHeight - LOWERED_TOP }, undefined, 1, params).get('collider')!.pos[1]
    expect(raisedY + he[1]).toBeCloseTo(params.raiseHeight, 6)
    expect(raisedY - he[1]).toBeCloseTo(BLADE_BOTTOM, 6)
    // base box: 0.16 x 0.1 x width, its top at the housing's top (−0.12)
    expect(linkHalfExtents(base, params)).toEqual([0.08, 0.05, params.width / 2])
    expect(rigWorldPoses(geo, {}, undefined, 1, params).get('baseCollider')!.pos[1]).toBeCloseTo(-0.17, 6)
    expect(base.parent).toBeUndefined() // static: it never moves with the joint
  })
})
