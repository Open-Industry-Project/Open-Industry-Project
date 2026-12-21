import { canonicalAddress } from '../core/io/iecAddress'
import type { ParamSchema, ParamValue } from '../core/parts/partApi'
import { portTags } from '../core/parts/tagPort'

/**
 * The key a behavior's tag name is stored under. A direct address (`%qx100.0`, core/io/iecAddress.ts) is one
 * I/O point in any spelling, and the tag tables hold its canonical one, so a part whose tag was typed in
 * lower case still meets the PLC. Checked here, at every read and write, because not every way a tag
 * enters a scene goes through the scene's normalisation. Cached: a part reads the same few names every tick.
 */
const addressKeys = new Map<string, string>()
export function tagKey(name: string): string {
  if (name.charCodeAt(0) !== 37 /* % */) return name
  let key = addressKeys.get(name)
  if (key === undefined) {
    key = canonicalAddress(name) ?? name
    if (addressKeys.size < 4096) addressKeys.set(name, key)
  }
  return key
}

/** Seed declared input slots and retain the REAL declarations for type errors. */
export function bindTagParams(schema: ParamSchema | undefined, params: Record<string, ParamValue>, tags: { declareInput(key: string): void }): Map<string, { param: string; stType: string }> {
  const out = new Map<string, { param: string; stType: string }>()
  for (const key of Object.keys(schema ?? {})) {
    const spec = schema![key]
    if (spec?.type !== 'tag') continue
    const name = params[key]
    if (typeof name !== 'string' || name === '') continue
    if (spec.dir !== 'in' && spec.stType !== 'REAL') continue
    for (const element of portTags(name, spec.length)) {
      const tag = tagKey(element)
      if (spec.dir === 'in') tags.declareInput(tag)
      if (spec.stType === 'REAL') out.set(tag, { param: key, stType: spec.stType })
    }
  }
  return out
}
