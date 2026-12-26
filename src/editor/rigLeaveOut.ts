// Leaving pieces of an imported model out of a part: collision shapes, a sample product, anything the file has that
// the part should not draw. A piece is a named GLB node with everything under it, and leaving it out lists it in the
// `hideNodes` of the links that would draw it, so the file is not edited and the piece can be put back.

import { drawnElsewhere, drawnNodes, glbNodeIndex, glbNodeSet, meshLinkBox, type Box3Like } from '../core/glbBox'
import { fitRigToModel, MODEL_COLLIDER } from '../core/parts/modelFit'
import type { RigLink, RigShape } from '../core/parts/partPackage'
import { isWholeSceneMesh, keptNodes } from './rigSplit'
import type { RigGeometry } from './rigTree'

type MeshShape = Extract<RigShape, { kind: 'mesh' }>
type GlbJson = Parameters<typeof drawnNodes>[0]

export interface LeaveOutChoices {
  /** the pieces that can be left out, in the file's order */
  pieces: string[]
  /** the pieces left out now, as they were picked */
  leftOut: string[]
  /** the pieces left out now and every named node under them */
  gone: Set<string>
}

/** The links that draw `asset` as authored, whole or one piece of it. A `node` ref places one mesh on its own. */
const carves = (l: RigLink, asset: string): l is RigLink & { shape: MeshShape } => l.shape.kind === 'mesh' && l.shape.asset === asset && l.shape.node === undefined

/** `roots` and the nodes under them, stopping at those in `stop`. */
function withDescendants(nodes: ReturnType<typeof drawnNodes>, roots: Iterable<number>, stop?: ReadonlySet<number>): Set<number> {
  const out = new Set<number>()
  const add = (i: number): void => {
    if (out.has(i) || !nodes[i]) return
    out.add(i)
    for (const c of nodes[i].children ?? []) if (!stop?.has(c)) add(c)
  }
  for (const i of roots) add(i)
  return out
}

/** What of `asset`'s model can be left out, and what is. */
export function leaveOutChoices(json: GlbJson, geometry: RigGeometry, asset: string): LeaveOutChoices {
  const nodes = drawnNodes(json)
  const kept = keptNodes(geometry, asset)
  // an older part lists its split-off pieces in hideNodes too: those are drawn, by their own links
  const leftOut = [...new Set(geometry.links.flatMap((l) => (carves(l, asset) ? (l.shape.hideNodes ?? []) : [])))].filter((n) => !kept.has(n))
  const keptRows = glbNodeSet(nodes, [...kept])
  const goneRows = withDescendants(nodes, glbNodeSet(nodes, leftOut), keptRows)
  const meshes = (rows: Iterable<number>): number => [...rows].filter((i) => nodes[i].mesh != null && !goneRows.has(i)).length
  const scene: number[] = json.scenes?.[json.scene ?? 0]?.nodes ?? []
  const all = withDescendants(nodes, scene)
  // a piece that is all the model still draws is not offered; one inside a split-off piece is that piece's
  const own = withDescendants(nodes, scene, keptRows)
  const total = meshes(own)
  const pieces = new Set<string>()
  for (const i of all) {
    const name = nodes[i].name
    if (typeof name !== 'string' || !name || goneRows.has(i) || kept.has(name)) continue
    const count = meshes(withDescendants(nodes, [i], keptRows))
    if (count > 0 && !(own.has(i) && count === total)) pieces.add(name)
  }
  const gone = new Set<string>()
  for (const i of goneRows) if (typeof nodes[i].name === 'string' && nodes[i].name) gone.add(nodes[i].name)
  return { pieces: [...pieces], leftOut, gone }
}

/** The box `link` draws in its own frame, or null when it draws nothing. */
function boxOf(json: GlbJson, geometry: RigGeometry, link: RigLink): Box3Like | null {
  return link.shape.kind === 'mesh' ? meshLinkBox(json, { ...link.shape, drawnElsewhere: drawnElsewhere(geometry.links, link) }) : null
}

/** The numbers an import's fit sets: where the model stands, its collider and the part's bounds. */
function fitNumbers(geometry: RigGeometry, linkName: string): number[] {
  const collider = geometry.links.find((l) => l.name === MODEL_COLLIDER)
  const b = geometry.bounds
  return [
    ...(geometry.links.find((l) => l.name === linkName)?.offset ?? []),
    ...(collider?.shape.kind === 'box' ? collider.shape.size : []),
    ...(collider?.offset ?? []),
    b?.length ?? NaN, b?.width ?? NaN, b?.top ?? NaN, b?.bottom ?? 0, b?.centerX ?? 0, b?.centerZ ?? 0,
  ]
}

/** `after`, fitted to what its model now draws when `before` still had the size its import gave it. A size the author
 *  has changed is theirs. */
function refitted(json: GlbJson, before: RigGeometry, after: RigGeometry, asset: string): RigGeometry {
  const model = before.links.find((l) => carves(l, asset) && isWholeSceneMesh(l.shape))
  const was = model && boxOf(json, before, model)
  const fit = was && fitRigToModel(before, model.name, was)
  if (!fit) return after
  const [now, expected] = [fitNumbers(before, model.name), fitNumbers(fit, model.name)]
  if (now.length !== expected.length || !now.every((v, i) => Math.abs(v - expected[i]!) < 1e-6)) return after
  const box = boxOf(json, after, after.links.find((l) => l.name === model.name)!)
  return (box && fitRigToModel(after, model.name, box)) ?? after
}

function withHidden(link: RigLink & { shape: MeshShape }, hideNodes: string[]): RigLink {
  const shape: MeshShape = { ...link.shape, hideNodes }
  if (hideNodes.length === 0) delete shape.hideNodes
  return { ...link, shape }
}

/** Leave `names` out of every link that draws them. Null when nothing of the model would be left. */
export function leaveOutPieces(json: GlbJson, geometry: RigGeometry, asset: string, names: readonly string[]): RigGeometry | null {
  const nodes = drawnNodes(json)
  const links = geometry.links.map((l): RigLink => {
    if (!carves(l, asset)) return l
    const own = l.shape.hideNodes ?? []
    let add = names.filter((n) => !own.includes(n))
    if (l.shape.keepNode !== undefined) {
      // a split-off piece leaves out only what is inside it: a node around it would take the piece along
      const top = glbNodeIndex(nodes, l.shape.keepNode)
      const inside = withDescendants(nodes, [top])
      inside.delete(top)
      add = add.filter((n) => inside.has(glbNodeIndex(nodes, n)))
    }
    return add.length === 0 ? l : withHidden(l, [...own, ...add])
  })
  const after = { ...geometry, links }
  if (!links.some((l) => carves(l, asset) && boxOf(json, after, l))) return null
  return refitted(json, geometry, after, asset)
}

/** Draw `names` again wherever they were left out. */
export function putBackPieces(json: GlbJson, geometry: RigGeometry, asset: string, names: readonly string[]): RigGeometry {
  const links = geometry.links.map((l): RigLink =>
    carves(l, asset) && l.shape.hideNodes?.some((n) => names.includes(n)) ? withHidden(l, l.shape.hideNodes.filter((n) => !names.includes(n))) : l,
  )
  return refitted(json, geometry, { ...geometry, links }, asset)
}
