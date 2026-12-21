import { describe, expect, it } from 'vitest'
import { resolvedBoxSize } from '../../core/rig/rigPose'
import { evalPartGeometry } from '../../core/geometry/geometryEval'
import type { MeshPart } from '../../core/parts/partApi'
import { examplePart, type RigGeo } from './examplePart'
const { geometry: CHAIN_TRANSFER_RIG, behavior: CHAIN_TRANSFER_BEHAVIOR } = examplePart<RigGeo>('oip.chain-transfer')

// The Chain Transfer (right-angle transfer), authored as a custom part (examples/parts/chain-transfer). It
// redirects cargo 90° with no new capability: one `conveys` deck whose direction the behavior switches, + a
// bank of chain lanes on a prismatic `lift` joint that pop up when diverting. This checks the rig (the
// conveying deck, the lift joint) and the lanes its geometry() draws: SDK code on the chainBank link, the
// chain one scrolling loop (MeshPart.scroll) at 16 links a metre.

const geo = CHAIN_TRANSFER_RIG
const link = (name: string) => geo.links.find((l) => l.name === name)!
const lanes = (params: Record<string, number>): MeshPart[] => evalPartGeometry(CHAIN_TRANSFER_BEHAVIOR, params) ?? []
const part = (ps: MeshPart[], material: string): MeshPart => ps.find((p) => p.material === material)!
const pts = (p: MeshPart): [number, number, number][] => {
  const out: [number, number, number][] = []
  for (let i = 0; i + 2 < p.desc.positions.length; i += 3) out.push([p.desc.positions[i]!, p.desc.positions[i + 1]!, p.desc.positions[i + 2]!])
  return out
}

describe('Chain Transfer custom-part rig - geometry, clearances and deck span', () => {
  it('places one lane per chain, centred and spaced by `distance`', () => {
    const centres = (params: Record<string, number>): number[] => {
      // cluster the chain's vertices by lane (lanes are far apart, a chain is 14 mm wide) and take each midpoint
      const xs = pts(part(lanes(params), 'chain')).map((q) => q[0]).sort((a, b) => a - b)
      const out: number[] = []
      let lo = xs[0]!, prev = xs[0]!
      for (const x of xs.slice(1).concat(Infinity)) {
        if (x - prev > 0.05) { out.push(+((lo + prev) / 2).toFixed(4)); lo = x }
        prev = x
      }
      return out
    }
    expect(centres({ chains: 5, distance: 0.33 })).toEqual([-0.66, -0.33, 0, 0.33, 0.66])
    expect(centres({ chains: 3, distance: 0.5 })).toEqual([-0.5, 0, 0.5])
  })

  it('each lane measures laneLength overall, and its ends keep their own size: a round sprocket at any length', () => {
    for (const laneLength of [2, 1, 0.6]) {
      const ps = lanes({ chains: 1, laneLength })
      const ends = pts(part(ps, 'base')).map((q) => q[2])
      expect(Math.max(...ends)).toBeCloseTo(laneLength / 2, 4)
      expect(Math.min(...ends)).toBeCloseTo(-laneLength / 2, 4)
      expect(Math.max(...pts(part(ps, 'chain')).map((q) => Math.abs(q[2])))).toBeCloseTo(laneLength / 2 - 0.044, 5)
      // one sprocket: its extent along the lane (part Z) equals its extent in height - round, never squashed
      const sprocket = pts(part(ps, 'support')).filter(([, y, z]) => y > -0.2 && z > 0)
      const span = (k: 1 | 2) => Math.max(...sprocket.map((q) => q[k])) - Math.min(...sprocket.map((q) => q[k]))
      expect(span(2)).toBeCloseTo(span(1), 3)
      expect(span(1)).toBeCloseTo(2 * 0.07485, 3)
    }
  })

  it('keeps the bearing hardware between the host rollers and the feet on the mounting plane', () => {
    for (const laneLength of [0.5, 1.35, 2, 3]) {
      const ps = lanes({ chains: 1, laneLength })
      const frame = pts(part(ps, 'frame'))
      const steel = pts(part(ps, 'support'))
      // Only the sill and feet stay entirely below the powered roller bed.
      const left = Math.min(...steel.map(([x]) => x))
      const right = Math.max(...steel.map(([x]) => x))
      expect(left).toBeLessThan(-0.012)
      expect(right).toBeGreaterThan(0.012)
      expect([...steel, ...frame].every(([x]) => Math.abs(x) <= 0.02)).toBe(true)
      // At full stroke the crown sits 65 mm above the 48 mm rollers on
      // 75 mm centres. Their inner drive cord reaches 42.4 mm into the bed.
      const through = [...frame, ...steel, ...pts(part(ps, 'chain'))].filter(([, y]) => y + 0.065 >= -0.048)
      expect(through.every(([x]) => Math.abs(x) < (0.075 - 0.048) / 2)).toBe(true)
      expect(through.every(([, , z]) => Math.abs(z) < laneLength / 2 - 0.0424)).toBe(true)
      expect(Math.min(...pts(part(ps, 'base')).map(([, y]) => y))).toBeCloseTo(-0.3622, 6)
      expect(ps.every((p) => !p.collision)).toBe(true)
      // Even with the longer carriers braced, stay within the solid-sided lane's triangle count.
      expect(ps.reduce((n, p) => n + p.desc.indices.length / 3, 0)).toBeLessThanOrEqual(1100)
    }
  })

  it('hangs both crossmembers from the rails and leaves 5 mm for the moving sill', () => {
    for (const chains of [1, 2, 5, 10]) for (const laneLength of [0.5, 1, 3]) {
      const ps = lanes({ chains, laneLength, distance: 0.075 })
      const fixed = pts(part(ps, 'base'))
      const moving = ps.filter(p => p.link).flatMap(pts)
      for (const side of [-1, 1]) {
        const top = fixed.filter(([, y, z]) => y > -0.1 && z * side > 0)
        expect(new Set(top.map(([x]) => x)).size).toBe(chains === 1 ? 2 : 4)
        expect(Math.max(...top.map(([, y]) => y))).toBeCloseTo(-0.033, 6)
        expect(Math.max(...top.map(([, , z]) => z * side))).toBeCloseTo(laneLength / 2, 6)
        // A vertical stroke leaves this horizontal clearance unchanged.
        const inside = Math.min(...top.map(([, , z]) => z * side))
        expect(inside - Math.max(...moving.map(([, , z]) => z * side))).toBeCloseTo(0.005, 6)
      }
    }
  })

  it('keeps both lift posts inside their guide bores throughout the stroke, even on narrow beds', () => {
    const stroke = geo.joints[0]!.max!
    for (const distance of [0.03, 0.075, 0.33]) {
      const ps = lanes({ chains: 1, distance, laneLength: 0.5 })
      const base = pts(part(ps, 'base'))
      const frame = pts(part(ps, 'frame'))
      const steel = pts(part(ps, 'support'))
      expect([...base, ...frame, ...steel].every(([x]) => Math.abs(x) < distance / 2)).toBe(true)
      const sill = Math.min(...frame.map(([, y]) => y))
      const sillEnd = Math.max(...frame.map(([, , z]) => z))
      const sleeveTop = Math.max(...base.filter(([, , z]) => Math.abs(z) < sillEnd).map(([, y]) => y))
      expect(sleeveTop).toBeLessThan(sill)
      for (const end of [-1, 1]) {
        const post = steel.filter(([, y, z]) => y < -0.2 && z * end > 0)
        const bottom = Math.min(...post.map(([, y]) => y))
        expect(Math.max(...post.map(([, y]) => y))).toBeCloseTo(sill, 6)
        expect(bottom + stroke).toBeLessThan(sleeveTop - 0.01)
        const z0 = (Math.min(...post.map((p) => p[2])) + Math.max(...post.map((p) => p[2]))) / 2
        const sleeve = base.filter(([, , z]) => Math.abs(z - z0) < 0.06)
        expect(sleeve.length).toBeGreaterThan(0)
        expect(Math.min(...sleeve.map(([x]) => Math.abs(x)))).toBeGreaterThan(Math.max(...post.map(([x]) => Math.abs(x))))
        expect(Math.min(...sleeve.map(([, , z]) => Math.abs(z - z0)))).toBeGreaterThan(Math.max(...post.map(([, , z]) => Math.abs(z - z0))))
        const footTop = Math.min(...sleeve.map(([, y]) => y))
        expect(bottom).toBeGreaterThan(footTop)
      }
    }
  })

  it('the chain loop is laid out at 16 links a metre, and its top run carries toward −Z (the divert direction)', () => {
    for (const laneLength of [2, 0.6]) {
      const chain = part(lanes({ chains: 1, laneLength }), 'chain')
      expect(chain.scroll).toEqual({ tilesPerMeter: 16 })
      const p = pts(chain)
      // the top run's crown: the vertices at the very top of the loop
      const topY = Math.max(...p.map((q) => q[1]))
      const top = p.map((q, i) => ({ z: q[2], u: chain.desc.uvs[i * 2]! })).filter((_, i) => p[i]![1] > topY - 1e-6)
      const a = top.reduce((m, q) => (q.z < m.z ? q : m)), b = top.reduce((m, q) => (q.z > m.z ? q : m))
      // U (texture tiles) grows toward −Z at 16 a metre: the pattern, which scrolls toward +U, runs with the cargo
      expect((a.u - b.u) / (b.z - a.z)).toBeCloseTo(16, 6)
    }
  })

  it('the conveying deck sizes X (through/main-line axis) = the lanes edge to edge and Z (divert axis) = laneLength', () => {
    const deck = link('deck')
    expect(deck.shape.kind).toBe('box')
    const size = (params: Record<string, number>) =>
      resolvedBoxSize((deck.shape as { size: [number, number, number] }).size, (deck.shape as { sizeParams?: Parameters<typeof resolvedBoxSize>[1] }).sizeParams, params)
    // X = the lanes, outer edge to outer edge ((chains − 1) × distance + a 0.04 lane); the forward/through axis.
    expect(size({ chains: 5, distance: 0.33, laneLength: 2 })[0]).toBeCloseTo(1.36, 10) // the authored default
    expect(size({ chains: 4, distance: 0.5, laneLength: 2 })[0]).toBeCloseTo(1.54, 10) // spacing edits re-track the bed
    // Z = the lane length (divert axis), tracking laneLength
    expect(size({ chains: 5, distance: 0.33, laneLength: 2.4 })[2]).toBeCloseTo(2.4, 10)
  })
})
