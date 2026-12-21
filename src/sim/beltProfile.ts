import { beltColliders, buildBeltPath } from '../core/conveyor/beltPath'
import { layoutData, layoutKernel } from './layoutKernel'
import { BELT_MIN_RUN_LENGTH, type BeltSegmentSpec, type SdkPart } from '../core/types'

// X is measured from the center of the deck's top span. Height is in
// world space. Rotation stays in the vertical plane through the lane.
export interface Panel {
  x: number; y: number; hx: number; hy: number; c: number; s: number
}

function compileDeck(part: SdkPart, count: number, hz: number) {
  if (!count) throw Error('Missing sloped deck on ' + part.id)
  if (!layoutKernel().pitched_deck(part.position[1]))
    throw Error('Expected a continuous sloped deck above the floor on ' + part.id)
  const d = layoutData(4 + count * 6)
  const panels: Panel[] = []
  for (let i = 4; i < d.length; i += 6) panels.push({
    x: d[i]!, y: d[i + 1]!, hx: d[i + 2]!, hy: d[i + 3]!, c: d[i + 4]!, s: d[i + 5]!,
  })
  return { hx: d[0]!, hy: d[1]!, hz, lx: d[2]!, ly: d[3]!, lz: 0, panels }
}

export function pitchedDeck(part: SdkPart, panels: Panel[], hz: number) {
  const d = layoutData(panels.length * 9)
  panels.forEach((p, i) => d.set([0, p.x, p.y, p.hx, p.hy, 0, 0, p.c, p.s], 9 * i))
  return compileDeck(part, panels.length, hz)
}

export function beltProfile(part: SdkPart, segments: BeltSegmentSpec[], height: number, width: number) {
  const rows = beltColliders(buildBeltPath(segments, height), BELT_MIN_RUN_LENGTH)
  const pitched = segments.some(s => s.tiltDeg)
  const y = pitched ? part.position[1] : 0
  const d = layoutData(rows.length * 9)
  for (const [i, row] of rows.entries()) {
    if (row.kind === 'box') {
      d.set([0, row.cx, row.cy + y, row.length / 2, row.height / 2, 0, 0, row.tanX, row.tanY], 9 * i)
    } else {
      const a = row.points[0]!, b = row.points[2]!, lower = row.points[1]!
      d.set([1, a.x, a.y, b.x, b.y, lower.x, lower.y, row.tanX, row.tanY], 9 * i)
    }
  }
  if (pitched) return compileDeck(part, rows.length, width / 2)
  if (!rows.length) throw Error('Missing deck on ' + part.id)
  if (!layoutKernel().level_deck()) throw Error('Expected a continuous belt on ' + part.id)
  return { hx: d[0]!, hy: d[1]!, hz: width / 2, lx: d[2]!, ly: d[3]!, lz: 0 }
}
