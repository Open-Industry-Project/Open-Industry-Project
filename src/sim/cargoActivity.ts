import type { RigidWorld } from './rigidWorld'
import { CargoPoseChanges } from './cargoPoseChanges'
import type { LiveBox } from './worldTypes'

/** Pose changes are per row. Sleep and deck starts belong to the physical
 * body shared by every piece of a load, even when its pose hasn't changed. */
export class CargoActivity {
  readonly poses = new CargoPoseChanges()
  private readonly awake = new Map<number, boolean>()
  private readonly started = new Set<number>()
  deckWakes = 0
  deckResets = 0

  begin(): void {
    this.invalidate()
    if (this.started.size) this.started.clear()
    this.deckWakes = this.deckResets = 0
  }

  invalidate(): void {
    if (this.awake.size) this.awake.clear()
  }

  active(box: LiveBox): boolean {
    const known = this.awake.get(box.key)
    if (known !== undefined) return known
    const active = box.body.active
    this.awake.set(box.key, active)
    return active
  }

  /** Deck starts are processed together after sensing. Overlapping decks
   * and multiple pieces of one unit need just one sleep timer reset. */
  startDeck(box: LiveBox, bodies: Pick<RigidWorld, 'wake'>): void {
    if (this.started.has(box.key)) return
    this.started.add(box.key)
    if (this.active(box)) {
      bodies.wake(box.body.id)
      this.deckResets++
    } else {
      bodies.wake(box.body.id)
      this.awake.delete(box.key)
      this.deckWakes++
    }
  }
}
