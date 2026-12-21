// Independent polygon calculation for checking the box face query.
type V3 = readonly [number, number, number]
const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]

/** The gap between two supporting faces along `n` (from face 1 towards face 2), over the part where they overlap seen
 *  along `n`, negative where they overlap. Undefined when either face is
 *  not a polygon, stands edge-on to `n`, or the two do not overlap seen along `n`. */
export function faceGap(n: V3, face1: readonly V3[], face2: readonly V3[]): number | undefined {
  if (face1.length < 3 || face2.length < 3) return undefined
  const len = Math.hypot(n[0], n[1], n[2])
  if (len === 0) return undefined
  const d: V3 = [n[0] / len, n[1] / len, n[2] / len]
  const u0: V3 = Math.abs(d[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]
  const u = norm(cross(d, u0))
  const w = cross(d, u)
  const plane = (face: readonly V3[]): { m: V3; c: number } | undefined => {
    let m: V3 = [0, 0, 0]
    for (let i = 0; i < face.length; i++) {
      const a = face[i]!
      const b = face[(i + 1) % face.length]!
      m = [m[0] + (a[1] - b[1]) * (a[2] + b[2]), m[1] + (a[2] - b[2]) * (a[0] + b[0]), m[2] + (a[0] - b[0]) * (a[1] + b[1])]
    }
    const ml = Math.hypot(m[0], m[1], m[2])
    if (ml === 0 || Math.abs(dot(m, d)) < 1e-4 * ml) return undefined
    return { m, c: dot(m, face[0]!) }
  }
  const p1 = plane(face1)
  const p2 = plane(face2)
  if (p1 === undefined || p2 === undefined) return undefined
  const flat = (face: readonly V3[]): [number, number][] => {
    const pts = face.map((v): [number, number] => [dot(v, u), dot(v, w)])
    let area = 0
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i]!
      const b = pts[(i + 1) % pts.length]!
      area += a[0] * b[1] - b[0] * a[1]
    }
    return area < 0 ? pts.reverse() : pts
  }
  const overlap = clip(flat(face2), flat(face1))
  if (overlap.length === 0) return undefined
  // where the line through (x, y) along d meets a face's plane, as a distance along d
  const along = (p: { m: V3; c: number }, x: number, y: number): number => (p.c - x * dot(p.m, u) - y * dot(p.m, w)) / dot(p.m, d)
  let gap = Infinity
  for (const [x, y] of overlap) gap = Math.min(gap, along(p2, x, y) - along(p1, x, y))
  return gap
}

function norm(a: V3): V3 {
  const l = Math.hypot(a[0], a[1], a[2])
  return [a[0] / l, a[1] / l, a[2] / l]
}

/** `subject` clipped to the convex, anticlockwise polygon `clipper` (Sutherland-Hodgman) */
function clip(subject: [number, number][], clipper: readonly [number, number][]): [number, number][] {
  let out = subject
  for (let i = 0; i < clipper.length && out.length > 0; i++) {
    const a = clipper[i]!
    const b = clipper[(i + 1) % clipper.length]!
    const side = (p: readonly [number, number]): number => (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])
    const input = out
    out = []
    for (let j = 0; j < input.length; j++) {
      const p = input[j]!
      const q = input[(j + 1) % input.length]!
      const sp = side(p)
      const sq = side(q)
      if (sp >= 0) out.push(p)
      if ((sp >= 0) !== (sq >= 0)) {
        const t = sp / (sp - sq)
        out.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t])
      }
    }
  }
  return out
}
