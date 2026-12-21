// Rigs and held products can pass through solids that never receive a solver
// impulse. Bind ownership after edits and report actual overlaps in drive order.
import type { FlowThrough } from '../core/flow/flowFacts'
import type { PartInstance } from '../core/types'
import type { BodyHolds } from './bodyHolds'
import { solidOwners, type ContactSources, type Owner } from './cargoContacts'
import { boxById, type LiveBox, type RigInstance } from './worldTypes'

// Matches engine/contact/src/driven.rs. Only a declared link may pass through
// a conveying deck. A guard on that same machine is still an obstacle.
const DECK = 0x80000000

interface Mover {
  key: number
  driver: number
  part: string
  link?: string
  cargo?: number
}

function inputs({ system: { module, world } }: ContactSources, count: number) {
  const ptr = module.driven_inputs(world, count)
  return new Uint32Array(module.memory.buffer, ptr, count * 2)
}

export class DrivenContacts {
  private readonly parents = new Map<string, string>()
  private readonly machines = new Map<string, number>()
  private readonly links = new Map<RigInstance, Mover[]>()
  private solids?: ReadonlyMap<number, Owner>
  private readonly requests: Mover[] = []

  constructor(
    private readonly src: () => ContactSources,
    private readonly moved: readonly RigInstance[],
    private readonly holds: BodyHolds,
    private readonly boxes: readonly LiveBox[],
  ) {}

  setParts(parts: readonly PartInstance[]): void {
    this.parents.clear()
    for (const p of parts) if (p.parent) this.parents.set(p.id, p.parent)
    this.solids = undefined
    this.links.clear()
    this.machines.clear()
    this.requests.length = 0
  }

  private machine(id: string): number {
    let key = this.machines.get(id)
    if (key === undefined) this.machines.set(id, key = this.machines.size + 1)
    return key
  }

  private bind(src: ContactSources) {
    const decks = new Set<string>()
    for (const [id, g] of src.groups) {
      const driver = this.machine(id)
      for (const rig of g.rigs ?? []) {
        const crossing = new Set<string>()
        for (const link of rig.geo.links) {
          if (link.conveys) decks.add(`${id}|${link.name}`)
          if (link.throughDeck) crossing.add(link.name)
        }
        this.links.set(rig, rig.bodies.map(rb => ({
          key: rb.id, driver: crossing.has(rb.name) ? driver | DECK : driver, part: id, link: rb.name,
        })))
      }
    }
    const owners = solidOwners(src)
    const rows = inputs(src, owners.size)
    let i = 0
    for (const [key, owner] of owners) {
      const part = owner.part === undefined ? 0 : this.machine(owner.part)
      const deck = owner.deck || (owner.link !== undefined && decks.has(`${owner.part}|${owner.link}`))
      rows[i++] = key
      rows[i++] = deck ? part | DECK : part
    }
    src.system.module.driven_bind(src.system.world)
    return this.solids = owners
  }

  hits(): FlowThrough[] {
    if (!this.holds.holders.size && !this.moved.some(r => r.bodies.length)) return []
    const src = this.src()
    const solids = this.solids ?? this.bind(src)
    const requests = this.requests
    requests.length = 0
    for (const rig of this.moved) {
      const links = this.links.get(rig)
      if (links) for (const link of links) requests.push(link)
    }
    for (const [id, hold] of this.holds.holders) {
      if (hold.kind !== 'grip' || !hold.rig) continue
      const part = (hold.rig as RigInstance).rec?.partId
      if (!part) continue
      const box = boxById(this.boxes, id)
      if (box) requests.push({ key: box.key, driver: this.machine(part), part, cargo: id })
    }
    if (!requests.length) return []
    const rows = inputs(src, requests.length)
    for (let i = 0; i < requests.length; i++) {
      const r = requests[i]!
      rows[i * 2] = r.key
      rows[i * 2 + 1] = r.driver
    }
    const { world, module } = src.system
    const count = module.driven_check(world)
    if (!count) return []
    const ptr = module.driven_hits(world)
    const words = new Uint32Array(module.memory.buffer, ptr, count * 6)
    const data = new Float32Array(words.buffer, ptr, words.length)
    const out: FlowThrough[] = []
    // Several solids can belong to a single link. Keep its first position
    // in the report and the deepest contact from this mover.
    const deepest = new Map<string, FlowThrough>()
    let previous = -1
    for (let i = 0; i < words.length; i += 6) {
      const index = words[i]!
      if (index !== previous) {
        deepest.clear()
        previous = index
      }
      const m = requests[index]!
      const o = solids.get(words[i + 1]!)!
      const depth = data[i + 2]!
      const existing = deepest.get(o.name)
      if (existing) {
        if (depth > existing.depth) existing.depth = depth
        continue
      }
      const hit: FlowThrough = {
        part: m.part,
        ...(m.link !== undefined ? { link: m.link } : {}),
        ...(m.cargo !== undefined ? { cargo: m.cargo } : {}),
        against: o.part === undefined ? {} : o.link === undefined ? { part: o.part } : { part: o.part, link: o.link },
        depth,
        at: [data[i + 3]!, data[i + 4]!, data[i + 5]!],
        ...(o.part !== undefined && (this.parents.get(m.part) === o.part || this.parents.get(o.part) === m.part)
          ? { seated: true } : {}),
      }
      deepest.set(o.name, hit)
      out.push(hit)
    }
    return out
  }
}
