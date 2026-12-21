// Import a URDF robot (a .urdf file and the folder holding its meshes) as a new part: a rig link per URDF link, a
// joint per moving URDF joint, and one GLB holding every link's geometry in that link's frame.
//
// core/urdf.ts reads the file and core/urdfRig.ts builds the rig. This file loads the meshes the links name (STL,
// COLLADA .dae and OBJ) and the URDF primitives (box,
// cylinder, sphere), and writes them with core/urdfGlb.ts.
//
// Collision: each `<collision>` becomes a hidden box or cylinder link (core/urdfRig.ts). A collision mesh is loaded
// here only to measure it: it collides as the box that bounds it in its own frame.
//
// Colours: a COLLADA mesh's own materials are kept, and so are an OBJ's from the .mtl file it names. A material
// painted with an image keeps the image (shrunk to TEXTURE_MAX_SIZE, encoded once however many meshes use it) and the
// mesh its texture coordinates, through the welding and simplifying below. An STL file has no colours, so it and the
// primitives take the URDF material's colour, or a neutral grey when the visual names none. URDF colours are sRGB.

import { corners, fromTRS, ident, mul } from '../core/geometry/affine'
import { bakeMesh } from '../core/geometry/importMesh'
import { weld, type RawMesh } from '../core/geometry/weld'
import { primitiveGeometry, readMtl, readObj, readStl, srgbColor, type FileMesh, type RobotSurface } from '../core/geometry/robotMeshes'
import { parseSrdf, parseUrdf, parseUrdfRoot, resolveMeshPath, rpyToQuat, srdfHome, type SrdfPose, type UrdfCollision, type UrdfRobot, type UrdfVisual } from '../core/urdf'
import { expandXacro, isXacroEntry, isXacroText, XACRO_YAML_TAGS, xacroSwitches } from '../core/xacro'
import { safeRigName, urdfToRig, URDF_ASSET, type UrdfRigNote } from '../core/urdfRig'
import type { UrdfToolAxis } from '../core/urdfToolAxis'
import { linkMeshesToGlb, type LinkImage, type LinkMeshes, type LinkPiece } from '../core/urdfGlb'
import { robotBehavior } from '../core/robot/robotPart'
import { bytesToBase64 } from '../core/parts/partAssets'
import { emptyBox, growBox, isEmpty, type Box3Like } from '../core/glbBox'
import type { PartAsset, PartMaterial, RigGeometry } from '../core/parts/partPackage'
import { ROBOT_TOOL_MATERIALS } from '../core/robot/robotTools'

import { throwIfCancelled } from './importCancel'
import { isUrdfFile } from './parts/modelPartImport'
export { isUrdfFile }

/** Above this many triangles in all, the meshes are simplified toward it: robot CAD exports are often far finer than
 *  a simulation needs, and every link is drawn on its own (a moving link is never merged with its neighbours). */
export const URDF_TRIANGLE_BUDGET = 150_000

/** The longest side an imported texture keeps (px): a robot is seen from metres away in a cell, and this keeps a
 *  textured robot's images near 1 MB (a UR20's one 2K image becomes 1K) */
export const TEXTURE_MAX_SIZE = 1024

export interface UrdfImport {
  /** the part's name: the robot's, else the file's */
  name: string
  geometry: RigGeometry
  /** the GLB as a part asset; absent when no link has geometry */
  assets: PartAsset[]
  /** the materials the app's tools draw with, for a robot that carries them */
  materials: PartMaterial[]
  /** the behavior: a robot's (the host's controller over the arm, with waypoints, jobs and a grip), or undefined for a
   *  rig with no joint above its tool, which gets New part's template */
  behavior?: string
  stats: {
    links: number
    joints: number
    triangles: number
    /** triangles before simplifying; equal to `triangles` when the robot was within the budget */
    sourceTriangles: number
    glbBytes: number
  }
  /** mesh file names the folder had no file for (those visuals are left out) */
  missing: string[]
  /** mesh files that were found but could not be read: an unsupported format or a broken file */
  unreadable: string[]
  notes: UrdfRigNote[]
  /** a xacro description's arguments and the values it was expanded with; empty for a URDF */
  args: Record<string, string>
  /** a xacro description's on/off arguments that add or remove links, with the value used (xacroSwitches) */
  switches: Record<string, boolean>
  /** where the robot's idle pose and Home waypoint came from: an SRDF's named pose (its file and the pose's name),
   *  `solved` for a pose found with the tool pointing down, or `zero` for every joint at 0; absent for a rig that is
   *  not a robot */
  home?: { srdf: string; pose: string } | 'solved' | 'zero'
  /** the arm joints whose speed the description's `<limit velocity>` gave (the part's Speed per joint) */
  ratedJoints: number
}

/** An SRDF of the picked folder for `robot` (its `<robot name>` first, else the only one) and its poses. */
async function srdfFor(files: ReadonlyMap<string, Blob>, robot: string): Promise<{ path: string; poses: SrdfPose[] } | null> {
  const found: { path: string; robot: string; poses: SrdfPose[] }[] = []
  for (const [path, blob] of files) {
    if (!/\.srdf$/i.test(path)) continue
    const srdf = parseSrdf(await blob.text())
    if (srdf) found.push({ path: path.replaceAll('\\', '/'), ...srdf })
  }
  return found.find((f) => f.robot === robot) ?? (found.length === 1 ? found[0]! : null)
}

/**
 * The robot descriptions of a picked folder that could be the robot: its .urdf files and the xacro files that build
 * a robot (not those that only define macros for one), those nearest the top, sorted. A description package keeps
 * them in `urdf/` (or `robots/`) beside `meshes/`, so the shallowest is the robot and deeper ones are usually test or
 * variant files.
 */
export async function urdfCandidates(files: ReadonlyMap<string, Blob>): Promise<string[]> {
  const found: string[] = []
  for (const [path, blob] of files) {
    if (!isUrdfFile(path)) continue
    if (/\.xacro$/i.test(path) && !isXacroEntry(await blob.text())) continue
    found.push(path.replaceAll('\\', '/'))
  }
  if (found.length === 0) return []
  const depth = (p: string): number => p.split('/').length
  const top = Math.min(...found.map(depth))
  return found.filter((p) => depth(p) === top).sort()
}

/** the files a xacro description may read besides its meshes: other xacro files, URDF, YAML and package manifests */
const XACRO_TEXT = /\.(xacro|urdf|ya?ml)$|(^|\/)package\.xml$/i

/**
 * The robot `root` describes: a URDF read as it is, or a xacro description expanded with `args` first (core/xacro.ts),
 * with its arguments and the on/off ones among them that change the robot. Throws XacroError when the expansion stops;
 * its xacroArgChoices say what an argument can be when that is why.
 */
export async function readRobotDescription(
  files: ReadonlyMap<string, Blob>,
  root: string,
  args: Readonly<Record<string, string>> = {},
): Promise<{ robot: UrdfRobot; args: Record<string, string>; switches: Record<string, boolean> }> {
  const blob = files.get(root)
  if (!blob) throw new Error(`${root} is not among the picked files`)
  const text = await blob.text()
  if (!isXacroText(text)) return { robot: parseUrdf(text), args: {}, switches: {} }
  const texts = new Map<string, string>()
  for (const [path, b] of files) if (XACRO_TEXT.test(path)) texts.set(path, path === root ? text : await b.text())
  // the YAML reader loads only with a xacro import; each file is parsed once, since xacroSwitches expands again
  const { parse } = await import('yaml')
  const yaml = new Map<string, unknown>()
  const parseYaml = (t: string): unknown => {
    if (!yaml.has(t)) yaml.set(t, parse(t, { customTags: XACRO_YAML_TAGS }) as unknown)
    return yaml.get(t)
  }
  const xacroFiles = { paths: [...files.keys()], read: (p: string) => texts.get(p), parseYaml }
  const expanded = expandXacro(root, xacroFiles, args)
  return { robot: parseUrdfRoot(expanded.robot), args: expanded.args, switches: xacroSwitches(root, xacroFiles, expanded) }
}

/**
 * Import the robot whose description is `root` (a key of `files`): a URDF, or a xacro file expanded with `args`.
 * `files` holds the picked folder's files by relative path. `signal` cancels between meshes: the promise rejects
 * with ImportCancelled. `toolAxis` is the tool frame's axis out of the flange, when the description says it is not +Z.
 */
export async function importUrdf(
  files: ReadonlyMap<string, Blob>,
  root: string,
  args: Readonly<Record<string, string>> = {},
  signal?: AbortSignal,
  toolAxis?: UrdfToolAxis,
): Promise<UrdfImport> {
  const { robot, args: used, switches } = await readRobotDescription(files, root, args)
  throwIfCancelled(signal)
  const paths = [...files.keys()]
  const meshes = new MeshCache(files)
  const images = new ImageStore(files)
  const missing = new Set<string>()
  const unreadable = new Set<string>()

  // every visual as pieces in its link's frame
  const byLink = new Map<string, LinkPiece[]>()
  for (const link of robot.links) {
    const pieces: LinkPiece[] = []
    for (const visual of link.visuals) {
      const placed = visualMatrix(visual)
      if (visual.geometry.kind === 'mesh') {
        const path = resolveMeshPath(visual.geometry.filename, root, paths)
        if (!path) {
          missing.add(visual.geometry.filename)
          continue
        }
        const loaded = await meshes.get(path)
        throwIfCancelled(signal)
        if (!loaded) {
          unreadable.add(path)
          continue
        }
        const own = loaded.ownColors
        for (const m of loaded.meshes) {
          const world = mul(placed, m.matrix)
          const color = own ? m.color : urdfColor(visual)
          const image = own && m.map ? await images.add(m.map) : null
          pieces.push(...piecesOf(m.geometry, world, color, image ?? undefined))
        }
      } else {
        const g = primitiveGeometry(visual.geometry)
        if (g) pieces.push(...piecesOf(g, placed, urdfColor(visual)))
      }
    }
    if (pieces.length) byLink.set(link.name, pieces)
  }

  // each collision mesh's bounds in its own frame (scale applied): the hidden box it collides as
  const collisionBoxes = new Map<UrdfCollision, Box3Like>()
  for (const link of robot.links)
    for (const c of link.collisions) {
      if (c.geometry.kind !== 'mesh') continue
      const path = resolveMeshPath(c.geometry.filename, root, paths)
      if (!path) {
        missing.add(c.geometry.filename)
        continue
      }
      const loaded = await meshes.get(path)
      throwIfCancelled(signal)
      if (!loaded) {
        unreadable.add(path)
        continue
      }
      const scale = fromTRS(undefined, undefined, c.geometry.scale)
      const box = emptyBox()
      for (const m of loaded.meshes) {
        const local = boxOf([m.geometry])
        if (!isEmpty(local)) for (const p of corners(mul(scale, m.matrix), local.min, local.max)) growBox(box, p)
      }
      if (!isEmpty(box)) collisionBoxes.set(c, box)
    }

  const sourceTriangles = [...byLink.values()].flat().reduce((n, p) => n + p.idx.length / 3, 0)
  throwIfCancelled(signal)
  if (sourceTriangles > URDF_TRIANGLE_BUDGET) await simplifyAll(byLink, URDF_TRIANGLE_BUDGET / sourceTriangles)

  const boxes = new Map<string, Box3Like>()
  for (const [name, pieces] of byLink) boxes.set(name, boxOf(pieces))
  const srdf = await srdfFor(files, robot.name)
  // a home that names every moving joint first, else any: a pose for the arm group leaves the gripper out, and
  // urdfToRig takes it only if it gives every arm joint a value
  const moving = robot.joints.filter((j) => j.type === 'revolute' || j.type === 'continuous' || j.type === 'prismatic').map((j) => j.name)
  const named = srdf ? (srdfHome(srdf.poses, moving) ?? srdfHome(srdf.poses, [])) : null
  const rig = urdfToRig(robot, { drawn: new Set(byLink.keys()), boxes, collisionBoxes, toolAxis, ...(named ? { home: named.joints } : {}) })
  const nodes: LinkMeshes[] = [...byLink].map(([urdfName, pieces]) => ({ name: rig.linkNames.get(urdfName) ?? safeRigName(urdfName), pieces }))
  const { glb, triangles } = linkMeshesToGlb(nodes, images.images)
  const assets: PartAsset[] = nodes.length ? [{ id: URDF_ASSET, mime: 'model/gltf-binary', data: bytesToBase64(glb) }] : []
  // a model picked by an argument (UR's ur_type) names the part with the robot, "ur (ur5e)", and a switch turned on
  // by its name, "panda (hand)"
  const chosen = Object.entries(args).flatMap(([k, v]) => (/^true$/i.test(v) ? [k] : v === '' || /^false$/i.test(v) ? [] : [v]))
  const name = (robot.name || root.split('/').pop()!.replace(/(\.urdf)?(\.xacro)?$/i, '')) + (chosen.length ? ` (${chosen.join(', ')})` : '')
  const decl = rig.robot
  const armJoints = decl?.joints?.map((n) => rig.geometry.joints.find((j) => j.name === n)!) ?? []
  return {
    name,
    geometry: rig.geometry,
    assets,
    materials: decl?.tool ? ROBOT_TOOL_MATERIALS : [],
    ...(decl ? { behavior: robotBehavior(name, decl, armJoints, { tools: decl.tool !== undefined, hand: rig.hand, ready: rig.ready, speeds: rig.speeds }) } : {}),
    stats: { links: rig.linkNames.size, joints: rig.geometry.joints.length, triangles, sourceTriangles, glbBytes: nodes.length ? glb.length : 0 },
    missing: [...missing].sort(),
    unreadable: [...unreadable].sort(),
    notes: rig.notes,
    args: used,
    switches,
    ...(decl ? { home: rig.readyGiven && srdf && named ? { srdf: srdf.path, pose: named.name } : rig.ready ? ('solved' as const) : ('zero' as const) } : {}),
    ratedJoints: armJoints.filter((j) => rig.speeds[j.name] !== undefined).length,
  }
}


/** A visual's frame in its link's frame, with a mesh's `scale` applied first. */
function visualMatrix(v: UrdfVisual): number[] {
  return fromTRS(v.origin.xyz, rpyToQuat(v.origin.rpy), v.geometry.kind === 'mesh' ? v.geometry.scale : undefined)
}

function urdfColor(v: UrdfVisual): LinkPiece['color'] {
  return srgbColor(...(v.rgba ?? [0.7, 0.7, 0.7, 1]))
}

/** Loaded mesh files by path, each read once: a gripper's two fingers often share one file. */
class MeshCache {
  private readonly cache = new Map<string, Promise<{ meshes: FileMesh[]; ownColors: boolean } | null>>()
  constructor(private readonly files: ReadonlyMap<string, Blob>) {}

  get(path: string): Promise<{ meshes: FileMesh[]; ownColors: boolean } | null> {
    let p = this.cache.get(path)
    if (!p) {
      p = this.load(path).catch(() => null)
      this.cache.set(path, p)
    }
    return p
  }

  private async load(path: string): Promise<{ meshes: FileMesh[]; ownColors: boolean } | null> {
    const blob = this.files.get(path)
    if (!blob) return null
    const ext = path.split('.').pop()!.toLowerCase()
    if (ext === 'stl') {
      const geometry = readStl(await blob.arrayBuffer())
      return { meshes: [{ geometry, matrix: ident(), color: [1, 1, 1, 1] }], ownColors: false }
    }
    let meshes: FileMesh[]
    let folder = dirOf(path)
    let ownColors = true
    if (ext === 'dae') {
      const { readCollada } = await import('../core/geometry/collada')
      meshes = readCollada(await blob.text())
    } else if (ext === 'obj') {
      const text = await blob.text()
      const names = text.matchAll(/^\s*mtllib\s+(.+?)\s*$/gmi)
      const materials = new Map<string, RobotSurface>()
      for (const [, name] of names) {
        const library = findFile(this.files, folder + '/' + name!)
        if (!library) continue
        const mtl = readMtl(await this.files.get(library)!.text())
        for (const [key, material] of mtl) {
          if (material.map) material.map = imageRef(dirOf(library), material.map)
          materials.set(key, material)
        }
      }
      ownColors = materials.size > 0
      folder = ''
      meshes = readObj(text, materials)
    } else return null
    for (const mesh of meshes) {
      if (mesh.map) {
        const ref = imageRef(folder, mesh.map)
        mesh.map = ref.startsWith('data:') ? ref : findFile(this.files, ref) ?? undefined
      }
    }
    return meshes.length ? { meshes, ownColors } : null
  }
}

function imageRef(folder: string, ref: string): string {
  return ref.startsWith('data:') || !folder ? ref : folder + '/' + ref
}

/** how long a mesh file's images may take to load before the mesh is taken without them (ms) */
const IMAGE_LOAD_MS = 15_000

const dirOf = (p: string): string => p.split('/').slice(0, -1).join('/')

/**
 * The folder file an image reference names: the path as written from the mesh file's folder (`..` and `./` worked
 * out, a `file://` prefix dropped, since descriptions are often written on the author's machine), else the one file
 * of that name anywhere in the folder. Null when there is none, or several and none at the written path.
 */
function findFile(files: ReadonlyMap<string, Blob>, ref: string): string | null {
  let p = ref.replaceAll('\\', '/')
  try { p = decodeURIComponent(p) } catch { /* A literal percent can belong to the file name. */ }
  const scheme = p.lastIndexOf('file://')
  if (scheme >= 0) p = p.slice(scheme + 'file://'.length)
  const parts: string[] = []
  for (const s of p.split('/')) {
    if (s === '' || s === '.') continue
    if (s === '..') parts.pop()
    else parts.push(s)
  }
  const exact = parts.join('/')
  if (files.has(exact)) return exact
  const name = parts[parts.length - 1]?.toLowerCase()
  const same = [...files.keys()].filter((k) => k.split('/').pop()!.toLowerCase() === name)
  return same.length === 1 ? same[0]! : null
}

/**
 * The images meshes are painted with, encoded for the GLB: each shrunk to TEXTURE_MAX_SIZE and encoded once, as WebP
 * where the browser can write it (else PNG), however many meshes use it. An unreadable image is no image.
 */
class ImageStore {
  readonly images: LinkImage[] = []
  private readonly bySource = new Map<string, Promise<number | null>>()
  /** encoded bytes already stored: each mesh file loads its own copy of a shared image (a UR20's seven meshes one
   *  texture), and identical encodings are one image */
  private readonly byBytes = new Map<string, number>()

  constructor(private readonly files: ReadonlyMap<string, Blob>) {}

  add(key: string): Promise<number | null> {
    let p = this.bySource.get(key)
    if (!p) {
      p = this.encode(key).catch(() => null)
      this.bySource.set(key, p)
    }
    return p
  }

  private async encode(path: string): Promise<number | null> {
    const file = this.files.get(path)
    if (!file && !/^data:image\//i.test(path)) return null
    const image = new Image()
    const url = file ? URL.createObjectURL(file) : path
    let timer: number | undefined
    try {
      image.src = url
      await Promise.race([
        image.decode(),
        new Promise<never>((_, reject) => {
          timer = window.setTimeout(() => reject(new Error('Robot texture decode timed out')), IMAGE_LOAD_MS)
        }),
      ])
      return await this.store(image)
    } finally {
      window.clearTimeout(timer)
      if (file) URL.revokeObjectURL(url)
    }
  }

  private async store(image: HTMLImageElement): Promise<number | null> {
    const w0 = image.naturalWidth
    const h0 = image.naturalHeight
    if (w0 === 0 || h0 === 0) return null
    const scale = Math.min(1, TEXTURE_MAX_SIZE / Math.max(w0, h0))
    const canvas = new OffscreenCanvas(Math.max(1, Math.round(w0 * scale)), Math.max(1, Math.round(h0 * scale)))
    canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height)
    let blob = await canvas.convertToBlob({ type: 'image/webp', quality: 0.9 })
    if (blob.type !== 'image/webp') blob = await canvas.convertToBlob({ type: 'image/png' })
    const bytes = new Uint8Array(await blob.arrayBuffer())
    let h = 0x811c9dc5
    for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i]!, 0x01000193)
    const key = `${blob.type}:${bytes.length}:${(h >>> 0).toString(16)}`
    const known = this.byBytes.get(key)
    if (known !== undefined) return known
    this.images.push({ bytes, mimeType: blob.type })
    this.byBytes.set(key, this.images.length - 1)
    return this.images.length - 1
  }
}

function piecesOf(source: RawMesh, world: number[], color: LinkPiece['color'], image?: number): LinkPiece[] {
  const textured = image !== undefined && source.uv !== undefined
  const g = weld(textured ? source : { ...source, uv: undefined })
  if (g.idx.length < 3) return []
  const triangles = bakeMesh(g, world, 0, g.idx.length, textured)
  return [{ color, ...triangles, image: textured ? image : undefined }]
}

function boxOf(pieces: readonly Pick<LinkPiece, 'pos'>[]): Box3Like {
  const min = [Infinity, Infinity, Infinity]
  const max = [-Infinity, -Infinity, -Infinity]
  for (const p of pieces)
    for (let i = 0; i < p.pos.length; i += 3)
      for (let k = 0; k < 3; k++) {
        min[k] = Math.min(min[k]!, p.pos[i + k]!)
        max[k] = Math.max(max[k]!, p.pos[i + k]!)
      }
  return { min, max }
}

/** Small pieces are left as they are: their triangles are few and their shape is what they are made of. */
const SIMPLIFY_MIN_TRIANGLES = 200
/** the most a simplified surface may move, as a fraction of the piece's size */
const SIMPLIFY_ERROR = 0.01

/** Simplify every piece toward `ratio` of its triangles. Open edges stay put (LockBorder), so a seam between two
 *  flat faces, where each side has vertices of its own, does not open a crack. */
async function simplifyAll(byLink: Map<string, LinkPiece[]>, ratio: number): Promise<void> {
  const { MeshoptSimplifier } = await import('meshoptimizer')
  await MeshoptSimplifier.ready
  for (const [name, pieces] of byLink) {
    byLink.set(
      name,
      pieces.map((p) => {
        if (p.idx.length / 3 < SIMPLIFY_MIN_TRIANGLES) return p
        const target = Math.max(3, Math.floor((p.idx.length * ratio) / 3) * 3)
        const [idx] = MeshoptSimplifier.simplify(p.idx, p.pos, 3, target, SIMPLIFY_ERROR, ['LockBorder'])
        if (idx.length === 0 || idx.length >= p.idx.length) return p
        return compact({ ...p, idx })
      }),
    )
  }
}

/** Keep only the vertices a piece's triangles use. */
function compact(p: LinkPiece): LinkPiece {
  const remap = new Int32Array(p.pos.length / 3).fill(-1)
  const used: number[] = []
  const idx = new Uint32Array(p.idx.length)
  for (let i = 0; i < p.idx.length; i++) {
    const v = p.idx[i]!
    if (remap[v] === -1) {
      remap[v] = used.length
      used.push(v)
    }
    idx[i] = remap[v]!
  }
  const pos = new Float32Array(used.length * 3)
  const nrm = p.nrm ? new Float32Array(used.length * 3) : null
  const uv = p.uv ? new Float32Array(used.length * 2) : null
  used.forEach((v, j) => {
    pos.set(p.pos.subarray(v * 3, v * 3 + 3), j * 3)
    if (nrm) nrm.set(p.nrm!.subarray(v * 3, v * 3 + 3), j * 3)
    if (uv) uv.set(p.uv!.subarray(v * 2, v * 2 + 2), j * 2)
  })
  return { ...p, pos, nrm, idx, ...(uv ? { uv } : {}) }
}
