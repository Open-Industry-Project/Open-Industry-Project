/** Live signed interlock speed. The frame, flow tracker and state hash all
 * read the same cells. Only SDK interlocks require a previous-tick snapshot. */
export class ConveyorState {
  private readonly slots = new Map<string, number>()
  private readonly free: number[] = []
  private values = new Float64Array(0)
  private previous = new Float64Array(0)

  get size(): number { return this.slots.size }

  get(id: string): number | undefined {
    const slot = this.slots.get(id)
    return slot === undefined ? undefined : this.values[slot]
  }

  set(id: string, value: number): void {
    let slot = this.slots.get(id)
    if (slot === undefined) {
      slot = this.free.pop() ?? this.slots.size
      if (slot === this.values.length) {
        const next = new Float64Array(Math.max(16, slot * 2))
        next.set(this.values)
        this.values = next
      }
      this.slots.set(id, slot)
    }
    this.values[slot] = value
  }

  delete(id: string): boolean {
    const slot = this.slots.get(id)
    if (slot === undefined) return false
    this.free.push(slot)
    return this.slots.delete(id)
  }

  /** A latch is read only within one parts phase. Sleep records keep its
   * identity to detect changes, so a new latch can reuse the same buffer. */
  latch(): ConveyorLatch {
    if (this.previous.length !== this.values.length) this.previous = new Float64Array(this.values.length)
    this.previous.set(this.values)
    return new ConveyorLatch(this.slots, this.previous)
  }
}

export class ConveyorLatch {
  constructor(private readonly slots: ReadonlyMap<string, number>, private readonly values: Float64Array) {}

  running(id: string): boolean {
    const slot = this.slots.get(id)
    return slot === undefined || this.values[slot] !== 0
  }
}

export type Interlocks = ConveyorLatch | Record<string, number>
