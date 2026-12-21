// The scene half of "Assign I/O" and "Import I/O list" (plc/ioAssign.ts is the program half).
//
// A part's PLC tag holds a program name (`Eye`) or an I/O point (`%IX100.0`). These commands move a scene
// from the first to the second: each tag a part is wired to by name is given an address, declared at it in
// the program (`Eye AT %IX100.0 : BOOL`), and every part wired to the name is rewired to the address.
//
// Which parts: those with comms enabled, as the wiring check and the link count them, plus annotations that
// show a renamed tag. A part already wired to an address the program locates counts as that name's, so
// moving the name (an imported list can) moves it.

import type { IoReport } from '../core/api/author'
import { commsOn as partCommsOn } from '../core/conveyor/conveyorDirection'
import { controllerOf } from '../core/io/controllerTag'
import { canonicalAddress, looksLikeAddress } from '../core/io/iecAddress'
import { packageParamSpecs } from '../core/packageParams'
import { getPackage } from '../core/parts/partRegistry'
import type { PartInstance, SceneJSON } from '../core/types'
import { locatedVariables } from './locatedIndex'
import { locateTags, parseIoList, planIoAssignment, planIoImport, SERVER_TARGET, type IoPlan, type IoTagUse, type IoTarget } from './ioAssign'
import { identKey } from './program'

export type { IoReport }

export interface IoEdit {
  source: string
  /** null when no part changed */
  scene: SceneJSON | null
  report: IoReport
}

interface TagParam {
  key: string
  value: unknown
  length?: number
  dir?: 'in' | 'out'
  stType?: IoTagUse['stType']
}

export function* tagParams(part: PartInstance): Generator<TagParam> {
  const params = paramsOf(part)
  if (part.type === 'annotation') yield { key: 'tag', value: params.tag }
  if (part.type !== 'part') return
  const pkg = getPackage(part.packageId)
  if (!pkg) return
  for (const spec of packageParamSpecs(pkg)) {
    if (spec.kind !== 'tagRef') continue
    const { key, length, dir, stType } = spec
    yield { key, value: params[key] ?? spec.default, length, dir, stType }
  }
}

const paramsOf = (part: PartInstance): Record<string, unknown> => (part as { params?: Record<string, unknown> }).params ?? {}
export const commsOn = (part: PartInstance): boolean => part.type === 'part' && partCommsOn(part)

/** A tag value as the scene means it: an address in its one spelling, or a name. */
export function tagValue(raw: unknown): { address: string } | { name: string } | null {
  if (typeof raw !== 'string') return null
  const v = raw.trim()
  // a tag on another controller (`Cell2::%IX0.0`, core/io/controllerTag.ts) is that PLC's, not this program's to place
  if (v === '' || controllerOf(v) !== null) return null
  return looksLikeAddress(v) ? { address: canonicalAddress(v) ?? v } : { name: v }
}

/** What the scene's parts need from the program's tags, and the addresses they already sit on. */
function sceneIo(parts: readonly PartInstance[], located: Map<string, string>): { uses: IoTagUse[]; addresses: string[] } {
  const uses: IoTagUse[] = []
  const addresses: string[] = []
  for (const part of parts) {
    if (!commsOn(part)) continue
    for (const p of tagParams(part)) {
      if (!p.dir) continue
      const v = tagValue(p.value)
      if (!v) continue
      const use = { dir: p.dir, ...(p.stType ? { stType: p.stType } : {}) }
      if (p.length) {
        // One diagnostic per array. Its base must never become a scalar declaration.
        uses.push({ name: 'name' in v ? v.name : v.address, ...use, length: p.length })
        if ('address' in v) addresses.push(v.address)
      } else if ('address' in v) {
        addresses.push(v.address)
        const name = located.get(v.address)
        if (name !== undefined) uses.push({ name, ...use })
      } else uses.push({ name: v.name, ...use })
    }
  }
  return { uses, addresses }
}

/**
 * The scene with each part wired to a located name, or to an address that moved, wired to its address.
 * Counts the parts per name, for the report.
 */
function rewire(scene: SceneJSON, before: Map<string, string>, after: Map<string, string>, plan: IoPlan): { scene: SceneJSON | null; counts: Map<string, number> } {
  const assigned = new Set(plan.assignments.map(a => identKey(a.name)))
  const addressOf = new Map<string, string>()
  for (const [address, name] of after) if (assigned.has(identKey(name))) addressOf.set(identKey(name), address)
  const moved = new Map<string, string>()
  for (const [address, name] of before) {
    const now = addressOf.get(identKey(name))
    if (now !== undefined && now !== address) moved.set(address, now)
  }
  let changed = false
  const parts = scene.parts.map((part) => {
    if (part.type === 'part' && !commsOn(part)) return part
    let next: Record<string, unknown> | null = null
    for (const p of tagParams(part)) {
      if (p.length) continue
      const v = tagValue(p.value)
      const to = !v ? undefined : 'address' in v ? moved.get(v.address) : addressOf.get(identKey(v.name))
      if (to === undefined || p.value === to) continue
      next ??= { ...paramsOf(part) }
      next[p.key] = to
    }
    if (!next) return part
    changed = true
    return { ...part, params: next } as PartInstance
  })
  // parts wired to each located name once the edit is done, one count per part however many of its tags it is
  const counts = new Map<string, number>()
  for (const part of parts) {
    if (!commsOn(part)) continue
    const names = new Set<string>()
    for (const p of tagParams(part)) {
      if (p.length) continue
      const v = tagValue(p.value)
      const name = v && 'address' in v ? after.get(v.address) : undefined
      if (name !== undefined) names.add(name)
    }
    for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  return { scene: changed ? { ...scene, parts } : null, counts }
}

function applyPlan(scene: SceneJSON, source: string, before: Map<string, string>, plan: IoPlan, headline: string): IoEdit {
  if (!plan.assignments.length) return { source, scene: null, report: { headline, assigned: [], skipped: plan.skipped } }
  const next = locateTags(source, plan.assignments)
  const wired = rewire(scene, before, locatedVariables(next), plan)
  return {
    source: next,
    scene: wired.scene,
    report: {
      headline,
      assigned: plan.assignments.map((a) => ({ name: a.name, address: a.address, parts: wired.counts.get(a.name) ?? 0 })),
      skipped: plan.skipped,
    },
  }
}

/**
 * The addressing the external-PLC link will use: a PLC that serves its process image (the dock's "the
 * simulator polls the PLC") packs points from its server device's first register, and bits share words
 * there; otherwise points start where OpenPLC's Editor maps a remote device (plc/ioAssign.ts, IoTarget).
 */
export function ioTargetFor(settings: { mode: string; inputBase: number; outputBase: number }): IoTarget {
  return settings.mode === 'poll' ? { kind: 'register-image', base: { input: settings.inputBase, output: settings.outputBase } } : SERVER_TARGET
}

/** Assign addresses to eligible scalar names and keep array bindings intact. */
export function assignIo(scene: SceneJSON, source: string, target: IoTarget = SERVER_TARGET): IoEdit {
  const before = locatedVariables(source)
  const io = sceneIo(scene.parts, before)
  const plan = planIoAssignment(source, io.uses, io.addresses, target)
  return applyPlan(scene, source, before, plan, 'Assign I/O Addresses')
}

/** "Import I/O list": the addresses a CSV gives, for the tags the program or the scene uses. */
export function importIoList(scene: SceneJSON, source: string, text: string, target: IoTarget = SERVER_TARGET): IoEdit {
  const before = locatedVariables(source)
  const io = sceneIo(scene.parts, before)
  const list = parseIoList(text, new Set(io.addresses.filter(address => !before.has(address))))
  const plan = planIoImport(source, io.uses, list.rows, io.addresses, target)
  const unread = list.problems.map((p) => ({ name: '', reason: p }))
  return applyPlan(scene, source, before, { assignments: plan.assignments, skipped: [...unread, ...plan.skipped] }, 'Import I/O list')
}

/** One line for the report's head: what changed, in counts. */
export function reportSummary(r: IoReport): string {
  const moved = r.assigned.length
  const parts = r.assigned.reduce((n, a) => n + a.parts, 0)
  const head =
    moved === 0
      ? 'No tag was given an address.'
      : `${moved} tag${moved === 1 ? '' : 's'} at an I/O address, ${parts} part${parts === 1 ? '' : 's'} wired to ${moved === 1 ? 'it' : 'them'}.`
  const skipped = r.skipped.length > 0 ? ` ${r.skipped.length} left as ${r.skipped.length === 1 ? 'it was' : 'they were'}.` : ''
  return `${head}${skipped}`
}
