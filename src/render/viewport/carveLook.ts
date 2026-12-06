// What a carved body is made of on screen (cargo.carve): the base colour, metalness and roughness of the stock's own
// colliding links, the links the carve draws as the block. The first of them that declares a colour (`color`, or a
// `colorParam` read off the body's params) gives the look, with the SDK's defaults for a tinted link where it leaves
// metalness or roughness out. A stock that declares none is bare aluminium. The colour is the bright face a tool
// leaves; the uncut faces of the stock are drawn a little duller (cargoCarve.ts TINT_STOCK).

import { Color } from 'three'
import type { CargoShapeRef } from '../../core/frame'
import { getPackage, registryRevision } from '../../core/parts/partRegistry'
import { rigLinkEmitsBody } from '../../core/rig/rigLinkBody'

/** One carved stock's material. */
export interface CarveLook {
  /** the same key for the same look, so bodies of one material share their materials */
  key: string
  /** linear 0..1 */
  color: [number, number, number]
  metalness: number
  /** the declared roughness, or null for the tool-mark map's own (about 0.3) */
  roughness: number | null
}

/** the SDK's metalness and roughness of a tinted primitive link that leaves them out (partPackage.ts RigLink) */
const LINK_METALNESS = 0.3
const LINK_ROUGHNESS = 0.6

/** bare aluminium: the near-white face a tool leaves, fully metallic, the tool marks setting the roughness */
export const ALUMINIUM: CarveLook = look(linear('#f3f5f7'), 1, null)

const cache = new WeakMap<CargoShapeRef, { rev: number; look: CarveLook }>()

/** the look of carved cargo shape `ref`: its stock links' declared material, or {@link ALUMINIUM}. Cached per ref. */
export function carveLookOf(ref: CargoShapeRef): CarveLook {
  const rev = registryRevision()
  const hit = cache.get(ref)
  if (hit && hit.rev === rev) return hit.look
  const found = declaredLook(ref)
  cache.set(ref, { rev, look: found })
  return found
}

function declaredLook(ref: CargoShapeRef): CarveLook {
  const pkg = getPackage(ref.packageId)
  if (!pkg || pkg.geometry.kind !== 'rig') return ALUMINIUM
  const params = ref.params as Record<string, unknown>
  for (const link of pkg.geometry.links) {
    if (link.array || !rigLinkEmitsBody(link, params)) continue
    let color: [number, number, number] | null = null
    if (link.colorParam) {
      const v = params[link.colorParam] ?? pkg.params[link.colorParam]?.default
      if (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v)) color = linear(v)
    }
    if (!color && link.color) color = [link.color[0], link.color[1], link.color[2]]
    if (color) return look(color, link.metalness ?? LINK_METALNESS, link.roughness ?? LINK_ROUGHNESS)
  }
  return ALUMINIUM
}

function look(color: [number, number, number], metalness: number, roughness: number | null): CarveLook {
  return { key: `${color.map((c) => c.toFixed(4)).join(',')}|${metalness}|${roughness ?? 'marks'}`, color, metalness, roughness }
}

/** an sRGB hex colour as linear 0..1, as three's `color.set` reads it */
function linear(hex: string): [number, number, number] {
  const c = new Color(hex)
  return [c.r, c.g, c.b]
}
