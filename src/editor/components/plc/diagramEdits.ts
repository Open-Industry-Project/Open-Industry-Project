import { isTimedQualifier, stepPropertyRefs, type SfcAction, type SfcQualifier, type SfcSection, type SfcStep, type SfcTransition } from '../../../plc/sfc/sfc'
import type { FbdBlock, FbdSection } from '../../../plc/fbd/fbd'
import type { CatalogEntry } from '../../../plc/ladder/ladderCatalog'
import { declareTagIn, listTags, scopeOfPou } from '../../../plc/tags'

interface Range { start: number; end: number }
type Change = Range & { text: string }
const key = (name: string): string => name.toUpperCase()
const same = (a: string, b: string): boolean => key(a) === key(b)

function change(source: string, edits: Change[]): string {
  for (const e of edits.sort((a, b) => b.start - a.start)) source = source.slice(0, e.start) + e.text + source.slice(e.end)
  return source
}

const replace = (start: number, old: string, text: string): Change => ({ start, end: start + old.length, text })
const insert = (start: number, text: string): Change => replace(start, '', text)

/** Swap two statements without moving the declarations or intervening code. */
export function swap(source: string, first: Range, second: Range): string {
  return change(source, [
    { ...first, text: source.slice(second.start, second.end) },
    { ...second, text: source.slice(first.start, first.end) },
  ])
}

export function removeElement(source: string, element: Range): string {
  return change(source, [{ ...element, text: '' }])
}

export interface ActionLink {
  name: string
  qualifier: SfcQualifier
  duration?: string
}

const link = (a: ActionLink): string => `${a.name}(${a.qualifier}${isTimedQualifier(a.qualifier) ? `, ${a.duration}` : ''});`
const links = (actions: ActionLink[]): string => actions.map((a) => `${link(a)} `).join('')

/** Names for a duration field. The local declaration wins even when it has another type. */
export function durationOptions(source: string, pou: string): string[] {
  const visible = new Map<string, { name: string; type: string }>()
  for (const row of listTags(source)) {
    if (row.scope.kind === 'controller' || same(row.scope.name, pou)) visible.set(key(row.name), row)
  }
  return [...visible.values()].filter((r) => same(r.type, 'TIME')).map((r) => r.name)
}

/** Rename endpoints and step properties at their token offsets. A same-named ST variable stays unchanged. */
export function writeStep(source: string, chart: SfcSection, old: SfcStep | undefined, name: string, initial: boolean, actions: ActionLink[], onlyInitial = false): string {
  const edits: Change[] = []
  const others = chart.steps.filter((s) => s.initial && s.start !== old?.start)
  if (old?.initial && !initial && !others.length) return source
  if (initial && onlyInitial) {
    for (const s of others) edits.push(replace(s.start, 'INITIAL_STEP', 'STEP'))
  }
  if (!old) {
    const at = chart.steps.at(-1)!.end
    edits.push(insert(at, `\n${initial ? 'INITIAL_STEP' : 'STEP'} ${name} : ${links(actions)}END_STEP`))
  } else {
    if (initial && !old.initial) edits.push(replace(old.start, 'STEP', 'INITIAL_STEP'))
    if (!initial && old.initial) edits.push(replace(old.start, 'INITIAL_STEP', 'STEP'))
    if (old.name !== name) {
      edits.push(replace(old.nameStart, old.name, name))
      const endpoints = chart.transitions.flatMap((t) => [...t.sources, ...t.destinations])
      for (const ref of [...endpoints, ...stepPropertyRefs(chart, source)]) {
        if (same(ref.name, old.name)) edits.push(replace(ref.start, ref.name, name))
      }
    }
    for (const association of old.associations) {
      const next = actions.find((a) => same(a.name, association.name))
      if (!next) edits.push({ ...association, text: '' })
      else if (association.qualifier !== next.qualifier || association.duration !== next.duration) {
        edits.push({ ...association, text: link(next) })
      }
    }
    const extra = actions.filter((a) => !old.actions.some((was) => same(was, a.name)))
    if (extra.length) {
      const endOffset = old.endStepOffset ?? (old.start + source.slice(old.start, old.end).toUpperCase().lastIndexOf('END_STEP'))
      edits.push(insert(endOffset, links(extra)))
    }
  }
  return change(source, edits)
}

export function writeAction(source: string, chart: SfcSection, old: SfcAction | undefined, name: string, body: string): string {
  if (!old) return change(source, [insert(chart.end, `\nACTION ${name} :\n  ${body}\nEND_ACTION`)])
  const text = body + (old.body && !body.split('\n').at(-1)?.includes('//') ? '' : '\n')
  const edits = [replace(old.nameStart, old.name, name), replace(old.bodyStart, old.body, text)]
  for (const s of chart.steps) s.actions.forEach((a, i) => {
    if (same(a, old.name)) edits.push(replace(s.actionStarts[i]!, a, name))
  })
  return change(source, edits)
}

export function writeTransition(source: string, chart: SfcSection, old: SfcTransition | undefined, from: string[], to: string[], guard: string): string {
  const group = (names: string[]): string => names.length === 1 ? names[0]! : `(${names.join(', ')})`
  if (guard.split('\n').at(-1)?.includes('//')) guard += '\n'
  if (!old) return change(source, [insert(chart.end, `\nTRANSITION FROM ${group(from)} TO ${group(to)} := ${guard}; END_TRANSITION`)])
  const edits = [replace(old.guardStart, old.guard, guard)]
  const update = (names: string[], previous: SfcTransition['sources'], start: number, end: number): void => {
    if (names.length !== previous.length) edits.push({ start, end, text: group(names) })
    else previous.forEach((p, i) => {
      if (!same(p.name, names[i]!)) edits.push(replace(p.start, p.name, names[i]!))
    })
  }
  update(from, old.sources, old.sourceStart, old.sourceEnd)
  update(to, old.destinations, old.destinationStart, old.destinationEnd)
  return change(source, edits)
}

/** Move just this transition. Swapping two conflicts could change the order of an intervening third one. */
export function moveTransition(source: string, chart: SfcSection, from: number, to: number): string {
  const first = Math.min(from, to)
  const slots = chart.transitions.slice(first, Math.max(from, to) + 1)
  const texts = slots.map((slot) => source.slice(slot.start, slot.end))
  texts.splice(to - first, 0, ...texts.splice(from - first, 1))
  return change(source, slots.map((slot, i) => ({ ...slot, text: texts[i]! })))
}

export function wire(source: string, input: Range, name: string): string {
  return change(source, [{ ...input, text: name }])
}

/** The ST expression a function box writes to its output. */
export function boxText(entry: CatalogEntry, instance: string, inputs: string[], outputs: string[]): string {
  const name = entry.name
  const fb = entry.kind === 'block'
  if (fb || (entry.own && outputs.slice(1).some(Boolean))) {
    const pins = [
      ...inputs.flatMap((v, i) => v ? [`${entry.inputs[i]!.name} := ${v}`] : []),
      ...outputs.flatMap((v, i) => v && (fb || i > 0) ? [`${entry.outputs[i]!.name} => ${v}`] : []),
    ]
    return `${fb ? instance : `${outputs[0]} := ${name}`}(${pins.join(', ')});`
  }
  let expression = `${name}(${inputs.join(', ')})`
  if (name === 'MOVE') expression = inputs[0]!
  const grouped = (v: string): string => /^[\w.]+$/.test(v) ? v : `(${v})`
  if (name === 'NOT') expression = `NOT ${grouped(inputs[0]!)}`
  if (['AND', 'OR', 'XOR', 'MOD'].includes(name)) expression = inputs.map(grouped).join(` ${name} `)
  return `${outputs[0]} := ${expression};`
}

export function writeBox(source: string, diagram: FbdSection, old: FbdBlock | undefined, text: string, declare?: { name: string; type: string }): string {
  const at = diagram.blocks.at(-1)?.end ?? diagram.start + 'FBD'.length
  const next = change(source, [old ? { ...old, text } : insert(at, `\n  ${text}`)])
  return declare ? declareTagIn(next, scopeOfPou(diagram.pou), { ...declare, section: 'VAR' }) : next
}
