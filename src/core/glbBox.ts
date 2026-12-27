// Read a GLB's geometry extents without a renderer: the container's JSON chunk, each POSITION accessor's min/max,
// and the node tree's TRS. Used by the CLIs (scripts/lib/glb.mjs re-exports it for measure-glb.mjs and
// check-part.mjs) and by the import_model agent tool, which places a mesh link's box the way the host places the
// mesh, so "the model is where the part says it is" can be checked headless. Accessor min/max survive Draco, so a
// compressed GLB measures too. No imports: the CLIs load this file with node's own type stripping.

/* eslint-disable @typescript-eslint/no-explicit-any -- glTF JSON, read as the spec lays it out */
type GltfJson = any
/* eslint-enable @typescript-eslint/no-explicit-any */

export type Vec3 = [number, number, number]
export interface Box3Like {
  min: number[]
  max: number[]
}

/** The glTF JSON of a GLB container. Throws on bytes that are not a GLB. */
export function parseGlb(buf: Uint8Array): { json: GltfJson } {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  if (dv.getUint32(0, true) !== 0x46546c67) throw new Error('not a glb')
  let off = 12
  let json: GltfJson = null
  while (off < buf.byteLength) {
    const len = dv.getUint32(off, true)
    const type = dv.getUint32(off + 4, true)
    const start = off + 8
    if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(buf.subarray(start, start + len)))
    off = start + len + ((4 - (len % 4)) % 4)
  }
  return { json }
}

// 4x4 column-major matrix helpers
export function ident(): number[] {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
}
export function mul(a: readonly number[], b: readonly number[]): number[] {
  // Evaluate one column at a time. Live cargo and rig links apply thousands of these per frame.
  const o = ident()
  for (let i = 0; i < 16; i += 4) {
    const x = b[i]!, y = b[i + 1]!, z = b[i + 2]!, w = b[i + 3]!
    o[i] = a[0]! * x + a[4]! * y + a[8]! * z + a[12]! * w
    o[i + 1] = a[1]! * x + a[5]! * y + a[9]! * z + a[13]! * w
    o[i + 2] = a[2]! * x + a[6]! * y + a[10]! * z + a[14]! * w
    o[i + 3] = a[3]! * x + a[7]! * y + a[11]! * z + a[15]! * w
  }
  return o
}
const origin = [0, 0, 0], noRotation = [0, 0, 0, 1], unscaled = [1, 1, 1]
export function fromTRS(t?: readonly number[], r?: readonly number[], s?: readonly number[]): number[] {
  t ??= origin
  r ??= noRotation
  s ??= unscaled
  const x = r[0]!, y = r[1]!, z = r[2]!, w = r[3]!
  const sx = s[0]!, sy = s[1]!, sz = s[2]!
  const x2 = x + x, y2 = y + y, z2 = z + z
  const xx = x * x2, xy = x * y2, xz = x * z2
  const yy = y * y2, yz = y * z2, zz = z * z2
  const wx = w * x2, wy = w * y2, wz = w * z2
  return [
    (1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
    (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
    (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
    t[0]!, t[1]!, t[2]!, 1,
  ]
}
export function nodeMatrix(n: GltfJson): number[] {
  return n.matrix ? n.matrix.slice() : fromTRS(n.translation, n.rotation, n.scale)
}
export function apply(m: readonly number[], p: readonly number[]): Vec3 {
  return [m[0]! * p[0]! + m[4]! * p[1]! + m[8]! * p[2]! + m[12]!, m[1]! * p[0]! + m[5]! * p[1]! + m[9]! * p[2]! + m[13]!, m[2]! * p[0]! + m[6]! * p[1]! + m[10]! * p[2]! + m[14]!]
}

/** The nodes KHR_node_visibility marks not visible, with everything under them. */
export function invisibleNodes(nodes: readonly GltfJson[]): Set<number> {
  const out = new Set<number>()
  const add = (i: number): void => {
    if (out.has(i) || !nodes[i]) return
    out.add(i)
    for (const c of nodes[i].children ?? []) add(c)
  }
  nodes.forEach((n, i) => {
    if (n?.extensions?.KHR_node_visibility?.visible === false) add(i)
  })
  return out
}

/** A file's nodes as they are drawn: one that is not visible keeps its place in the tree and loses its mesh. */
export function drawnNodes(json: GltfJson): GltfJson[] {
  const nodes: GltfJson[] = json.nodes ?? []
  const invisible = invisibleNodes(nodes)
  return invisible.size === 0 ? nodes : nodes.map((n, i) => (invisible.has(i) ? { ...n, mesh: undefined } : n))
}

export const emptyBox = (): Box3Like => ({ min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] })
export const isEmpty = (b: Box3Like): boolean => !(b.min[0]! <= b.max[0]!)
export function growBox(box: Box3Like, p: readonly number[]): void {
  for (let k = 0; k < 3; k++) {
    box.min[k] = Math.min(box.min[k]!, p[k]!)
    box.max[k] = Math.max(box.max[k]!, p[k]!)
  }
}

/** A normalized integer accessor stands for value / this, by component type. */
const NORMALIZED_MAX: Readonly<Record<number, number>> = { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535 }

/**
 * One primitive's POSITION bounds in the mesh's own units, or null when the file gives none. A compressor such as
 * glTF-Transform stores positions as normalized integers, and glTF writes their min and max as those raw integers.
 */
export function positionBounds(json: GltfJson, prim: GltfJson): Box3Like | null {
  const a = json.accessors?.[prim.attributes?.POSITION]
  if (!a?.min || !a?.max) return null
  const full = a.normalized ? NORMALIZED_MAX[a.componentType] : undefined
  if (full === undefined) return { min: a.min, max: a.max }
  const scaled = (v: number): number => Math.max(-1, v / full)
  return { min: a.min.map(scaled), max: a.max.map(scaled) }
}

/** The local-AABB corners of one mesh's primitives, transformed by `m`, grown into `box`. */
function growMesh(json: GltfJson, meshIndex: number, m: readonly number[], box: Box3Like): void {
  for (const prim of json.meshes?.[meshIndex]?.primitives ?? []) {
    const a = positionBounds(json, prim)
    if (!a) continue
    for (let i = 0; i < 8; i++) growBox(box, apply(m, [i & 1 ? a.max[0]! : a.min[0]!, i & 2 ? a.max[1]! : a.min[1]!, i & 4 ? a.max[2]! : a.min[2]!]))
  }
}

/** The fields of a mesh link's shape that decide which part of the GLB it draws, and at what size. */
export interface MeshShapeLike {
  node?: string
  hideNodes?: readonly string[]
  keepNode?: string
  fitHeight?: number
  scale?: number
  /** nodes other links of the same asset draw (drawnElsewhere), left out of what this one draws */
  drawnElsewhere?: readonly string[]
}

/** A rig link as far as carving goes: its shape's asset and which of its nodes it draws. */
// Older manifests can refer to punctuation-free, numbered node names. Literal file names take priority.
export function glbNodeIndex(nodes: readonly { name?: string }[], name: string): number {
  const literal = nodes.findIndex(n => n.name === name)
  if (literal >= 0) return literal
  const seen = new Map<string, number>()
  return nodes.findIndex(n => {
    if (!n.name) return false
    const alias = n.name.replace(/\s/g, '_').replace(/[[\].:/]/g, '')
    const count = seen.get(alias) ?? 0
    seen.set(alias, count + 1)
    return (count ? alias + '_' + count : alias) === name
  })
}

export function glbNodeSet(nodes: readonly { name?: string }[], names: readonly string[] = []): Set<number> {
  const indices = new Set<number>()
  for (const name of names) {
    const i = glbNodeIndex(nodes, name)
    if (i < 0) continue
    indices.add(i)
    if (nodes[i]!.name === name) {
      for (let j = i + 1; j < nodes.length; j++) if (nodes[j]!.name === name) indices.add(j)
    }
  }
  return indices
}

interface CarvingLink {
  shape: { kind: string; asset?: string; node?: string; keepNode?: string }
}

/**
 * The GLB nodes other mesh links draw out of the asset `link` draws. Each node is drawn by one link, the nearest
 * that names it, so `link` leaves these out of whatever it draws: a whole-scene link leaves out every piece split
 * from it (`keepNode`), a piece leaves out a piece split from inside it, and a `node` ref leaves out the nodes
 * under its own that other links name as their `node`. Undefined when there are none.
 */
export function drawnElsewhere(links: readonly CarvingLink[], link: CarvingLink): string[] | undefined {
  const s = link.shape
  if (s.kind !== 'mesh') return undefined
  const out: string[] = []
  for (const l of links) {
    const o = l.shape
    if (l === link || o.kind !== 'mesh' || o.asset !== s.asset) continue
    // a `node` ref and a whole-scene ref carve apart: each kind leaves out what its own kind names
    const named = s.node !== undefined ? o.node : o.node === undefined ? o.keepNode : undefined
    if (named === undefined || named === (s.node ?? s.keepNode)) continue
    if (!out.includes(named)) out.push(named)
  }
  return out.length > 0 ? out : undefined
}

/**
 * The nodes with a mesh that a `node` ref draws besides its own: those under it that neither another link names
 * nor `hideNodes` takes out. A model's collider cubes parented to a moving node are the usual case.
 */
export function nodeRefExtras(json: GltfJson, shape: MeshShapeLike): string[] {
  const nodes = drawnNodes(json)
  const root = shape.node !== undefined ? nodes[glbNodeIndex(nodes, shape.node)] : undefined
  if (shape.node === undefined || !root) return []
  const skip = glbNodeSet(nodes, [...(shape.hideNodes ?? []), ...(shape.drawnElsewhere ?? [])])
  const out: string[] = []
  const visit = (i: number): void => {
    const n = nodes[i]
    if (skip.has(i)) return
    if (n.mesh != null) out.push(typeof n.name === 'string' && n.name !== '' ? n.name : `node ${i}`)
    for (const c of n.children ?? []) visit(c)
  }
  for (const c of root.children ?? []) visit(c)
  return out
}

/**
 * The names of the nodes a mesh link holds once carved, as the host builds it: under a `node` ref that node and
 * those below it, in a whole-scene ref the kept tree, less what `hideNodes` and other links take out.
 */
export function meshLinkNodeNames(json: GltfJson, shape: MeshShapeLike): Set<string> {
  const nodes: GltfJson[] = json.nodes ?? []
  const out = new Set<string>()
  const hide = glbNodeSet(nodes, shape.hideNodes)
  const elsewhere = glbNodeSet(nodes, shape.drawnElsewhere)
  const key = shape.node ?? shape.keepNode
  const top = key === undefined ? undefined : glbNodeIndex(nodes, key)
  const visit = (i: number, kept: boolean): void => {
    const n = nodes[i]
    const here = kept || i === top
    if (i !== top && (hide.has(i) || (here && elsewhere.has(i)))) return
    if (here && typeof n.name === 'string' && n.name !== '') out.add(n.name)
    for (const c of n.children ?? []) visit(c, here)
  }
  if (shape.node !== undefined) {
    const root = glbNodeIndex(nodes, shape.node)
    if (root >= 0) visit(root, true)
  } else {
    for (const r of json.scenes?.[json.scene ?? 0]?.nodes ?? []) visit(r, top === undefined)
  }
  return out
}

/**
 * The nodes a whole-scene link draws that `node` links of the same asset also draw. A whole-scene link leaves out
 * what other whole-scene links keep, never what a `node` link names, so such a node is drawn twice: once where the
 * model has it and once on the link that names it. `named` is the nodes those links name.
 */
export function wholeSceneDoubles(json: GltfJson, shape: MeshShapeLike, named: readonly string[]): string[] {
  if (shape.node !== undefined || named.length === 0) return []
  const nodes = drawnNodes(json)
  const hide = glbNodeSet(nodes, shape.hideNodes)
  const elsewhere = glbNodeSet(nodes, shape.drawnElsewhere)
  const keep = shape.keepNode === undefined ? -1 : glbNodeIndex(nodes, shape.keepNode)
  const want = new Set(named)
  const out: string[] = []
  const hasMesh = (i: number): boolean => nodes[i].mesh != null || (nodes[i].children ?? []).some(hasMesh)
  const visit = (i: number, keptAbove: boolean): void => {
    const n = nodes[i]
    const kept = keptAbove || i === keep
    if (hide.has(i) || (kept && i !== keep && elsewhere.has(i))) return
    if (kept && want.has(n.name) && hasMesh(i)) {
      if (!out.includes(n.name)) out.push(n.name)
      return
    }
    for (const c of n.children ?? []) visit(c, kept)
  }
  for (const r of json.scenes?.[json.scene ?? 0]?.nodes ?? []) visit(r, shape.keepNode === undefined)
  return out
}

/**
 * The box a mesh link's GLB occupies in the LINK's frame, mirroring how the host builds it:
 * - `node`: that node and the nodes under it, in its MESH-LOCAL frame (its transform reset), less the subtrees
 *   `hideNodes` drops and those other links name (`drawnElsewhere`);
 * - whole scene: the full tree, normalised by `fitHeight` (scale to height, XZ-centred, underside on y=0) using
 *   the FULL scene's box, then carved - `hideNodes` drops subtrees, `keepNode` keeps one subtree, and
 *   `drawnElsewhere` drops the subtrees other links keep from inside it;
 * - a node KHR_node_visibility hides is left out of both boxes, with the nodes under it;
 * - `scale` multiplies the result. (`sizeParams` node stretching is not applied: default params give ~1.)
 */
export function meshLinkBox(json: GltfJson, shape: MeshShapeLike): Box3Like | null {
  const box = emptyBox()
  const nodes = drawnNodes(json)
  if (shape.node !== undefined) {
    const root = nodes[glbNodeIndex(nodes, shape.node)]
    const skip = glbNodeSet(nodes, [...(shape.hideNodes ?? []), ...(shape.drawnElsewhere ?? [])])
    const under = (i: number, parent: readonly number[]): void => {
      const n = nodes[i]
      if (skip.has(i)) return
      const world = mul(parent, nodeMatrix(n))
      if (n.mesh != null) growMesh(json, n.mesh, world, box)
      for (const c of n.children ?? []) under(c, world)
    }
    if (root?.mesh != null) growMesh(json, root.mesh, ident(), box)
    for (const c of root?.children ?? []) under(c, ident())
  } else {
    const hide = glbNodeSet(nodes, shape.hideNodes)
    const elsewhere = glbNodeSet(nodes, shape.drawnElsewhere)
    const keep = shape.keepNode === undefined ? -1 : glbNodeIndex(nodes, shape.keepNode)
    const scene = json.scenes?.[json.scene ?? 0]
    const full = emptyBox()
    const carved = emptyBox()
    // `kept`: inside the keepNode subtree (always true without a keepNode)
    const visit = (i: number, parent: readonly number[], keptAbove: boolean): void => {
      const n = nodes[i]
      const world = mul(parent, nodeMatrix(n))
      const kept = keptAbove || i === keep
      const hidden = hide.has(i) || (kept && i !== keep && elsewhere.has(i))
      if (n.mesh != null) {
        growMesh(json, n.mesh, world, full)
        if (kept && !hidden) growMesh(json, n.mesh, world, carved)
      }
      // a hidden node drops its WHOLE subtree from the carve, but the fit still measures it
      for (const c of n.children ?? []) {
        if (hidden) visitFullOnly(c, world)
        else visit(c, world, kept)
      }
    }
    const visitFullOnly = (i: number, parent: readonly number[]): void => {
      const n = nodes[i]
      const world = mul(parent, nodeMatrix(n))
      if (n.mesh != null) growMesh(json, n.mesh, world, full)
      for (const c of n.children ?? []) visitFullOnly(c, world)
    }
    for (const r of scene?.nodes ?? []) visit(r, ident(), shape.keepNode === undefined)
    if (isEmpty(carved)) return null
    let s = 1
    let t = [0, 0, 0]
    if (typeof shape.fitHeight === 'number' && full.max[1]! > full.min[1]!) {
      s = shape.fitHeight / (full.max[1]! - full.min[1]!)
      t = [-((full.min[0]! + full.max[0]!) / 2) * s, -full.min[1]! * s, -((full.min[2]! + full.max[2]!) / 2) * s]
    }
    for (let k = 0; k < 3; k++) {
      box.min[k] = carved.min[k]! * s + t[k]!
      box.max[k] = carved.max[k]! * s + t[k]!
    }
  }
  if (isEmpty(box)) return null
  const u = typeof shape.scale === 'number' ? shape.scale : 1
  return { min: box.min.map((v) => v * u), max: box.max.map((v) => v * u) }
}
