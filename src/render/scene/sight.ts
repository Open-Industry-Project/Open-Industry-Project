import type { FocusSight } from '../api'

/** how far toward its corners the points tested for sight lie, as a share of the part's half size */
export const SIGHT_SPREAD = 0.6

/** metres before a test point within which another part does not hide it: a guard further off still does */
export const SIGHT_CONTACT = 0.1

/** the most parts tested: each costs nine rays through the scene per camera position */
export const SIGHT_MAX_PARTS = 12

export function clearest<T>(
  positions: readonly T[], parts: readonly { id: string; points: readonly T[] }[],
  clear: (from: T, at: T, id: string) => boolean,
): { index: number; sight: FocusSight } {
  const tested = parts.slice(0, SIGHT_MAX_PARTS)
  const total = tested.reduce((n, t) => n + t.points.length, 0)
  let index = 0
  let bestParts = -1
  let bestPoints = -1
  let bestSeen: number[] = []
  for (let i = 0; i < positions.length; i++) {
    const seen = tested.map((t) => t.points.filter((at) => clear(positions[i]!, at, t.id)).length)
    const shown = seen.filter((n) => n > 0).length
    const points = seen.reduce((a, b) => a + b, 0)
    if (shown > bestParts || (shown === bestParts && points > bestPoints)) {
      bestParts = shown
      bestPoints = points
      bestSeen = seen
      index = i
    }
    if (points === total) break
  }
  return {
    index,
    sight: {
      hidden: tested.flatMap((t, i) => (bestSeen[i]! < t.points.length ? [{ id: t.id, clear: Math.round((bestSeen[i]! / t.points.length) * 100) / 100 }] : [])),
      untested: parts.slice(SIGHT_MAX_PARTS).map((p) => p.id),
    },
  }
}
