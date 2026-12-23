import { fromTRS, ident, mul } from '../../core/geometry/affine'
import { evalPartGeometry, partHasGeometry, resolvePartParams } from '../../core/geometry/geometryEval'
import { drawnElsewhere } from '../../core/glbBox'
import type { GeometryContext, MeshPart, ParamValue } from '../../core/parts/partApi'
import { rigInclineRad } from '../../core/parts/partGeometry'
import type { PartPackage, RigGeometry, RigLink } from '../../core/parts/partPackage'
import { packagesEqual } from '../../core/parts/partRegistry'
import { resolveLinkFinishes } from '../../core/rig/rigFinish'
import { showParamShows } from '../../core/rig/rigLinkBody'
import { arrayInstanceDeltas, resolvedBoxSize, resolvedCylinder, resolvedMeshScale, rollerGridOffset, type RigParams, type SeamContext, type Vec3 } from '../../core/rig/rigPose'
import { rigIdleJoints, robotDeclOfScript, robotKinematicsOf, type RobotKinematics } from '../../core/robot/robotIk'
import { renderResolvedKey, type ResolvedContext } from '../../core/scene/sceneResolve'
import { structureCutGeo } from '../../core/structureCuts'
import type { SdkPart } from '../../core/types'
import { isSpeculativeWarm, runSpeculativeWarm } from '../assetActivity'
import { GeometryInputs } from '../../core/geometry/geometryInputs'
import { rigSurface } from '../../core/geometry/rigSurface'
import { reportPartDiagnostic } from '../../core/parts/partDiagnostics'
import { bankSpinSign } from '../parts/sdk/bankSpin'
import { assetUrl, type Assets, type Textures } from './assets'
import { TransformedBounds } from './bounds'
import { drawnParams } from './drawnParams'
import { Finishes, paramColor } from './finishes'
import { labelPiece } from './labels'
import { formedBank, frameMember, guardPanels, seatGuard, supports } from './hardware'
import { BOX_EDGES, CUBE, cylinder, CYLINDER, MeshCache, type Mesh } from './mesh'
import { modelMeshes, type PlacedMesh } from './model'
import type { Piece } from './piece'
import { rollerFinish } from './rollers'
import { BLEND, finish, FRONT, rgb, tiled, TINT, TRIPLANAR, UNLIT, WORLD, volumeSurface } from './surface'

const cone = cylinder(24, 0)
const origin: Vec3 = [0, 0, 0]

interface Drawing {
  inputs: GeometryInputs
  items: { mesh: Mesh; spec: Omit<MeshPart, 'desc'> }[]
}

export interface Template {
  drawing?: Drawing
  guards?: (ctx?: ResolvedContext) => Piece[]
  pieces: Piece[]
  models: Promise<Piece[]>[]
  rig?: RigGeometry
  robot?: RobotKinematics | null
  indices: Map<string, number>
  params: Record<string, ParamValue>
  incline: number
  scale: number
  idle: Record<string, number>
}

// A cup can span several primitives. Keep the bottom of the whole assembly
// on the load, including any offsets and scale in an instanced bank.
function compress(pieces: Piece[], channel: RigLink['squash'], start = 0) {
  if (!channel || pieces.length === start) return pieces
  const bounds = new TransformedBounds()
  for (let i = start; i < pieces.length; i++) {
    const piece = pieces[i]!
    bounds.add(piece.local, piece.mesh)
  }
  const anchor = bounds.finish().min[1]!
  for (let i = start; i < pieces.length; i++) pieces[i]!.squash = { ...channel, anchor }
  return pieces
}

function instances(link: RigLink, params: RigParams, seam: SeamContext, pieces: Piece[]) {
  if (!link.array) return pieces
  const deltas = arrayInstanceDeltas(link.array, params, seam, link.showParam)
  const out: Piece[] = []
  for (const [index, rest] of deltas.entries()) {
    const move = fromTRS(rest)
    for (const piece of pieces) {
      if (link.array.posable) out.push({ ...piece, instance: { index, rest } })
      else out.push({ ...piece, local: mul(move, piece.local),
        squash: piece.squash && { ...piece.squash, anchor: piece.squash.anchor + rest[1] } })
    }
  }
  return out
}

/** Compare the complete mesh after a cheap bucket lookup. Sharing a hash is insufficient for author edits. */

const dark = rgb(0x2a2d31)

function lampsFor(surface: Piece['surface'], lamps: Piece['lamps'], tint?: unknown, fallback?: Vec3) {
  if (!lamps?.length) return
  if (lamps.some(l => l.opacity !== undefined)) surface.flags |= BLEND
  const color = paramColor(tint)
  return lamps.map(l => ({ ...l, emissive: color ?? l.emissive, offColor: color ?? l.offColor ?? fallback }))
}

function primitive(link: RigLink, paints: Finishes, incline: number, shapes: MeshCache, ctx?: ResolvedContext): Piece[] {
  const shape = link.shape
  if (shape.kind === 'leg') return supports(link.name, shape, paints, incline, ctx)
  if (shape.kind === 'label') return [labelPiece(link.name, shape, paints.textures.font)]
  if (shape.kind === 'mesh' || shape.kind === 'frame') return []
  const params = paints.params as RigParams
  const box = shape.kind === 'box' ? resolvedBoxSize(shape.size, shape.sizeParams, params) : undefined
  if (box && (link.sideGuard || link.sideRail)) return guardPanels(link, box, params, paints, shapes, ctx)
  const member = box && link.finish === 'frame' ? frameMember(link, box, paints) : undefined
  const surface = member?.surface ?? paints.surface(link, box)
  let scale: Vec3, geometry: Mesh
  if (shape.kind === 'box') {
    scale = box!
    geometry = member?.mesh ?? CUBE
  } else if (shape.kind === 'surface') {
    scale = [1, 1, 1]
    try {
      geometry = shapes.get(rigSurface(shape, params).desc)
    } catch (e) {
      reportPartDiagnostic({ source: 'geometry', packageId: paints.pkg.id, message: link.name + ' ' + (e instanceof Error ? e.message : String(e)) })
      return []
    }
  } else {
    const { radius, height } = shape.kind === 'cone' ? shape : resolvedCylinder(shape, params)
    scale = [radius, height, radius]
    geometry = shape.kind === 'cone' ? cone : CYLINDER
  }
  const piece: Piece = { mesh: geometry, local: fromTRS(undefined, undefined, scale), surface, link: link.name,
    lamps: lampsFor(surface, link.lamps, undefined, dark) }
  if (link.finish === 'belt') {
    piece.scroll = { tilesPerMeter: 1 }
    piece.fabric = []
  }
  if (link.finish === 'roller' && shape.kind === 'cylinder') piece.spin = { axis: [0, 1, 0], radius: scale[0] }
  if (link.outline && shape.kind === 'box') return [piece, {
    mesh: BOX_EDGES, local: piece.local, surface: finish(link.outline, UNLIT | FRONT), link: link.name,
  }]
  return compress([piece], link.squash)
}

/** The radius in metres of a roller modelled along local Z, after the link's scale. The largest piece sets it, so an
 * axle turns with its tube. The smaller half extent is the radius when one mesh holds a row of rollers. */
function modelRollerRadius(parts: readonly PlacedMesh[], placement: readonly number[]): number {
  let radius = 0
  for (const { mesh, model } of parts) {
    const m = mul(placement, model)
    const half = (axis: 0 | 1) => (mesh.max[axis]! - mesh.min[axis]!) / 2 * Math.hypot(m[axis * 4]!, m[axis * 4 + 1]!, m[axis * 4 + 2]!)
    radius = Math.max(radius, Math.min(half(0), half(1)))
  }
  return radius
}

async function imported(assets: Assets, geo: RigGeometry, link: RigLink, paints: Finishes, seam: SeamContext): Promise<Piece[]> {
  const shape = link.shape
  if (shape.kind !== 'mesh') return []
  const source = paints.pkg.assets?.find(a => a.id === shape.asset)
  if (!source) throw Error('Unknown model ' + shape.asset)
  const file = assetUrl(source)
  // Texture requests start after the model has decoded, outside the catalog warm.
  const warming = isSpeculativeWarm()
  const model = await assets.model(source)
  const params = paints.params as RigParams
  const scale = resolvedMeshScale(shape.sizeParams, params)
  const placement = fromTRS(origin, undefined, scale)
  const parts = modelMeshes(model, { ...shape, drawnElsewhere: drawnElsewhere(geo.links, link) })
  let rollerRadius: number | undefined
  const pieces = parts.map(part => {
    let surface = warming ? runSpeculativeWarm(() => paints.model(file, model, part, link)) : paints.model(file, model, part, link)
    if (surface.map && shape.tileUv) {
      const repeat = [1, 1]
      for (const t of shape.tileUv) if (t.materials.includes(part.material.name)) repeat[t.uv === 'u' ? 0 : 1] = scale[t.axis]
      surface = tiled(surface, repeat[0]!, repeat[1]!)
    }
    const motion = part.motion && { node: part.motion, placement }
    const lamps = lampsFor(surface, link.lamps?.filter(l => !l.material || l.material === part.material.name),
      link.lamps?.length === 1 && link.colorParam ? params[link.colorParam] : undefined)
    const piece: Piece = { mesh: part.mesh, link: link.name, name: part.name, local: mul(placement, part.model), surface, lamps, motion }
    if (link.finish === 'roller' && (surface.flags & (TRIPLANAR | WORLD)) === TRIPLANAR) {
      const radius = rollerRadius ??= modelRollerRadius(parts, placement)
      if (radius > 0) piece.grain = 1 / radius
      if (typeof surface.lightMap === 'number') surface.lightMap &= 0xffff
    } else if (link.finish === 'belt' && surface.map) piece.fabric = []
    return piece
  })
  return instances(link, params, seam, compress(pieces, link.squash))
}

/** Compile package geometry once for parts with identical resolved inputs, independent of their world pose. */
function restEdit(before: PartPackage, after: PartPackage) {
  const a = before.geometry, b = after.geometry
  if (a.kind !== 'rig' || b.kind !== 'rig' || a.links.length !== b.links.length) return false
  const links = a.links.map((l, i) => {
    const next = b.links[i]!
    return l === next ? l : { ...l, offset: next.offset, rotation: next.rotation, quat: next.quat }
  })
  return packagesEqual({ ...before, geometry: { ...a, links } }, after)
}

export class Templates {
  private shapes = new MeshCache()
  private cache = new WeakMap<PartPackage, Map<string, Template>>()
  private drawings = new WeakMap<PartPackage, Drawing>()
  constructor(readonly assets: Assets, readonly textures: Textures) {}

  forget(pkg: PartPackage) {
    this.cache.delete(pkg)
    this.drawings.delete(pkg)
  }

  reuse(previous: PartPackage, next: PartPackage) {
    const group = this.cache.get(previous)
    if (group) this.cache.set(next, group)
  }

  private keys = new WeakMap<Template, string>()
  get(part: SdkPart, pkg: PartPackage, ctx?: ResolvedContext, previous?: { pkg: PartPackage; template: Template }): Template {
    const current = previous?.template
    let group = this.cache.get(pkg)
    if (!group) this.cache.set(pkg, group = new Map())
    const seam: SeamContext = { worldPos: part.position, worldRotY: part.rotationY, anchor: ctx?.grid?.anchor }
    // A sensor move recuts the guard sheets without remounting the roller banks or their drives.
    const layout = renderResolvedKey(part.id, ctx && pkg.geometry.kind === 'rig'
      ? { grid: ctx.grid, legRests: ctx.legRests, structConn: ctx.structConn }
      : ctx)
    const key = JSON.stringify(part.params) + '|' + layout + (ctx?.grid ? '|' + rollerGridOffset(seam) : '')
    // A wired line can have a distinct tag set on every machine. A mounted template
    // remains a match even if it has left the bounded cache for new placements.
    const sameInputs = current && this.keys.get(current) === key
    if (sameInputs && previous.pkg === pkg) return current
    let result = group.get(key)
    if (!result) {
      // Editing a link offset changes the rig pose, while all mounted rows and model assets stay valid.
      if (sameInputs && !ctx?.structConn && !current.guards && pkg.geometry.kind === 'rig' && restEdit(previous.pkg, pkg)) {
        result = { ...current, rig: resolveLinkFinishes(pkg.geometry, current.params, pkg.params) }
      } else {
        result = this.build(part, pkg, ctx, seam, previous?.pkg === pkg ? current?.drawing : undefined)
      }
      if (group.size >= 64) group.delete(group.keys().next().value!)
      group.set(key, result)
      this.keys.set(result, key)
    }
    return result
  }

  private draw(part: SdkPart, pkg: PartPackage, params: Record<string, ParamValue>, context: GeometryContext, previous?: Drawing): Drawing {
    const key = context.deltas ? JSON.stringify(context) : ''
    if (previous?.inputs.reusable(params, key)) return previous
    // A wired line has a different tag set at each station. Share emitted
    // meshes when the drawing read the same values, preserving per-part paint.
    const last = this.drawings.get(pkg)
    if (last && last !== previous && last.inputs.reusable(params, key)) return last
    const inputs = new GeometryInputs()
    const emitted = evalPartGeometry(pkg.behavior, inputs.changed(params, key)!, { partId: part.id, packageId: pkg.id }, context)
    const items: Drawing['items'] = []
    for (const { desc, ...spec } of emitted ?? []) {
      if (desc.positions.length && desc.indices.length) items.push({ mesh: this.shapes.get(desc), spec })
    }
    const drawing = { inputs, items }
    if (items.length) this.drawings.set(pkg, drawing)
    return drawing
  }

  private build(part: SdkPart, pkg: PartPackage, ctx: ResolvedContext | undefined, seam: SeamContext, previous?: Drawing): Template {
    const { geometry } = pkg
    const params = geometry.kind === 'drawn'
      ? drawnParams(part, pkg, ctx?.openings, ctx?.extents, ctx?.legRests, ctx?.holes)
      : resolvePartParams(pkg.params, part.params as Record<string, ParamValue>)
    const rig = geometry.kind === 'rig'
      ? resolveLinkFinishes(structureCutGeo(geometry, part.id, params, ctx?.structConn), params, pkg.params)
      : undefined
    const paints = new Finishes(this.textures, pkg, params)
    const pieces: Piece[] = []
    const models: Promise<Piece[]>[] = []
    const panels: RigLink[] = []
    const indices = new Map<string, number>()
    const scale = typeof params.scale === 'number' && params.scale > 0 ? params.scale : 1
    const incline = rig ? rigInclineRad(rig, params) : 0
    const decl = rig?.posable ? robotDeclOfScript(pkg.behavior) : null
    const robot = rig && decl ? robotKinematicsOf(rig, decl, params) : null
    const idle = rig ? rigIdleJoints(rig, decl, params) : {}
    const rp = params as RigParams
    let context: GeometryContext = {}
    let hiddenLinks: Set<string> | undefined
    if (rig) {
      const visible = new Map<string, boolean>()
      const links = new Map(rig.links.map(l => [l.name, l]))
      const shown = (l: RigLink): boolean => {
        if (visible.has(l.name)) return visible.get(l.name)!
        visible.set(l.name, false)
        const parent = l.parent && links.get(l.parent)
        const on = showParamShows(l.showParam, params) && (!parent || shown(parent))
        if (!on || l.hidden || (l.parent && hiddenLinks?.has(l.parent))) (hiddenLinks ??= new Set()).add(l.name)
        visible.set(l.name, on)
        return on
      }
      for (const [index, link] of rig.links.entries()) {
        indices.set(link.name, index)
        if (link.array?.distribute?.worldPhase && !context.deltas) {
          const grid = ctx?.grid
          context = { deltas: arrayInstanceDeltas(link.array, rp, seam), pitch: link.array.distribute.maxSpacing,
            butt: { head: grid ? !grid.nudgeHi : false, tail: grid ? !grid.nudgeLo : false } }
        }
        if (!shown(link)) continue
        if (link.shape.kind === 'box' && (link.sideGuard || link.sideRail)) {
          panels.push(link)
          continue
        }
        if (hiddenLinks?.has(link.name)) {
          // An invisible gate's Use volume remains pickable while the gates are open.
          const volume = link.collision === 'none' ? 'interact' : 'solid'
          const targets = (pieces: Piece[]): Piece[] => pieces.map(({ mesh, local, instance }) =>
            ({ mesh, local, instance, link: link.name, volume, surface: volumeSurface }))
          if (link.shape.kind === 'mesh') models.push(imported(this.assets, rig, link, paints, seam).then(targets))
          else if (link.shape.kind !== 'label' && link.shape.kind !== 'frame' && link.shape.kind !== 'leg') {
            for (const piece of targets(instances(link, rp, seam, primitive(link, paints, incline, this.shapes, ctx)))) pieces.push(piece)
          }
          continue
        }
        if (link.shape.kind === 'mesh') {
          models.push(imported(this.assets, rig, link, paints, seam))
        } else {
          for (const piece of instances(link, rp, seam, primitive(link, paints, incline, this.shapes, ctx))) pieces.push(piece)
        }
      }
    }
    let drawing: Drawing | undefined
    if (geometry.kind === 'drawn' || (rig && partHasGeometry(pkg.behavior))) {
      drawing = this.draw(part, pkg, params, context, previous)
      for (const { mesh: geometry, spec: p } of drawing.items) {
        if (p.link && hiddenLinks?.has(p.link)) continue
        const bank = formedBank(p, geometry, paints)
        const surface = bank?.surface ?? paints.procedural(p)
        const fabric = p.finish === 'belt' || (!p.finish && !p.material && pkg.geometry.kind === 'drawn' && pkg.geometry.conveys)
        // A rig can have independent drives. In particular a raised chain
        // transfer stops its roller deck while the chain drive keeps moving.
        const named = p.scroll?.speed ?? p.spin?.speed
        const drive = rig ? named ?? pkg.conveyor?.speedParam : named === pkg.conveyor?.speedParam ? undefined : named
        const piece: Piece = {
          mesh: bank?.mesh ?? geometry, surface, link: p.link, local: ident(), spin: p.spin, lamps: lampsFor(surface, p.lamps, p.colorParam && params[p.colorParam]),
          scroll: p.scroll ?? (fabric ? { tilesPerMeter: 1 } : undefined), fabric: fabric ? [] : undefined, drive,
        }
        const start = pieces.length
        const link = p.link && rig ? rig.links[indices.get(p.link)!] : null
        if (p.instances) {
          if (p.spin) {
            piece.spin = undefined
            const sign = bankSpinSign(p.spin.axis)
            if (sign && p.spin.radius > 0 && (surface.flags & (TRIPLANAR | WORLD)) === TRIPLANAR) {
              if (p.finish === 'roller' && !p.material) {
                piece.mesh = rollerFinish(geometry)
                if (piece.mesh !== geometry) surface.flags |= TINT
              }
              piece.grain = -sign / p.spin.radius
              if (typeof surface.lightMap === 'number') surface.lightMap &= 0xffff
            }
          }
          for (const instance of p.instances) pieces.push({
            ...piece, surface: bank?.stretch?.(instance.scale?.[0]) ?? surface,
            local: fromTRS(instance.position, instance.quaternion, instance.scale),
            fabric: fabric ? instance.data ?? [] : undefined,
          })
        } else if (link?.array?.posable) {
          for (const copy of instances(link, rp, seam, [piece])) pieces.push(copy)
        } else {
          if (p.sideGuard && p.collision === 'box' && p.finish === 'guard' && !p.material &&
              drawing.items.some(({ spec }) => spec.finish === 'frame' && spec.instances)) seatGuard(piece)
          pieces.push(piece)
        }
        if (!p.spin) compress(pieces, p.squash, start)
      }
    }
    const guards = panels.length ? (layout?: ResolvedContext) => {
      const rows: Piece[] = []
      for (const link of panels) {
        const parts = instances(link, rp, seam, primitive(link, paints, incline, this.shapes, layout))
        for (const piece of parts) {
          if (hiddenLinks?.has(link.name)) {
            piece.volume = link.collision === 'none' ? 'interact' : 'solid'
            piece.surface = volumeSurface
          }
          rows.push(piece)
        }
      }
      return rows
    } : undefined
    return { pieces, guards, models, rig, robot, indices, params, incline, scale, idle, drawing }
  }
}
