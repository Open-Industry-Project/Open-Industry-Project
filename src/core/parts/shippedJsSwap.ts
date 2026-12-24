// A project keeps its own copy of each catalog part, so one saved before the catalog moved to OIP Script still holds
// JavaScript. A copy nobody edited is one of the versions the app shipped, and opening the project replaces it with
// today's part (docs/part-sources.md, "Catalog parts saved as JavaScript"). An edited copy keeps its script.
//
// A copy is recognised by its fingerprint in shippedJsParts.generated.ts, so none of its code runs. The table also
// holds what a placed part needs for today's version to act as that one did.

import { hashText } from '../hash'
import { currentBehavior } from '../robot/savedRobot'
import { pinShippedAsset } from '../shippedAssets'
import { PACKAGE_FORMAT, type PackageManifest, type PartPackage } from './partPackage'
import { partFingerprint, withOrigin } from './partOrigin'
import { builtInPackage } from './partRegistry'
import { isOipScript } from './oipSource'
import { SHIPPED_JS_FACTS, SHIPPED_JS_PARTS } from './shippedJsParts.generated'

/** What one shipped JavaScript version did that a placed part of it has to carry over. */
export interface ShippedJsFacts {
  /** the switch that connected its tags. Today's parts have none: a tag that is named is connected */
  comms?: string
  /** values that differ from today's defaults, for the settings a placed part does not give */
  was?: Record<string, string | number | boolean>
  /** settings split off another one since, which start at that one's value: new name -> the setting it came from */
  from?: Record<string, string>
}

/** A shipped version's key in the table. An asset named by source path and one named by hash are the same asset, and a
 *  script checked out with Windows line endings is the same script. */
export function shippedJsKey(pkg: PartPackage): string {
  const same = { ...pkg, behavior: pkg.behavior.replace(/\r\n/g, '\n') }
  if (pkg.assets) same.assets = pkg.assets.map(pinShippedAsset)
  return hashText(partFingerprint(same)).split(':')[1]!
}

export interface PartSwap {
  /** today's part, as the project's copy */
  pkg: PartPackage
  facts: ShippedJsFacts
}

/** What replaces a stored package: null for an edited copy, any part that is not the app's, and a host that has
 *  declared no built-ins. */
export function shippedPartSwap(value: unknown): PartSwap | null {
  const stored = value as PartPackage | null
  if (typeof stored !== 'object' || stored === null || typeof stored.behavior !== 'string') return null
  const versions = Object.hasOwn(SHIPPED_JS_PARTS, stored.id) ? SHIPPED_JS_PARTS[stored.id] : undefined
  if (!versions || isOipScript(stored.behavior)) return null
  const current = builtInPackage(stored.id)
  if (!current || !isOipScript(current.behavior)) return null
  const key = shippedJsKey(stored)
  if (!Object.hasOwn(versions, key)) return null
  return { pkg: withOrigin(current, 'app', partFingerprint(current)), facts: SHIPPED_JS_FACTS[versions[key]!]! }
}

/** A part folder's two files as the stored package they were written from, when the app shipped that version. Nothing
 *  is run, so its declared params are empty: only the swap that replaces it reads the result. */
export function shippedFolderPart(manifestJson: string, behavior: string): PartPackage | null {
  if (isOipScript(behavior)) return null
  let manifest: PackageManifest
  try {
    manifest = JSON.parse(manifestJson) as PackageManifest
  } catch {
    return null
  }
  if (typeof manifest !== 'object' || manifest === null || !Object.hasOwn(SHIPPED_JS_PARTS, manifest.id)) return null
  const pkg: PartPackage = { ...manifest, locales: manifest.locales as PartPackage['locales'], format: PACKAGE_FORMAT, behavior, params: {} }
  return shippedPartSwap(pkg) && pkg
}

/** Whether a part folder's script has to run as JavaScript: a shipped part and an unedited imported robot do not. */
export function runsJavaScript(manifestJson: string, behavior: string): boolean {
  return !isOipScript(currentBehavior(behavior)) && !shippedFolderPart(manifestJson, behavior)
}

/** Today's part for a part file or folder of a version the app shipped. */
export function currentShippedPart(manifestJson: string, behavior: string): PartPackage | null {
  const stored = shippedFolderPart(manifestJson, behavior)
  return stored && shippedPartSwap(stored)!.pkg
}

/**
 * A placed part's settings for the part that replaced its package. `cleared` names the tags left out: with its comms
 * switched off the old version used none of them, and today's would. Only a switch that is stored as off counts, so
 * settings already carried over once are unchanged.
 */
export function carriedParams(swap: PartSwap, params: Readonly<Record<string, unknown>>): { params: Record<string, unknown>; cleared: string[] } {
  const { comms, was, from } = swap.facts
  const next: Record<string, unknown> = { ...was, ...params }
  for (const [key, source] of Object.entries(from ?? {})) next[key] ??= next[source]
  const cleared: string[] = []
  if (comms !== undefined) {
    if (next[comms] === false) {
      for (const [key, spec] of Object.entries(swap.pkg.params)) {
        if (spec.type !== 'tag' || typeof next[key] !== 'string' || next[key] === '') continue
        cleared.push(next[key])
        next[key] = ''
      }
    }
    delete next[comms]
  }
  return { params: next, cleared }
}

/** The settings a swap reads from a placed part that today's part does not have. */
export function carriedKeys({ facts, pkg }: PartSwap): string[] {
  return [facts.comms, ...Object.values(facts.from ?? {})].filter((key): key is string => key !== undefined && !Object.hasOwn(pkg.params, key))
}

/** The stored parts with their settings carried over for each package in `swaps`. The input itself when none is placed. */
export function carryParts<T>(parts: readonly T[], swaps: ReadonlyMap<string, PartSwap>, at: string, repairs: string[]): readonly T[] {
  if (swaps.size === 0) return parts
  return parts.map((part, i) => {
    const raw = part as { packageId?: unknown; name?: unknown; params?: unknown } | null
    const swap = typeof raw?.packageId === 'string' ? swaps.get(raw.packageId) : undefined
    if (!swap) return part
    const given = typeof raw!.params === 'object' && raw!.params !== null && !Array.isArray(raw!.params) ? (raw!.params as Record<string, unknown>) : {}
    const { params, cleared } = carriedParams(swap, given)
    if (cleared.length > 0) {
      const name = typeof raw!.name === 'string' && raw!.name !== '' ? ` (${raw!.name})` : ''
      repairs.push(`${at}parts[${i}]${name}: its comms were switched off, so its tags were not connected. The part has no switch now, so these were cleared to keep it that way: ${cleared.join(', ')}`)
    }
    return { ...part, params }
  })
}
