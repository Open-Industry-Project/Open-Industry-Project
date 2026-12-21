// The running program's forced variables, as the surfaces that show or set a force read them (the Watch dock, the
// toolbar's count, the rungs, a device's tags, the Inspector, the Scene tree): which variable a part's tag field
// forces, and which parts have a forced signal. A force is held by the controller (EditorController.forcePlcValue);
// this only reads it.

import { useEffect, useState } from 'react'
import { resolveWatchBit, resolveWatchKey } from '../../core/watchKeys'
import { watchReadOnly } from '../../core/watchTable'
import type { TagValue } from '../../plc'
import { Aliases as InstanceAliases, watchAliasesOf } from '../../plc/link/plcAliases'
import { deviceTags, devicesForTag, type DeviceTags, type DeviceTagUse, type TaggedPart } from '../../plc/bindings'

export type Forces = Readonly<Record<string, number | boolean | string>>
/** bare scene tag -> the sole program instance's variable: the attached link's own aliases (LocalPlcLink.aliases,
 *  EditorController.plcAliases). The only bare-name rule a part's tag binds by (plc/DEVICE-IO.md). */
export type Aliases = ReadonlyMap<string, string>

/** What a surface needs of the controller to follow the forces. */
export interface ForceSource {
  readonly plcForces: Forces
  onPlcForces(cb: () => void): () => void
}

/** The forces, re-read whenever one is set or released (empty with no controller yet). */
export function usePlcForces(controller: ForceSource | null | undefined): Forces {
  const [forces, setForces] = useState<Forces>(() => controller?.plcForces ?? {})
  useEffect(() => {
    if (!controller) return
    const sync = (): void => setForces(controller.plcForces)
    sync()
    return controller.onPlcForces(sync)
  }, [controller])
  return forces
}

// an element the table answers without listing it is taken only under the name as written: a force never binds by a
// suffix (core/watchKeys.ts resolveWatchKey)
const AS_SPELLED = { elementAsSpelled: true }

/**
 * The running program's watch key for a tag a part names: the variable a force on that field holds. The tag binds as
 * the link binds it, by its name in any case or the link's own alias for it (core/watchKeys.ts resolveWatchKey; never
 * by a suffix guess: a struct field or one of two instances that happens to end in the name is not what the part
 * reads). One bit of a word (`Status.3`, or `Main.Status.3` named bare) is its word's key and the bit. Null when there is none to force: stopped, an empty field, a direct address such as %IX0.0
 * (no program variable), a name the program does not bind, or a function block's
 * value (which only the block and its calls set).
 */
export function forceKeyOf(tag: string, watch: Readonly<Record<string, TagValue>> | null | undefined, aliases?: Aliases): string | null {
  const t = tag.trim()
  if (!watch || t === '' || t.startsWith('%')) return null
  const names = watchAliasesOf(aliases)
  const key = resolveWatchKey(watch, t, names, AS_SPELLED)
  if (key !== null) return watchReadOnly(watch, key) ? null : key
  const bit = resolveWatchBit(watch, t, names, AS_SPELLED)
  return bit && !watchReadOnly(watch, bit.word) ? bit.key : null
}

/**
 * The ids of the devices with a tag field on a forced variable. `keyOf` maps a field's tag to the watch key a force
 * holds (forceKeyOf against the running image). A device whose declared comms switch is off reads none of its tags,
 * so no force reaches it.
 */
export function forcedDeviceIds(devices: readonly DeviceTags[], forces: Forces, keyOf: (tag: string) => string | null): Set<string> {
  const out = new Set<string>()
  const held = Object.keys(forces)
  if (!held.length) return out
  // Visit only the subscripts in the force list. A single field can bind thousands of elements.
  const elements = held.flatMap(name => {
    const match = /\[(\d+)\](?:\.\d+)?$/.exec(name)
    return match ? [{ index: Number(match[1]), suffix: match[0] }] : []
  })
  const has = (tag: string) => {
    const key = keyOf(tag)
    return key !== null && key in forces
  }
  for (const d of devices) {
    if (!d.enabled) continue
    if (d.fields.some(({ value, length }) => length
      ? !!value && elements.some(e => e.index < length && has(value + e.suffix))
      : has(value))) out.add(d.id)
  }
  return out
}

/** {@link forcedDeviceIds} for a scene's parts, against the running image and the link's aliases. */
export function partsWithForces(parts: readonly TaggedPart[], forces: Forces, watch: Readonly<Record<string, TagValue>> | null | undefined, aliases?: Aliases): Set<string> {
  if (!watch || Object.keys(forces).length === 0) return new Set()
  return forcedDeviceIds(deviceTags(parts), forces, (tag) => forceKeyOf(tag, watch, aliases))
}

/**
 * Every part field wired to a value of the running program: by the name as written, by the image's key, by a bare name
 * the link aliases to that variable (a part may name `Run` for `Line.Run` when `Line` is the sole program instance:
 * `aliases`, the link's own rule, never a prefix guess), and, for one bit of a word (`Status.3`), by the word it is a
 * bit of.
 */
export function devicesWiredTo(devices: readonly DeviceTags[], name: string, key: string | null, aliases?: Aliases): DeviceTagUse[] {
  const names = new Set<string>()
  const add = (n: string): void => {
    names.add(n.toUpperCase())
    const bit = /^(.+)\.[0-9]+$/.exec(n)
    if (bit) names.add(bit[1]!.toUpperCase())
  }
  add(name)
  if (key !== null) add(key)
  // A selected element can be a field of a compact record. Its port
  // describes the whole range even when no element appears in the watch list.
  if (aliases instanceof InstanceAliases) {
    const bare = aliases.barePort((key ?? name).replace(/\.\d+$/, ''))
    if (bare) add(bare)
  } else for (const [bare, target] of aliases ?? []) {
    if (names.has(target.toUpperCase())) add(bare)
  }
  const seen = new Set<string>()
  const out: DeviceTagUse[] = []
  for (const n of names)
    for (const u of devicesForTag(devices, n)) {
      const id = `${u.device.id}:${u.field}`
      if (seen.has(id)) continue
      seen.add(id)
      out.push(u)
    }
  return out
}
