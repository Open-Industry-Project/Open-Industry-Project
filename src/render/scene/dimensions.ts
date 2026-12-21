import { beltPathFromParams, defaultBeltSegments, sampleBeltPathExt } from '../../core/conveyor/beltPath'
import { guardArcRange, openingsOnSide, rowsToOpeningSpecs, type GuardWall } from '../../core/guards/guardOpeningEdit'
import { guardHeightOf } from '../../core/guards/guardHeight'
import { bedView, isTailOriginConveyor, partFootprint, rectangleBedOf, resolveInclineRad } from '../../core/parts/partGeometry'
import type { Vec3 } from '../../core/rig/rigPose'
import type { PartInstance, BeltSegmentSpec } from '../../core/types'
import type { GuardOpeningHandle, ResizeHandle } from '../api'
import { rustGuardWallWorldPoints } from './sceneMeshKernel'

const WALL_STEP = 0.05
const GUARD_INSET = 0.01

export interface WallLine { s: number[]; p: Vec3[] }

export function sameHandle(a: ResizeHandle, b: ResizeHandle): boolean {
  if ('guard' in a || 'guard' in b)
    return 'guard' in a && 'guard' in b && a.guard === b.guard && a.opening === b.opening && a.edge === b.edge
  if ('curve' in a || 'curve' in b) return 'curve' in a && 'curve' in b && a.curve === b.curve
  if ('flexPoint' in a || 'flexPoint' in b) return 'flexPoint' in a && 'flexPoint' in b && a.flexPoint === b.flexPoint
  if ('belt' in a || 'belt' in b) return 'belt' in a && 'belt' in b && a.belt === b.belt
  if ('sweep' in a || 'sweep' in b) return 'sweep' in a && 'sweep' in b && a.sweep === b.sweep && a.row === b.row
  return 'axis' in a && 'axis' in b && a.axis === b.axis && a.sign === b.sign
}

/** normalized belt segments for any belt-like part (built-in or a declared-`path`-handle SDK part) */
export function beltSegmentsOf(part: PartInstance): BeltSegmentSpec[] {
  return bedView(part, 'path')?.segments ?? defaultBeltSegments()
}

/** local +Y face the resize box presents for sign (top = y1, bottom = y0) */
export function faceY(part: PartInstance, sign: 1 | -1): number {
  const fp = partFootprint(part)
  return sign > 0 ? fp.y1 : fp.y0
}

/**
 * half-extent in the resize param's frame (length/2, width/2) - not the
 * footprint, which includes spur splay overhang resizePart knows nothing about
 */
export function paramHalf(part: PartInstance, axis: 'x' | 'z'): number {
  const params = part.params as unknown as Record<string, number>
  const v = axis === 'x' ? params.length : params.width
  if (typeof v === 'number') return v / 2
  const fp = partFootprint(part)
  return axis === 'x' ? fp.hx : fp.hz
}

/**
 * Local-X centre of the length-param frame. Tail-origin conveyors run 0..length
 * from the origin, so their length faces sit at x=0 and x=length (centre = half);
 * every other part is centred on its origin (0).
 */
export function paramCenterX(part: PartInstance): number {
  return isTailOriginConveyor(part) ? paramHalf(part, 'x') : 0
}

export function guardHandles(part: PartInstance) {
  const range = guardArcRange(part)
  if (!range) return null
  const view = bedView(part, 'path')
  const straight = view ? null : rectangleBedOf(part)
  if (!view && !straight) return null
  // local (plan-X, elevation, slope) of a row value, per family, and the values the wall polyline samples
  let sample: (s: number) => { x: number; y: number; angle: number }
  let knots: number[]
  if (view) {
    const path = beltPathFromParams({ segments: view.segments, height: view.height })
    sample = (s) => sampleBeltPathExt(path, s)
    // fine enough that the chord across a bend fillet stays within a few mm of the guard
    const n = Math.max(1, Math.ceil((range.hi - range.lo) / WALL_STEP))
    knots = Array.from({ length: n + 1 }, (_, i) => range.lo + ((range.hi - range.lo) * i) / n)
  } else {
    // straight bed: s is measured from the tail but the body is centre-origin, so shift by −length/2; a rig
    // incline (tiltDeg) rotates the bed about its centre, so the wall follows the slope like the length handles do
    const half = straight!.length / 2
    const tilt = resolveInclineRad(part)
    sample = (s) => ({ x: (s - half) * Math.cos(tilt), y: (s - half) * Math.sin(tilt), angle: tilt })
    knots = [range.lo, range.hi]
  }
  const halfW = (view ? view.width : straight!.width) / 2 + GUARD_INSET
  const lift = guardHeightOf(part) / 2 // the guard's mid-height, along the bed normal: where a person aims at it
  const samples = new Float64Array(knots.length * 3)
  for (let i = 0; i < knots.length; i++) {
    const pose = sample(knots[i]!)
    samples[3 * i] = pose.x
    samples[3 * i + 1] = pose.y
    samples[3 * i + 2] = pose.angle
  }
  // a wall whose guard is switched off has nothing to cut: it gets no line, so it is neither picked nor swept
  const params = part.params as { leftGuard?: unknown; rightGuard?: unknown }
  const has = { left: view ? view.leftGuard : params.leftGuard !== false, right: view ? view.rightGuard : params.rightGuard !== false }
  const line = (guard: GuardWall): WallLine => has[guard]
    ? { s: knots, p: rustGuardWallWorldPoints(part.position, part.rotationY, samples, lift, halfW, guard === 'left' ? -1 : 1) }
    : { s: [], p: [] }
  const walls = { left: line('left'), right: line('right') }
  const specs = rowsToOpeningSpecs((part.params as { guardOpenings?: number[][] }).guardOpenings ?? [])
  const dots: { handle: GuardOpeningHandle; s: number }[] = []
  for (const guard of ['left', 'right'] as const) {
    if (!has[guard]) continue
    for (const i of openingsOnSide(specs, guard)) {
      const o = specs[i]!
      dots.push({ handle: { guard, opening: i, edge: 'start' }, s: o.arcStart })
      dots.push({ handle: { guard, opening: i, edge: 'end' }, s: o.arcEnd })
    }
  }
  return { walls, range, dots, specs }
}
