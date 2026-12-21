import { fromTRS } from '../../core/geometry/affine'
import { extrudeDescription } from '../../core/geometry/geometryShapes'
import { cutAt, mitreAt, railFlangeOffset } from '../../core/guards/guardExtents'
import { GUARD_EYE_CLEAR } from '../../core/guards/guardHeight'
import { guardHolePanelDescription } from '../../core/guards/guardHoles'
import { keptSegments } from '../../core/guards/guardOpenings'
import { legRestDyAt } from '../../core/legRests'
import type { MeshPart } from '../../core/parts/partApi'
import type { RigLegShape, RigLink } from '../../core/parts/partPackage'
import { legFrameDepth, qFromAxisAngle, resolvedOffset, type RigParams, type Vec3 } from '../../core/rig/rigPose'
import type { ResolvedContext } from '../../core/scene/sceneResolve'
import { GUARD_HOLE_PANEL, GUARD_HOLE_RADIUS, GUARD_THICKNESS } from '../../core/types'
import { legStations } from './legs'
import { CUBE, mesh, packedMesh, VERTEX_WORDS, type Mesh, type MeshCache } from './mesh'
import { rustLegStationMatrices, rustPrimitive, rustProfileCubeUvs, rustProjectBankUvs } from './sceneMeshKernel'
import type { Finishes } from './finishes'
import type { Piece } from './piece'
import { tiled } from './surface'

// The seated face is hidden. Turn the single drive cap out from the web.
const bolt = packedMesh(rustPrimitive(3))

// Match the unit section and grain direction in engine/drawing/src/belt/supports.rs.
function standChannel() {
  const desc = extrudeDescription([[-0.5, -0.5], [-0.423, 0.39], [0.423, 0.39], [0.5, -0.5],
    [0.478, 0.5], [-0.478, 0.5]], -0.5, 0.5, { axis: 'y' })
  for (let i = 0, j = 0; i < desc.positions.length; i += 3, j += 2) {
    desc.uvs[j] = desc.positions[i + 1]! + 0.5
    desc.uvs[j + 1] = desc.positions[i]! + 0.5
  }
  return mesh(desc)
}
// Build extruded hardware profiles on first use so importing the view chunk can run before the drawing Wasm module is ready.
let channelMesh: Mesh | undefined
function channel(): Mesh {
  return channelMesh ??= standChannel()
}

// One repeat along the rolled section. Keep slots off the top and bottom
// returns and out of the flat cut ends.
const profiles = [0, 1, 2].map(axis => ({ ...CUBE, vertices: rustProfileCubeUvs(CUBE.vertices, axis) }))

// The roller rig has separate links for the sheet and its return. Shape
// each link in its own frame so an opening or a low eye can split either.
function railProfile(points: [number, number][], height: number, depth: number) {
  const outline: [number, number][] = points.map(([y, z]) => [y / height - 0.5, z / depth - 0.5])
  const desc = extrudeDescription(outline, -0.5, 0.5, { axis: 'x' })
  for (let i = 0, j = 0; i < desc.positions.length; i += 3, j += 2) {
    desc.uvs[j] = desc.positions[i]!
    desc.uvs[j + 1] = desc.positions[i + 1]!
  }
  return desc
}

// Match engine/drawing/src/belt/steel.rs in millimetres. Changing depth stretches
// the flat axle seat and leaves the bottom flange and hem at their gauge.
function webAt(h: number) {
  return railProfile([
    [0, 0], [h, 0], [h, 14], [h - 4, 10], [9, 10], [5, 14],
    [5, 21], [12, 21], [12, 25], [3, 25], [0, 22],
  ], h, 10)
}

function sheetAt(h: number, base: number) {
  const a = 0.12 * h, b = h - a
  return railProfile([
    [base, 0], [a, 0], [a + 2, 2], [b - 2, 2], [b, 0], [h, 0], [h, 5], [h - 3, 5],
    [h - 5, 3], [b + 1, 3], [b - 1, 5], [a + 1, 5], [a - 1, 3], [base, 3],
  ], h, 5)
}
let railWebMesh: Mesh | undefined
const flangeHeight = 0.005
let railSeatMesh: Mesh | undefined
let pressedSheetMesh: Mesh | undefined
let foldedLipMesh: Mesh | undefined

function rollerSection(frame: boolean, h: number, w: number, shapes: MeshCache, seated: boolean) {
  if (frame) {
    if (w === 0.01 && h >= 0.1) return h === 0.17 ? (railWebMesh ??= mesh(webAt(170))) : shapes.get(webAt(h * 1000))
    if (w === 0.03 && h === flangeHeight) return railSeatMesh ??= mesh(railProfile([[0, 0], [5, 0], [5, 27], [2, 30], [0, 30]], 5, 30))
  } else {
    if (w === GUARD_THICKNESS && h >= 0.065) {
      if (seated && h === 0.155) return pressedSheetMesh ??= mesh(sheetAt(155, 5))
      return shapes.get(sheetAt(h * 1000, seated ? 5 : 0))
    }
    if (w === 0.02 && h === 0.005) return foldedLipMesh ??= mesh(railProfile([[5, 0], [5, 20], [2, 20], [0, 18], [0, 14], [2, 12], [2, 0]], 5, 20))
  }
}

// The spur's flat sheet also supplies a collision box. Its 5 mm
// overlap joins neighbouring walls across seams. Keep the box intact
// and seat only the visible sheet on the flange.
export function seatGuard(piece: Piece) {
  const { min, max, vertices } = piece.mesh
  const lo = min[1], hi = max[1]
  if (Math.abs(lo + flangeHeight) > 1e-6 || Math.abs(max[2] - min[2] - GUARD_THICKNESS) > 1e-6 || hi <= 0) return
  for (let i = 1; i < vertices.length; i += VERTEX_WORDS) {
    if (vertices[i] !== lo && vertices[i] !== hi) return
  }
  const scale = hi / (hi - lo)
  piece.local[5] = scale
  piece.local[13] = -lo * scale
}

const projected = new WeakMap<Mesh, Mesh>()

// Static straight sections can unwrap once per shared template. Only their
// longitudinal repeat changes with the instance length.
export function formedBank(p: Omit<MeshPart, 'desc'>, shape: Mesh, paints: Finishes) {
  if (!p.instances || p.material || p.scroll || p.spin || p.lamps) return
  const { min, max } = shape
  const x = max[0] - min[0], y = max[1] - min[1], z = max[2] - min[2]
  if (p.finish === 'leg' && (shape.indices.length === 36 || shape.indices.length === channel().indices.length) && x === 1 && y === 1 && z === 1) {
    return { mesh: shape, surface: tiled(paints.surface(p, undefined, 'steel'), 0.35, 72 / 256, 0, 104 / 256) }
  }
  const cap = p.finish === 'bolt' && z < x && z < y
  const web = p.finish === 'frame'
  if (!cap && (!(web || p.finish === 'guard') || x < 3 * z || y <= 0 || x <= 0)) return
  let section = projected.get(shape)
  if (!section) {
    section = { ...shape, vertices: rustProjectBankUvs(shape.vertices, min[0], min[1], x, y) }
    projected.set(shape, section)
  }
  const surface = paints.surface(p, undefined, 'steel')
  if (cap) return { mesh: section, surface: tiled(surface, 48 / 256, 48 / 256, 32 / 256, 224 / 256) }
  return {
    mesh: section, surface,
    stretch: (scale = 1) => tiled(surface, x * scale / (web ? 0.6 : 0.48), (web ? 80 : 72) / 256, 0, (web ? 48 : 140) / 256),
  }
}

/** Roll the two edge beads along a member's long axis at a constant grain pitch. */
export function frameMember(link: RigLink, size: Vec3, paints: Finishes) {
  const [x, y, z] = size
  const axis = x >= y && x >= z ? 0 : y >= z ? 1 : 2
  const base = paints.surface(link, size, link.colorParam || link.color ? 'paint' : 'steel')
  return { mesh: profiles[axis]!, surface: tiled(base, size[axis] / 0.48, 72 / 256, 0, 140 / 256) }
}

export function legPlacement(x: number, height: number, incline: number, baseY: number) {
  return { x: x * Math.cos(incline), height: height + x * Math.sin(incline) - baseY, baseY }
}

export function supports(name: string, shape: RigLegShape, paints: Finishes, incline: number, ctx?: ResolvedContext) {
  const params = paints.params as RigParams
  const num = (k: string, fallback: number) => typeof params[k] === 'number' ? params[k] : fallback
  const width = num(shape.widthParam, 1)
  const frame = legFrameDepth(shape, params)
  const height = num(shape.standParam, frame) - frame
  const pieces: Piece[] = []
  const steel = tiled(paints.surface({ finish: 'leg' }, undefined, 'steel'), 0.35, 72 / 256, 0, 104 / 256)
  const zinc = paints.surface({ finish: 'bolt', castShadow: false }, undefined, 'steel')
  const station = (base: number[], h: number, dir: number, room = Infinity, slope = 0) => {
    const { boxes, bolts } = rustLegStationMatrices(base, width, h, dir, frame, room, slope)
    for (const local of boxes) pieces.push({ link: name, mesh: channel(), local, surface: steel })
    for (const local of bolts) pieces.push({ link: name, mesh: bolt, local, surface: zinc })
  }
  if (shape.arc) {
    if (height < 0.05) return pieces
    const r = num(shape.arc.radiusParam, 1.5)
    for (const s of legStations(r * shape.arc.sweepDeg * Math.PI / 180)) {
      const a = s / r
      station(fromTRS([r * Math.cos(a), 0, -r * Math.sin(a)], qFromAxisAngle([0, 1, 0], a + Math.PI / 2)), height, 0)
    }
  } else {
    const span = num(shape.spanParam, 0)
    const stations = legStations(span, -span / 2)
    const slope = Math.tan(incline), cos = Math.cos(incline)
    for (const [i, x] of stations.entries()) {
      const foot = legPlacement(x, height, incline, legRestDyAt(ctx?.legRests, x))
      const h = foot.height - frame * (1 / cos - 1) - 0.0508 * Math.abs(slope)
      if (h < 0.05) continue
      const dir = x <= 0 ? 1 : -1
      const gap = Math.abs((stations[i + dir] ?? x) - x) * cos
      station(fromTRS([foot.x, foot.baseY, 0]), h, dir, gap / 2 - 0.04, slope)
    }
  }
  return pieces
}

/** Rails and guard panels share the layout's clipping planes and eye clearances. */
export function guardPanels(link: RigLink, size: Vec3, params: RigParams, paints: Finishes, shapes: MeshCache, ctx?: ResolvedContext): Piece[] {
  const side = (link.sideGuard ?? link.sideRail)!
  const { extents, openings, holes } = ctx ?? {}
  const frame = !link.sideGuard
  const [, y, z] = resolvedOffset(link.offset, link.offsetParams, params)
  const [length, h, w] = size
  const formed = h > 0 && (link.finish === 'frame' || link.finish === 'guard')
  const surface = paints.surface(link, size, formed ? 'steel' : undefined)
  // The strip centres and heights are in scripts/build-steel-texture.mjs.
  const web = frame && h >= 0.06
  const center = (web ? 48 : 140) / 256
  const span = (web ? 80 : 72) / 256
  const pitch = web ? 0.6 : 0.48
  // Trim the sheet and its insert at the top of the seat. Extending
  // through it gives both the end cap and underside two visible faces.
  const seated = !frame && formed && w === GUARD_THICKNESS && h >= 0.065 && Math.abs(y - h / 2 + flangeHeight) < 1e-6
  const bottom = seated ? -y : -h / 2
  const stock = formed ? rollerSection(frame, h, w, shapes, seated) : undefined
  const section = (desc: ReturnType<typeof extrudeDescription>) => {
    if (formed) {
      const { positions, uvs } = desc
      for (let i = 0, j = 0; i < positions.length; i += 3, j += 2) {
        uvs[j] = positions[i]! / pitch
        uvs[j + 1] = center + span * positions[i + 1]! / h
      }
    }
    return shapes.get(desc)
  }
  const start = (side === 'left' ? extents?.leftBack : extents?.rightBack) ?? -length / 2
  const end = (side === 'left' ? extents?.leftFront : extents?.rightFront) ?? length / 2
  const gaps = frame ? [] : [...(openings?.[side] ?? [])]
  const pieces: Piece[] = []
  if (!frame) for (const [x, cy] of holes?.[side] ?? []) {
    const y0 = y + bottom, y1 = y + h / 2
    const lo = x - GUARD_HOLE_PANEL / 2, hi = x + GUARD_HOLE_PANEL / 2
    if (!keptSegments(start, end, gaps).some(([a, b]) => lo >= a && hi <= b)) continue
    if (cy - GUARD_HOLE_RADIUS >= y0 && cy + GUARD_HOLE_RADIUS <= y1) {
      const panel = section(guardHolePanelDescription(bottom, h / 2, cy - y, w))
      pieces.push({ mesh: panel, surface, local: fromTRS([x, 0, -w / 2]), link: link.name })
      gaps.push([lo, hi])
    } else if (y0 > cy && y1 < GUARD_EYE_CLEAR) gaps.push([lo, hi])
  }
  const cuts = frame ? extents?.railCuts : openings?.mitres ?? extents?.mitres
  const clip = (x: number, depth: number) => {
    if (!cuts) return 0
    const c = frame ? cutAt(extents?.railCuts, side, x) : mitreAt(openings?.mitres, side, x) || mitreAt(extents?.mitres, side, x)
    if (c === null) return 0
    const d = Math.abs(z) + depth * (z < 0 ? -1 : 1) - cuts.inner
    const flange = frame && Math.abs(z) + w / 2 - cuts.inner > 1e-4 ? railFlangeOffset(c) : 0
    return c * d + flange
  }
  for (const [a, b] of keptSegments(start, end, gaps)) {
    const lo = a + clip(a, -w / 2), hi = b - clip(b, -w / 2)
    const farLo = a + clip(a, w / 2), farHi = b - clip(b, w / 2)
    const fits = Math.max(lo, farLo) < Math.min(hi, farHi)
    if (fits && (lo !== farLo || hi !== farHi)) {
      const shape = extrudeDescription([[lo, -w / 2], [hi, -w / 2], [farHi, w / 2], [farLo, w / 2]], bottom, h / 2, { axis: 'y' })
      pieces.push({ mesh: section(shape), local: fromTRS(), surface, link: link.name })
    } else {
      // At a square junction the flange still steps back, even with no wedge.
      const start = fits ? lo : a, end = fits ? hi : b
      const mid = (start + end) / 2
      // The bottom fold stops before a host rail at a cut. At a square end
      // turn the left member around its up axis to keep both sides in one batch.
      const member = (start !== a || end !== b) && frame ? undefined : stock
      const reverse = member && z < 0
      const paint = formed ? tiled(surface, (reverse ? -1 : 1) * (end - start) / pitch, span, (mid / pitch) % 1, center) : surface
      const local = fromTRS([mid, 0, 0], reverse ? [0, 1, 0, 0] : undefined, [end - start, h, w])
      pieces.push({ mesh: member ?? (formed ? profiles[0]! : CUBE), local, surface: paint, link: link.name })
    }
  }
  return pieces
}
