import { resolvedParam } from '../parts/partScript'
import { getPackage } from '../parts/partRegistry'
import type { ParamValue } from '../parts/partApi'
import type { PartInstance } from '../types'
import { sweepHandleOfPkg } from './conveyorBeds'
import type { SweepRowFrame } from './sweepPath'
import { readSweepRows, sweepFrames, sweepLength, sweepPoseAt, SWEEP_MAX_TURNS } from './sweepPath'

/**
 * The swept bed's gizmo (docs/part-gizmos.md, the `sweep` kind): where its dots sit, what a drag there means, and
 * the param write it becomes.
 *
 * Two dots a row and one for the deck. A row's **extent** dot sits on the centreline at the row's end and drags
 * the shape: round the turn for a curved row, along the heading for a straight one. Its **rise** dot stands
 * beside that end at the height the row reaches, and drags straight up. One **width** dot sits on the outer edge
 * halfway along, like a curve's. The radius stays an Inspector field, as a curve's `innerRadius` does: dragging
 * it would swing everything downstream about a centre the pointer is not on.
 *
 * The drag-to-value math lives here rather than in the renderer, so a handle behaves the same in the browser and
 * in the desktop app (docs/part-gizmos.md "declare a binding, never draw a gizmo").
 */

const DEG = Math.PI / 180
/** the shortest row a drag may leave: a row of zero length has no end to grab the dot back by */
const MIN_ROW_DEG = 1
const MIN_ROW_M = 0.05
/** how far outside the deck edge the rise dot stands, so it never sits under the extent dot */
const RISE_DOT_OUT = 0.12

/** Which of a swept deck's dots: a row's own, or the one deck-wide dot. `row` is unused for `'width'`. */
export interface SweepResizeHandle {
  sweep: 'extent' | 'rise' | 'width'
  row: number
}

export interface SweepGizmo {
  /** the declared table as rows of `[extent, radius, rise, bank]`, which is what a drag writes back */
  declared: number[][]
  /** the resolved rows accumulated into frames, which is what the dots are placed from */
  frames: SweepRowFrame[]
  width: number
  rowsKey: string
  widthKey: string
}

/** A part's swept-deck gizmo, or null for any part without a `sweep` handle or with rows that do not parse. */
export function sweepGizmoOf(part: PartInstance): SweepGizmo | null {
  if (part.type !== 'part') return null
  const pkg = getPackage(part.packageId)
  if (!pkg || pkg.conveyor?.bed !== 'sweep') return null
  const keys = sweepHandleOfPkg(pkg)
  if (!keys) return null
  const own = part.params as unknown as Record<string, unknown>
  const raw = resolvedParam(pkg.params, own, keys.key)
  const rows = readSweepRows(raw)
  if (!rows || !Array.isArray(raw)) return null
  // the declared table, copied so a caller may write into it; readSweepRows has already proved every row's shape
  const declared = (raw as unknown[]).map((r) => (r as number[]).map(Number))
  const wv = resolvedParam(pkg.params, own, keys.widthKey)
  const bounds = pkg.geometry.kind !== 'cargo' ? pkg.geometry.bounds : undefined
  return {
    declared,
    frames: sweepFrames(rows),
    width: typeof wv === 'number' && wv > 0 ? wv : (bounds?.width ?? 1),
    rowsKey: keys.key,
    widthKey: keys.widthKey,
  }
}

/** the plan normal toward the inside of a turn, the one every swept reader uses (sweepPath.ts) */
function inward(heading: number): { x: number; z: number } {
  return { x: -Math.sin(heading), z: -Math.cos(heading) }
}

/**
 * Where a dot sits in the part's local frame, or null when the handle names no row this deck has. `y` is the
 * height above the part origin, since a swept deck's dots climb with it.
 */
export function sweepHandleLocal(g: SweepGizmo, h: SweepResizeHandle): { x: number; y: number; z: number } | null {
  if (h.sweep === 'width') {
    const mid = sweepPoseAt(g.frames, sweepLength(g.frames) / 2)
    if (!mid) return null
    // the outer edge: away from the turn's centre, which is the direction the section's own width axis runs
    const n = inward(mid.heading)
    return { x: mid.x - n.x * (g.width / 2), y: mid.y, z: mid.z - n.z * (g.width / 2) }
  }
  const f = g.frames[h.row]
  if (!f) return null
  if (h.sweep === 'extent') return { x: f.end.x, y: f.end.y, z: f.end.z }
  // the rise dot stands outside the deck at the same place, so the two never overlap
  const n = inward(f.end.heading)
  const out = g.width / 2 + RISE_DOT_OUT
  return { x: f.end.x - n.x * out, y: f.end.y, z: f.end.z - n.z * out }
}

/**
 * Inverse of {@link sweepHandleLocal} for the two dots dragged across the deck plane: the param value a local
 * plan point implies. `extent` answers in the row's own declared unit (degrees of turn on a curved row, metres on
 * a straight one); `width` answers in metres. The `rise` dot drags along a vertical line instead, so the renderer
 * reads it with the line machinery and never comes here.
 *
 * A curved row is unwrapped against the turn it already has, so dragging a three-turn spiral reads 3.2 turns
 * rather than falling back to the 0.2 of one revolution.
 */
export function sweepHandleValue(g: SweepGizmo, h: SweepResizeHandle, lx: number, lz: number): number | null {
  if (h.sweep === 'width') {
    const mid = sweepPoseAt(g.frames, sweepLength(g.frames) / 2)
    if (!mid) return null
    const n = inward(mid.heading)
    // the signed offset across the deck, which the width is twice the size of either way
    return 2 * Math.abs((lx - mid.x) * n.x + (lz - mid.z) * n.z)
  }
  if (h.sweep !== 'extent') return null
  const f = g.frames[h.row]
  if (!f) return null
  if (f.turn === 0) {
    // a straight row: how far along its own heading the pointer has reached
    const along = (lx - f.start.x) * Math.cos(f.start.heading) - (lz - f.start.z) * Math.sin(f.start.heading)
    return Math.max(along, MIN_ROW_M)
  }
  // A curved row: the angle the pointer stands at about this row's centre of turn. The centre-to-point direction
  // is r*(sin h, cos h), so the heading reads back as atan2(dx, dz) scaled by the radius SIGN - on a row that
  // turns the other way the deck is on the far side of its centre, and without the sign the reading is half a
  // revolution out.
  const sgn = Math.sign(f.row.radius) || 1
  const hp = Math.atan2(sgn * (lx - f.cx), sgn * (lz - f.cz))
  const TWO_PI = Math.PI * 2
  // the branch nearest the turn the row has now, so a multi-turn row drags on rather than snapping back
  let turn = hp - f.start.heading
  turn += TWO_PI * Math.round((f.turn - turn) / TWO_PI)
  return Math.max(Math.abs(turn) / DEG, MIN_ROW_DEG)
}

/**
 * The param write a drag becomes: the declared table with one cell replaced, or the width param. Returns null
 * when the value would not build a deck - a row past the total-turn cap, or a non-finite drag - so the caller
 * leaves the part as it was rather than committing a shape the bed would refuse.
 *
 * Only params change. A swept deck's origin is its infeed, so growing a row carries everything downstream of it
 * round and up, which is the shape the drag asked for.
 */
export function resizeSweepRow(
  g: SweepGizmo,
  h: SweepResizeHandle,
  value: number,
): Record<string, ParamValue> | null {
  if (!Number.isFinite(value)) return null
  if (h.sweep === 'width') return value > 0 ? { [g.widthKey]: value } : null
  const row = g.declared[h.row]
  if (!row) return null
  const next = g.declared.map((r) => [...r])
  const target = next[h.row]!
  if (h.sweep === 'rise') target[2] = value
  else {
    const straight = !(Math.abs(Number(row[1])) > 1e-9)
    target[0] = Math.max(value, straight ? MIN_ROW_M : MIN_ROW_DEG)
  }
  // the bed's own reader is the judge: it applies the row and turn caps, so a drag can never write a table that
  // readSweepRows would then refuse and leave the deck unbuilt
  const rows = readSweepRows(next)
  if (!rows) return null
  let turns = 0
  for (const r of next) if (Math.abs(Number(r[1])) > 1e-9) turns += Math.abs(Number(r[0])) / 360
  if (turns > SWEEP_MAX_TURNS) return null
  return { [g.rowsKey]: next as unknown as ParamValue }
}

/** Every dot a swept deck offers, in the order the renderer pools them: the width dot, then each row's pair. */
export function sweepHandlesOf(g: SweepGizmo): SweepResizeHandle[] {
  const out: SweepResizeHandle[] = [{ sweep: 'width', row: 0 }]
  for (let i = 0; i < g.frames.length; i++) {
    out.push({ sweep: 'extent', row: i })
    out.push({ sweep: 'rise', row: i })
  }
  return out
}
