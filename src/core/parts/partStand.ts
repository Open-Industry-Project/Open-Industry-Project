// A legged deck's stand (its `rest: 'surfaceBelow'` param: how far the deck stands above what its legs reach) when a
// part is placed or moved with no viewport. The editor's drop and drag re-rest it by casting down through the drawn
// scene (controller/snapRest.ts resurfaceRest). The agent door and the command lines have no drawn scene, so they use
// these two rules: a part placed at a height stands on the floor, and a part moved keeps its legs on the surface they
// reached. A platform deck under part of a run is the host's per-leg fix (legRests.ts), measured from the floor.

import { standToFloor } from '../stand'
import type { PartInstance } from '../types'
import { surfaceBelowParam } from './partGeometry'
import { getPackage } from './partRegistry'

/** the shortest stand any rest path writes (controller/drag.ts, snapRest.ts) */
const MIN_STAND = 0.1

/** the stand of a part last at height `y`: its own value, else the floor's, else the package default */
function standOf(part: PartInstance, name: string, y: number): number | null {
  const v = (part as { params?: Record<string, unknown> }).params?.[name]
  if (typeof v === 'number' && v > 0) return v
  const floor = standToFloor(y)
  if (floor !== undefined) return floor
  const d = part.type === 'part' ? getPackage(part.packageId)?.params[name]?.default : undefined
  return typeof d === 'number' && d > 0 ? d : null
}

function withStand<T extends PartInstance>(part: T, name: string, stand: number): T {
  return { ...part, params: { ...(part as { params?: object }).params, [name]: Math.max(MIN_STAND, stand) } } as T
}

/**
 * `part`, placed at its position, with its legs reaching the floor. Unchanged when it has no stand param, when
 * `given` (the params the caller set) names it, or when its origin is not above the floor.
 */
export function standOnFloor<T extends PartInstance>(part: T, given?: Readonly<Record<string, unknown>>): T {
  const name = surfaceBelowParam(part)
  if (!name || (given && name in given)) return part
  const h = standToFloor(part.position[1])
  return h !== undefined ? withStand(part, name, h) : part
}

/** `parts` with a floor-reaching stand on each one that has none of its own; the same array when all do. */
export function fillMissingStands(parts: readonly PartInstance[]): readonly PartInstance[] {
  let changed = false
  const out = parts.map((p) => {
    const next = standOnFloor(p, (p as { params?: Record<string, unknown> }).params)
    if (next !== p) changed = true
    return next
  })
  return changed ? out : parts
}

/**
 * `part` after its origin moved up by `dy`, its legs still on the surface they reached: the stand grows by `dy`.
 * Unchanged when it has no stand param, when `given` names it, or when `dy` is 0.
 */
export function carryStand<T extends PartInstance>(part: T, dy: number, given?: Readonly<Record<string, unknown>>): T {
  if (Math.abs(dy) < 1e-9) return part
  const name = surfaceBelowParam(part)
  if (!name || (given && name in given)) return part
  const cur = standOf(part, name, part.position[1] - dy)
  return cur === null ? part : withStand(part, name, cur + dy)
}
