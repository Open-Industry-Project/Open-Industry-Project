// Copying a group of placed parts by an offset (`npm run duplicate-parts`): a second station from the first one, in
// one step instead of one add/snap per part with shifted coordinates and hand-renamed tags.
//
// What a copy carries, and what it does not:
//   - ids are fresh; a part's soft-parented subtree comes along (hierarchy.ts subtreeIds: duplicating acts on the
//     whole subtree, as in the editor);
//   - links inside the group follow the copies: `parent`, and every `partRef` param (a spawner's conveyorId); a link
//     to a part outside the group is kept, as the editor's duplicate keeps it (editor/store/storeCopy.ts);
//   - tag params (`tagRef`) are renamed through an explicit map, or a suffix appended to every tag; a direct address
//     (%IX0.0) takes only the explicit map, since a suffix would make it malformed;
//   - neighbour-derived geometry (guard openings, spur extents, deck clusters, roller grids, leg rests, guard holes,
//     stair cuts) is not stored on a part: core/scene/sceneResolve.ts recomputes all of it from the parts list on every
//     scene change, so the copies get their own from where they stand.
// A copied tag the part writes that another part already writes is a clash (two drivers, and the last write is
// what the tag holds: the wiring check's `contested`), reported for the caller to warn or fail on.

import { subtreeIds } from '../scene/hierarchy'
import { controllerTag, splitControllerTag } from '../io/controllerTag'
import { canonicalAddress, looksLikeAddress } from '../io/iecAddress'
import { partParamSpecs } from '../packageParams'
import type { PartInstance } from '../types'
import { portContains } from './tagPort'

export interface DuplicateOptions {
  /** world metres added to every copy's position */
  offset: [number, number, number]
  /** old tag -> new tag, applied first */
  rename?: ReadonlyMap<string, string>
  /** appended to every other (non-empty, non-address) tag of the copies */
  tagSuffix?: string
  /** appended to each copied id; without it a copy is `<id>-2` (or the next free number) */
  idSuffix?: string
}

export interface TagUse {
  partId: string
  key: string
  tag: string
  dir?: 'in' | 'out'
  length?: number
}

export interface DuplicateResult {
  /** the copies, in scene order, ready to append */
  copies: PartInstance[]
  /** original id -> copy id */
  idMap: Map<string, string>
  /** every tag param of the copies, after renaming, with the tag it was copied from */
  tags: (TagUse & { from: string })[]
  /** a copy writes a tag some other part (an original, or another copy) already writes */
  clashes: { copy: TagUse; writers: TagUse[] }[]
  /** a copy reads a tag it kept unchanged, so it follows the same signal as its original (often meant: a shared run) */
  shared: TagUse[]
  /** problems with the request that did not stop it (a rename that matched no tag) */
  warnings: string[]
  /** ids pulled in because an asked-for part is their soft parent */
  addedChildren: string[]
}

/** `Old=New,...` into a map; throws on a piece without `=` or an empty side. */
export function parseRenameMap(text: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const piece of text.split(',').map((s) => s.trim()).filter((s) => s !== '')) {
    const eq = piece.indexOf('=')
    const from = eq > 0 ? piece.slice(0, eq).trim() : ''
    const to = eq > 0 ? piece.slice(eq + 1).trim() : ''
    if (!from || !to) throw new Error(`--rename: "${piece}" is not Old=New`)
    if (out.has(from) && out.get(from) !== to) throw new Error(`--rename: ${from} is renamed twice`)
    out.set(from, to)
  }
  return out
}

/** every non-empty tag param of `part`, with its declared direction */
export function tagUses(part: PartInstance): TagUse[] {
  const params = part.params as Record<string, unknown>
  const out: TagUse[] = []
  for (const spec of partParamSpecs(part)) {
    if (spec.kind !== 'tagRef') continue
    const v = params[spec.key] ?? spec.default
    if (typeof v === 'string' && v.trim()) out.push({
      partId: part.id, key: spec.key, tag: v.trim(), dir: spec.dir, ...(spec.length && { length: spec.length }),
    })
  }
  return out
}

/**
 * `prefix` put before every tag a part's tag params name (the stored value, else the param's default), keyed by
 * param: what `add-part` and `edit-part` apply for `--tag-prefix`, so a machine placed with its own tag names
 * (`M_Run`, `PE_Infeed`) becomes one station's (`MD_M_Run`) in one step. Left alone: an empty tag, a direct address
 * (%IX0.0, as `tagSuffix` leaves it), and a tag that already starts with the prefix, so a second run changes nothing.
 */
export function tagPrefixArgs(part: PartInstance, prefix: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const { key, tag } of tagUses(part)) {
    const { controller, local } = splitControllerTag(tag)
    if (!local || looksLikeAddress(local) || local.startsWith(prefix)) continue
    out[key] = controllerTag(controller, prefix + local)
  }
  return out
}

/**
 * The tags `tagPrefixArgs` leaves alone because they already start with `prefix`, keyed by param. The CLIs print
 * them, since a machine's own signal can begin with the station prefix by chance (`MD_Detect` under `MD_`), and a
 * program that reads the doubled name (`MD_MD_Detect`) then reads a tag nothing writes.
 */
export function tagPrefixKept(part: PartInstance, prefix: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const { key, tag } of tagUses(part)) {
    const { local } = splitControllerTag(tag)
    if (local && !looksLikeAddress(local) && local.startsWith(prefix)) out[key] = tag
  }
  return out
}

function suffixed(tag: string, suffix: string): string {
  const { controller, local } = splitControllerTag(tag)
  if (!local || looksLikeAddress(local)) return tag
  const at = local.indexOf('[')
  return controllerTag(controller, at < 0 ? local + suffix : local.slice(0, at) + suffix + local.slice(at))
}

// Compare array bases and indexed scalar fields without listing every cell.
function writerIndex() {
  const byName = new Map<string, TagUse[]>()
  const cells = new Map<string, TagUse[]>()
  const add = (map: Map<string, TagUse[]>, name: string, use: TagUse) => {
    const list = map.get(name)
    if (list) list.push(use)
    else map.set(name, [use])
  }
  return (use: TagUse, check: boolean) => {
    let name = use.tag
    if (name.includes('%')) {
      const { controller, local } = splitControllerTag(name)
      name = controllerTag(controller, canonicalAddress(local) ?? local)
    }
    const at = !use.length && name.endsWith(']') ? name.lastIndexOf('[') : -1
    const base = at > 0 ? name.slice(0, at) : undefined
    const conflicts: TagUse[] = []
    if (check) {
      for (const w of byName.get(name) ?? []) if (!!w.length === !!use.length) conflicts.push(w)
      if (use.length) {
        for (const w of cells.get(name) ?? []) if (portContains(name, use.length, w.tag)) conflicts.push(w)
      } else if (base) {
        for (const w of byName.get(base) ?? []) if (portContains(base, w.length, name)) conflicts.push(w)
      }
    }
    add(byName, name, use)
    if (base) add(cells, base, use)
    return conflicts
  }
}

const nextName = (used: Set<string>, name: string): string => {
  const m = /^(.*?)(?:\s+(\d+))?$/.exec(name)
  const stem = m?.[1] ?? name
  let n = m?.[2] ? Number(m[2]) + 1 : 2
  while (used.has(`${stem} ${n}`)) n++
  return `${stem} ${n}`
}

/**
 * Copies of `ids` (plus their subtrees) out of `parts`, by `opts.offset`. Throws an Error for an unknown id, or an
 * `idSuffix` id that is taken. Does not touch `parts`.
 */
export function duplicateParts(parts: readonly PartInstance[], ids: readonly string[], opts: DuplicateOptions): DuplicateResult {
  const known = new Set(parts.map((p) => p.id))
  const unknown = ids.filter((id) => !known.has(id))
  if (unknown.length > 0) throw Object.assign(new Error(`no part ${unknown.map((id) => `"${id}"`).join(', ')} in the scene`), { unknownIds: unknown })
  const group = subtreeIds(parts, ids)
  const asked = new Set(ids)
  const addedChildren = group.filter((id) => !asked.has(id))
  const selected = new Set(group)
  const source = parts.filter((p) => selected.has(p.id))

  const taken = new Set(known)
  const idMap = new Map<string, string>()
  for (const p of source) {
    let id: string
    if (opts.idSuffix !== undefined) {
      id = `${p.id}${opts.idSuffix}`
      if (taken.has(id)) throw new Error(`--id-suffix: "${id}" (the copy of ${p.id}) is already a part's id`)
    } else {
      let n = 2
      while (taken.has(`${p.id}-${n}`)) n++
      id = `${p.id}-${n}`
    }
    taken.add(id)
    idMap.set(p.id, id)
  }

  const usedNames = new Set<string>()
  for (const p of parts) if (p.name) usedNames.add(p.name)
  const rename = opts.rename ?? new Map<string, string>()
  const renamedUsed = new Set<string>()
  const [dx, dy, dz] = opts.offset
  const copies: PartInstance[] = []
  const tags: DuplicateResult['tags'] = []
  for (const p of source) {
    const copy = { ...p, id: idMap.get(p.id)!, position: [p.position[0] + dx, p.position[1] + dy, p.position[2] + dz], params: { ...p.params } } as PartInstance
    if (copy.name) {
      copy.name = nextName(usedNames, copy.name)
      usedNames.add(copy.name)
    }
    if (copy.parent !== undefined && idMap.has(copy.parent)) copy.parent = idMap.get(copy.parent)
    const params = copy.params as Record<string, unknown>
    for (const spec of partParamSpecs(copy)) {
      if (spec.kind !== 'partRef' && spec.kind !== 'tagRef') continue
      const value = params[spec.key] ?? spec.default
      if (typeof value !== 'string' || !value.trim()) continue
      if (spec.kind === 'partRef') {
        const mapped = idMap.get(value)
        if (mapped !== undefined) params[spec.key] = mapped
      } else {
        const v = value.trim()
        let next = v
        if (rename.has(v)) {
          next = rename.get(v)!
          renamedUsed.add(v)
        } else if (opts.tagSuffix) next = suffixed(v, opts.tagSuffix)
        if (next !== v) params[spec.key] = next
        tags.push({ partId: copy.id, key: spec.key, tag: next, dir: spec.dir, from: v, ...(spec.length && { length: spec.length }) })
      }
    }
    copies.push(copy)
  }

  const warnings: string[] = []
  for (const from of rename.keys()) {
    if (!renamedUsed.has(from)) warnings.push(`--rename ${from}=${rename.get(from)}: no copied part has a tag "${from}"`)
  }

  // writers already in the scene, then each copy's writes in turn (two copies writing one tag clash too)
  const addWriter = writerIndex()
  for (const p of parts) for (const u of tagUses(p)) if (u.dir === 'out') addWriter(u, false)
  const clashes: DuplicateResult['clashes'] = []
  const shared: TagUse[] = []
  for (const { from, ...use } of tags) {
    if (use.dir === 'out') {
      const already = addWriter(use, true)
      if (already.length) clashes.push({ copy: use, writers: already })
    } else if (use.tag === from) shared.push(use)
  }
  return { copies, idMap, tags, clashes, shared, warnings, addedChildren }
}
