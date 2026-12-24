// --- ParamField's pure logic (no React): modified/mixed state, tooltips, the scene tag index, the group
// tree, number normalisation and paste coercion. Kept apart from the .tsx so node-env unit tests reach it. ---

import { clamp, isHexColor, isHexColorA, normalizeHexColorList, splitHexAlpha } from '../../../core/math'
import { isRealBound, partParamSpecs } from '../../../core/packageParams'
import { commsOn } from '../../../core/conveyor/conveyorDirection'
import { MAX_PORT_LENGTH, portContains } from '../../../core/parts/tagPort'
import { locatedVariables } from '../../../plc/locatedIndex'
import { METRIC_DISPLAY, unitView, type DisplayUnits } from '../../../core/units'
import { defineMessages, t } from '../../../core/i18n'
import type { BuildingWallRule, NumberParamSpec, ParamSpec, ParamValue, PartInstance, SdkPart } from '../../../core/types'

const M = defineMessages('inspector.paramTip', {
  range: 'Range: {lo} – {hi}{unit}',
  min: 'Min: {value}',
  max: 'Max: {value}',
  codes: 'Codes: {codes}',
  default: 'Default: {value}',
  on: 'On',
  off: 'Off',
  none: '(none)',
  empty: '(empty)',
  unbound: '(unbound)',
})

export function isArrayKind(k: ParamSpec['kind']): boolean {
  return k === 'wallRules' || k === 'numberList'
}

/** whether a field offers Capture Pose for a rig whose posable joint row is `jointCount` long: a plain pose grid
 *  (not a program's steps, not a row set) whose row width fits the row. The jogged banner reads it too, so it
 *  never names a button the panel does not show. */
export function offersCapture(spec: ParamSpec, jointCount: number | undefined): boolean {
  return spec.kind === 'numberList' && !spec.program && !spec.rowsOf && jointCount !== undefined && spec.arity === jointCount
}

const isFiniteNumber =(v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** whether a param value differs from the spec default (drives the revert affordance) */
export function isModified(spec: ParamSpec, v: ParamValue | undefined): boolean {
  switch (spec.kind) {
    case 'number':
      return typeof v === 'number' && Math.abs(v - spec.default) > 1e-9
    case 'boolean':
      return typeof v === 'boolean' && v !== spec.default
    case 'enum':
    case 'text':
    case 'partRef':
    case 'tagRef':
      return typeof v === 'string' && v !== spec.default
    case 'color':
      return typeof v === 'string' && v.toLowerCase() !== spec.default.toLowerCase()
    case 'wallRules':
    case 'numberList':
      return Array.isArray(v) && JSON.stringify(v) !== JSON.stringify(spec.default)
  }
}

/** a stored number as its field shows it under the viewer's display units, without the unit (tooltips) */
function shownQuantity(spec: NumberParamSpec, v: number, system: DisplayUnits): number {
  const view = unitView(spec.unit, system)
  return view.k === 1 ? shownNumber(spec, v) : Number((v * view.k).toFixed(view.decimals ?? 3))
}

/** a stored number with its unit, as the viewer's display units show it: '23.62 in', '2 m/s', '42 %' */
export function formatQuantity(spec: NumberParamSpec, v: number, system: DisplayUnits = METRIC_DISPLAY): string {
  const u = unitView(spec.unit, system).unit
  return `${shownQuantity(spec, v, system)}${u ? ` ${u}` : ''}`
}

/** a spec's default rendered in the units the field shows (for tooltips) */
function formatParamDefault(spec: ParamSpec, system: DisplayUnits): string {
  switch (spec.kind) {
    case 'number':
      return formatQuantity(spec, spec.default, system)
    case 'boolean':
      return t(spec.default ? M.on : M.off)
    case 'enum':
      return spec.options.find((o) => o.value === spec.default)?.label ?? String(spec.default)
    case 'color':
      if (spec.list) return spec.default ? spec.default.toUpperCase().split(',').join(', ') : t(M.none)
      return spec.default.toUpperCase()
    case 'text':
      return spec.default ? spec.default : t(M.empty)
    case 'partRef':
      return spec.default ? spec.default : t(M.none)
    case 'tagRef':
      return spec.default ? spec.default : t(M.unbound)
    default:
      return '' // tables have no single-line default
  }
}

/**
 * A property hover surfaces the name, doc comment, allowed range, and
 * default. Build that multi-line string (the native title attribute renders
 * the newlines) from the spec + its registered description.
 */
export function buildParamTooltip(
  spec: ParamSpec,
  label: string,
  desc: string | undefined,
  system: DisplayUnits = METRIC_DISPLAY,
  /** the selected parts' defaults differ (defaultsDiffer): name none */
  noDefault = false,
): string {
  // a tag's first line says what it carries, as the row's badge does: `Speed tag · REAL, m/s`
  const carries = spec.kind === 'tagRef' ? [spec.length ? `${spec.stType}[${spec.length}]` : spec.stType, spec.unit].filter(Boolean).join(', ') : ''
  const lines: string[] = [carries ? `${label} · ${carries}` : label]
  if (desc) lines.push(desc)
  const meta: string[] = []
  if (spec.kind === 'number') {
    const shownUnit = unitView(spec.unit, system).unit
    const u = shownUnit ? ` ${shownUnit}` : ''
    const n = (v: number): number => shownQuantity(spec, v, system)
    // a bound the schema left out arrives as ±1e6 (packageParams): not a range to advertise
    const lo = isRealBound(spec.min)
    const hi = isRealBound(spec.max)
    if (lo && hi) meta.push(t(M.range, { lo: n(spec.min), hi: n(spec.max), unit: u }))
    else if (lo) meta.push(t(M.min, { value: `${n(spec.min)}${u}` }))
    else if (hi) meta.push(t(M.max, { value: `${n(spec.max)}${u}` }))
  }
  // a CODE tag's declared meanings (ParamSpec.values)
  if (spec.kind === 'tagRef' && spec.values?.length) meta.push(t(M.codes, { codes: spec.values.map((v) => `${v.value} = ${v.label}`).join(', ') }))
  const def = noDefault ? '' : formatParamDefault(spec, system)
  if (def) meta.push(t(M.default, { value: def }))
  if (meta.length) lines.push('', ...meta)
  return lines.join('\n')
}

/** what the scene says about one bound tag: how many parts drive it, how many read it, which ST types they declare */
export interface TagSignal {
  writers: number
  readers: number
  /** the tag fields in the scene that hold it, whatever their direction */
  uses: number
  types: Set<string>
}

export interface SceneTagIndex {
  /** every distinct, non-empty tag bound on a `tagRef` param anywhere in the scene, sorted */
  suggestions: string[]
  signals: Map<string, TagSignal>
  binding: (name: string, length?: number) => TagSignal | undefined
  written: Set<string>
  uses: (type?: string) => ReadonlyMap<string, number>
  /** the scene program's variable at each I/O address (plc/locatedIndex.ts), for a tag that is an address */
  located: Map<string, string>
}

function emptySignal(): TagSignal {
  return { writers: 0, readers: 0, uses: 0, types: new Set<string>() }
}

function addSignal(total: TagSignal, other: TagSignal) {
  total.uses += other.uses
  total.readers += other.readers
  total.writers += other.writers
  for (const type of other.types) total.types.add(type)
  return total
}

// Only explicitly wired cells need names. Count the arrays reaching each cell
// from the highest index down, then count the cells in each array prefix.
function indexOverlaps(signals: Map<string, TagSignal>, arrays: Map<string, Map<number, TagSignal>>) {
  if (!arrays.size) return
  const cells = new Map<string, { index: number; tag: string; own: TagSignal }[]>()
  for (const [tag, own] of signals) {
    if (!tag.endsWith(']')) continue
    const base = tag.slice(0, tag.lastIndexOf('['))
    if (!arrays.has(base) || !portContains(base, MAX_PORT_LENGTH, tag)) continue
    const points = cells.get(base) ?? []
    points.push({ index: Number(tag.slice(base.length + 1, -1)), tag, own })
    cells.set(base, points)
  }
  for (const [base, ranges] of arrays) {
    const points = cells.get(base) ?? []
    if (!points.length && ranges.size === 1) {
      if (!signals.has(base)) signals.set(base, ranges.values().next().value!)
      continue
    }
    const lengths = [...ranges.keys()].sort((a, b) => a - b)
    points.sort((a, b) => a.index - b.index)
    const total = emptySignal()
    let remaining = lengths.length
    for (let i = points.length - 1; i >= 0; i--) {
      const { index, tag, own } = points[i]!
      while (remaining && lengths[remaining - 1]! > index) addSignal(total, ranges.get(lengths[--remaining]!)!)
      if (total.uses) signals.set(tag, addSignal(addSignal(emptySignal(), own), total))
    }
    while (remaining) addSignal(total, ranges.get(lengths[--remaining]!)!)
    let i = 0
    for (const length of lengths) {
      while (i < points.length && points[i]!.index < length) addSignal(total, points[i++]!.own)
      ranges.set(length, addSignal(emptySignal(), total))
    }
    if (!signals.has(base)) signals.set(base, total)
  }
}

/**
 * One walk over the scene's `tagRef` params: the autocomplete pool for a tag picker (once a tag is typed on one
 * part it suggests itself on every other, so parts wired to a shared signal converge on one spelling) and the
 * per-tag signal counts. Local to the Inspector: the full check (plc/wiring.ts) also weighs the
 * compiled ST program, which a param field has no business loading. Everything decided from this is
 * part-vs-part and provable from the scene alone, so it can never contradict the program-aware verdict the ST
 * panel shows.
 */
export function buildSceneTagIndex(allParts: readonly PartInstance[], program = ''): SceneTagIndex {
  const signals = new Map<string, TagSignal>()
  const arrays = new Map<string, Map<number, TagSignal>>()
  for (const p of allParts) {
    if (p.type === 'part' && !commsOn(p)) continue
    for (const s of partParamSpecs(p)) {
      if (s.kind !== 'tagRef') continue
      const v = (p.params as unknown as Record<string, ParamValue>)[s.key] ?? s.default
      const name = typeof v === 'string' ? v.trim() : ''
      if (!name) continue
      const entry = (s.length ? arrays.get(name)?.get(s.length) : signals.get(name)) ?? emptySignal()
      entry.uses++
      if (s.dir === 'out') entry.writers++
      else if (s.dir === 'in') entry.readers++
      if (s.stType) entry.types.add(s.stType)
      if (s.length) {
        const ranges = arrays.get(name) ?? new Map<number, TagSignal>()
        ranges.set(s.length, entry)
        arrays.set(name, ranges)
      } else signals.set(name, entry)
    }
  }
  indexOverlaps(signals, arrays)
  function binding(name: string, length?: number) {
    return length ? arrays.get(name)?.get(length) : signals.get(name)
  }
  const suggestions = [...signals.keys()].sort()
  const written = new Set(suggestions.filter(name => signals.get(name)!.writers))
  const byType = new Map<string | undefined, Map<string, number>>()
  // The picker needs counts only while open. A wide script can have a
  // distinct tag on every port, all reading the same few type indexes.
  function uses(type?: string) {
    let matches = byType.get(type)
    if (!matches) {
      matches = new Map()
      for (const name of suggestions) {
        const signal = signals.get(name)!
        if (!type || !signal.types.size || signal.types.has(type)) matches.set(name, signal.uses)
      }
      byType.set(type, matches)
    }
    return matches
  }
  return { suggestions, signals, binding, written, uses, located: locatedVariables(program) }
}

const byKey = new WeakMap<readonly ParamSpec[], Map<string, ParamSpec>>()

function indexed(specs: readonly ParamSpec[]) {
  let fields = byKey.get(specs)
  if (!fields) {
    fields = new Map(specs.map(s => [s.key, s]))
    if (Object.isFrozen(specs)) byKey.set(specs, fields)
  }
  return fields
}

function partField(part: PartInstance, key: string) {
  const fields = partParamSpecs(part)
  return Object.isFrozen(fields) ? indexed(fields).get(key) : fields.find(s => s.key === key)
}

/** The spec a part itself declares for `key`. A selection of different kinds shows the first kind's spec, and the
 *  others may declare another default (sharedSpecs). Falls back to `shown` for a key the part doesn't declare. */
export function ownSpec(part: PartInstance, shown: ParamSpec): ParamSpec {
  return partField(part, shown.key) ?? shown
}

/** what a part with no stored value for this param takes: a boolean's `whenAbsent`, else the default */
export function absentValue(spec: ParamSpec): ParamValue {
  return spec.kind === 'boolean' ? (spec.whenAbsent ?? spec.default) : spec.default
}

/** a part's value for a param, its own absent value when it stores none */
function partValue(part: PartInstance, key: string): ParamValue | undefined {
  const v = (part.params as unknown as Record<string, ParamValue>)[key]
  if (v !== undefined) return v
  const spec = partField(part, key)
  return spec ? absentValue(spec) : undefined
}

const kindKey = (p: PartInstance): string => (p.type === 'part' ? `part:${(p as SdkPart).packageId}` : p.type)

/** ownSpec looked up once per kind, since a selection can hold a thousand parts of two kinds */
function ownSpecsByKind(parts: readonly PartInstance[], shown: ParamSpec): Map<string, ParamSpec> {
  const byKind = new Map<string, ParamSpec>()
  for (const p of parts) {
    const k = kindKey(p)
    if (!byKind.has(k)) byKind.set(k, ownSpec(p, shown))
  }
  return byKind
}

/** whether any part's value differs from its own default (drives the revert affordance across a selection) */
export function anyModified(parts: readonly PartInstance[], shown: ParamSpec): boolean {
  const byKind = ownSpecsByKind(parts, shown)
  return parts.some((p) => isModified(byKind.get(kindKey(p))!, partValue(p, shown.key)))
}

/** whether the selection's kinds declare different defaults for this field, so no one default is worth naming */
export function defaultsDiffer(parts: readonly PartInstance[], shown: ParamSpec): boolean {
  const want = JSON.stringify(absentValue(shown))
  for (const s of ownSpecsByKind(parts, shown).values()) if (JSON.stringify(absentValue(s)) !== want) return true
  return false
}

/** Multi-edit: the shared value across the selection, flagged `mixed` when they disagree. A part with no stored
 *  value counts as its own default, which in a selection of different kinds need not be the first part's. */
export function sharedParam(parts: readonly PartInstance[], key: string): { value: ParamValue | undefined; mixed: boolean } {
  const read = (p: PartInstance) => partValue(p, key)
  const first = read(parts[0]!)
  for (let i = 1; i < parts.length; i++) {
    const v = read(parts[i]!)
    const eq = Array.isArray(first) || Array.isArray(v) ? JSON.stringify(v) === JSON.stringify(first) : v === first
    if (!eq) return { value: first, mixed: true }
  }
  return { value: first, mixed: false }
}

/** One kind of part in a selection (one package, or one structural type): every param it declares, and the ones
 *  its Inspector would show. */
export interface SelectionKindSpecs {
  all: readonly ParamSpec[]
  editable: readonly ParamSpec[]
}

// What may differ between kinds without changing what a value means: how a field is shown or grouped, and its
// default (a belt and a roller run at different speeds out of the box, but 1.5 m/s means the same on both).
// ParamField reverts and marks "modified" against each part's own default (ownSpec). Everything else on a spec
// has to match, so a field a later spec gains is never shared until it is listed here.
const PRESENTATION_KEYS = new Set(['label', 'group', 'desc', 'placeholder', 'visibleWhen', 'hidden', 'default', 'whenAbsent'])

/** a spec's meaning as a string: its fields minus presentation, keys sorted. A number's range is compared apart. */
function specMeaning(spec: ParamSpec): string {
  const sorted = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sorted)
    if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>
      return Object.fromEntries(Object.keys(o).sort().map((k) => [k, sorted(o[k])]))
    }
    return v
  }
  const rest = Object.fromEntries(
    Object.entries(spec).filter(([k]) => !PRESENTATION_KEYS.has(k) && !(spec.kind === 'number' && (k === 'min' || k === 'max'))),
  )
  return JSON.stringify(sorted(rest))
}

/** the other params a field reads or writes beside its own (a preset's stamped list, a setpoint's number, ...) */
function specReferences(spec: ParamSpec): string[] {
  switch (spec.kind) {
    case 'enum':
      return spec.stamps ? [spec.stamps] : []
    case 'text':
      return spec.settings ? [spec.settings] : []
    case 'number':
      return typeof spec.bits === 'string' ? [spec.bits] : []
    case 'tagRef':
      return spec.setpointFor ? [spec.setpointFor] : []
    case 'numberList':
      return [spec.rowsOf, spec.rowNames].filter((k): k is string => !!k)
    default:
      return []
  }
}

/**
 * The fields a selection of different kinds of part edits together. A field is shared only when every kind shows
 * it and declares it with the same meaning: kind, unit, step, options and so on. Only presentation and the
 * default may differ, and then the first kind's presentation is shown. A number's range is the overlap of the kinds' ranges, so an edit
 * stays inside every part's limits, and a field whose ranges don't overlap is left out. A field that reads another
 * param (a preset's stamped list, a setpoint's number) is shared only when that param means the same on every
 * kind too, since ParamField looks it up on the first part. With one kind this is its own editable list.
 */
export function sharedSpecs(kinds: readonly SelectionKindSpecs[]): ParamSpec[] {
  const [first, ...others] = kinds
  if (!first) return []
  if (others.length === 0) return [...first.editable]
  const firstAll = indexed(first.all)
  const peers = others.map(k => ({ all: indexed(k.all), editable: indexed(k.editable) }))
  const sameEverywhere = (spec: ParamSpec, pick: keyof SelectionKindSpecs) => {
    const meaning = specMeaning(spec)
    return peers.every((k) => {
      const o = k[pick].get(spec.key)
      return !!o && specMeaning(o) === meaning
    })
  }
  const out: ParamSpec[] = []
  for (const spec of first.editable) {
    if (!sameEverywhere(spec, 'editable')) continue
    const refsMatch = specReferences(spec).every((key) => {
      const ref = firstAll.get(key)
      return !!ref && sameEverywhere(ref, 'all')
    })
    if (!refsMatch) continue
    if (spec.kind === 'number') {
      const numbers = peers.map((k) => k.editable.get(spec.key) as typeof spec)
      const min = Math.max(spec.min, ...numbers.map((s) => s.min))
      const max = Math.min(spec.max, ...numbers.map((s) => s.max))
      if (min > max) continue
      out.push(min === spec.min && max === spec.max ? spec : { ...spec, min, max })
    } else {
      out.push(spec)
    }
  }
  return out
}

export { rowsEqual } from '../../../core/packageParams'

/** Page the filtered list before mounting fields. A request from a rig node
 * can jump to a parameter by key, even outside the first page. */
export function fieldPage(specs: readonly ParamSpec[], page: number | string) {
  const size = 100
  const requested = typeof page === 'string' ? Math.floor(specs.findIndex(s => s.key === page) / size) : page
  const last = Math.max(0, Math.ceil(specs.length / size) - 1)
  const index = clamp(requested, 0, last)
  const start = index * size
  return { fields: last ? specs.slice(start, start + size) : specs, index, start, last }
}

/** nested inspector section built from "Group/Subgroup" param paths */
export interface GroupNode {
  name: string
  path: string
  specs: ParamSpec[]
  children: GroupNode[]
}

export function buildGroupTree(specs: readonly ParamSpec[]): { ungrouped: ParamSpec[]; groups: GroupNode[] } {
  const ungrouped: ParamSpec[] = []
  const groups: GroupNode[] = []
  for (const spec of specs) {
    if (spec.group === undefined) {
      ungrouped.push(spec)
      continue
    }
    let level = groups
    let path = ''
    let node: GroupNode | undefined
    for (const name of spec.group.split('/')) {
      path = path ? `${path}/${name}` : name
      node = level.find((g) => g.path === path)
      if (!node) {
        node = { name, path, specs: [], children: [] }
        level.push(node)
      }
      level = node.children
    }
    node!.specs.push(spec)
  }
  return { ungrouped, groups }
}

/** The first tag field in the order the Inspector draws them: the ungrouped fields, then each group's own before its
 *  subsections. The part's Controller row is drawn above it (controllerRow.tsx). */
export function firstTagKey(ungrouped: readonly ParamSpec[], groups: readonly GroupNode[]): string | undefined {
  const inGroup = (g: GroupNode): string | undefined => g.specs.find((s) => s.kind === 'tagRef')?.key ?? g.children.map(inGroup).find((k) => k !== undefined)
  return ungrouped.find((s) => s.kind === 'tagRef')?.key ?? groups.map(inGroup).find((k) => k !== undefined)
}

/**
 * The product marks a scene knows, for a field that suggests them (ParamSpec.suggest 'marks'): every param a package
 * declares a product attribute, which becomes the product's mark of the same name at Run. Sorted and deduplicated.
 */
export function knownMarks(packages: readonly { params?: Record<string, { attribute?: boolean } | undefined> }[]): string[] {
  const marks = new Set<string>()
  for (const pkg of packages) for (const [key, spec] of Object.entries(pkg.params ?? {})) if (spec?.attribute === true) marks.add(key)
  return [...marks].sort()
}

/** how many bits a bitmask param (ParamSpec.bits) shows on this part: its literal count, or the number param named */
export function bitCount(bits: number | string, params: Readonly<Record<string, unknown>>, fallback: number): number {
  const n = typeof bits === 'number' ? bits : typeof params[bits] === 'number' ? (params[bits] as number) : fallback
  return Math.max(1, Math.min(31, Math.round(n)))
}

/**
 * The factor between a number param's stored value and the one its field shows: 100 for a `'%'` param (stored as
 * a fraction, ParamSpec.unit), else 1. Everything the field shows (value, range, step) is multiplied by it and
 * every commit divided, so the part keeps reading the raw fraction.
 */
export function displayScale(spec: NumberParamSpec): number {
  return spec.unit === '%' ? 100 : 1
}

/** a stored number as its field shows it (no float dust from the percent scale: 0.42 reads 42, not 42.00000000000001) */
export function shownNumber(spec: NumberParamSpec, v: number): number {
  const k = displayScale(spec)
  return k === 1 ? v : Number((v * k).toPrecision(12))
}

/** a number param's value as the field commits it: integer-step params stay on the step grid, then clamped */
export function normalizeNumber(spec: NumberParamSpec, raw: number): number {
  const v = Number.isInteger(spec.step) && spec.step >= 1 ? Math.round(raw / spec.step) * spec.step : raw
  return clamp(v, spec.min, spec.max)
}

// --- property clipboard compatibility (Copy / Paste Property) ---

export type ClipKind = ParamSpec['kind'] | 'pos' | 'rot'
export type ClipValue = ParamValue | readonly number[]

const STRING_KINDS = new Set<ClipKind>(['enum', 'color', 'text', 'partRef', 'tagRef'])

/** a copied kind may paste into the same kind, or any string-like kind into another (the target still vets the value) */
export function pasteCompatible(clip: ClipKind, target: ClipKind): boolean {
  if (clip === target) return true
  return STRING_KINDS.has(clip) && STRING_KINDS.has(target)
}

export interface PasteContext {
  /** every scene part (a partRef paste must name one) */
  allParts: readonly PartInstance[]
  /** the parts being pasted into (a partRef may not point a part at itself) */
  targetIds: ReadonlySet<string>
}

/**
 * The value `spec` takes from a pasted clipboard value, normalised exactly as entering it in the field would
 * be (clamped, stepped, lower-cased), or null when the field can't hold it at all. Writing the raw value would put
 * a speed of 3 into a height capped at 0.6, or a free-text string into a dropdown.
 */
export function coercePaste(spec: ParamSpec, v: unknown, ctx: PasteContext): ParamValue | null {
  switch (spec.kind) {
    case 'number':
      return isFiniteNumber(v) ? normalizeNumber(spec, v) : null
    case 'boolean':
      return typeof v === 'boolean' ? v : null
    case 'enum':
      return typeof v === 'string' && spec.options.some((o) => o.value === v) ? v : null
    case 'color':
      // a list takes a list (or one colour) in its one spelling; a string with no colour in it is refused
      if (spec.list) {
        const list = normalizeHexColorList(v)
        return list || v === '' ? list : null
      }
      if (spec.alpha) return isHexColorA(v) ? v.toLowerCase() : null
      // an opaque field takes the colour of an #rrggbbaa value and drops its alpha
      return isHexColor(v) || isHexColorA(v) ? splitHexAlpha(v).rgb : null
    case 'text':
      return typeof v === 'string' ? v : null
    case 'partRef':
      if (typeof v !== 'string') return null
      return v === '' || ctx.allParts.some((p) => p.id === v && !ctx.targetIds.has(p.id)) ? v : null
    case 'tagRef':
      // a tag name never holds whitespace; a sentence copied from a text field is not a tag
      return typeof v === 'string' && !/\s/.test(v) ? v : null
    case 'numberList': {
      const rows = v as unknown[]
      if (!Array.isArray(rows)) return null
      const ok = rows.every((r) => Array.isArray(r) && r.length === spec.arity && r.every(isFiniteNumber))
      if (!ok) return null
      const lo = spec.min ?? -Infinity
      const hi = spec.max ?? Infinity
      return (rows as number[][]).map((r) => r.map((n) => clamp(n, lo, hi)))
    }
    case 'wallRules':
      return Array.isArray(v) ? (v as BuildingWallRule[]).map((r) => ({ ...r })) : null
  }
}

/** a Transform row's paste: exactly three finite numbers, or null */
export function coerceVec3(v: unknown): [number, number, number] | null {
  if (!Array.isArray(v) || v.length !== 3 || !v.every(isFiniteNumber)) return null
  return [v[0]!, v[1]!, v[2]!]
}
