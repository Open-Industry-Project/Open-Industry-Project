import type { Body, RigidWorld } from './rigidWorld'
import { conveyorEndsOf } from '../core/parts/partGeometry'
import type { PartInstance } from '../core/types'
import type { PartGroup } from './worldTypes'
import { layoutData, layoutKernel } from './layoutKernel'

/** Resolve authored end positions here. Rust pairs adjoining faces in placement order. */
export function buttedPairs(parts: readonly PartInstance[]): [string, string][] {
  const rows: number[] = []
  for (const [i, part] of parts.entries()) {
    for (const e of conveyorEndsOf(part)) rows.push(i, e.x, e.y, e.z, e.outX, e.outZ)
  }
  if (!rows.length) return []
  layoutData(rows.length).set(rows)
  const pairs = layoutData(layoutKernel().seams())
  const out: [string, string][] = []
  for (let i = 0; i < pairs.length; i += 2) out.push([parts[pairs[i]!]!.id, parts[pairs[i + 1]!]!.id])
  return out
}

export class ConveyorSeams {
  readonly active = (globalThis as { __oipNoSeams?: boolean }).__oipNoSeams !== true

  constructor(private readonly system: RigidWorld) {}

  sync(parts: readonly PartInstance[], groups: ReadonlyMap<string, PartGroup>): void {
    if (!this.active) return
    this.system.seam(0, 0)
    for (const [a, b] of buttedPairs(parts)) {
      const ga = groups.get(a)
      const gb = groups.get(b)
      if (!ga || !gb) continue
      for (const ba of conveying(ga)) for (const bb of conveying(gb)) this.system.seam(ba.id, bb.id)
    }
  }
}

function conveying(group: PartGroup): Body[] {
  if (group.conveyorKeys.length === 0) return []
  const keys = new Set(group.conveyorKeys)
  return group.bodies.filter((b) => keys.has(b.id))
}
