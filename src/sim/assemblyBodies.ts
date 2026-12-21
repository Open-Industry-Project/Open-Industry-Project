import { becomesLocal, slotLocal } from '../core/cargoAssembly'
import { CargoGeometry } from '../core/cargoGeometry'
import { ASSEMBLED_MARK, ASSEMBLY_TOLERANCE, OCCUPIED_MARK } from '../core/parts/partPackage'
import { listPackages, registryRevision } from '../core/parts/partRegistry'
import { LAYER_ASSEMBLY, LAYER_HELD_PIECE, LAYER_MOVING } from './layers'
import type { LiveBox } from './worldTypes'

/** The contact rules and the station planner bind the same product and slot keys. */
export class AssemblyCatalog {
  flags = 0
  readonly kernel = new CargoGeometry()
  private revision = -1
  private readonly keys = new Map<string, number>()
  readonly names: string[] = []

  key(name: string | undefined) {
    if (name === undefined) return 0
    let key = this.keys.get(name)
    if (key === undefined) {
      key = this.names.push(name) - 1
      this.keys.set(name, key)
    }
    return key
  }

  bind() {
    if (this.revision === registryRevision()) return
    this.revision = registryRevision()
    this.keys.clear()
    this.names.length = 1
    this.key(ASSEMBLED_MARK)
    this.key(OCCUPIED_MARK)
    const config: number[] = []
    for (const pkg of listPackages()) {
      const decl = pkg.assembly
      if (!decl) continue
      const offset = becomesLocal(decl)
      config.push(this.key(pkg.id), +(decl.mode === 'loose'), this.key(decl.product), this.key(decl.becomes?.part),
        ...offset.p, ...offset.q, decl.slots.length)
      for (const slot of decl.slots) {
        const local = slotLocal(slot)
        config.push(this.key(slot.name), this.key(slot.part), +!!slot.hold, ...local.p, ...local.q, slot.symmetry ?? 0,
          slot.tolerance ?? ASSEMBLY_TOLERANCE, slot.reach ?? Infinity, slot.maxTurn ?? Infinity, slot.after?.length ?? 0)
        if (slot.after) for (const name of slot.after) config.push(this.key(name))
      }
    }
    this.kernel.data(config.length).set(config)
    this.flags = this.kernel.wasm.station_bind()
  }

  products(members: readonly LiveBox[]) {
    this.bind()
    const d = this.kernel.data(members.length)
    for (let i = 0; i < members.length; i++) d[i] = this.key(members[i]!.product)
  }

  members(rows: Float64Array, at: number, members: readonly LiveBox[]) {
    for (const m of members) {
      rows[at++] = m.id
      rows[at++] = this.key(m.product)
      rows[at++] = m.seatOn ?? 0
      rows[at++] = this.key(m.seat)
    }
  }
}

// Layer queries can run while another instance is midway through a seat.
const catalog = new AssemblyCatalog()
const layers = [LAYER_MOVING, LAYER_ASSEMBLY, LAYER_HELD_PIECE]

export function anyAssembly(): boolean {
  catalog.bind()
  return !!(catalog.flags & 2)
}

export function anyAssemblySlots(): boolean {
  catalog.bind()
  return !!(catalog.flags & 1)
}

export function cargoLayer(box: LiveBox, held: boolean): number {
  if (!anyAssembly()) return LAYER_MOVING
  catalog.products(box.unit?.members ?? [box])
  return layers[catalog.kernel.wasm.station_layer(held)]!
}

export function assemblyMarkNames(members: readonly LiveBox[]): Set<string> {
  catalog.products(members)
  const keys = catalog.kernel.data(catalog.kernel.wasm.station_keys())
  return new Set(Array.from(keys, k => catalog.names[k]!))
}

export function assemblyColliders(members: readonly LiveBox[]): boolean[] {
  catalog.bind()
  const n = members.length * 4
  catalog.members(catalog.kernel.data(n), 0, members)
  catalog.kernel.wasm.station_collisions()
  return Array.from(catalog.kernel.data(n).subarray(0, members.length), Boolean)
}
