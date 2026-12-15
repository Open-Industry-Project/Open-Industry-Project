import { bedOf } from '../conveyor/conveyorBeds'
import { conveyorSpeedParams } from '../conveyor/conveyorDirection'
import { conveyingSurfaceAt } from '../conveyor/conveyorSurface'
import type { PartInstance } from '../types'

const CELL = 4 // metres
const MAX_CELLS = 64

interface Deck {
  part: PartInstance
  reach2: number
  order: number
}

/** Index the same reach used by the distance test. A point needs only its
 * floor cell and the long decks kept separately to bound storage per part. */
export class ConveyorSupport {
  private readonly columns = new Map<number, Map<number, Deck[]>>()
  private readonly wide: Deck[] = []

  constructor(parts: readonly PartInstance[]) {
    for (let order = 0; order < parts.length; order++) {
      const part = parts[order]!
      if (conveyorSpeedParams(part).speed === undefined) continue
      const bed = bedOf(part)
      if (!bed) continue
      const radius = bed.reach() + 0.05
      const deck = { part, order, reach2: radius * radius }
      const [x, , z] = part.position
      const x0 = Math.floor((x - radius) / CELL)
      const x1 = Math.floor((x + radius) / CELL)
      const z0 = Math.floor((z - radius) / CELL)
      const z1 = Math.floor((z + radius) / CELL)
      // Extreme coordinates can make incrementing a cell number stop progressing.
      if (!Number.isSafeInteger(x0) || !Number.isSafeInteger(x1) ||
          !Number.isSafeInteger(z0) || !Number.isSafeInteger(z1) ||
          (x1 - x0 + 1) * (z1 - z0 + 1) > MAX_CELLS) {
        this.wide.push(deck)
        continue
      }
      for (let i = x0; i <= x1; i++) {
        let column = this.columns.get(i)
        if (!column) this.columns.set(i, column = new Map())
        for (let j = z0; j <= z1; j++) {
          let cell = column.get(j)
          if (!cell) column.set(j, cell = [])
          cell.push(deck)
        }
      }
    }
  }

  under(x: number, z: number, bottom: number, tol: number): string | null {
    const cell = this.columns.get(Math.floor(x / CELL))?.get(Math.floor(z / CELL))
    let best: Deck | undefined
    let bestGap = Infinity
    for (let pass = 0; pass < 2; pass++) {
      const decks = pass === 0 ? cell : this.wide
      if (!decks) continue
      for (const deck of decks) {
        const p = deck.part
        const ox = x - p.position[0]
        const oz = z - p.position[2]
        if (ox * ox + oz * oz > deck.reach2) continue
        const s = conveyingSurfaceAt(p, x, z, bottom)
        if (!s) continue
        const gap = Math.abs(bottom - s.y)
        // Scene order breaks equal-height ties, including across the two lists.
        if (gap <= tol && (gap < bestGap || (gap === bestGap && best && deck.order < best.order))) {
          best = deck
          bestGap = gap
        }
      }
    }
    return best?.part.id ?? null
  }
}
