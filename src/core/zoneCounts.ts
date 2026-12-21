// What a part's detection zones (rig links with a `zone`, read by ctx.zone) hold in a stopped scene: the authored
// cargo, counted exactly as the sim counts live cargo (zoneBox.ts). The idle
// actuation preview feeds these to a behavior, so a machine whose state depends on what it holds previews truthfully:
// a pallet dispenser with pallets authored in its magazine settles holding them up on its forks, not parked under
// them with the stack drawn in mid-air.

import type { BoxFrame } from './frame'
import type { PartPackage } from './parts/partPackage'
import type { RigParams } from './rig/rigPose'
import type { SdkPart } from './types'
import { bodyInZone, zoneBoxes } from './zoneBox'

/** Cargo in each of `part`'s zones, from `cargo` (the stopped scene's buildAuthoredCargoFrame). Undefined when the part has no zones. */
export function authoredZoneCounts(part: SdkPart, pkg: PartPackage, cargo: BoxFrame): Record<string, number> | undefined {
  if (pkg.geometry.kind !== 'rig') return undefined
  const params = part.params as RigParams
  const scale = typeof params.scale === 'number' && params.scale > 0 ? params.scale : 1
  const zones = zoneBoxes(part, pkg.geometry, scale)
  if (zones.length === 0) return undefined
  const { positions: p, quats: q, halfExtents: h } = cargo
  const counts: Record<string, number> = {}
  for (const z of zones) {
    let n = 0
    for (let i = 0; i < cargo.count; i++) {
      const a = i * 3, b = i * 4
      if (bodyInZone(z, p[a]!, p[a + 1]!, p[a + 2]!, q[b]!, q[b + 1]!, q[b + 2]!, q[b + 3]!, h[a]!, h[a + 1]!, h[a + 2]!)) n++
    }
    counts[z.name] = n
  }
  return counts
}

/** A moved sensor cannot change an unchanged magazine's contents. Discard counts on any cargo change. */
export function memoizeAuthoredZoneCounts(): typeof authoredZoneCounts {
  type Entry = { pkg: PartPackage; counts: ReturnType<typeof authoredZoneCounts> }
  let last: BoxFrame | undefined
  let cache = new WeakMap<SdkPart, Entry>()
  return (part, pkg, frame) => {
    if (frame !== last) {
      last = frame
      cache = new WeakMap()
    }
    const hit = cache.get(part)
    if (hit?.pkg === pkg) return hit.counts
    const counts = authoredZoneCounts(part, pkg, frame)
    cache.set(part, { pkg, counts })
    return counts
  }
}
