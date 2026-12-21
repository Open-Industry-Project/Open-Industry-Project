import type { BodyHolder, LiveBox } from './worldTypes'
import type { RigidWorld } from './rigidWorld'

function scratch({ module, world }: RigidWorld, length: number) {
  const ptr = module.scratch(world, length)
  return new Uint32Array(module.memory.buffer, ptr, length)
}

export const holdKind = { pin: 1, pilot: 2, grip: 3 } as const

/** Project a whole body's ownership change onto the host's rig references. */
export function holdCargo(system: RigidWorld, id: number, holders: Map<number, BodyHolder>, holder?: BodyHolder) {
  const n = system.module.cargo_hold(system.world, id, holder ? holdKind[holder.kind] : 0)
  if (!n) throw Error('Unknown cargo id ' + id)
  for (const member of scratch(system, n)) {
    if (holder) holders.set(member, holder)
    else holders.delete(member)
  }
}

/** Rust assigns logical product ids and stable slots. Host objects follow
 * the same row order as the solver's pose and change columns. */
export class CargoSlots {
  private rows?: Uint32Array
  private radius?: number

  constructor(private readonly system: RigidWorld, private readonly boxes: LiveBox[]) {}

  invalidate(): void {
    this.rows = this.radius = undefined
  }

  get spawned(): number {
    return this.system.module.cargo_spawned(this.system.world) >>> 0
  }

  get maxRadius(): number {
    return this.radius ??= this.system.module.cargo_radius(this.system.world)
  }

  skipTo(spawned: number): void {
    if (spawned !== (spawned >>> 0) || !this.system.module.cargo_skip(this.system.world, spawned))
      throw Error('Invalid cargo sequence')
  }

  get byRow(): Uint32Array {
    if (!this.rows) {
      const { module, world } = this.system
      const count = this.boxes.length
      const ptr = module.cargo_slots(world, count)
      if (!ptr) throw Error('Cargo slot layout mismatch')
      // Flow callbacks can grow the contact heap during a read.
      this.rows = new Uint32Array(module.memory.buffer, ptr, count).slice()
    }
    return this.rows
  }

  row(id: number): number {
    return id === (id >>> 0) ? this.system.module.cargo_row(this.system.world, id) : -1
  }

  get(id: number): LiveBox | undefined {
    const row = this.row(id)
    return row < 0 ? undefined : this.boxes[row]
  }

  add(box: LiveBox): number {
    const id = this.system.module.cargo_add(this.system.world, box.hx, box.hy, box.hz) >>> 0
    if (!id) throw Error('Cargo id limit exceeded')
    this.invalidate()
    box.id = id
    this.boxes.push(box)
    return id
  }

  /** The last departing piece releases the shared body. */
  remove(row: number): boolean {
    const result = this.system.module.cargo_remove(this.system.world, row, this.boxes[row]!.id)
    if (!result) throw Error('Cargo removal layout mismatch')
    this.invalidate()
    this.boxes.splice(row, 1)
    return result === 1
  }

  private select(members: readonly LiveBox[]) {
    const ids = scratch(this.system, members.length)
    for (let i = 0; i < members.length; i++) ids[i] = members[i]?.id ?? 0
  }

  plan(members: readonly LiveBox[], assembly: boolean) {
    this.select(members)
    const count = this.system.module.cargo_plan(this.system.world, members.length, assembly)
    if (count === -2) return 'unchanged'
    if (count < 0) return null
    const rows = scratch(this.system, count)
    const split = rows[0]! + 1
    return {
      roots: Array.from(rows.subarray(1, split), id => this.get(id)!),
      dropped: Array.from(rows.subarray(split), id => this.get(id)!),
    }
  }

  bind(members: readonly LiveBox[]) {
    this.select(members)
    if (!this.system.module.cargo_bind(this.system.world, members.length)) throw Error('Invalid cargo assembly')
  }

  split(anchor: number) {
    if (!this.system.module.cargo_split(this.system.world, anchor)) throw Error('Unknown cargo unit')
  }
}
