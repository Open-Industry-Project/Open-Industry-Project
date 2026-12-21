// Local output-to-input links and fixed settings share the controller arena.
// Resolve the ports once when wiring changes. Remote PLCs have separate images.
import { compiler } from '../rustCompiler'
import { scanModule } from '../scanModule'
import { linkOf, memoryOfBuffer } from '../scanWasmBase'
import { coerceScalar } from '../pou'
import type { TagPort, TagValue } from '../types'

interface Link { target: TagPort; source: TagPort }
interface Parameter { target: TagPort; value: TagValue }
interface Row { dst: number; src: number; size: number; literal?: Uint8Array; arg?: number; wide?: [bigint, bigint] }

function slot(port: TagPort) {
  if (port.storage) return port.storage
  const cell = port.cell
  if (!cell?.writes || (cell.imageKind === undefined && !port.inputRange)) return
  const { cells, index } = cell
  return { arena: new Uint8Array(cells.buffer), offset: cells.byteOffset + index * cells.BYTES_PER_ELEMENT, size: cells.BYTES_PER_ELEMENT }
}

// The parameter validator has already checked the numeric range and type.
function encode(port: TagPort, value: TagValue) {
  if (port.cell && typeof value !== 'string') {
    const cell = port.cell.cells.slice(0, 1)
    cell[0] = Number(value)
    return new Uint8Array(cell.buffer)
  }
  if (port.storage?.capacity && typeof value === 'string') {
    const text = coerceScalar(port.storage.scalar, value, port.storage.capacity)
    if (typeof text !== 'string') return
    const units = new Uint16Array(text.length + 1)
    units[0] = text.length
    for (let i = 0; i < text.length; i++) units[i + 1] = text.charCodeAt(i)
    return new Uint8Array(units.buffer)
  }
}

function range(target: TagPort, size: number): Pick<Row, 'size' | 'arg' | 'wide'> {
  const r = target.inputRange
  if (r && target.storage && size === 8) {
    return { size: size | 0x40000000, arg: Number(target.storage.scalar === 'ULINT'), wide: [BigInt(r.lo), BigInt(r.hi)] }
  }
  return r ? { size: size | 0x40000000, arg: (Number(r.lo) & 65535) | (Number(r.hi) << 16) } : { size }
}

export function bindPorts(links?: readonly Link[], settings?: readonly Parameter[]): (() => void) | undefined {
  if (!links?.length && !settings?.length) return
  const rows: Row[] = []
  let arena: Uint8Array | undefined
  for (const { source, target } of links ?? []) {
    const from = slot(source), to = slot(target)
    if (!from || !to) return
    arena ??= to.arena
    if (from.arena.buffer !== arena.buffer || to.arena.buffer !== arena.buffer) return
    const cap = target.storage?.capacity, max = source.storage?.capacity
    if (cap && max && cap !== max) {
      const flags = target.storage!.scalar === 'USTRING' ? 0xc0000000 : 0x80000000
      rows.push({ dst: to.offset, src: from.offset, size: flags | max, arg: cap })
    } else {
      if (from.size !== to.size) return
      rows.push({ dst: to.offset, src: from.offset, ...range(target, to.size) })
    }
  }
  for (const { target, value } of settings ?? []) {
    const to = slot(target)
    if (!to) return
    arena ??= to.arena
    if (arena.buffer !== to.arena.buffer) return
    const literal = encode(target, value)
    if (!literal || literal.length > to.size) return
    rows.push({ dst: to.offset, src: 0, ...range(target, literal.length), literal })
  }
  if (!arena) return
  let length = 1
  for (const row of rows) length += 12 + (row.arg === undefined ? 0 : 4) + (row.wide ? 16 : 0) + (row.literal?.length ?? 0)
  const packet = new Uint8Array(length)
  packet[0] = 4
  const data = new DataView(packet.buffer)
  let at = 1
  for (const row of rows) {
    data.setUint32(at, row.dst, true)
    data.setUint32(at + 4, row.src, true)
    data.setUint32(at + 8, row.size, true)
    at += 12
    if (row.arg !== undefined) {
      data.setUint32(at, row.arg, true)
      at += 4
    }
    if (row.wide) {
      data.setBigUint64(at, row.wide[0], true)
      data.setBigUint64(at + 8, row.wide[1], true)
      at += 16
    }
    if (row.literal) {
      packet.set(row.literal, at)
      at += row.literal.length
    }
  }
  // The positioned setter reports only a failed check. All earlier bindings
  // already took effect, and no subsequent row may be applied.
  const fault = (row: number): never => {
    const link = links?.[row - 1]
    if (link) link.target.set(link.source.get()!)
    else {
      const p = settings![row - 1 - (links?.length ?? 0)]!
      p.target.set(p.value)
    }
    throw Error('Invalid PLC range guard')
  }
  const memory = memoryOfBuffer(arena.buffer as ArrayBuffer)
  const backend = compiler()
  if (!memory || !backend) return
  const { module } = scanModule(backend.emit(packet))
  const { clock, table } = linkOf(memory)
  const run = new WebAssembly.Instance(module, { e: { mem: memory, tbl: table, clk: clock } }).exports.body as (base: number, now: number, task: number) => void
  const marker = new Uint32Array(memory.buffer, 0, 1)
  return () => {
    try { run(0, 0, 0) } catch (error) {
      const row = marker[0]!
      if (!row) throw error
      marker[0] = 0
      fault(row)
    }
  }
}
