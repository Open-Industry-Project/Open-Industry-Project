// A conveyor route: a plan path of straights and level turns, as the `route` conveyor bed reads it
// (docs/part-snap-connectors.md, conveyorBeds.ts). Rows are [straight m, turn deg, radius m]: a straight run, then a
// turn of `turn` degrees (positive = left, looking along travel) on a centreline of `radius`. The path starts at the
// part origin heading local +X. In part-local plan (x, z) a heading h runs along (cos h, -sin h), so a positive h
// turns toward -Z, the left side.
//
// The bottle conveyor's part.js lays its chain out by the same rule and clamps (its `pathPieces`); the two must agree,
// or the snap ends and the drawn chain part company.

const DEG = Math.PI / 180
/** the tightest centreline radius a row may ask for */
export const ROUTE_MIN_RADIUS = 0.15
const MAX_STRAIGHT = 60

export type RoutePiece =
  | { arc: false; x: number; z: number; h: number; len: number; s0: number }
  | { arc: true; cx: number; cz: number; r: number; h0: number; dir: 1 | -1; th: number; len: number; s0: number }

/** a plan pose on a route: position and heading */
export interface RoutePose {
  x: number
  z: number
  h: number
}

function leftOf(h: number): [number, number] {
  return [-Math.sin(h), -Math.cos(h)]
}

/** Is `v` a table of route rows: an array of number arrays. */
export function isRouteRows(v: unknown): v is unknown[][] {
  return Array.isArray(v) && v.every((r) => Array.isArray(r))
}

/** The pieces of a route, in order, with their start distance along it. Zero-length straights and turns are left out. */
export function routePieces(rows: readonly (readonly unknown[])[]): RoutePiece[] {
  const pieces: RoutePiece[] = []
  let x = 0, z = 0, h = 0, s = 0
  for (const r of rows) {
    const len = Math.max(0, Math.min(MAX_STRAIGHT, Number(r[0]) || 0))
    if (len > 1e-6) {
      pieces.push({ arc: false, x, z, h, len, s0: s })
      x += Math.cos(h) * len
      z -= Math.sin(h) * len
      s += len
    }
    const turn = Math.max(-180, Math.min(180, Number(r[1]) || 0)) * DEG
    if (Math.abs(turn) > 1e-4) {
      const R = Math.max(ROUTE_MIN_RADIUS, Number(r[2]) || 0)
      const dir = turn > 0 ? 1 : -1
      const L = leftOf(h)
      const cx = x + dir * R * L[0], cz = z + dir * R * L[1]
      const th = Math.abs(turn)
      pieces.push({ arc: true, cx, cz, r: R, h0: h, dir, th, len: R * th, s0: s })
      h += dir * th
      const L2 = leftOf(h)
      x = cx - dir * R * L2[0]
      z = cz - dir * R * L2[1]
      s += R * th
    }
  }
  return pieces
}

/** the pose `u` along a piece */
export function routePieceAt(pc: RoutePiece, u: number): RoutePose {
  if (!pc.arc) return { x: pc.x + Math.cos(pc.h) * u, z: pc.z - Math.sin(pc.h) * u, h: pc.h }
  const h = pc.h0 + pc.dir * (u / pc.r)
  const L = leftOf(h)
  return { x: pc.cx - pc.dir * pc.r * L[0], z: pc.cz - pc.dir * pc.r * L[1], h }
}

/** the route's total length along its centreline */
export function routeLength(pieces: readonly RoutePiece[]): number {
  const last = pieces[pieces.length - 1]
  return last ? last.s0 + last.len : 0
}

/** where the route ends: the origin heading +X for an empty one */
export function routeEndPose(pieces: readonly RoutePiece[]): RoutePose {
  const last = pieces[pieces.length - 1]
  return last ? routePieceAt(last, last.len) : { x: 0, z: 0, h: 0 }
}

/** The centreline point nearest a plan point: its pose, its distance along the route, and how far the point is from
 *  it. Past either end this is the end point, so `dist` then counts the distance beyond the end too. */
export function routeNearest(pieces: readonly RoutePiece[], x: number, z: number): (RoutePose & { s: number; dist: number }) | null {
  let best: (RoutePose & { s: number; dist: number }) | null = null
  for (const pc of pieces) {
    let u: number
    if (!pc.arc) {
      u = Math.max(0, Math.min(pc.len, (x - pc.x) * Math.cos(pc.h) - (z - pc.z) * Math.sin(pc.h)))
    } else {
      // the turn angle of the point about the arc centre, measured from the arc's start, clamped to the sweep
      const p0 = routePieceAt(pc, 0)
      const a0 = Math.atan2(-(p0.z - pc.cz), p0.x - pc.cx) // start point's angle (plan, z flipped to make left positive)
      const a = Math.atan2(-(z - pc.cz), x - pc.cx)
      let t = (a - a0) * pc.dir
      t = ((t % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)
      // an angle past the sweep belongs to whichever end is nearer in angle
      if (t > pc.th) t = t - pc.th < 2 * Math.PI - t ? pc.th : 0
      u = t * pc.r
    }
    const p = routePieceAt(pc, u)
    const dist = Math.hypot(x - p.x, z - p.z)
    if (best === null || dist < best.dist - 1e-12) best = { ...p, s: pc.s0 + u, dist }
  }
  return best
}

/** The centreline as plan points, a point every `stepDeg` round a turn; at least two points. */
export function routePolyline(pieces: readonly RoutePiece[], stepDeg = 4): [number, number][] {
  const pts: [number, number][] = []
  const add = (p: RoutePose): void => {
    const last = pts[pts.length - 1]
    if (!last || Math.hypot(p.x - last[0], p.z - last[1]) > 1e-6) pts.push([p.x, p.z])
  }
  for (const pc of pieces) {
    const n = pc.arc ? Math.max(2, Math.ceil(pc.th / (stepDeg * DEG))) : 1
    for (let k = 0; k <= n; k++) add(routePieceAt(pc, (k * pc.len) / n))
  }
  if (pts.length < 2) return [[0, 0], [0.01, 0]]
  return pts
}

/** The plan box of the route widened by `side` each side of its centreline and `endPad` past each end. */
export function routeBox(pieces: readonly RoutePiece[], side: number, endPad: number): { x0: number; x1: number; z0: number; z1: number } {
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity
  const grow = (x: number, z: number): void => {
    x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z)
  }
  const at = (p: RoutePose): void => {
    const L = leftOf(p.h)
    grow(p.x + L[0] * side, p.z + L[1] * side)
    grow(p.x - L[0] * side, p.z - L[1] * side)
  }
  for (const pc of pieces) {
    // a turn is sampled every 4 degrees; the chord sag at that step is under 0.1 % of the radius
    const n = pc.arc ? Math.max(2, Math.ceil(pc.th / (4 * DEG))) : 1
    for (let k = 0; k <= n; k++) at(routePieceAt(pc, (k * pc.len) / n))
  }
  const start = pieces.length ? routePieceAt(pieces[0]!, 0) : { x: 0, z: 0, h: 0 }
  const end = routeEndPose(pieces)
  at({ x: start.x - Math.cos(start.h) * endPad, z: start.z + Math.sin(start.h) * endPad, h: start.h })
  at({ x: end.x + Math.cos(end.h) * endPad, z: end.z - Math.sin(end.h) * endPad, h: end.h })
  return { x0, x1, z0, z1 }
}
