// Measure GLBs: the intrinsic world-space bounding box of each GLB in a folder (default public/models), or,
// given ONE .glb, its node tree (`npm run inspect-glb -- <file.glb>`) - what rigging an imported model needs.
// Parses the GLB container, reads POSITION accessor min/max per mesh primitive,
// walks the node tree applying TRS, and unions transformed corners into an AABB.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { apply, ident, invisibleNodes, mul, nodeMatrix, parseGlb } from './lib/glb.mjs'

function measure(file) {
  const buf = readFileSync(file)
  const { json } = parseGlb(buf)
  const min = [Infinity,Infinity,Infinity], max = [-Infinity,-Infinity,-Infinity]
  const meshes = json.meshes ?? []
  const accessors = json.accessors ?? []

  const visit = (nodeIdx, parent) => {
    const n = json.nodes[nodeIdx]
    const world = mul(parent, nodeMatrix(n))
    if (n.mesh != null) {
      for (const prim of meshes[n.mesh].primitives) {
        const a = accessors[prim.attributes.POSITION]
        if (!a?.min || !a?.max) continue
        // 8 corners of the local AABB, transformed
        for (let i = 0; i < 8; i++) {
          const c = [
            (i & 1) ? a.max[0] : a.min[0],
            (i & 2) ? a.max[1] : a.min[1],
            (i & 4) ? a.max[2] : a.min[2],
          ]
          const w = apply(world, c)
          for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], w[k]); max[k] = Math.max(max[k], w[k]) }
        }
      }
    }
    for (const child of n.children ?? []) visit(child, world)
  }

  const scene = json.scenes?.[json.scene ?? 0]
  for (const root of scene?.nodes ?? []) visit(root, ident())
  return { size: [max[0]-min[0], max[1]-min[1], max[2]-min[2]], min, max }
}

// Per-node detail for ONE model - what rigging an imported GLB needs: each node's name (the handle
// `node` / `hideNodes` / `keepNode` take), its LOCAL transform (what a `node` ref RESETS, so the rig must
// transcribe it), its materials (the keys a `materials` remap / `lamp` names), the world AABB of its whole subtree
// (where a moving piece sits, and so where its joint + collider go), and its `extras`: the custom data an exporter
// keeps on a node, where a sim-ready model may say what the node is (a collider, a sensor, a joint and its limits).
function nodesOf(file) {
  const { json } = parseGlb(readFileSync(file))
  const meshes = json.meshes ?? []
  const accessors = json.accessors ?? []
  const materials = json.materials ?? []
  const nodes = []
  const invisible = invisibleNodes(json.nodes ?? [])
  const visit = (nodeIdx, parent, parentWorld, depth) => {
    const n = json.nodes[nodeIdx]
    const world = mul(parentWorld, nodeMatrix(n))
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity]
    const grow = (lo, hi) => { for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], lo[k]); max[k] = Math.max(max[k], hi[k]) } }
    const mats = new Set()
    if (n.mesh != null) {
      for (const prim of meshes[n.mesh].primitives) {
        if (prim.material != null) mats.add(materials[prim.material]?.name ?? `#${prim.material}`)
        const a = accessors[prim.attributes.POSITION]
        if (!a?.min || !a?.max) continue
        for (let i = 0; i < 8; i++) {
          const w = apply(world, [(i & 1) ? a.max[0] : a.min[0], (i & 2) ? a.max[1] : a.min[1], (i & 4) ? a.max[2] : a.min[2]])
          grow(w, w)
        }
      }
    }
    const node = {
      index: nodeIdx,
      name: n.name ?? null,
      parent,
      depth,
      mesh: n.mesh != null,
      ...(invisible.has(nodeIdx) ? { visible: false } : {}),
      local: n.matrix ? { matrix: n.matrix } : { ...(n.translation ? { translation: n.translation } : {}), ...(n.rotation ? { rotation: n.rotation } : {}), ...(n.scale ? { scale: n.scale } : {}) },
      // column-major, as glTF writes a matrix; the position is its last column
      world: [...world],
      position: apply(world, [0, 0, 0]),
      bounds: null,
      materials: [...mats],
      ...(n.extras !== undefined ? { extras: n.extras } : {}),
    }
    nodes.push(node)
    for (const child of n.children ?? []) { const b = visit(child, nodeIdx, world, depth + 1); if (b) grow(b.min, b.max) }
    if (min[0] <= max[0]) node.bounds = { min, max }
    return node.bounds
  }
  const scene = json.scenes?.[json.scene ?? 0]
  for (const root of scene?.nodes ?? []) visit(root, null, ident(), 0)
  const draco = (json.extensionsUsed ?? []).includes('KHR_draco_mesh_compression')
  return { draco, extras: { ...(json.asset?.extras !== undefined ? { asset: json.asset.extras } : {}), ...(scene?.extras !== undefined ? { scene: scene.extras } : {}) }, nodes }
}

// a node's extras on one line in the tree; --json prints them whole
const EXTRAS_SHOWN = 240
function inspect(file) {
  const { draco, extras, nodes } = nodesOf(file)
  const f = (a) => `[${a.map((v) => +v.toFixed(3)).join(', ')}]`
  const cut = (v) => { const t = JSON.stringify(v); return t.length > EXTRAS_SHOWN ? `${t.slice(0, EXTRAS_SHOWN)}... (--json for all)` : t }
  const lines = nodes.map((n) => {
    const pad = '  '.repeat(n.depth)
    const l = n.local
    const trs = l.matrix ? 'matrix' : [l.translation && `t${f(l.translation)}`, l.rotation && `q${f(l.rotation)}`, l.scale && `s${f(l.scale)}`].filter(Boolean).join(' ') || 'identity'
    const box = n.bounds ? `world ${f(n.bounds.min)}..${f(n.bounds.max)} size ${f(n.bounds.max.map((v, k) => v - n.bounds.min[k]))}` : 'no geometry'
    return `${pad}${n.name ?? `(node ${n.index})`}${n.mesh ? ' [mesh]' : ''}${n.visible === false ? ' [not visible]' : ''}  local ${trs}\n${pad}    ${box}${n.materials.length ? `  materials: ${n.materials.join(', ')}` : ''}${n.extras !== undefined ? `\n${pad}    extras ${cut(n.extras)}` : ''}`
  })
  const head = Object.entries(extras).map(([k, v]) => `${k} extras ${cut(v)}`)
  return `${file}${draco ? '  (Draco-compressed - the app decodes it)' : ''}${head.length ? `\n${head.join('\n')}` : ''}\n${lines.join('\n')}`
}

const USAGE = `usage: npm run inspect-glb -- [<folder>]            one line per GLB, its size (default folder public/models)
       npm run inspect-glb -- <file.glb> [--json]   that model's node tree: names, local TRS, world boxes, materials, extras
  --json  the tree as JSON: per node its index, name, parent index, local TRS, world matrix (column-major) and
          position, subtree bounds, materials and extras whole`
const args = process.argv.slice(2)
if (args.includes('--help') || args.includes('-h')) {
  console.log(USAGE)
  process.exit(0)
}
const unknown = args.find((a) => a.startsWith('-') && a !== '--json')
if (unknown) {
  console.error(`✗ unknown option ${unknown}\n${USAGE}`)
  process.exit(2)
}
const paths = args.filter((a) => !a.startsWith('-'))
if (paths.length > 1) {
  console.error(`✗ one file or folder, not ${paths.length}\n${USAGE}`)
  process.exit(2)
}
const target = paths[0] ?? 'public/models'
const asJson = args.includes('--json')
let stat
try {
  stat = statSync(target)
} catch {
  console.error(`✗ no such file or folder: ${target}\n${USAGE}`)
  process.exit(2)
}
const fmt = (a) => a.map((v) => v.toFixed(4)).join(', ')
if (stat.isFile()) {
  const { size, min, max } = measure(target)
  if (asJson) console.log(JSON.stringify({ file: target, size, min, max, ...nodesOf(target) }, null, 2))
  else {
    console.log(inspect(target))
    console.log(`\nwhole model: size=[${fmt(size)}]  min=[${fmt(min)}]  max=[${fmt(max)}]  (metres if the exporter used glTF units; +Y up)`)
  }
} else {
  if (asJson) {
    console.error('✗ --json takes one .glb file')
    process.exit(2)
  }
  for (const f of readdirSync(target).filter((f) => f.endsWith('.glb')).sort()) {
    try {
      const { size, min, max } = measure(join(target, f))
      console.log(`${f.padEnd(26)} size=[${fmt(size)}]  (y-min ${min[1].toFixed(4)}, y-max ${max[1].toFixed(4)})`)
    } catch (e) {
      console.log(`${f.padEnd(26)} ERROR ${e.message}`)
    }
  }
}
