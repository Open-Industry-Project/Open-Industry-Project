import { describe, expect, it } from 'vitest'
import { evalPartGeometry } from '../../core/geometry/geometryEval'
import type { MeshPart } from '../../core/parts/partApi'
import { rigWorldPoses } from '../../core/rig/rigPose'
import { examplePart, type RigGeo } from './examplePart'

const { behavior, geometry } = examplePart<RigGeo>('oip.stretch-wrapper')
const draw = (standHeight: number) => evalPartGeometry(behavior, { standHeight })!

function points(mesh: MeshPart) {
  const p = mesh.desc.positions
  return Array.from({ length: p.length / 3 }, (_, i) => ({ x: p[3 * i]!, y: p[3 * i + 1]!, z: p[3 * i + 2]! }))
}

// Include triangle edges crossing either cut. A long flange can span the whole interval
// without a vertex inside it.
function heights(meshes: MeshPart[], lo: number, hi: number): number[] {
  const y: number[] = []
  for (const m of meshes) {
    const p = points(m), indices = m.desc.indices
    for (let i = 0; i < indices.length; i++) {
      const a = p[indices[i]!]!, b = p[indices[i % 3 === 2 ? i - 2 : i + 1]!]!
      if (a.x >= lo && a.x <= hi) y.push(a.y)
      for (const x of [lo, hi]) {
        if ((x - a.x) * (x - b.x) < 0) y.push(a.y + (b.y - a.y) * (x - a.x) / (b.x - a.x))
      }
    }
  }
  return y
}

describe('stretch wrapper geometry', () => {
  it('keeps the roll tangent to the outgoing web and leaves the mast inside the carriage shoe', () => {
    const meshes = draw(1)
    const roll = meshes.find(m => m.material === 'film')!
    expect(roll.link).toBe('carriage')
    const carriage = rigWorldPoses(geometry, { lift: 0, arm: 0 }, undefined, 1, {}).get('carriage')!.pos
    const reel = points(roll)
    expect(carriage[0] + Math.min(...reel.map(p => p.x))).toBeCloseTo(1.105, 6)
    expect(carriage[1] + Math.min(...reel.map(p => p.y))).toBeCloseTo(0.06, 6)
    expect(carriage[1] + Math.max(...reel.map(p => p.y))).toBeCloseTo(0.56, 6)

    const ways = points(meshes.find(m => m.link === 'arm' && m.material === 'alu')!).filter(p => p.x > 1.3)
    const shoe = points(meshes.find(m => m.link === 'carriage' && m.material === 'steel')!).filter(p => p.x > 0.18)
    const clearance = Math.min(...shoe.map(p => Math.abs(p.z))) - Math.max(...ways.map(p => Math.abs(p.z)))
    expect(clearance).toBeCloseTo(0.002, 6)
  })

  it('clears the full lift and the stationary boom throughout a rotation', () => {
    const meshes = draw(1)
    const arm = meshes.filter(m => m.link === 'arm')
    const fixed = meshes.filter(m => m.material === 'frame')
    const carriage = meshes.filter(m => m.link === 'carriage').flatMap(points)
    const lift = geometry.joints.find(j => j.name === 'lift')!.max!
    const poses = rigWorldPoses(geometry, { arm: 0, lift })
    const pivot = poses.get('arm')!.pos[1]
    const [x, y] = poses.get('carriage')!.pos
    // The lift only translates upwards, so the upper stop bounds the entire stroke.
    const cap = y + Math.max(...carriage.map(p => p.y))
    const atRoll = heights(arm, x + Math.min(...carriage.map(p => p.x)), 1.299)
    // The lower plate rests against the mast stop at zero lift.
    const base = rigWorldPoses(geometry, { arm: 0, lift: 0 }).get('carriage')!.pos[1]
    const overRoll = atRoll.filter(h => pivot + h > base + 1e-6)
    expect(overRoll.length).toBeGreaterThan(0)
    expect(pivot + Math.min(...overRoll) - cap).toBeGreaterThan(0.01)
    expect(Math.max(...fixed.flatMap(points).map(p => p.y))).toBeLessThanOrEqual(2.25)
    // Bound the two ramps by radial bands. At radius r a point on a member of
    // half-width w must lie between sqrt(r² - w²) and r along its local X axis.
    const width = Math.max(...fixed.flatMap(points).map(p => Math.abs(p.z)))
    for (const [lo, hi] of [[0, 0.75], [0.75, 0.82], [0.82, 1.45]] as const) {
      const overhead = heights(fixed, Math.sqrt(Math.max(0, lo * lo - width * width)), hi)
      const sweepTop = pivot + Math.max(...heights(arm, -0.5, hi))
      expect(Math.min(...overhead) - sweepTop).toBeGreaterThan(0.01)
    }
    const weights = arm.filter(m => m.material === 'dark').flatMap(points).filter(p => p.x < 0)
    expect(Math.max(...weights.map(p => p.x))).toBeLessThan(-0.16)
  })

  it('seats on the floor and stays within the arm sweep with one mesh per link and material', () => {
    for (const standHeight of [0.2, 1, 2.5]) {
      const meshes = draw(standHeight)
      const poses = rigWorldPoses(geometry, { lift: 0, arm: 0 }, undefined, 1, { standHeight })
      const base = meshes.filter(m => !m.link).flatMap(points)
      expect(Math.min(...base.map(p => p.y))).toBeCloseTo(-standHeight, 6)
      for (const m of meshes) {
        expect(m.collision).toBeUndefined()
        if (!m.link) continue
        const [x, , z] = poses.get(m.link)!.pos
        expect(Math.max(...points(m).map(p => Math.hypot(x + p.x, z + p.z)))).toBeLessThan(1.45)
      }
      expect(new Set(meshes.map(m => [m.link, m.material].join('/'))).size).toBe(meshes.length)
      expect(meshes.length).toBeLessThanOrEqual(11)
      expect(meshes.reduce((n, m) => n + m.desc.indices.length / 3, 0)).toBeLessThanOrEqual(3150)
    }
  })
})
