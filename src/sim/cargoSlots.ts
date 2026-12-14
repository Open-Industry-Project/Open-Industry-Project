import type { LiveBox } from './worldTypes'

/** Slots stay with a body until it leaves. The compact row order remains the order
 *  used by physics queries, tie breaks and recordings. Only ids escape the run. */
export class CargoSlots {
  private readonly byId = new Map<number, number>()
  private readonly live: (LiveBox | undefined)[] = []
  private readonly free: number[] = []
  private rows = new Uint32Array(0)

  constructor(private readonly boxes: LiveBox[]) {}

  get byRow(): Uint32Array { return this.rows }

  get(id: number): LiveBox | undefined {
    const slot = this.byId.get(id)
    return slot === undefined ? undefined : this.live[slot]
  }

  add(box: LiveBox): void {
    const row = this.boxes.length
    if (row === this.rows.length) {
      const next = new Uint32Array(Math.max(32, row * 2))
      next.set(this.rows)
      this.rows = next
    }
    const slot = this.free.pop() ?? this.live.length
    if (slot === this.live.length) this.live.push(box)
    else this.live[slot] = box
    this.byId.set(box.id, slot)
    this.rows[row] = slot
    this.boxes.push(box)
  }

  remove(row: number): void {
    const slot = this.rows[row]!
    this.byId.delete(this.boxes[row]!.id)
    this.live[slot] = undefined
    this.free.push(slot)
    this.rows.copyWithin(row, row + 1, this.boxes.length)
    this.boxes.splice(row, 1)
  }
}
