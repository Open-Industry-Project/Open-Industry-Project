// The conveyor surface-velocity table the contact listener reads: every conveyor body's entries by body key, and the
// native listener's facet table that mirrors them. SimWorld registers a conveyor body here as it builds it, releases
// it with its part, and syncs the table once per step after the behaviors drove the entries and before the solver
// reads them. The gates' constants and the table's layout live in conveyorContacts.ts.
import type Jolt from 'jolt-physics'
import type { ConveyorEntry } from '../core/geometry/collisionShapes'
import { allocFacets, CONVEYOR_TAG, FACET_CAPACITY, FACET_STRIDE, FLANK_PROTECT_COS, freeFacets, pressureCenterOn, FRICTION_COUPLING, GHOST_MIN_SEPARATION, GHOST_RAM_DEPTH, GHOST_RAM_UP_DOT, GHOST_SPEC_UP_DOT, SEAM_EDGE_DEPTH, SEAM_EDGE_FLAT_COS, seamEdgeNormalCos, STACK_MASS_FACTOR, SURFACE_GATE_COS, syncFacet, syncFacetBlock, writeFacetAxes } from './conveyorContacts'
import type { FacetAxes } from './conveyorContacts'
import type { JoltModule } from './worldTypes'

/** What {@link ConveyorFacets.syncPart} reads of a behavior record, and the lookup it keeps on it. */
export interface FacetOwner {
  entry?: ConveyorEntry
  conveyorEntries?: ConveyorEntry[]
  copyDecks?: { entries: ConveyorEntry[] }[]
  facetSlots?: { rev: number; entries: ConveyorEntry[]; slots: number[] }
}

export class ConveyorFacets {
  // body id -> surface-velocity entries. A single-shape conveyor body maps to a
  // one-element array; a compound conveyor body maps to one entry per sub-shape,
  // indexed by the sub-shape's 1-based user data.
  private readonly conveyors = new Map<number, ConveyorEntry[]>()
  /** the Jolt build's conveyor listener (null = ?joltraw) */
  private readonly nativeConveyor: Jolt.ConveyorContactListener | null
  /** Float64 view over the native listener's facet table (see FACET_* constants) */
  private facetTable: Float64Array | null = null
  /** free slot blocks in the facet table (first-fit, coalesced on free) */
  private facetFree: { base: number; count: number }[] = []
  /** bodyKey → allocated facet block, for freeing when the conveyor body is destroyed */
  private readonly facetBlocks = new Map<number, { base: number; count: number }>()

  /** Installs the contact listener on `system`. benchRaw: no listener at all. */
  constructor(
    private readonly J: JoltModule,
    private readonly system: Jolt.PhysicsSystem,
    opts: { benchRaw: boolean },
  ) {
    // The listener is the fork's C++ class: a contact callback in JS costs a WASM to JS crossing per contact
    // (measured ~12 ms a step at 1000 boxes) and cannot run on the threaded build, whose job threads are JS realms
    // of their own. It runs the ghost gates and the surface-velocity math, fed by a facet table that sync writes
    // each step. The contract is JoltJS.h in the fork.
    const NativeListener = (J as unknown as { ConveyorContactListener: new (cap: number, a: number, b: number, c: number, d: number) => Jolt.ConveyorContactListener }).ConveyorContactListener
    this.nativeConveyor = !opts.benchRaw
      ? new NativeListener(FACET_CAPACITY, GHOST_MIN_SEPARATION, GHOST_SPEC_UP_DOT, GHOST_RAM_DEPTH, GHOST_RAM_UP_DOT)
      : null
    if (this.nativeConveyor) {
      this.nativeConveyor.SetFrictionCoupling(FRICTION_COUPLING)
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
      this.facetTable = new Float64Array(heap.buffer, this.nativeConveyor.GetFacetTablePtr(), FACET_CAPACITY * FACET_STRIDE)
      this.facetFree = [{ base: 0, count: FACET_CAPACITY }]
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
    this.rev++
    this.conveyors.set(key, entries)
    if (!this.nativeConveyor) return
    let base = 0
    let count = entries.length
    if (count > 0) {
      const block = allocFacets(this.facetFree, count)
      if (block === null) {
        // table exhausted (4096 facets ≈ hundreds of conveyors): degrade this body to gates-only
        // rather than failing the build; carry loss is visible, so log loudly
        console.error('[sim] conveyor facet table full - body registered for ghost gates only')
        count = 0
      } else {
        base = block
        this.facetBlocks.set(key, { base, count })
        syncFacetBlock(this.facetTable, entries, base)
        writeFacetAxes(this.facetTable, entries.length, axes, base)
      }
    }
    // arithmetic (not |) keeps the value a plain positive double; bits survive the u32 conversion
    body.SetUserData(CONVEYOR_TAG + base * 4096 + count)
  }

  /** forget a conveyor body that is being destroyed, and hand its facet block back */
  release(key: number): void {
    this.rev++
    this.conveyors.delete(key)
    const block = this.facetBlocks.get(key)
    if (block) {
      freeFacets(this.facetFree, block.base, block.count)
      this.facetBlocks.delete(key)
    }
  }

  /**
   * Push every conveyor's current entry values into the native facet table, once per step after
   * behaviors ran (SDK belts recompute their `tan` facets' vx/vy/vz each tick; PLC speed changes
   * mutate entries live). O(total facets) double writes (hundreds). Must complete before Jolt's Step, which reads the
   * table (on job threads in the multithreaded build).
   */
  sync(): void {
    if (!this.nativeConveyor) return
    for (const [key, arr] of this.conveyors) {
      if (arr.length === 0) continue
      const block = this.facetBlocks.get(key)
      if (block) syncFacetBlock(this.facetTable, arr, block.base)
    }
  }

  /** moves when a body is registered or released: a part's kept slots (syncPart) are looked up again */
  private rev = 0

  /**
   * Push one part's entries into the native facet table. SimWorld calls it for the parts whose scripts ran this
   * step: only they can have driven an entry (deckDrive.ts), and a line's surfaces are mostly at a steady speed.
   * Writing all 2,700 of a large line's every step took longer than its physics. Where the part's entries are in
   * the table is looked up once and kept on `b.facetSlots` until a body is registered or released.
   */
  syncPart(b: FacetOwner): void {
    const t = this.facetTable
    if (!this.nativeConveyor || !t) return
    let at = b.facetSlots
    if (!at || at.rev !== this.rev) {
      // every slot that holds one of the part's entries: an entry can stand in more than one registered body
      at = b.facetSlots = { rev: this.rev, entries: [], slots: [] }
      const own = new Set<ConveyorEntry>(b.conveyorEntries)
      if (b.entry) own.add(b.entry)
      if (b.copyDecks) for (const cd of b.copyDecks) for (const e of cd.entries) own.add(e)
      if (own.size > 0) {
        for (const [key, arr] of this.conveyors) {
          const block = this.facetBlocks.get(key)
          if (!block) continue
          for (let i = 0; i < arr.length; i++) {
            const e = arr[i]
            if (e && own.has(e)) {
              at.entries.push(e)
              at.slots.push(block.base + i)
            }
          }
        }
      }
    }
    const { entries, slots } = at
    for (let i = 0; i < entries.length; i++) syncFacet(t, entries[i]!, slots[i]!)
  }

  /** drop every registration (the world's bodies are going) */
  clear(): void {
    this.rev++
    this.conveyors.clear()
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
