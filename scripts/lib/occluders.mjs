// Double-sided visibility queries for the static lightmap bake. Triangles
// and nodes stay contiguous. A miss skips a whole branch without a stack.
const STRIDE = 9

export function occluders(coordinates) {
  if (!coordinates.length) return null
  const input = Float32Array.from(coordinates)
  const faces = Array.from({ length: input.length / 9 }, (_, index) => {
    const i = index * 9
    const lo = [], hi = []
    for (let d = 0; d < 3; d++) {
      const a = input[i + d], b = input[i + 3 + d], c = input[i + 6 + d]
      lo.push(Math.min(a, b, c))
      hi.push(Math.max(a, b, c))
    }
    return { i, lo, hi }
  })
  const triangles = new Float32Array(input.length)
  let used = 0
  const layout = []
  function split(list) {
    const at = layout.length
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]
    for (const t of list) {
      for (let i = 0; i < 3; i++) {
        lo[i] = Math.min(lo[i], t.lo[i])
        hi[i] = Math.max(hi[i], t.hi[i])
      }
    }
    // Keep a parallel ray on a face inside its slab.
    layout.push(...lo.map(v => v - 1e-10), ...hi.map(v => v + 1e-10), 0, used, used)
    if (list.length <= 6) {
      for (const { i } of list) {
        triangles.set(input.subarray(i, i + 9), used)
        used += 9
      }
      layout[at + 8] = used
    } else {
      const size = hi.map((v, i) => v - lo[i])
      const axis = size.indexOf(Math.max(...size))
      const center = (t) => t.lo[axis] + t.hi[axis]
      const plane = lo[axis] + hi[axis]
      const left = [], right = []
      for (const t of list) (center(t) < plane ? left : right).push(t)
      if (Math.min(left.length, right.length) * 8 < list.length) {
        list.sort((a, b) => center(a) - center(b))
        const mid = list.length >> 1
        split(list.slice(0, mid))
        split(list.slice(mid))
      } else {
        split(left)
        split(right)
      }
    }
    layout[at + 6] = layout.length
  }
  split(faces)
  const nodes = Float64Array.from(layout)

  return function blocked(p, direction, limit = Infinity) {
    const x = p[0], y = p[1], z = p[2]
    const dx = direction[0], dy = direction[1], dz = direction[2]
    // Finite reciprocals keep a parallel ray on a slab from producing 0 * Infinity.
    const ix = dx === 0 ? 1e100 : 1 / dx
    const iy = dy === 0 ? 1e100 : 1 / dy
    const iz = dz === 0 ? 1e100 : 1 / dz
    // Project triangles along this ray. Shared edges get the same
    // signed area in either triangle, including a point on the plane.
    const absZ = Math.abs(dz)
    const w = Math.abs(dx) >= Math.max(Math.abs(dy), absZ) ? 0 : Math.abs(dy) >= absZ ? 1 : 2
    const u = (w + (direction[w] >= 0 ? 1 : 2)) % 3
    const v = 3 - u - w
    const su = direction[u] / direction[w], sv = direction[v] / direction[w], sw = 1 / direction[w]
    const pu = p[u], pv = p[v], pw = p[w]
    for (let node = 0; node < nodes.length;) {
      const ax = (nodes[node] - x) * ix, bx = (nodes[node + 3] - x) * ix
      const ay = (nodes[node + 1] - y) * iy, by = (nodes[node + 4] - y) * iy
      const az = (nodes[node + 2] - z) * iz, bz = (nodes[node + 5] - z) * iz
      const near = Math.max(0, Math.min(ax, bx), Math.min(ay, by), Math.min(az, bz))
      const far = Math.min(limit, Math.max(ax, bx), Math.max(ay, by), Math.max(az, bz))
      if (near > far) {
        node = nodes[node + 6]
        continue
      }
      const end = nodes[node + 8]
      for (let i = nodes[node + 7]; i < end; i += 9) {
        const a = triangles[i + w] - pw
        const b = triangles[i + 3 + w] - pw
        const c = triangles[i + 6 + w] - pw
        const au = triangles[i + u] - pu - su * a, av = triangles[i + v] - pv - sv * a
        const bu = triangles[i + 3 + u] - pu - su * b, bv = triangles[i + 3 + v] - pv - sv * b
        const cu = triangles[i + 6 + u] - pu - su * c, cv = triangles[i + 6 + v] - pv - sv * c
        const wa = cu * bv - cv * bu, wb = au * cv - av * cu, wc = bu * av - bv * au
        if (Math.min(wa, wb, wc) < 0 && Math.max(wa, wb, wc) > 0) continue
        const area = wa + wb + wc
        if (!area) continue
        const t = sw * (wa * a + wb * b + wc * c) / area
        if (t >= 0 && t <= limit) return true
      }
      node += STRIDE
    }
    return false
  }
}
