import type { ParamSpec } from '../../core/parts/partApi'
import type { PartPackage } from '../../core/parts/partPackage'
import type { SdkPart } from '../../core/types'
import { AgentToolError, optNum, strList } from './toolKit'

export const PARAM_PAGE_SIZE = 200
export const TAG_PREVIEW = 32

export const PARAM_SELECTION = {
  names: { type: 'array', minItems: 1, maxItems: PARAM_PAGE_SIZE, items: { type: 'string' }, description: 'Read just these parameter names instead of a page.' },
  offset: { type: 'integer', minimum: 0, description: 'Start at this zero-based parameter. Continue with nextOffset.' },
}

/** Commands need a summary even when a source declares a port per channel. */
export function paramNames(pkg: PartPackage) {
  const keys = Object.keys(pkg.params)
  const params = keys.slice(0, PARAM_PAGE_SIZE)
  return { params, ...(keys.length > params.length ? { paramsOmitted: keys.length - params.length } : {}) }
}

/** A param declaration as the agent needs it: type, default, range, and for a tag its direction and ST type. */
function describeParam(spec: ParamSpec): Record<string, unknown> {
  const out: Record<string, unknown> = { type: spec.type }
  for (const k of ['label', 'desc', 'default', 'min', 'max', 'unit', 'dir', 'stType', 'length', 'rest'] as const) {
    const v = spec[k]
    if (v !== undefined) out[k] = v
  }
  if (spec.options) out.options = spec.options.map((o) => o.value)
  // what each number a tag publishes means (a colour sensor's 1 = red)
  if (Array.isArray(spec.values)) out.values = spec.values.map((v) => ({ value: v.value, label: v.label }))
  return out
}

/** Preserve declaration order for paging. An explicit selection never walks the interface. */
export function parameterPage(pkg: PartPackage, args: Record<string, unknown>, part?: SdkPart) {
  const offset = optNum(args, 'offset') ?? 0
  if (!Number.isSafeInteger(offset) || offset < 0) throw new AgentToolError("'offset' must be a nonnegative integer")
  const names = args.names === undefined ? undefined : strList(args, 'names')
  if (names && args.offset !== undefined) throw new AgentToolError("choose either 'names' or 'offset'")
  if (names && names.length > PARAM_PAGE_SIZE) throw new AgentToolError(`select up to ${PARAM_PAGE_SIZE} names at a time`)
  const keys = names ?? Object.keys(pkg.params).filter(key => part !== undefined || !pkg.params[key]!.hidden)
  const page = keys.slice(offset, offset + PARAM_PAGE_SIZE)
  const nextOffset = offset + page.length
  const params = Object.fromEntries(page.flatMap(key => {
    const spec = pkg.params[key]
    return Object.hasOwn(pkg.params, key) && spec && !spec.hidden ? [[key, describeParam(spec)]] : []
  }))
  const values = part && (names !== undefined || offset > 0 || nextOffset < keys.length)
    ? { ...part, params: Object.fromEntries(page.filter(k => Object.hasOwn(part.params, k)).map(k => [k, part.params[k]])) }
    : part
  return {
    ...(values ? { part: values } : {}),
    params,
    ...(nextOffset < keys.length ? { nextOffset, paramsOmitted: keys.length - nextOffset } : {}),
  }
}

/** Catalog rows show tag declarations. Scene rows show actual tag bindings. */
export function tagPreview(pkg: PartPackage, part?: SdkPart) {
  let count = 0
  const fields: [string, string][] = []
  for (const key in pkg.params) {
    if (!Object.hasOwn(pkg.params, key)) continue
    const spec = pkg.params[key]!
    if (spec.type !== 'tag') continue
    const value = part?.params[key]
    if (part ? typeof value !== 'string' || !value : spec.hidden) continue
    if (++count <= TAG_PREVIEW) {
      fields.push([key, part ? String(value) : `${key} (${spec.dir ?? 'in'}${spec.stType ? ` ${spec.stType}` : ''}${spec.length ? `[${spec.length}]` : ''})`])
    }
  }
  if (count === 0) return {}
  return {
    tags: part ? Object.fromEntries(fields) : fields.map(([, label]) => label),
    ...(count > TAG_PREVIEW ? { tagsOmitted: count - TAG_PREVIEW } : {}),
  }
}
