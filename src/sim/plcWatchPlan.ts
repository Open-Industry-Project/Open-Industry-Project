import { memoryTable, overlayTable, type WatchLayout, type WatchRange, type WatchValue } from '../core/watchTable'
import type { WatchPlan } from '../plc/types'

// Compact programs are cheaper to publish by name than as a whole 64 KiB page.
const JSON_WATCH_VALUES = 4096

interface Program {
  readonly compactStorage: boolean
  watchPlan(): WatchPlan | null
}

export function indexedWatch(links: readonly Program[]) {
  let total = 0
  for (const link of links) {
    // The Rust image can store a private array as one bulk region even
    // when the editor would list each of its elements.
    if (link.compactStorage) return true
    const { layout } = link.watchPlan()!
    total += layout.keys.length
    // Ranges describe unlisted array elements and function block members.
    // A named frame also loses the write rules for kept and edge inputs.
    if (total > JSON_WATCH_VALUES || layout.ranges?.length) return true
  }
  return false
}

interface Region { layout: WatchLayout; size: number }

/** Programs keep their attachment order in memory. The default controller
 * is indexed last so it owns a global name shared by several controllers. */
export function mergeWatchLayouts(rows: readonly Region[], main: number): Region {
  if (rows.length === 1) return rows[0]!
  let size = 0
  const offsets = rows.map(row => {
    const base = size
    size += row.size
    return base
  })
  if (size > 2 ** 32) throw Error('PLC watch exceeds the 32-bit address space')
  const positions = new Map<string, number>()
  const keys: string[] = [], addresses: number[] = [], types: number[] = []
  const ranges = new Map<string, WatchRange>()
  function include(i: number) {
    const layout = rows[i]!.layout
    const base = offsets[i]!
    for (let j = 0; j < layout.keys.length; j++) {
      const key = layout.keys[j]!
      let k = positions.get(key)
      if (k === undefined) {
        k = keys.length
        positions.set(key, k)
        keys.push(key)
      }
      addresses[k] = base + layout.addrs[j]!
      types[k] = layout.kinds[j]!
    }
    for (const r of layout.ranges ?? []) ranges.set(r.key.toUpperCase(), { ...r, addr: base + r.addr })
  }
  for (let i = 0; i < rows.length; i++) if (i !== main) include(i)
  if (main >= 0) include(main)
  const layout: WatchLayout = { keys, addrs: Uint32Array.from(addresses), kinds: Uint8Array.from(types),
    ...(ranges.size && { ranges: [...ranges.values()] }) }
  return { size, layout }
}

export interface FrameWatch {
  layout: WatchLayout
  bytes(): ArrayBuffer
}

type Table = Readonly<Record<string, WatchValue>>

/** A group may replace an arena on restart. Keep the checked layout and
 * resolve the current buffers before reading them at a step boundary. */
export function groupWatch(members: readonly { controller: string | null; host: Program; networkOnly: boolean }[]) {
  const active = members.filter(m => !m.networkOnly)
  const main = active.findIndex(m => m.controller === null)
  const rows: (Region & { host: Program; view: Uint8Array<ArrayBuffer> })[] = []
  for (const { host } of active) {
    const plan = host.watchPlan()
    if (!plan) return null
    rows.push({ host, layout: plan.layout, size: plan.memory.byteLength, view: new Uint8Array(plan.memory) })
  }
  if (!rows.length) return null
  let live: Table | undefined
  function refresh() {
    for (const row of rows) {
      const plan = row.host.watchPlan()!
      plan.refresh?.()
      if (plan.memory !== row.view.buffer) {
        if (plan.memory.byteLength !== row.size) throw Error('PLC watch size changed without reattaching')
        row.view = new Uint8Array(plan.memory)
        live = undefined
      }
    }
  }
  const indexed = (rows.length === 1 && main === 0) || indexedWatch(rows.map(r => r.host))
  const merged = indexed ? mergeWatchLayouts(rows, main) : null
  return {
    frame: merged && {
      layout: merged.layout,
      bytes() {
        refresh()
        if (rows.length === 1) return rows[0]!.view.buffer.slice(0)
        // Copy straight into the transferable. Only a published watch frame
        // needs all the controllers' values at once.
        const out = new Uint8Array(merged.size)
        let base = 0
        for (const row of rows) {
          out.set(row.view, base)
          base += row.size
        }
        return out.buffer
      },
    },
    // Breakpoints only read selected keys. Reuse views over the active
    // arenas without gathering or transferring a frame on every step.
    values() {
      refresh()
      if (!live) {
        const include = (i: number) => {
          const row = rows[i]!
          const table = memoryTable(row.layout, row.view.buffer)
          live = live ? overlayTable(live, table) : table
        }
        for (let i = 0; i < rows.length; i++) if (i !== main) include(i)
        if (main >= 0) include(main)
      }
      return live!
    },
  }
}
