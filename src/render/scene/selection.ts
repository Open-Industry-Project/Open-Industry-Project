import type { Factory } from './factory'
import { rgba } from './ink'
import type { Target } from './piece'
import { rustPackHighlights } from './sceneMeshKernel'
import { rowOf, type Instance, type SceneTable } from './table'
import type { Warehouse } from './warehouse'

export class Selection {
  private parts = new Set<string>()
  private ids: readonly string[] = []
  private rig: { partId: string; linkName: string } | null = null
  private revision = -1
  private hierarchy = -1
  private focused?: string
  private sent = false

  constructor(private factory: Factory, private warehouse: Warehouse, private table: SceneTable<Target>) {}

  choose(ids: readonly string[]) {
    if (ids.length === this.ids.length && ids.every((id, i) => id === this.ids[i])) return
    this.ids = ids.slice()
    this.focused = ids.at(-1)
    this.hierarchy = -1
  }

  highlight(link: { partId: string; linkName: string } | null) {
    if (link?.partId === this.rig?.partId && link?.linkName === this.rig?.linkName) return
    this.rig = link
    this.revision = -1
  }

  flush(viewer: { highlight(pairs: Uint32Array): void }) {
    if (this.hierarchy !== this.factory.hierarchyRevision) {
      this.hierarchy = this.factory.hierarchyRevision
      this.parts = this.factory.members(this.ids)
      this.revision = -1
    }
    if (this.revision === this.table.revision) return
    this.revision = this.table.revision
    if (!this.parts.size && !this.rig && !this.sent) return
    const rows: Instance<Target>[] = []
    const rig = this.rig
    const add = (s: Instance<Target>) => {
      if (s.owner.volume) return
      const { partId, link } = s.owner
      if (partId && (this.parts.has(partId) || (partId === rig?.partId && link === rig.linkName))) rows.push(s)
    }
    for (const id of this.parts) {
      const m = this.factory.machines.get(id)
      if (m) for (const { slot } of m.slots) add(slot)
      if (this.warehouse.building.id === id) for (const s of this.warehouse.instances()) add(s)
    }
    if (rig && !this.parts.has(rig.partId)) {
      const m = this.factory.machines.get(rig.partId)
      if (m) for (const { slot } of m.slots) add(slot)
    }
    for (const b of this.factory.cargo.members(this.parts)) {
      for (const { item } of b.slots) add(item)
    }
    const rowIds = new Uint32Array(rows.length)
    const colors = new Uint32Array(rows.length)
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!, { partId, link } = row.owner
      const active = this.parts.size > 1 && partId === this.focused
      const node = rig && partId === rig.partId && link === rig.linkName
      rowIds[i] = rowOf(row)
      colors[i] = node ? rgba(0x52daff) : active ? rgba(0xffe4c8) : rgba(0xf7c89e, 0.78)
    }
    const words = rustPackHighlights(rowIds, colors)
    viewer.highlight(words)
    this.sent = words.length !== 0
  }
}
