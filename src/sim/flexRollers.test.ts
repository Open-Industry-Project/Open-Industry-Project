/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { flexStations } from '../core/conveyor/flexPath'
import { evalPartGeometry } from '../core/geometry/geometryEval'
import type { ParamSchema, ParamValue } from '../core/parts/partApi'
import { flexHingeLimit, flexPathOf, flexPull, withFlexPose } from '../core/parts/partGeometry'
import type { FlexGrip } from '../core/parts/partGeometry'
import { clearPackages, registerPackage } from '../core/parts/partRegistry'
import { resolvePartParams } from '../core/parts/partScript'
import type { PartInstance } from '../core/types'
import { buildPackage } from './buildPackage'
import { archivedBehavior, shippedBehavior } from './shippedParts.node'

// The Flex Conveyor's rollers never clip into each other, however it is pulled. Its rollers are drawn fanned across
// each rigid section (examples/parts/flex-conveyor geometry: section i's rollers turned from half its infeed hinge
// back to half its discharge hinge forward), and the handle's `scissor` limit (core flexHingeLimit) keeps every gap
// between the spacing fully collapsed and fully extended. This lays the rollers out exactly as the geometry does,
// in plan, and measures the real gap between each neighbouring pair after every pull.

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const N = 16
const K = 8 // rollers a section (the generator's ROLLERS)
const ROLLER_D = 0.048 // the generator's ROLLER_R x 2

function registerFlex(): string {
  const dir = join(repo, 'examples', 'parts', 'flex-conveyor')
  const rig = JSON.parse(readFileSync(join(dir, 'rig.json'), 'utf8')) as { id: string; name: string; geometry: never; materials?: never }
  const pkg = buildPackage({ id: rig.id, name: rig.name, geometry: rig.geometry, materials: rig.materials }, shippedBehavior('flex-conveyor'))
  registerPackage(pkg)
  return pkg.id
}

let pkgId = ''
function flex(length: number, width: number): PartInstance {
  const points: [number, number][] = [[length / 3, 0], [(2 * length) / 3, 0], [length, 0]]
  return { id: 'f', type: 'part', packageId: pkgId, position: [0, 0.8, 0], rotationY: 0, params: { points, length, width } } as unknown as PartInstance
}

/** every roller of `part` in plan, part-local: its two ends, laid out exactly as the part's geometry fans them */
function rollers(part: PartInstance): { a: [number, number]; b: [number, number] }[] {
  const p = part.params as unknown as { points: [number, number][]; width: number }
  const fit = flexStations(p.points, N)
  const hw = p.width / 2
  const s = fit.pitch / K
  const turn: number[] = []
  for (let h = 0; h <= N; h++) {
    let d = h === N ? 0 : fit.headings[h]! - (h === 0 ? 0 : fit.headings[h - 1]!)
    while (d > Math.PI) d -= 2 * Math.PI
    while (d < -Math.PI) d += 2 * Math.PI
    turn.push(d)
  }
  const out: { a: [number, number]; b: [number, number] }[] = []
  for (let i = 0; i < N; i++) {
    const [sx, sz] = fit.stations[i]!
    const h = fit.headings[i]!
    for (let k = 0; k < K; k++) {
      const f = (k + 0.5) / K
      const yaw = h + (-turn[i]! / 2 + (turn[i]! / 2 + turn[i + 1]! / 2) * f)
      // the section's +X is (cos h, -sin h) (yaw positive toward -Z); a roller's axis is its local +Z turned by its yaw
      const cx = sx + Math.cos(h) * (k + 0.5) * s, cz = sz - Math.sin(h) * (k + 0.5) * s
      const ax = Math.sin(yaw), az = Math.cos(yaw)
      out.push({ a: [cx - ax * hw, cz - az * hw], b: [cx + ax * hw, cz + az * hw] })
    }
  }
  return out
}

/** the closest two roller axes come, sampled along both */
function closest(r: { a: [number, number]; b: [number, number] }, q: { a: [number, number]; b: [number, number] }): number {
  let best = Infinity
  for (let i = 0; i <= 20; i++) {
    const t = i / 20
    const px = r.a[0] + (r.b[0] - r.a[0]) * t, pz = r.a[1] + (r.b[1] - r.a[1]) * t
    for (let j = 0; j <= 20; j++) {
      const u = j / 20
      best = Math.min(best, Math.hypot(px - (q.a[0] + (q.b[0] - q.a[0]) * u), pz - (q.a[1] + (q.b[1] - q.a[1]) * u)))
    }
  }
  return best
}

const tightestGap = (part: PartInstance): number => {
  const rs = rollers(part)
  let min = Infinity
  for (let i = 1; i < rs.length; i++) min = Math.min(min, closest(rs[i - 1]!, rs[i]!))
  return min
}

/** a small deterministic generator, so a failure replays */
function rng(seed: number): () => number {
  let x = seed >>> 0
  return () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    return x / 2 ** 32
  }
}

describe('Flex Conveyor rollers never clip', () => {
  beforeEach(() => { pkgId = registerFlex() })
  afterEach(() => clearPackages())

  it('the hinge limit follows the stretch: none fully collapsed or extended, most mid-stretch, less when wider', () => {
    const at = (length: number, width: number) => {
      const part = flex(length, width)
      return flexHingeLimit(part, flexPathOf(part)!, length)
    }
    const lr = { min: 7.43, max: 24 }
    expect(at(lr.min, 0.6)).toBe(0)
    expect(at(lr.max, 0.6)).toBe(0)
    expect(at(8, 0.6)).toBeGreaterThan(0.08) // ~7 degrees a hinge at the default length
    expect(at(8, 0.6)).toBeLessThan(0.14)
    expect(at(15.7, 0.6)).toBeCloseTo(40 * (Math.PI / 180), 6) // the hinge's own 40 degrees caps it mid-stretch
    expect(at(8, 1.2)).toBeLessThan(at(8, 0.6))
  })

  it('a fully collapsed bed cannot be bent', () => {
    const part = flex(7.43, 0.6)
    const pose = flexPull(part, 1, 7.43 * (2 / 3), -1)
    const points = (pose ? pose.params.points : (part.params as unknown as { points: unknown }).points) as [number, number][]
    const fit = flexStations(points, N)
    expect(fit.maxHinge).toBeLessThan(1e-3)
  })

  it('the measurement sees clipping: a bend past the limit, forced in, puts rollers inside each other', () => {
    // a U at about the default length: 40-degree hinges, as a fixed 40-degree limit would allow, far past what 8 m can take
    const points: [number, number][] = [[3, 0], [4.2, -1.2], [3, -2.4]]
    const length = flexStations(points, N).pitch * N
    const part = { ...flex(8, 0.6), params: { points, length, width: 0.6 } } as unknown as PartInstance
    expect(flexStations(points, N).maxHinge).toBeGreaterThan(flexHingeLimit(part, flexPathOf(part)!, length))
    expect(tightestGap(part)).toBeLessThan(ROLLER_D)
  })

  it('across random pulls, editor and walk, no two rollers ever come closer than a roller diameter', () => {
    let worst = Infinity
    let bentMost = 0
    for (const [seed, length, width] of [[1, 8, 0.6], [2, 12, 0.6], [3, 16, 0.6], [4, 23.5, 0.6], [5, 10, 1.2], [6, 14, 0.3]] as const) {
      const r = rng(seed)
      let part = flex(length, width)
      expect(tightestGap(part)).toBeGreaterThan(ROLLER_D) // the straight bed it starts as
      for (let step = 0; step < 150; step++) {
        const g = flexPathOf(part)!
        const walk = r() < 0.5
        // the walk pulls an end (and may drag the unit); the editor may take any point
        const grip: FlexGrip = walk ? (r() < 0.5 ? 'infeed' : 'discharge') : Math.floor(r() * g.points.length)
        const idx = grip === 'infeed' ? -1 : grip === 'discharge' ? g.points.length - 1 : grip
        const cur = part.params as unknown as { points: [number, number][] }
        const [lx, lz] = idx < 0 ? [0, 0] : cur.points[idx]!
        // a step of up to half a metre in any direction, in the part's frame (it sits unrotated at the origin at first)
        const c = Math.cos(part.rotationY), sn = Math.sin(part.rotationY)
        const wx = part.position[0] + lx * c + lz * sn, wz = part.position[2] - lx * sn + lz * c
        const pose = flexPull(part, grip, wx + (r() - 0.5), wz + (r() - 0.5), walk ? { dragAlong: true } : undefined)
        if (pose) part = withFlexPose(part, pose)
        worst = Math.min(worst, tightestGap(part))
        bentMost = Math.max(bentMost, flexStations((part.params as unknown as { points: [number, number][] }).points, N).maxHinge)
        expect(worst, `seed ${seed} step ${step}`).toBeGreaterThan(ROLLER_D)
      }
    }
    expect(bentMost).toBeGreaterThan(0.2) // the pulls really bent it: this is not a straight bed passing
  })
})

// The Flex Conveyor's scissor truss (examples/parts/flex-conveyor): its links are one fixed length, as a real unit's
// are, so the truss deepens as the bed closes, flattens as it opens, and stands taller on the inside of a bend than
// the outside. Checked on the lazy-tongs rule of the archived version (scissorBottoms) and on the geometry the part draws.
describe('Flex Conveyor scissor truss', () => {
  const dir = join(repo, 'examples', 'parts', 'flex-conveyor')
  const source = shippedBehavior('flex-conveyor')
  const reference = archivedBehavior('flex-conveyor')
  const rig = JSON.parse(readFileSync(join(dir, 'rig.json'), 'utf8')) as { id: string; name: string; geometry: never; materials?: never }
  const pkg = buildPackage({ id: rig.id, name: rig.name, geometry: rig.geometry, materials: rig.materials }, source)
  const TOP = -0.024 // the roller axles: the truss's top pivots
  // The archived ruler gives the pitch and link length independently of the rendered steel.
  const scissorBottoms = new Function('definePart', `${reference}\n;return scissorBottoms`)(() => {}) as (xs: number[], top: number, link: number) => [number, number][]
  const LINK = new Function('definePart', `${reference}\n;return SCISSOR_LINK`)(() => {}) as number

  /** the steel drawn for section `i`, its vertices part-local to the section */
  function sectionSteel(params: Record<string, ParamValue>, i: number, behavior = source): number[] {
    const parts = evalPartGeometry(behavior, resolvePartParams(pkg.params as ParamSchema, params))!
    const steel = parts.find((p) => (p as { link?: string }).link === `s${i}` && (p as { material?: string }).material === 'steel')!
    return (steel as unknown as { desc: { positions: number[] } }).desc.positions
  }
  const lowest = (pos: number[], side?: 1 | -1): number => {
    let min = Infinity
    for (let v = 0; v < pos.length; v += 3) if (side === undefined || Math.sign(pos[v + 2]!) === side) min = Math.min(min, pos[v + 1]!)
    return min
  }
  const corners = (pos: number[]): string[] =>
    Array.from({ length: pos.length / 3 }, (_, v) => pos.slice(v * 3, v * 3 + 3).map((n) => n.toFixed(6)).join(' ')).sort()
  const straight = (length: number): Record<string, ParamValue> => ({ points: [[length / 3, 0], [(2 * length) / 3, 0], [length, 0]], length })

  it('every link is the same length, whatever the rollers do', () => {
    // roller spacings anywhere from fully collapsed (58 mm) to fully extended (188 mm), uneven as a bend makes them
    let x = 0
    const xs = [x]
    for (let i = 0; i < 40; i++) xs.push((x += 0.058 + ((i * 7919) % 131) / 1000))
    const b = scissorBottoms(xs, TOP, LINK)
    expect(b).toHaveLength(xs.length - 2)
    for (let j = 0; j < b.length; j++) {
      // bottom pivot j sits under roller j+1, joined to the rollers either side of it
      for (const t of [xs[j]!, xs[j + 2]!]) expect(Math.hypot(b[j]![0] - t, b[j]![1] - TOP)).toBeCloseTo(LINK, 9)
    }
  })

  it('the truss is deep fully collapsed and shallow fully extended, and never flat', () => {
    // a section with no stand under it (odd, not the last), so its lowest steel is the truss's bottom pivots
    const closed = lowest(sectionSteel(straight(7.43), 5))
    const open = lowest(sectionSteel(straight(24), 5))
    const depth = (length: number) => Math.sqrt(LINK * LINK - (length / (N * K)) ** 2)
    // the link plates are 30 mm deep, so the drawn bottom is a plate-width below the pivot
    expect(closed).toBeCloseTo(TOP - depth(7.43), 1)
    expect(open).toBeCloseTo(TOP - depth(24), 1)
    expect(open - closed).toBeGreaterThan(0.1)
    expect(depth(24)).toBeGreaterThan(0.06)
  })

  it('on a bend the truss stands taller on the inside than the outside', () => {
    // bending toward -z (a left turn heading +X): the -z side is the inside
    const points: [number, number][] = [[5, 0], [10, -2], [14, -6]]
    const length = flexStations(points, N).pitch * N
    const pos = sectionSteel({ points, length }, 9)
    const archived = sectionSteel({ points, length }, 9, reference)
    // the plates are drawn in another order than the archived ones
    expect(corners(pos)).toEqual(corners(archived))
    expect(lowest(pos, -1)).toBeLessThan(lowest(pos, 1) - 0.005)
  })
})
