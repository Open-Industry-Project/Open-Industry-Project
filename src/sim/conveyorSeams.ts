// Which conveyor bodies meet at a seam, told to the engine (the forked jolt-physics build's ConveyorSeams).
//
// The engine drops the contact a carton's edge makes with an edge inside one body, where a face next to it already
// carries the carton there. Two conveyors butted end to end are two bodies, so the seam between them kept that
// contact, and a carton hopped and slowed crossing it. The contact listener's seam-edge gate drops it by how deep
// and how tilted it is, which fails where cargo rests deeper than the gate reaches: on a slope, as deep as the
// solver's penetration slop. Measured on two roller sections in line at 15 degrees: 71 to 88% of line speed for a
// step, a hop of up to 14 mm, and up to 143 mm behind.
//
// With two bodies linked here, the engine collides the carton against both when it tests either, and removes the
// edge between them as it does inside one body. It needs what the engine's own removal needs: the two decks share
// the corners of the edge they meet at, so equal widths, in line. Anything else is left to the gate.
import type Jolt from 'jolt-physics'
import { conveyorEndsOf } from '../core/parts/partGeometry'
import type { PartInstance } from '../core/types'
import { bodyKey } from './worldTypes'
import type { JoltModule, PartGroup } from './worldTypes'

/** ends within this distance, in plan and in height, touch */
const BUTT_TOL = 0.05
/** two ends face each other when their outward directions oppose this closely */
const OPPOSED_DOT = -0.9

interface NativeSeams {
  Clear(): void
  Link(a: Jolt.BodyID, b: Jolt.BodyID): void
}

type End = ReturnType<typeof conveyorEndsOf>[number]

/** The pairs of parts whose conveying ends butt: an end of one within BUTT_TOL of an end of the other, facing it. */
export function buttedPairs(parts: readonly PartInstance[]): [string, string][] {
  // ends filed by the cell they fall in, so a long line costs its length and not its square
  const cells = new Map<string, { id: string; end: End }[]>()
  const cellOf = (v: number): number => Math.floor(v / (BUTT_TOL * 2))
  const out: [string, string][] = []
  const seen = new Set<string>()
  for (const part of parts) {
    const ends = conveyorEndsOf(part)
    for (const end of ends) {
      const cx = cellOf(end.x)
      const cy = cellOf(end.y)
      const cz = cellOf(end.z)
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dz = -1; dz <= 1; dz++) {
            for (const other of cells.get(`${cx + dx},${cy + dy},${cz + dz}`) ?? []) {
              if (other.id === part.id) continue
              const ex = end.x - other.end.x
              const ez = end.z - other.end.z
              if (ex * ex + ez * ez > BUTT_TOL * BUTT_TOL || Math.abs(end.y - other.end.y) > BUTT_TOL) continue
              if (end.outX * other.end.outX + end.outZ * other.end.outZ > OPPOSED_DOT) continue
              const key = `${other.id}\n${part.id}`
              if (seen.has(key)) continue
              seen.add(key)
              out.push([other.id, part.id])
            }
          }
        }
      }
    }
    for (const end of ends) {
      const key = `${cellOf(end.x)},${cellOf(end.y)},${cellOf(end.z)}`
      const list = cells.get(key)
      if (list) list.push({ id: part.id, end })
      else cells.set(key, [{ id: part.id, end }])
    }
  }
  return out
}

export class ConveyorSeams {
  /** null when a probe switched it off: every seam is then left to the contact listener's gate */
  private readonly native: NativeSeams | null

  constructor(
    private readonly J: JoltModule,
    system: Jolt.PhysicsSystem,
  ) {
    const Native = (J as unknown as { ConveyorSeams: new (system: Jolt.PhysicsSystem) => NativeSeams }).ConveyorSeams
    // a probe may switch it off for a comparison
    const off = (globalThis as { __oipNoSeams?: boolean }).__oipNoSeams === true
    this.native = off ? null : new Native(system)
  }

  /** whether the engine removes seam edges between linked bodies */
  get active(): boolean {
    return this.native !== null
  }

  /** Link the conveying bodies of every two parts whose ends butt. Called when a part was built or removed. */
  sync(parts: readonly PartInstance[], groups: ReadonlyMap<string, PartGroup>): void {
    if (!this.native) return
    this.native.Clear()
    for (const [a, b] of buttedPairs(parts)) {
      const ga = groups.get(a)
      const gb = groups.get(b)
      if (!ga || !gb) continue
      for (const ba of conveying(ga)) for (const bb of conveying(gb)) this.native.Link(ba.GetID(), bb.GetID())
    }
  }

  /** Before the physics system goes: the engine's collision is put back to its own. */
  dispose(): void {
    if (this.native) this.J.destroy(this.native as unknown as Jolt.BodyID)
  }
}

/** a part's bodies that are registered as conveyors */
function conveying(group: PartGroup): Jolt.Body[] {
  if (group.conveyorKeys.length === 0) return []
  const keys = new Set(group.conveyorKeys)
  return group.bodies.filter((b) => keys.has(bodyKey(b)))
}
