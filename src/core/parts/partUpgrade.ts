// Upgrades from older stored package formats to PACKAGE_FORMAT, and the retired kinds a stored package may still
// name: each loads with its links dropped for a grace period.

import { PACKAGE_FORMAT, type PackageUpgrade, type PartOrigin, type PartPackage } from './partPackage'
import { programRowsFromOne } from './programRows'
import { convertSavedScript } from '../robot/savedRobot'
import { stampSdk } from './partSdk'

/** How long a retired kind keeps loading after its retirement reaches main. Covers an autosave or a file that
 *  someone opens rarely. */
export const RETIRED_KIND_GRACE_MONTHS = 6

/** Rig shape kinds a package may no longer declare, with what to do instead. Authoring refuses them
 *  (validatePartPackage); a stored package goes through {@link upgradeStoredPackage} first, so older content still
 *  opens. Empty: the engine-built `chain` lane and `roller` bed are not listed, so an older save that still holds
 *  one of those links fails to load.
 *
 *  Each entry expires; the table and its handling stay. `npm run retired-kinds` works out the expiry: the grace
 *  period ({@link RETIRED_KIND_GRACE_MONTHS}) starts on the first main commit after which no shipped manifest
 *  (examples/parts) declares the kind. The grace period alone does not make removal safe: an older save with the
 *  link fails to load rather than loading without it, and an unopened collab room from before the deploy would feed
 *  the raw link to the renderer. So remove one only when `npm run retired-kinds -- --db <collab.sqlite>`, against a
 *  fresh backup of the production collab database (server/DEPLOY.md), reports it REMOVABLE: the grace period is over
 *  and no stored room or snapshot declares it. Keep this table and dropRetiredRigLinks when empty: the next retirement
 *  needs them. */
export const RETIRED_SHAPE_KINDS: Readonly<Record<string, {
  /** what to do instead, quoted in the authoring error */
  advice: string
  /** the day the kind was retired in the source (YYYY-MM-DD). Not the day its grace period starts: that is when the
   *  retirement reaches main, which `npm run retired-kinds` reads from git (scripts/retired-kinds.mjs) */
  retired: string
}>> = {}

/**
 * A stored package (a scene's embedded snapshot, a project's parts, a room) with its retired rig links removed:
 * each link whose shape kind is retired, every link parented beneath one (part of the same retired visual), and
 * every joint driving one of those. Returns the input itself when there is nothing to drop, so the common case
 * never copies. Only for loading what was saved: an author's manifest is refused instead, with
 * the reason (validatePartPackage). Every retired kind was render-only, so dropping one loses a visual, never a body.
 * Load points call {@link upgradeStoredPackage}, which runs this after any format upgrade. `retired` is the table to
 * judge by; only a test passes another.
 */
export function dropRetiredRigLinks<T>(raw: T, retired: Readonly<Record<string, unknown>> = RETIRED_SHAPE_KINDS): { pkg: T; dropped: string[] } {
  const geo = (raw as { geometry?: { kind?: unknown; links?: unknown; joints?: unknown } } | null)?.geometry
  if (!geo || geo.kind !== 'rig' || !Array.isArray(geo.links)) return { pkg: raw, dropped: [] }
  const links = geo.links as { name?: unknown; parent?: unknown; shape?: { kind?: unknown } }[]
  const gone = new Set<unknown>(links.filter((l) => typeof l?.shape?.kind === 'string' && Object.hasOwn(retired, l.shape.kind)).map((l) => l.name))
  if (gone.size === 0) return { pkg: raw, dropped: [] }
  // descendants go with their retired ancestor (fixed point: links may be listed in any order)
  for (let grew = true; grew; ) {
    grew = false
    for (const l of links) if (!gone.has(l?.name) && l?.parent !== undefined && gone.has(l.parent)) { gone.add(l.name); grew = true }
  }
  const joints = Array.isArray(geo.joints) ? (geo.joints as { link?: unknown }[]).filter((j) => !gone.has(j?.link)) : geo.joints
  const pkg = { ...(raw as object), geometry: { ...geo, links: links.filter((l) => !gone.has(l?.name)), ...(joints !== undefined ? { joints } : {}) } } as T
  return { pkg, dropped: [...gone].map(String) }
}

/** The oldest stored package format this build carries forward. An older one is refused by the validator. */
export const OLDEST_PACKAGE_FORMAT = 4

/**
 * How a stored package of an older format is carried forward, keyed by the format each step upgrades from.
 *   4 -> 5: a sensor beam names its params (`rangeParam` / `showParam`) instead of the host reading params
 *          named `maxRange` / `showBeam` ({@link upgradeBeamsToFormat5}).
 *   5 -> 6: `basedOn` and `fromShelf` became one {@link PartOrigin} keyed by source, `origin.app` and
 *          `origin.shelf` (docs/part-sources.md; {@link canonicalOrigin}).
 *   6 -> 7: a program param's rows count their program from 1, as the PLC calls it ({@link programDefaultsFromOne}).
 *
 * This is how a manifest field is renamed, merged or removed without a grace period. Scenes, project libraries and
 * collab rooms embed every package they use, so a shipped field is read until its step is retired unless rewritten
 * on the way in. To change one: bump PACKAGE_FORMAT, add the step from the old number here, and make the validator
 * and renderer know only the new spelling. Retiring a step raises {@link OLDEST_PACKAGE_FORMAT}: a document of an
 * older format then no longer opens.
 *
 * The cost of a bump: an older build (an open tab from before the deploy, a peer in the same room) refuses a newer
 * format by name ("saved by a newer version"). So bump only for a change a step has to translate; an added
 * optional field needs no bump, since an older build never reads it.
 */
export const PACKAGE_UPGRADES: Readonly<Record<number, PackageUpgrade>> = {
  4: upgradeBeamsToFormat5,
  5: (pkg) => ({ pkg: canonicalOrigin(pkg), notes: [] }),
  6: (pkg) => ({ pkg: programDefaultsFromOne(pkg), notes: [] }),
}

/**
 * Package format 6 -> 7: the rows of a program param (ParamSpec.program, a robot's `jobs`) name their program
 * counted from 1, the number the PLC sends to run it, where format 6 counted from 0. Each such param's default rows
 * move up one (core/parts/programRows.ts). The argument itself when it has none.
 */
function programDefaultsFromOne(pkg: Record<string, unknown>): Record<string, unknown> {
  const params = pkg.params as Record<string, Record<string, unknown> | undefined> | undefined
  if (!params || typeof params !== 'object') return pkg
  let changed = false
  const next: Record<string, unknown> = {}
  for (const [key, spec] of Object.entries(params)) {
    if (spec && typeof spec === 'object' && spec.type === 'numberList' && spec.program && Array.isArray(spec.default) && spec.default.length > 0) {
      next[key] = { ...spec, default: programRowsFromOne(spec.default as number[][]) }
      changed = true
    } else next[key] = spec
  }
  return changed ? { ...pkg, params: next } : pkg
}

/**
 * A stored package or manifest with its record in the current spelling: before package format 6 it was two fields,
 * `basedOn` (the built-in a project's version was made from) and `fromShelf` (the shelf version it was copied from);
 * they become `origin.app` and `origin.shelf`. A key `origin` already has keeps its value. Returns the argument itself when there
 * is nothing to move. Used by the format 6 upgrade step (a stored package, {@link PACKAGE_UPGRADES}) and the package
 * build (a manifest a project folder or the shelf wrote before format 6: those carry no format number to upgrade by).
 */
export function canonicalOrigin<T>(raw: T): T {
  const r = raw as Record<string, unknown> | null
  if (!r || typeof r !== 'object' || (!('basedOn' in r) && !('fromShelf' in r))) return raw
  const { basedOn, fromShelf, ...rest } = r
  const legacy: Record<string, unknown> = {}
  if (typeof basedOn === 'string' && basedOn !== '') legacy.app = basedOn
  if (typeof fromShelf === 'string' && fromShelf !== '') legacy.shelf = fromShelf
  const had = rest.origin && typeof rest.origin === 'object' ? (rest.origin as PartOrigin) : undefined
  const origin = { ...legacy, ...had }
  return (Object.keys(origin).length > 0 ? { ...rest, origin } : rest) as T
}

/**
 * A snap declaration in the current spelling. `snap` is read out of a part's behavior (`definePart({ snap })`), and
 * behavior code is stored verbatim in documents and rooms, so a script written for an older format keeps declaring
 * the old words; the package build reads it through here (sim/validatePart.ts). Format 4: `edges` -> `tile`.
 * Returns the argument itself when nothing changed.
 */
export function canonicalSnap<T>(snap: T): T {
  const s = snap as Record<string, unknown> | undefined
  if (!s || typeof s !== 'object' || !('edges' in s)) return snap
  const { edges, ...rest } = s
  return (rest.tile === undefined && edges !== undefined ? { ...rest, tile: edges } : rest) as T
}

/** A rig link as a plain record, for the upgrade steps (which read stored JSON, not typed packages). */
type RawLink = Record<string, unknown> & { shape?: Record<string, unknown> }

/**
 * Package format 4 -> 5: a beam's params become its own declaration. Format 4 drew every beam of a part out to the
 * part's `maxRange` number param when the beam named no `rangeParam`, and hid them all on a false `showBeam` boolean
 * param. This writes those names onto each beam that relied on them. A `rangeParam` also sets the sensing reach,
 * which format 4's name did not (sensing used the static `range`), so the note says so.
 */
function upgradeBeamsToFormat5(pkg: Record<string, unknown>): { pkg: Record<string, unknown>; notes: string[] } {
  const notes: string[] = []
  const geo = pkg.geometry as { kind?: unknown; links?: unknown } | undefined
  if (!geo || geo.kind !== 'rig' || !Array.isArray(geo.links)) return { pkg, notes }
  const params = (pkg.params ?? {}) as Record<string, { type?: unknown } | undefined>
  const range = params.maxRange?.type === 'number'
  const show = params.showBeam?.type === 'boolean'
  if (!range && !show) return { pkg, notes }
  let changed = false
  const links = (geo.links as RawLink[]).map((l) => {
    const beam = l && typeof l === 'object' ? (l.beam as Record<string, unknown> | undefined) : undefined
    if (!beam || typeof beam !== 'object') return l
    const next = { ...beam }
    if (range && next.rangeParam === undefined) {
      next.rangeParam = 'maxRange'
      notes.push(`link "${String(l.name)}": its beam now takes its length from the maxRange param by name (beam.rangeParam), which also sets how far it senses`)
    }
    if (show && next.showParam === undefined) next.showParam = 'showBeam'
    if (next.rangeParam === beam.rangeParam && next.showParam === beam.showParam) return l
    changed = true
    return { ...l, beam: next }
  })
  return changed ? { pkg: { ...pkg, geometry: { ...geo, links } }, notes } : { pkg, notes }
}

/**
 * The one way in for a stored package (a scene's embedded snapshot, a project's parts, a room entry): upgraded
 * step by step to {@link PACKAGE_FORMAT}, then its retired rig links dropped ({@link dropRetiredRigLinks}), so
 * every load point handles every old document the same way. Validate the result with validatePartPackage as
 * before. `repairs` lists what was lost or replaced, for the load's repair report; a format upgrade that only
 * respells is not listed. `pkg` is the input itself, uncopied, when nothing at all changed.
 *
 * Anything it cannot carry forward (not an object, no numeric format, a format newer than this build, a missing
 * step) comes back unchanged, and validatePartPackage names the reason. An author's own manifest does not come
 * through here: it is refused with the reason instead (validatePartPackage, check-part).
 */
export function upgradeStoredPackage<T>(raw: T, upgrades: Readonly<Record<number, PackageUpgrade>> = PACKAGE_UPGRADES, current: number = PACKAGE_FORMAT): { pkg: T; repairs: string[] } {
  const repairs: string[] = []
  let pkg: unknown = raw
  const from = (raw as { format?: unknown } | null)?.format
  if (typeof raw === 'object' && raw !== null && Number.isInteger(from) && (from as number) < current) {
    let f = from as number
    let next = raw as Record<string, unknown>
    const notes: string[] = []
    for (; f < current; f++) {
      const step = upgrades[f]
      if (!step) break
      const out = step(next)
      next = { ...out.pkg, format: f + 1 }
      notes.push(...out.notes)
    }
    if (f === current) {
      pkg = next
      // a respelling that loses nothing is not a repair (validate-project --strict fails on repairs, and every
      // document saved before a bump would trip it); only what a step had to drop is reported
      if (notes.length > 0) repairs.push(`package format ${from as number} -> ${current}: ${notes.join('; ')}`)
    }
  }
  const { pkg: kept, dropped } = dropRetiredRigLinks(pkg)
  if (dropped.length > 0) repairs.push(`retired rig link(s) ${dropped.join(', ')} dropped`)
  const { pkg: unexposed, dropped: exposes } = dropRetiredExposes(kept)
  if (exposes) repairs.push(`retired exposes (a scoped cell's public tags) dropped`)
  const { pkg: snapped, dropped: snapKinds } = dropRetiredSnapKinds(unexposed)
  if (snapKinds.length > 0) repairs.push(`retired ${snapKinds.join(' and ')} dropped`)
  return { pkg: savedAsScript(dropServoRamps(snapped)) as T, repairs }
}

/** An imported robot saved with generated JavaScript, or the retired stacking bin, as OIP Script. Nothing about it
 *  changes, so it is not a repair. The input itself for any other package. */
function savedAsScript<T>(raw: T): T {
  const pkg = raw as unknown as PartPackage | null
  const robot = typeof pkg?.behavior === 'string' ? convertSavedScript(pkg.behavior) : null
  if (!robot || pkg?.format !== PACKAGE_FORMAT) return raw
  const next = { ...pkg, ...robot }
  return (pkg.sdk ? stampSdk(next) : next) as unknown as T
}

/** A stored package with its servo joints' `ramp` / `maxJerk` removed. Older parts can carry them, and every servo move
 *  is a trapezoid, so they mean nothing. The input itself when there are none. */
function dropServoRamps<T>(raw: T): T {
  const geo = (raw as { geometry?: { joints?: unknown } } | null)?.geometry
  const joints = geo?.joints
  if (!Array.isArray(joints)) return raw
  const has = (j: unknown): boolean => {
    const s = (j as { servo?: unknown } | null)?.servo
    return typeof s === 'object' && s !== null && ('ramp' in s || 'maxJerk' in s)
  }
  if (!joints.some(has)) return raw
  const next = joints.map((j: unknown) => {
    if (!has(j)) return j
    const { ramp: _ramp, maxJerk: _jerk, ...servo } = (j as { servo: Record<string, unknown> }).servo
    return { ...(j as object), servo }
  })
  return { ...(raw as object), geometry: { ...geo, joints: next } } as T
}

/**
 * `snap.ports` (point-to-point mates, every conveyor end an implicit port) and `snap.rails` (an explicit segment a
 * mount slides along) are retired snap kinds. No first-party or example part declares one. A stored package that
 * still carries one loses it here, with a repair line (a custom part could have declared one; the part keeps
 * loading and stops snapping by it).
 * An author's manifest is refused with the reason instead (validateSnap). Returns the input itself when neither is
 * present.
 */
export const RETIRED_SNAP_KINDS = ['ports', 'rails'] as const
export const RETIRED_SNAP_ADVICE = "A device seats on a host with `mounts` (onto a conveyor's guards, a declared `surfaces` entry, or any footprint `'face'`)."

export function dropRetiredSnapKinds<T>(raw: T): { pkg: T; dropped: string[] } {
  const snap = (raw as { snap?: unknown } | null)?.snap
  if (typeof snap !== 'object' || snap === null) return { pkg: raw, dropped: [] }
  const dropped: string[] = RETIRED_SNAP_KINDS.filter((k) => k in snap)
  if (dropped.length === 0) return { pkg: raw, dropped: [] }
  const kept = Object.fromEntries(Object.entries(snap).filter(([k]) => !dropped.includes(k)))
  return { pkg: { ...(raw as object), snap: kept } as T, dropped: dropped.map((k) => `snap.${k}`) }
}

/**
 * `exposes` listed the tags a part offered a scene program when it was placed as a scoped cell: the public half of
 * PLC tag scoping, retired with it. A part's PLC interface is its `'tag'` params, wired by name. A stored
 * package that still carries the field loses it here (it described nothing that runs, so nothing changes); an
 * author's manifest is refused with the reason instead (sim/validatePart.ts). Returns the input itself when absent.
 */
export function dropRetiredExposes<T>(raw: T): { pkg: T; dropped: boolean } {
  if (typeof raw !== 'object' || raw === null || !('exposes' in raw)) return { pkg: raw, dropped: false }
  const { exposes: _retired, ...rest } = raw as Record<string, unknown>
  return { pkg: rest as T, dropped: true }
}

/** The retired whole-part geometry kind: a declarative swept bed, `{ kind: 'mesh', sweep, bounds, conveys? }`.
 *  `geometry()` draws any swept, inclined or curved bed and more (docs/procedural-geometry.md). The validator
 *  refuses it with this advice. Not to be confused with a rig link's `shape.kind: 'mesh'`, a GLB model, which stays. */
export const RETIRED_SWEEP_KIND = 'mesh'
export const RETIRED_SWEEP_ADVICE = "draw the bed in the behavior, with geometry.kind 'drawn' (`conveys: true` for a conveyor): by sweep in the draw block of an OIP Script, as examples/oip-script/belt-transfer sweeps its rails, or by g.sweep in geometry()"
