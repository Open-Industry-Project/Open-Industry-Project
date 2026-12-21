import type { CargoRegistry } from '../../src/sim/cargoRegistry'
import type { SimWorld } from '../../src/sim/world'

/** Only the warmup inspects individual bodies. The timed passes use the
 * corresponding fixed tick to group measurements without querying Contacts. */
export class PhysicsProfile {
  private previous = new Map<number, boolean>()
  private current = new Map<number, boolean>()
  readonly wakes = new Set<number>()
  readonly full = new Set<number>()
  readonly denseDelta = new Set<number>()
  private activated = 0
  private slept = 0
  private deckWakes = 0
  private deckResets = 0
  private peak = 0
  private contacts = new Map<string, number>()

  sample(world: SimWorld, tick: number): void {
    const { cargo } = world as unknown as { cargo: CargoRegistry }
    cargo.stepSnapshot()
    const { activity, boxes } = cargo
    const changes = activity.poses
    if (changes.full) this.full.add(tick)
    else if (changes.length > Math.max(16, boxes.length >>> 3)) this.denseDelta.add(tick)
    this.deckWakes += activity.deckWakes
    this.deckResets += activity.deckResets
    this.current.clear()
    let count = 0
    for (const box of boxes) {
      if (this.current.has(box.key)) continue
      const active = activity.active(box)
      this.current.set(box.key, active)
      if (active) count++
      const was = this.previous.get(box.key)
      if (was === false && active) {
        this.activated++
        this.wakes.add(tick)
      } else if (was && !active) this.slept++
    }
    this.peak = Math.max(this.peak, count)
    const old = this.previous
    this.previous = this.current
    this.current = old
    // A geometric contact query is expensive. Sample one frame per second
    // and count the machines touching awake cargo, excluding the floor.
    if (tick % world.hz !== 0) return
    const contacts = world.cargoContacts()
    for (const box of boxes) if (this.previous.get(box.key)) {
      for (const name of contacts.get(box.id) ?? []) {
        if (name === 'floor' || name.startsWith('cargo ')) continue
        this.contacts.set(name, (this.contacts.get(name) ?? 0) + 1)
      }
    }
  }

  report(names: Map<string, string>): void {
    console.log('Cargo physics over 90s', {
      peakAwake: this.peak, wakes: this.activated, sleeps: this.slept,
      deckWakes: this.deckWakes, deckTimerResets: this.deckResets,
      fullSnapshots: this.full.size, additionalDeltaTicks: this.denseDelta.size,
      awakeContactsSampledAt1Hz: [...this.contacts].sort((a, b) => b[1] - a[1]).slice(0, 8)
        .map(([key, count]) => [names.get(key.split(' (')[0]!), key, count]),
    })
  }
}
