// Share vertices across seams and wind the faces outward so pressure acts on a closed shell.
function parcelMesh() {
  const dims = [6, 4, 4] as const
  const [nx, ny, nz] = dims
  const ids = new Map<number, number>()
  const points: number[] = [], triangles: number[] = []
  function point(i: number, j: number, k: number) {
    const key = (i * (ny + 1) + j) * (nz + 1) + k
    const known = ids.get(key)
    if (known !== undefined) return known
    const x = 2 * i / nx - 1, y = 2 * j / ny - 1, z = 2 * k / nz - 1
    const id = points.length / 3
    points.push(x * (1 - .05 * (y * y + z * z)), y * (1 - .12 * (x * x + z * z)), z * (1 - .08 * (x * x + y * y)))
    ids.set(key, id)
    return id
  }
  for (let axis = 0; axis < 3; axis++) {
    for (const side of [0, dims[axis]!]) {
      const index = (u: number, v: number) => axis === 0 ? point(side, u, v) :
        axis === 1 ? point(v, side, u) : point(u, v, side)
      for (let i = 0; i < dims[(axis + 1) % 3]!; i++) {
        for (let j = 0; j < dims[(axis + 2) % 3]!; j++) {
          const a = index(i, j), b = index(i + 1, j), c = index(i + 1, j + 1), d = index(i, j + 1)
          triangles.push(a, side ? b : d, c, a, c, side ? d : b)
        }
      }
    }
  }
  return { points, triangles: Uint32Array.from(triangles) }
}

// Two sheets that share a rim, in the order of the solver's bag (engine/contact/src/parcel/film.rs).
// It has as many vertices and triangles as the box shell.
export const BAG_CELLS = 8

function bagMesh() {
  const cells = BAG_CELLS
  const points: number[] = [], triangles: number[] = []
  const ids: [number, number][][] = []
  for (let i = 0; i <= cells; i++) {
    ids.push([])
    for (let j = 0; j <= cells; j++) {
      const x = 2 * i / cells - 1, z = 2 * j / cells - 1
      const y = (1 - x ** 4) * (1 - z ** 4)
      const n = points.length / 3
      points.push(x, y, z)
      if (y > 0) points.push(x, -y, z)
      ids[i]!.push([n, y > 0 ? n + 1 : n])
    }
  }
  for (let i = 0; i < cells; i++) {
    for (let j = 0; j < cells; j++) {
      for (const side of [0, 1] as const) {
        const a = ids[i]![j]![side], b = ids[i + 1]![j]![side], c = ids[i + 1]![j + 1]![side], d = ids[i]![j + 1]![side]
        const pair = i < cells / 2 === j < cells / 2 ? [a, d, c, a, c, b] : [a, d, b, b, d, c]
        for (let k = 0; k < 6; k += 3) triangles.push(pair[k]!, pair[k + 1 + side]!, pair[k + 2 - side]!)
      }
    }
  }
  return { points, ids, triangles: Uint32Array.from(triangles) }
}

const bag = bagMesh()
export const BAG_TRIANGLES = bag.triangles
/** The vertices of the upper and lower sheet by row along the length and column across the width. */
export const BAG_SHEETS: readonly (readonly (readonly [number, number])[])[] = bag.ids

/** A lying bag's local rest positions. */
export function bagRestPositions(half: readonly [number, number, number]): Float32Array {
  return Float32Array.from(bag.points, (p, i) => p * half[i % 3]!)
}

const mesh = parcelMesh()
export const PARCEL_VERTICES = mesh.points.length / 3
export const PARCEL_TRIANGLES = mesh.triangles

/** Local rest positions in the same vertex order as each simulated frame. */
export function parcelRestPositions(half: readonly [number, number, number]): Float32Array {
  return Float32Array.from(mesh.points, (p, i) => p * half[i % 3]!)
}
