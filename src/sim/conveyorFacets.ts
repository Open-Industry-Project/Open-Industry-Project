// The conveyor surface-velocity table the contact listener reads: every conveyor body's entries by body key, and the
// native listener's facet table that mirrors them. SimWorld registers a conveyor body here as it builds it, releases
// it with its part, and syncs the table once per step after the behaviors drove the entries and before the solver
// reads them. The gates' constants and the table's layout live in conveyorContacts.ts.
import type Jolt from 'jolt-physics'
import type { ConveyorEntry } from '../core/geometry/collisionShapes'
import { allocFacets, CONVEYOR_TAG, FACET_STRIDE, FLANK_PROTECT_COS, freeFacets, pressureCenterOn, GHOST_MIN_SEPARATION, GHOST_RAM_DEPTH, GHOST_RAM_UP_DOT, GHOST_SPEC_UP_DOT, SEAM_EDGE_DEPTH, SEAM_EDGE_FLAT_COS, seamEdgeNormalCos, STACK_MASS_FACTOR, SURFACE_GATE_COS, syncFacet, syncFacetBlock, writeFacetAxes } from './conveyorContacts'
import type { FacetAxes } from './conveyorContacts'
import type { JoltModule } from './worldTypes'

/** What {@link ConveyorFacets.syncPart} reads of a behavior record, including independently driven copies. */
export interface FacetOwner {
  entry?: ConveyorEntry
  conveyorEntries?: ConveyorEntry[]
  copyDecks?: { entries: ConveyorEntry[] }[]
}

export class ConveyorFacets {
  // One command may drive several bodies. Looking up each part by scanning all bodies
  // makes the first tick and the first tick after an edit quadratic in the deck count.
  private readonly slots = new Map<ConveyorEntry, number[]>()
  /** the Jolt build's conveyor listener (null = ?joltraw) */
  private readonly nativeConveyor: Jolt.ConveyorContactListener | null
  /** Float64 view over the native listener's facet table (see FACET_* constants) */
  private facetTable: Float64Array | null = null
  /** free slot blocks in the facet table (first-fit, coalesced on free) */
  private facetFree: { base: number; count: number }[] = []
  /** bodyKey → allocated facet block, for freeing when the conveyor body is destroyed */
  private readonly facetBlocks = new Map<number, { base: number; entries: ConveyorEntry[] }>()

  /** Installs the contact listener on `system`. benchRaw: no listener at all. */
  constructor(
    private readonly J: JoltModule,
    private readonly system: Jolt.PhysicsSystem,
    opts: { benchRaw: boolean; capacity: number },
  ) {
    // The listener is the fork's C++ class: a contact callback in JS costs a WASM to JS crossing per contact
    // (measured ~12 ms a step at 1000 boxes) and cannot run on the threaded build, whose job threads are JS realms
    // of their own. It runs the ghost gates and the surface-velocity math, fed by a facet table that sync writes
    // each step. The contract is JoltJS.h in the fork.
    const NativeListener = (J as unknown as { ConveyorContactListener: new (cap: number, a: number, b: number, c: number, d: number) => Jolt.ConveyorContactListener }).ConveyorContactListener
    this.nativeConveyor = !opts.benchRaw
      ? new NativeListener(opts.capacity, GHOST_MIN_SEPARATION, GHOST_SPEC_UP_DOT, GHOST_RAM_DEPTH, GHOST_RAM_UP_DOT)
      : null
    if (this.nativeConveyor) {
      // without this a load many times the mass of its pallet presses the pallet into the deck
      this.nativeConveyor.SetStackMassFactor(STACK_MASS_FACTOR)
      // without this a box sliding on two decks at once is turned (FRICTION_AT_PRESSURE_CENTER)
      ;(this.nativeConveyor as unknown as { SetFrictionAtPressureCenter: (on: boolean) => void }).SetFrictionAtPressureCenter(pressureCenterOn())
      // without these every contact is conveyed and every flank gated
      this.nativeConveyor.SetSurfaceGateCos(SURFACE_GATE_COS)
      this.nativeConveyor.SetFlankProtectCos(FLANK_PROTECT_COS)
      // without this a turned box hops a few millimetres at every seam (SEAM_EDGE_NORMAL_COS)
      ;(this.nativeConveyor as unknown as { SetSeamEdgeGate: (normalCos: number, flatCos: number, depth: number) => void }).SetSeamEdgeGate(seamEdgeNormalCos(), SEAM_EDGE_FLAT_COS, SEAM_EDGE_DEPTH)
      // without this cargo sleeps on a slow deck (see keepConveyedAwake)
      this.nativeConveyor.SetKeepConveyedAwake(system)
      const heap = (J as unknown as { HEAPF64: Float64Array }).HEAPF64
      this.facetTable = new Float64Array(heap.buffer, this.nativeConveyor.GetFacetTablePtr(), opts.capacity * FACET_STRIDE)
      this.facetFree = [{ base: 0, count: opts.capacity }]
      system.SetContactListener(this.nativeConveyor)
    }
  }

  /**
   * Register a conveyor body's surface-velocity entries: the map the per-step sync reads, and a facet
   * block advertised through the body's user data (tag bit 31, base slot bits 12..30, count bits
   * 0..11 - the contract in the fork's JoltJS.h). An empty entry list still gets the tag: the body
   * participates in ghost gating only (a conveying rig's frame rail). `key` is the body's bodyKey.
   */
  register(body: Jolt.Body, key: number, entries: ConveyorEntry[], axes?: readonly (FacetAxes | null)[]): void {
    if (!this.nativeConveyor) return
    let base = 0
    let count = entries.length
    if (count > 0) {
      // Even on a large table the per-body count has only 12 bits.
      const block = count < 4096 ? allocFacets(this.facetFree, count) : null
      if (block === null) {
        console.error('[sim] conveyor facet capacity exceeded - body registered for ghost gates only')
        count = 0
      } else {
        base = block
        this.facetBlocks.set(key, { base, entries })
        for (let i = 0; i < count; i++) {
          const entry = entries[i]!
          const slots = this.slots.get(entry)
          if (slots) slots.push(base + i)
          else this.slots.set(entry, [base + i])
        }
        syncFacetBlock(this.facetTable, entries, base)
        writeFacetAxes(this.facetTable, entries.length, axes, base)
      }
    }
    // arithmetic (not |) keeps the value a plain positive double; bits survive the u32 conversion
    body.SetUserData(CONVEYOR_TAG + base * 4096 + count)
  }

  /** forget a conveyor body that is being destroyed, and hand its facet block back */
  release(key: number): void {
    const block = this.facetBlocks.get(key)
    if (!block) return
    const { base, entries } = block
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!
      const slots = this.slots.get(entry)!
      if (slots.length === 1) this.slots.delete(entry)
      else slots.splice(slots.indexOf(base + i), 1)
    }
    freeFacets(this.facetFree, base, entries.length)
    this.facetBlocks.delete(key)
  }

  private write(table: Float64Array, entry: ConveyorEntry): void {
    const slots = this.slots.get(entry)
    if (slots) for (const slot of slots) syncFacet(table, entry, slot)
  }

  /** Only parts called this tick can have changed their surface commands. */
  syncPart(b: FacetOwner): void {
    const table = this.facetTable
    if (!table) return
    if (b.entry && b.entry !== b.conveyorEntries?.[0]) this.write(table, b.entry)
    if (b.conveyorEntries) for (const entry of b.conveyorEntries) this.write(table, entry)
    if (b.copyDecks) for (const deck of b.copyDecks) for (const entry of deck.entries) this.write(table, entry)
  }

  /** Drop every registration when the world goes away. */
  clear(): void {
    this.slots.clear()
    this.facetBlocks.clear()
  }

  /**
   * Call after every physics step. A box riding a running deck starts its sleep test again, so it does not fall
   * asleep there. Jolt calls a body at rest when it travels under 3 cm in half a second, which a box on a deck
   * slower than 0.06 m/s does: a slow belt, or the first moments of a drive's ramp. Asleep it gets no contact
   * callbacks, so the deck's surface velocity never reaches it again. A box held against a stop on a running deck
   * stays awake too, since the deck is still pushing it. A box on a stopped deck sleeps as before, and the deck's
   * start wakes it (SimWorld.wakeCargoOn). The listener notes the bodies and this resets them, because a contact
   * callback may not change a body.
   */
  keepConveyedAwake(): void {
    this.nativeConveyor?.KeepConveyedAwake?.(this.system)
  }

  /** destroy the listener; after the world's JoltInterface is gone */
  dispose(): void {
    if (this.nativeConveyor) {
      this.J.destroy(this.nativeConveyor)
      this.facetTable = null
    }
  }
}
