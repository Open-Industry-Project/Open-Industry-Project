import { arrayIndex } from '../core/watchTable'
import type { ScalarType } from './types'

/** Keep a long PLC array compact until a part actually wires an element. */
export interface ArrayPort {
  name: string
  alias?: string
  /** One field of each record, e.g. `.Drive.Ready` in Cells[1].Drive.Ready. */
  suffix?: string
  type: ScalarType
  lo: number
  hi: number
  dir?: 'in' | 'out'
}

const cache = new WeakMap<readonly ArrayPort[], Map<string, ArrayPort>>()

/** Resolve an element without listing a watch table or assuming a zero lower bound. */
export function arrayPort(ports: readonly ArrayPort[] | undefined, tag: string): ArrayPort | undefined {
  if (!ports?.length) return
  const at = tag.indexOf('[')
  const end = tag.indexOf(']', at + 1)
  if (at < 1 || end < 0) return
  let index = cache.get(ports)
  if (!index) {
    index = new Map()
    for (const port of ports) {
      const tail = '[]' + (port.suffix ?? '')
      index.set(port.name + tail, port)
      if (port.alias) index.set(port.alias + tail, port)
    }
    cache.set(ports, index)
  }
  const port = index.get(tag.slice(0, at + 1) + tag.slice(end))
  if (!port) return
  const i = arrayIndex(tag.slice(at + 1, end))
  if (i >= port.lo && i <= port.hi) return port
}

/** Only a bare element in the declaration's exact spelling names an instance through an alias. */
export function arrayAliasTarget(port: ArrayPort | undefined, tag: string): string | undefined {
  if (port?.alias && tag.startsWith(port.alias + '[')) return port.name + tag.slice(port.alias.length)
}
