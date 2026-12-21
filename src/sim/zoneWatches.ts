import { CargoGeometry } from '../core/cargoGeometry'
import { zoneKey, type BreakpointHit, type ZoneBreakpoint } from '../core/flow/flowFacts'
import type { ZoneBox } from './cargoSensing'
import type { StepClock } from './worldTypes'

interface ZoneWatch {
  rule: ZoneBreakpoint
  key: string
  index: number
}

/** Keep zone membership through a transition from a compiled line to
 * general contact. Each sensor supplies the ids it saw on this tick. */
export class ZoneWatches {
  constructor(private readonly clock: StepClock, private readonly hz: number) {}

  private readonly history = new CargoGeometry()
  private readonly watches = new Map<string, Map<string, ZoneWatch[]>>()
  zoneHit?: Extract<BreakpointHit, { kind: 'zone' }>
  onZoneLog?: (hit: Extract<BreakpointHit, { kind: 'zone' }>) => void

  private triggerZone(watch: ZoneWatch, cargo: number, t: number, z: ZoneBox): void {
    const { rule } = watch
    const hit: Extract<BreakpointHit, { kind: 'zone' }> = {
      kind: 'zone', zoneKey: watch.key, exit: rule.exit, part: rule.part, link: z.name, cargo, t, at: [z.cx, z.cy, z.cz],
    }
    if (rule.logOnly) this.onZoneLog?.(hit)
    else this.zoneHit ??= hit
  }

  watchZones(zones: readonly ZoneBreakpoint[] = []): void {
    if (!zones.length && !this.watches.size) return
    const prior = new Map<string, number>()
    for (const links of this.watches.values()) {
      for (const group of links.values()) for (const w of group) prior.set(w.key, w.index)
    }
    this.watches.clear()
    const layout = this.history.data(zones.length)
    for (const [index, rule] of zones.entries()) {
      let links = this.watches.get(rule.part)
      if (!links) this.watches.set(rule.part, links = new Map())
      let group = links.get(rule.link)
      if (!group) links.set(rule.link, group = [])
      const key = zoneKey(rule)
      layout[index] = prior.get(key) ?? -1
      group.push({ rule, key, index })
    }
    this.history.wasm.watch_layout()
  }

  capture() {
    if (!this.watches.size && !this.zoneHit) return () => undefined
    const rules: ZoneBreakpoint[] = []
    for (const links of this.watches.values()) {
      for (const group of links.values()) for (const watch of group) rules[watch.index] = watch.rule
    }
    const saved = structuredClone({ rules, hit: this.zoneHit })
    const members = this.history.data(this.history.wasm.watch_snapshot()).slice()
    return (target: ZoneWatches) => {
      const { rules, hit } = structuredClone(saved)
      target.watchZones(rules)
      target.zoneHit = hit
      target.history.data(members.length).set(members)
      if (!target.history.wasm.watch_restore()) throw Error('Checkpoint zone layout mismatch')
    }
  }

  get watchingZones(): boolean { return this.watches.size > 0 }

  beginZone(part: string | undefined, z: ZoneBox) {
    return part && this.watches.size ? this.watches.get(part)?.get(z.name) : undefined
  }

  visitZone(watching: ZoneWatch[], z: ZoneBox, id: number, now: number): void {
    for (const watch of watching) {
      const { rule } = watch
      if (this.history.wasm.watch_arrival(watch.index, id, rule.cargo ?? 0) && !rule.exit)
        this.triggerZone(watch, id, now, z)
    }
  }

  finishZone(watching: ZoneWatch[], z: ZoneBox, now: number): void {
    for (const watch of watching) {
      const n = this.history.wasm.watch_finish(watch.index, !!watch.rule.exit)
      if (!n) continue
      for (const cargo of this.history.data(n)) {
        this.triggerZone(watch, cargo, now, z)
        if (!watch.rule.logOnly) break
      }
    }
  }

  /** Compiled outlets already identify cases, including arrivals they
   * remove before physics. Feed those ids to the same breakpoints. */
  sampleZone(part: string, z: ZoneBox, ids: readonly number[]): void {
    const watching = this.beginZone(part, z)
    if (!watching) return
    const now = this.clock.step / this.hz
    for (const id of ids) this.visitZone(watching, z, id, now)
    this.finishZone(watching, z, now)
  }
}
