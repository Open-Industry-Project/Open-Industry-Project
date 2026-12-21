import type { Finish, MeshPart, ParamValue } from '../../core/parts/partApi'
import type { PartPackage, RigLink } from '../../core/parts/partPackage'
import type { Vec3 } from '../../core/rig/rigPose'
import type { Textures } from './assets'
import type { Model, Primitive } from './model'
import { BLEND, CAST, FRONT, RECEIVE, TINT, TRIPLANAR, UNLIT, WORLD, finish, physical, rgb, tiled, type Surface } from './surface'

const steel = '/textures/Metal.webp'
const formedSteel = '/textures/FormedSteel.webp'
const looks: Record<Finish, [number, string?, number?]> = {
  frame: [0x56a7c8, steel, 1.5],
  guard: [0xeef1f5, steel, 1.7],
  leg: [0xbcc1c7, steel, 1.55],
  bolt: [0xeceef2, steel, 1.4],
  gapfill: [0xffffff, steel, 1.5],
  roller: [0xf4f7fa, '/textures/RollerMetal.webp', 1.05],
  belt: [0xffffff, '/textures/BeltFabric.jpg'],
  tread: [0xffffff, '/textures/TreadPlate.webp'],
  deck: [0x9a9ea3, '/textures/BuildingFloor.webp'],
  mesh: [0x9aa3ad],
}

export function warmConveyors(textures: Textures) {
  for (const name of ['belt', 'roller'] as const) textures.map(looks[name][1]!)
  textures.map(formedSteel)
}

// Texture repeats per metre, metallic fraction and roughness. Rollers
// use local coordinates so their grain turns with the drive.
const metals: Partial<Record<Finish, [number, number, number]>> = {
  frame: [1.4, 0.05, 0.39], guard: [1.6, 0.76, 0.44], gapfill: [1.4, 0.05, 0.39],
  roller: [3, 0.92, 0.31], leg: [1.4, 0.7, 0.54], bolt: [2, 0.86, 0.35],
}

const walkway = {
  deck: { normal: '/textures/DeckSolidNormal.webp', metalness: 0, roughness: 0.85 },
  tread: { normal: '/textures/TreadPlateNormal.webp', metalness: 0.3, roughness: 0.55 },
}

export function boxFaceExtent([x, y, z]: Vec3): [number, number] {
  if (y <= x && y <= z) return [x, z]
  return x <= z ? [z, y] : [x, y]
}

export function paramColor(tint: unknown) {
  if (typeof tint === 'string' && /^#[\da-f]{6}([\da-f]{2})?$/i.test(tint)) return rgb(tint.slice(0, 7))
}

function belt(variant: unknown): string {
  if (variant === 'alternate') return '/textures/BeltFabricArrows.jpg'
  if (variant === 'modular') return '/textures/BeltModular.webp'
  if (variant === 'slat') return '/textures/BeltSlat.webp'
  return '/textures/BeltFabric.jpg'
}

export function modelSurface(textures: Textures, file: string, model: Model, part: Primitive): Surface {
  const mat = part.material
  const resolve = (i?: number) => i !== undefined && model.images[i] ? textures.embedded(file + '#' + i, model.images[i]!) : 0
  const map = resolve(mat.image)
  const flags = CAST | RECEIVE | (mat.doubleSided ? 0 : FRONT) | (mat.blend ? BLEND : 0) |
    (mat.unlit ? UNLIT : 0) | (part.tint ? TINT : 0)
  const [r, g, b] = mat.color
  const e = mat.emissive
  const paint = finish(e && mat.emission === undefined ? [r + e[0], g + e[1], b + e[2]] : mat.color, flags, mat.blend ? mat.alpha : 1, map)
  return mat.unlit ? paint : physical(paint, mat.metalness, mat.roughness, resolve(mat.normal), resolve(mat.orm),
    e?.some(x => x > 0) ? resolve(mat.emission) : 0)
}

interface Appearance {
  finish?: Finish
  material?: string
  color?: Vec3
  colorParam?: string
  opacity?: number
  metalness?: number
  roughness?: number
  castShadow?: boolean
  doubleSided?: boolean
}

export class Finishes {
  constructor(readonly textures: Textures, readonly pkg: PartPackage, readonly params: Readonly<Record<string, ParamValue>>) {}

  surface(spec: Appearance, size?: Vec3, strip?: 'steel' | 'paint'): Surface {
    const { pkg, params, textures } = this
    const role = spec.finish ?? 'mesh'
    const [color, texture, intensity] = looks[role]
    const mat = spec.material ? pkg.materials?.find(m => m.id === spec.material) : undefined
    const asset = mat?.albedo ? pkg.assets?.find(a => a.id === mat.albedo) : undefined
    const map = mat?.pattern ? textures.pattern(mat.pattern) : asset ? textures.map(asset) : strip ? textures.map(formedSteel) :
      role === 'belt' ? textures.map(belt(params.beltTexture)) : texture ? textures.map(texture) : 0
    const param = spec.colorParam ?? (role === 'belt' ? 'beltColor' : undefined)
    const tint = param && params[param]
    const channel = (id?: string) => {
      const image = id && pkg.assets?.find(a => a.id === id)
      return image ? textures.map(image) : 0
    }
    const fromParam = paramColor(tint)
    const [r, g, b] = fromParam ?? spec.color ?? mat?.color ?? rgb(mat && map ? 0xffffff : color)
    // The strip's midtone is 147 sRGB. Keep a user's paint near its chosen colour.
    const boost = strip === 'paint' ? 3.4 : mat?.triplanar?.boost ?? intensity ?? 1
    const double = spec.doubleSided || role === 'frame' || role === 'guard' || role === 'belt' || role === 'gapfill'
    const flags = (double ? 0 : FRONT) | RECEIVE | ((spec.castShadow ?? role !== 'roller') && (spec.opacity ?? 1) >= 1 ? CAST : 0)
    const surface = finish([r * boost, g * boost, b * boost], flags, spec.opacity, map)
    if (fromParam) surface.tintParam = param
    const orm = channel(mat?.orm)
    const path = !mat && (role === 'tread' || role === 'deck') ? walkway[role] : undefined
    const normal = channel(mat?.normal) || (path && size ? textures.map(path.normal) : 0)
    const preset = mat ? undefined : metals[role]
    const tri = mat?.triplanar ?? (preset ? { scale: preset[0], space: role === 'roller' ? 'object' : 'world' } : undefined)
    const plain = !mat && !spec.finish && !spec.color && !spec.colorParam
    const metalness = spec.metalness ?? mat?.metalness ?? path?.metalness ?? preset?.[1] ?? (orm ? 1 : tri && !mat?.pattern ? 0.9 : mat || role === 'belt' ? 0 : plain ? 0.4 : 0.3)
    const beltFinish = !mat && role === 'belt'
      ? (params.beltTexture === 'modular' || params.beltTexture === 'slat' ? 0.44 : 0.76)
      : undefined
    const roughness = spec.roughness ?? mat?.roughness ?? path?.roughness ?? preset?.[2] ?? beltFinish ??
      (orm ? 1 : tri && !mat?.pattern ? 0.35 : plain ? 0.5 : 0.6)
    const paint = physical(surface, metalness, roughness, normal, orm)
    if (strip) return paint
    if (map && path) {
      if (!size) return tiled({ ...paint, flags: paint.flags | TRIPLANAR | WORLD }, 2, 2)
      const [u, v] = boxFaceExtent(size)
      return tiled(paint, 2 * Math.max(0.01, u), 2 * Math.max(0.01, v))
    }
    if (map && tri) {
      paint.flags |= TRIPLANAR | (tri.space === 'world' ? WORLD : 0)
      return tiled(paint, tri.scale, tri.scale)
    }
    return map && role === 'belt' ? tiled(paint, 1, 1) : paint
  }

  procedural(p: Omit<MeshPart, 'desc'>) {
    const geo = this.pkg.geometry
    // Procedural roller tubes cast shadows. The SDK opts out for axle stubs.
    const spec = p.finish === 'roller' && p.castShadow === undefined ? { ...p, castShadow: true } : p
    const base = p.finish || p.material || geo.kind !== 'drawn' || !geo.conveys ? this.surface(spec) : this.surface({ ...p, finish: 'belt' })
    return p.scroll && base.map ? tiled(base, 1, 1) : base
  }

  model(file: string, model: Model, part: Primitive, link?: RigLink) {
    const shape = link?.shape
    const name = part.material.name
    const ownsLens = link?.lamps?.some(l => l.material === name)
    const override = shape?.kind === 'mesh' && (shape.materials?.[name] ?? (ownsLens ? undefined : shape.material))
    if (override) return this.surface({ material: override, colorParam: link?.colorParam, doubleSided: part.material.doubleSided })
    if (!ownsLens && link?.finish) return this.surface({ finish: link.finish, doubleSided: part.material.doubleSided })
    return modelSurface(this.textures, file, model, part)
  }
}
