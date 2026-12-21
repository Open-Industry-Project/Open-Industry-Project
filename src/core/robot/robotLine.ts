// The planner returns a solved path or the first point the arm cannot
// follow. Cache both so a repeated job never solves a line twice.

import type { RigGeometry } from '../parts/partPackage'
import type { RobotDecl, RobotPath } from './robotController'
import { robotKinematicsOf } from './robotIk'
import { planner, planRows } from './robotModule'

const CACHE_SIZE = 256

export type RobotLine = { path: RobotPath } | { error: string }

export function robotPathRow(path: RobotPath, u: number): number[] {
  const kernel = planner()
  kernel.input(path.rows.length).set(path.rows)
  return Array.from(kernel.output(kernel.wasm.path_row(path.rows.length / path.count, u)))
}

export function robotLineSolver(geometry: RigGeometry, decl: RobotDecl, params: Readonly<Record<string, unknown>>): ((from: readonly number[], to: readonly number[]) => RobotLine) | null {
  const kin = robotKinematicsOf(geometry, decl, params)
  if (!kin) return null
  const { joints } = kin
  const n = joints.length
  const label = (i: number): string => `joint ${i + 1} (${joints[i]!.name})`
  const cache = new Map<string, RobotLine>()

  const solve = (from: readonly number[], to: readonly number[]): RobotLine => {
    const result = planRows('line', kin, params, [from, to])
    const length = result[0]!
    if (length === -1) return { error: 'the robot has no grip point to move along a line' }
    if (length === -2) {
      const [, along, stuck, miss, turn] = result
      const why = stuck! >= 0 ? `${label(stuck!)} is at its limit` : 'the arm cannot reach it in the configuration it starts in'
      return { error: `the straight line leaves the arm's reach ${along} mm along it (${why}; the grip misses the line by ${(miss! * 1000).toFixed(1)} mm${turn! > Math.PI / 360 ? `, the tool by ${((turn! * 180) / Math.PI).toFixed(1)}°` : ''})` }
    }
    if (length === -3) {
      const [, along, i, step, spacing] = result
      return { error: `the straight line passes too near a singularity ${along} mm along it: ${label(i!)} would turn ${step!.toFixed(1)}${joints[i!]!.type === 'prismatic' ? ' mm' : '°'} in ${spacing!.toFixed(1)} mm of the line` }
    }
    if (length === -4) {
      const [, i, at, want] = result
      return { error: `the straight line ends in another arm configuration than the waypoint was taught in (${label(i!)} at ${at!.toFixed(1)} where it was taught at ${want!.toFixed(1)}): teach the waypoint in the configuration the arm starts in, or move to it with a joint move` }
    }
    const rate = Array.from(result.subarray(1, 1 + n))
    const rows = result.slice(1 + n)
    return { path: { length, count: rows.length / n, rows, rate } }
  }

  return (from, to) => {
    const key = `${from.join(',')}>${to.join(',')}`
    const known = cache.get(key)
    if (known) return known
    if (cache.size >= CACHE_SIZE) cache.clear()
    const out = solve(from, to)
    cache.set(key, out)
    return out
  }
}
