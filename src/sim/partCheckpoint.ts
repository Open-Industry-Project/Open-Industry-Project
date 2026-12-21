import type { BehaviorBus } from './behaviorBus'
import type { CargoRegistry } from './cargoRegistry'
import { partTags } from './embeddedBehavior'
import type { BehaviorRecord, LiveBox } from './worldTypes'

/** Preserve the last published commands separately from the next inputs.
 * Running a part to reconstruct its outputs could repeat a pickup or release. */
function output(bus: BehaviorBus, b: BehaviorRecord) {
  const { partId, pos, fwd, mobile, joints, grips, gripsOn, measuredJoints, heldGrips, heldWidths, feedbackRev,
    calmRev, lamps, squash, values, displays, subPoses, copySpeeds, beamList, beamsClear, wasConveying,
    wasDeckConveying, wasOwnDriveRunning } = b
  return {
    partId, tags: b.tags, beamHits: b.beamHits,
    beamBoxes: b.beamBoxes && Object.entries(b.beamBoxes).map(([name, box]) => [name, box.id] as const),
    fields: { pos, fwd, mobile, joints, grips, gripsOn, measuredJoints, heldGrips, heldWidths, feedbackRev,
      calmRev, lamps, squash, values, displays, subPoses, copySpeeds, beamList, beamsClear, wasConveying,
      wasDeckConveying, wasOwnDriveRunning, zoneSpeeds: b.zoneSpeeds },
    counter: b.counter && bus.counters.snapshot(b.counter),
    speed: partId ? bus.conveyorSpeeds.get(partId) : undefined,
    motion: partId ? bus.conveyorMotion.get(partId) : undefined,
    entry: b.entry, entries: b.conveyorEntries,
    copies: b.copyDecks?.map(({ entries, was }) => ({ entries, was })),
  }
}

export function captureOutputs(bus: BehaviorBus) {
  const saved = structuredClone(bus.behaviors.map(b => output(bus, b)))
  return (fresh: BehaviorBus, cargo: CargoRegistry) => {
    const rows = structuredClone(saved)
    fresh.restoreWriters(rows.map(row => row.tags))
    rows.forEach((row, i) => {
      const b = fresh.behaviors[i]!
      if (b.partId !== row.partId) throw Error('Checkpoint part order mismatch')
      Object.assign(b, row.fields)
      const tags = partTags(b.handle)
      if (tags) {
        tags.cur = fresh.tags
        tags.driven = fresh.driven
      }
      if (row.counter) b.counter = fresh.counters.restoreForCheckpoint(row.counter)
      if (row.partId && row.speed !== undefined) fresh.setConveyorSpeed(row.partId, row.speed, row.motion)
      // Facet slots are indexed by the original entry objects.
      if (row.entry) Object.assign(b.entry!, row.entry)
      row.entries?.forEach((entry, j) => Object.assign(b.conveyorEntries![j]!, entry))
      row.copies?.forEach(({ entries, was }, j) => {
        const deck = b.copyDecks![j]!
        deck.was = was
        entries.forEach((entry, k) => Object.assign(deck.entries[k]!, entry))
      })
      fresh.setBeams(b, row.beamHits)
      if (row.beamBoxes) {
        const boxes: Record<string, LiveBox> = {}
        for (const [name, id] of row.beamBoxes) {
          const box = cargo.slots.get(id)
          if (box) boxes[name] = box
        }
        b.beamBoxes = boxes
      }
    })
  }
}
