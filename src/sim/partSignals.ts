import { SignalImage, type SignalValue } from '../core/signalImage'
import { keySetOf } from '../core/watchKeys'

type Tags = Readonly<Record<string, SignalValue>>

/** The controller and link layers are merged before latching. Keep the named
 * snapshots for edge history and recording. Only this tick's slots are mutable. */
export class PartSignals {
  image = new SignalImage([])
  private declared = 0
  private snapshot?: Tags
  readonly changed: number[] = []

  /** Rewiring a PLC input can resend the same output ownership. Keep the
   * latched slots, including any dynamic link names past the declarations. */
  declare(names: readonly string[]): boolean {
    const declared = [...new Set(names)]
    if (declared.length === this.declared && declared.every((name, i) => this.image.names[i] === name)) return false
    this.image = new SignalImage(declared)
    this.declared = this.image.names.length
    this.snapshot = undefined
    return true
  }

  latch(tags: Tags): void {
    this.changed.length = 0
    if (tags === this.snapshot) return
    const old = this.snapshot
    this.snapshot = tags
    let image = this.image
    if (old && keySetOf(tags) === keySetOf(old)) {
      image.latch(tags, false, this.changed)
      return
    }
    // Dynamic SDK keys and external links need not be declared by a PLC.
    // Rebuild from the live set so arbitrary names cannot accumulate.
    let rebuild = false
    let dynamic = 0
    for (const name in tags) {
      const slot = image.slot(name)
      if (slot < 0) { rebuild = true; break }
      if (slot >= this.declared) dynamic++
    }
    if (rebuild || dynamic + this.declared !== image.names.length) {
      const names = image.names.slice(0, this.declared)
      for (const name of Object.keys(tags)) {
        const slot = image.slot(name)
        if (slot < 0 || slot >= this.declared) names.push(name)
      }
      image = this.image = new SignalImage(names)
      // Compare retained names at their new slots, even after a link leaves.
      if (old) for (let i = 0; i < names.length; i++) image.write(i, old[names[i]!])
    }
    image.latch(tags, !old, this.changed)
  }
}
