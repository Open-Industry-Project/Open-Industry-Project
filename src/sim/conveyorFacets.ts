// Solver slots for each command, including linked deck copies.
// The native table and its write flags share a lifetime.
import type { Body, RigidWorld } from './rigidWorld'
import type { ConveyorEntry } from '../core/geometry/collisionShapes'
import { allocFacets, freeFacets, syncFacet, syncFacetBlock, writeFacetAxes, writeLinearVelocity } from './conveyorContacts'
import type { DriveTable, FacetAxes } from './conveyorContacts'

/** What {@link ConveyorFacets.syncPart} reads of a behavior record, including independently driven copies. */
export interface FacetOwner {
  movingDeck?: boolean
  entry?: ConveyorEntry
  conveyorEntries?: ConveyorEntry[]
  copyDecks?: { entries: ConveyorEntry[] }[]
}

export interface LinearDrive {
  angles: Float64Array
  publish(data: Float64Array, offset: number, inclines: number): void
}

export class ConveyorFacets {
  // One command may drive several bodies. Looking up each part by scanning all bodies
  // makes the first tick and the first tick after an edit quadratic in the deck count.
  private readonly slots = new Map<ConveyorEntry, number[]>()

  slotsFor(entry: ConveyorEntry): readonly number[] {
    return this.slots.get(entry) ?? []
  }

  private facetFree: { base: number; count: number }[] = []
  /** bodyKey → allocated facet block, for freeing when the conveyor body is destroyed */
  private readonly facetBlocks = new Map<number, { base: number; entries: ConveyorEntry[] }>()

  private capacity = 0

  constructor(private readonly system: RigidWorld, private readonly options: { benchRaw: boolean; capacity: number }) {
    if (!options.benchRaw) {
      // Negative controls for the contact tests.
      const probe = globalThis as { __oipNoPressureCenter?: boolean; __oipNoSeamGate?: boolean; __oipNoSeams?: boolean }
      if (probe.__oipNoPressureCenter) system.module.reference_friction(system.world)
      if (probe.__oipNoSeamGate || probe.__oipNoSeams) system.module.reference_edges(system.world, !!probe.__oipNoSeamGate)
    }
  }

  private get facetTable() {
    return this.capacity ? this.system.drives.values : null
  }

  register(body: Body, key: number, entries: ConveyorEntry[], axes?: readonly (FacetAxes | null)[]): void {
    if (this.options.benchRaw) return
    if (!entries.length) return this.system.deck(body.id, 0, 0)
    const count = entries.length
    let base = allocFacets(this.facetFree, count)
    if (base === null) {
      const extra = Math.max(count, this.capacity || this.options.capacity)
      freeFacets(this.facetFree, this.capacity, extra)
      this.system.reserveDrives(this.capacity += extra)
      base = allocFacets(this.facetFree, count)!
    }
    this.facetBlocks.set(key, { base, entries })
    for (let i = 0; i < count; i++) {
      const entry = entries[i]!
      const slots = this.slots.get(entry)
      if (slots) slots.push(base + i)
      else this.slots.set(entry, [base + i])
    }
    syncFacetBlock(this.system.drives, entries, base)
    writeFacetAxes(this.facetTable, entries.length, axes, base)
    this.system.deck(body.id, base, count)
  }

  /** forget a conveyor body that is being destroyed, and hand its facet block back */
  release(key: number): void {
    const block = this.facetBlocks.get(key)
    if (!block) return
    const { base, entries } = block
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!
      const slots = this.slots.get(entry)!
      slots.splice(slots.indexOf(base + i), 1)
      if (!slots.length) this.slots.delete(entry)
    }
    freeFacets(this.facetFree, base, entries.length)
    this.facetBlocks.delete(key)
  }

  /** Bind the slots once per plan. Release removes them from the same lists
   * before another body can reuse them. Only velocity changes on these decks. */
  bindLinear(b: FacetOwner): LinearDrive | undefined {
    const table = this.facetTable
    if (!table || !b.conveyorEntries?.length || b.copyDecks || b.movingDeck ||
        (b.entry && b.entry !== b.conveyorEntries[0])) return
    const targets: { tan?: { x: number; y: number }; slots: number[] }[] = []
    for (const entry of b.conveyorEntries) {
      const slots = this.slots.get(entry)
      if (entry.kind !== 'linear' || !slots) return
      targets.push({ tan: entry.tan, slots })
    }
    const inclines = targets.filter(t => t.tan)
    const angles = new Float64Array(inclines.length * 3)
    for (let i = 0; i < inclines.length; i++) {
      const tan = inclines[i]!.tan!
      angles[3*i] = tan.x
      angles[3*i+1] = tan.y
    }
    return { angles, publish: (data, offset, inclines) => {
      const table = this.system.drives
      for (const { tan, slots } of targets) {
        const o = tan ? inclines : offset
        if (tan) inclines += 3
        for (const slot of slots) writeLinearVelocity(table, slot, data[o]!, data[o+1]!, data[o+2]!)
      }
    } }
  }

  private write(table: DriveTable, entry: ConveyorEntry): void {
    const slots = this.slots.get(entry)
    if (slots) for (const slot of slots) syncFacet(table, entry, slot)
  }

  /** Only parts called this tick can have changed their surface commands. */
  syncPart(b: FacetOwner): void {
    if (!this.capacity || !b.entry && !b.conveyorEntries && !b.copyDecks) return
    const table = this.system.drives
    if (b.entry && b.entry !== b.conveyorEntries?.[0]) this.write(table, b.entry)
    if (b.conveyorEntries) for (const entry of b.conveyorEntries) this.write(table, entry)
    if (b.copyDecks) for (const deck of b.copyDecks) for (const entry of deck.entries) this.write(table, entry)
  }

  get surfaces(): Readonly<Float64Array> | null {
    return this.facetBlocks.size ? this.facetTable : null
  }

  /** Drop every registration when the world goes away. */
  clear(): void {
    this.slots.clear()
    this.facetBlocks.clear()
  }

}
