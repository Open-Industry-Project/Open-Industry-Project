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

const mesh = parcelMesh()
export const PARCEL_VERTICES = mesh.points.length / 3
export const PARCEL_TRIANGLES = mesh.triangles

/** Local rest positions in the same vertex order as each simulated frame. */
export function parcelRestPositions(half: readonly [number, number, number]): Float32Array {
  return Float32Array.from(mesh.points, (p, i) => p * half[i % 3]!)
}
