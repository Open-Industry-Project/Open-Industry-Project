import { geometry } from '../core/cargoGeometry'
import type { Body, RigidWorld } from './rigidWorld'
import type { CargoRegistry } from './cargoRegistry'
import type { LiveBox, PartGroup } from './worldTypes'

/** Preserve the reach before an edit destroys the bodies. */
export function wakeBounds(bodies: readonly Body[]): Float64Array {
  const d = geometry.data(bodies.length * 6)
  for (let i = 0; i < bodies.length; i++) d.set(bodies[i]!.bounds, i * 6)
  geometry.wasm.wake_bounds()
  return d.slice()
}

export function visitCargoNear(cargo: CargoRegistry, reach: Float64Array, visit: (box: LiveBox) => void): void {
  const nearby = cargo.deckRows(reach)
  const boxes = cargo.boxes
  const count = nearby?.length ?? boxes.length
  if (!count) return
  const d = geometry.data(reach.length + count * 7)
  d.set(reach)
  for (let i = 0, o = reach.length; i < count; i++, o += 7) {
    const box = boxes[nearby ? nearby[i]! : i]!
    d[o] = box.key
    d.set(box.body.bounds, o + 1)
  }
  const n = geometry.wasm.wake_contacts(reach.length / 6)
  for (let i = 0; i < n; i++) {
    const row = d[reach.length + i]!
    visit(boxes[nearby ? nearby[row]! : row]!)
  }
}

/** Keep the old and new locations separate so a move doesn't wake stock in between. */
export class EditWake {
  private readonly areas: Float64Array[] = []

  constructor(private readonly cargo: CargoRegistry) {}

  include(group: PartGroup | undefined): void {
    if (!group || !this.cargo.boxes.length) return
    if (group.bodies.length) this.areas.push(wakeBounds(group.bodies))
    for (const id of group.boxIds) {
      const box = this.cargo.slots.get(id)
      if (box) this.areas.push(wakeBounds([box.body]))
    }
  }

  apply(bodies: RigidWorld, groundChanged: boolean): void {
    const activate = (box: LiveBox): void => {
      if (!box.body.active) bodies.wake(box.body.id)
    }
    if (groundChanged) this.cargo.boxes.forEach(activate)
    else for (const area of this.areas) visitCargoNear(this.cargo, area, activate)
    this.cargo.activity.invalidate()
  }
}
